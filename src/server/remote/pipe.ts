/**
 * `paddock pipe <url>` — what `hc machine add --via` runs. Copies stdin to a
 * WebSocket at `<url>/api/core` and the socket's binary frames to stdout,
 * untouched. hc reads stdout as protocol, so NOTHING but relay bytes may reach
 * it: every diagnostic is one line on stderr.
 *
 * It sends no `Origin` header (a browser always does; the relay refuses a
 * foreign one, so a missing one is how the pipe is told apart from a page).
 */

/** Stop reading stdin while this much is waiting in the socket's send buffer. */
const HIGH_WATER = 4 * 1024 * 1024;
const POLL_MS = 5;
/**
 * Largest frame sent. stdin can hand over one chunk of any size, and the
 * tailnet listener closes the socket on a frame over 1 MiB, so a chunk is cut
 * into frames of at most this. The relay writes bytes, so the cut is invisible.
 */
export const MAX_FRAME = 64 * 1024;
/**
 * A WebSocket has no half-close, and Bun's client discards what arrives after
 * its own `close()`. So when stdin ends the pipe does not close at once: it
 * waits for the server to close (the relay does when herdr-core exits), or for
 * this long without a frame, so a peer that never closes cannot hang it.
 */
const QUIET_AFTER_STDIN_MS = 300;

/** `https://h[/…]` → `wss://h/api/core`; `http://` → `ws://`. Anything else throws. */
export function coreSocketUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`paddock pipe: ${url} is not an http(s) URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`paddock pipe: ${url} is not an http(s) URL`);
  }
  return `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}/api/core`;
}

export interface PipeOptions {
  url: string;
  stdin: ReadableStream<Uint8Array>;
  /** Resolves when the bytes are handed on; writes are serialised and awaited before exit. */
  stdout: (b: Uint8Array) => Promise<void> | void;
  stderr: (s: string) => void;
  WebSocketImpl?: typeof WebSocket;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Bun's WebSocket client does not expose a refused upgrade's body, so the
 * reason is fetched with one plain GET of the same URL. Always one line.
 */
async function explainRefusal(httpUrl: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(httpUrl);
  } catch (e) {
    return `paddock pipe: cannot reach ${httpUrl}: ${e instanceof Error ? e.message : String(e)}`;
  }
  const text = (await res.text()).trim();
  let detail = text;
  try {
    const j = JSON.parse(text) as { detail?: unknown };
    if (typeof j.detail === "string") detail = j.detail;
  } catch {
    // Not JSON: the raw body is the best detail there is.
  }
  return `paddock pipe: ${res.status} ${detail}`.replace(/\s+/g, " ").trim();
}

export async function runPipe(o: PipeOptions): Promise<number> {
  let wsUrl: string;
  try {
    wsUrl = coreSocketUrl(o.url);
  } catch (e) {
    o.stderr((e as Error).message);
    return 1;
  }
  const httpUrl = wsUrl.replace(/^ws/, "http");
  const WS = o.WebSocketImpl ?? WebSocket;
  const ws = new WS(wsUrl);
  ws.binaryType = "arraybuffer";

  let opened = false;
  let done = false;
  let stdinEnded = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const armQuietClose = (): void => {
    if (!stdinEnded || done) return;
    clearTimeout(quiet);
    quiet = setTimeout(() => ws.close(1000, "stdin ended"), QUIET_AFTER_STDIN_MS);
  };
  let writes: Promise<void> = Promise.resolve();
  let writeFailed: string | undefined;
  const reader = o.stdin.getReader();

  return new Promise<number>((resolve) => {
    const finish = (code: number, line?: string): void => {
      if (done) return;
      done = true;
      clearTimeout(quiet);
      // Everything the socket delivered must reach stdout before the result.
      writes.then(() => {
        if (writeFailed !== undefined) {
          o.stderr(`paddock pipe: writing stdout failed: ${writeFailed}`);
          code = 1;
        } else if (line !== undefined) o.stderr(line);
        return reader.cancel();
      }).catch((e: unknown) => {
        o.stderr(`paddock pipe: closing stdin failed: ${e instanceof Error ? e.message : String(e)}`);
        code = 1;
      }).then(() => resolve(code));
    };

    const pump = async (): Promise<void> => {
      for (;;) {
        const { value, done: eof } = await reader.read();
        if (eof || done) break;
        for (let at = 0; at < value.length; at += MAX_FRAME) {
          while (!done && ws.bufferedAmount > HIGH_WATER) await sleep(POLL_MS);
          if (done) return;
          ws.send(value.subarray(at, at + MAX_FRAME));
        }
      }
      while (!done && ws.bufferedAmount > 0) await sleep(POLL_MS);
      stdinEnded = true;
      armQuietClose();
    };

    ws.onopen = () => {
      opened = true;
      pump().catch((e: unknown) => {
        finish(1, `paddock pipe: reading stdin failed: ${e instanceof Error ? e.message : String(e)}`);
        ws.close();
      });
    };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") return; // the relay speaks binary only
      const b = new Uint8Array(e.data as ArrayBuffer);
      writes = writes.then(async () => {
        if (writeFailed !== undefined) return;
        try {
          await o.stdout(b);
        } catch (err) {
          writeFailed = err instanceof Error ? err.message : String(err);
        }
      });
      armQuietClose();
    };
    ws.onerror = () => {
      // The details arrive with `close`; before open, that is where we explain.
    };
    ws.onclose = (e) => {
      if (done) return;
      if (!opened) {
        explainRefusal(httpUrl).then((line) => finish(1, line));
        return;
      }
      if (e.code === 1000 || e.code === 1005) finish(0);
      else finish(1, `paddock pipe: socket closed ${e.code} ${e.reason}`.trim());
    };
  });
}
