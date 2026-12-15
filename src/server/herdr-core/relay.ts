/**
 * The core relay: `/api/core` on the tailnet listener, a WebSocket whose bytes
 * are piped to and from a `herdr-core connect` child, so `hc machine add --via
 * 'paddock pipe <url>'` on another machine reaches this one's herdr-core.
 *
 * This hands the WHOLE herdr-core API to whoever passes the tailnet identity
 * gate, which is why the listener only routes here when `tailscale.json` says
 * `remoteTerminals: true` (CLI-written, never HTTP-reachable settings).
 *
 * The one property this file exists to keep: NOTHING A CLIENT SENDS IS EVER
 * INTERPRETED. The argv is fixed by the server before the socket opens — always
 * `herdr-core connect` — and every frame, text or binary, is written to that
 * child's stdin as bytes. There is no allowlist of other lines, because there
 * are no other lines.
 *
 * Under `herdr-core/` because it spawns the binary (CLAUDE.md rule 2); it maps
 * no protocol fields, it is transport.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const RELAY_PATH = "/api/core";

/** The child as the relay sees it; `Bun.spawn` with pipes satisfies it. */
export interface ChildLike {
  stdin: { write(b: Uint8Array): void; flush(): void; end(): void };
  stdout: AsyncIterable<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
}

/**
 * One relay connection. `child` is null between the upgrade and `open`, and
 * stays null when no binary was found. `closed` is set by whichever side ends
 * first — the socket or the child — so the other side's teardown runs once.
 */
export interface RelayConn {
  child: ChildLike | null;
  closed: boolean;
}

/** The minimum of Bun's `ServerWebSocket` the relay uses. */
export interface RelayWs {
  data: { relay?: RelayConn };
  /** Bun: bytes sent (>0), -1 queued under backpressure, 0 dropped. */
  sendBinary(b: Uint8Array): number;
  /** Bytes Bun still holds for this socket. */
  getBufferedAmount(): number;
  close(code?: number, reason?: string): void;
}

/** How often the relay looks at the send buffer while it waits for it to empty. */
const DRAIN_POLL_MS = 10;
/** The longest a child-side close waits for the send buffer before closing anyway. */
export const CLOSE_DRAIN_LIMIT_MS = 5000;

/**
 * Resolves once Bun's send buffer for `ws` is empty, `stop()` says to give up,
 * or `limitMs` passes. Polled rather than wired to Bun's `drain` event: the
 * wait is rare (a slow reader, or a close), and polling keeps the relay's
 * handler set to the three the dispatcher already routes.
 */
async function drained(ws: RelayWs, stop: () => boolean, limitMs = Infinity): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (ws.getBufferedAmount() > 0) {
    if (stop() || Date.now() >= until) return false;
    await Bun.sleep(DRAIN_POLL_MS);
  }
  return true;
}

/** The fixed argv. `session` is null for herdr-core's default session. */
export function relayArgv(o: { bin: string; session: string | null }): string[] {
  return o.session === null ? [o.bin, "connect"] : [o.bin, "connect", "--session", o.session];
}

/**
 * The relay child's environment: paddock's own, minus `HC_SESSION`. paddock
 * lists herdr-core's default session (`locateCoreSocket` never reads
 * `HC_SESSION`), so a child that inherited it would attach to another session
 * than the one whose terminals the remote was shown.
 */
export function relayEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (k !== "HC_SESSION" && v !== undefined) out[k] = v;
  return out;
}

/**
 * Why the relay cannot run in this environment, or null when it can.
 * `PADDOCK_HC_SOCKET` points paddock at a socket path, and `herdr-core connect`
 * takes no socket path, so the child would reach a different core than the one
 * paddock lists.
 */
export function relayBlockedBy(env: Record<string, string | undefined>): string | null {
  if (!env.PADDOCK_HC_SOCKET) return null;
  return "remote terminals are disabled on this machine: PADDOCK_HC_SOCKET is set, " +
    "and herdr-core connect cannot be pointed at a socket path, so the relay would reach " +
    "a different herdr-core than the one paddock lists; unset PADDOCK_HC_SOCKET to use them";
}

/** `herdr-core` on PATH, else `~/.local/bin/herdr-core` (its installer's home), else null. */
export function findCoreBinary(
  o: { which?: (b: string) => string | null; home?: string; exists?: (p: string) => boolean } = {},
): string | null {
  const which = o.which ?? ((b: string) => Bun.which(b));
  const exists = o.exists ?? existsSync;
  const found = which("herdr-core");
  if (found) return found;
  const local = join(o.home ?? homedir(), ".local", "bin", "herdr-core");
  return exists(local) ? local : null;
}

const encoder = new TextEncoder();

function bytesOf(data: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof data === "string") return encoder.encode(data);
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

/**
 * The relay's three socket handlers. `argv` is a thunk so the binary is
 * resolved per connection (an install after boot is picked up) and returns
 * null when there is none to run.
 */
export function relaySocket(o: {
  spawn: (argv: string[]) => ChildLike;
  argv: () => string[] | null;
  log: (m: string) => void;
}) {
  return {
    open(ws: RelayWs): void {
      const conn = ws.data.relay;
      if (conn === undefined) return;
      const argv = o.argv();
      if (argv === null) {
        conn.closed = true;
        o.log("relay: refused, herdr-core is not installed here");
        ws.close(1011, "herdr-core is not installed here");
        return;
      }
      const child = o.spawn(argv);
      conn.child = child;
      o.log("relay: opened, herdr-core connect started");

      // Pumped as it arrives: hc's protocol is interactive, so buffering a
      // whole output would stall it. Stops early only when the SOCKET is gone;
      // a child that exited still has its last bytes in the pipe, and those
      // are often the error the remote hc needs.
      //
      // Backpressure: -1 means Bun queued the frame because the reader is
      // slow. The pump then waits for that queue to empty before reading the
      // child again, so a slow phone slows herdr-core down rather than growing
      // the server's buffer without bound. 0 means Bun dropped the frame.
      const pumped = (async () => {
        for await (const chunk of child.stdout) {
          if (conn.closed) break;
          const sent = ws.sendBinary(chunk);
          if (sent === 0) {
            o.log("relay: the socket dropped a frame from herdr-core connect; stopping the output");
            break;
          }
          if (sent === -1) await drained(ws, () => conn.closed);
        }
      })().catch((err) => o.log(`relay: reading herdr-core connect failed (${String(err)})`));

      // The socket closes on the child's side only after BOTH the exit and the
      // drain, so nothing it wrote before exiting is cut off.
      void child.exited.then(
        async (code) => {
          o.log(`relay: herdr-core connect exited with ${code}`);
          await pumped;
          if (conn.closed) return;
          // Bun's close() does not flush the send buffer: frames still queued
          // would be dropped and the client would see 1006 instead of the
          // child's last output, which is often its error.
          const empty = await drained(ws, () => conn.closed, CLOSE_DRAIN_LIMIT_MS);
          if (conn.closed) return;
          if (!empty) {
            o.log(`relay: closing with ${ws.getBufferedAmount()} bytes unsent after ${CLOSE_DRAIN_LIMIT_MS}ms`);
          }
          conn.closed = true;
          ws.close(code === 0 ? 1000 : 1011, `herdr-core connect exited with ${code}`);
        },
        (err) => o.log(`relay: waiting on herdr-core connect failed (${String(err)})`),
      );
    },

    message(ws: RelayWs, data: string | Uint8Array | ArrayBuffer): void {
      const conn = ws.data.relay;
      if (conn === undefined || conn.child === null || conn.closed) return;
      try {
        conn.child.stdin.write(bytesOf(data));
        conn.child.stdin.flush();
      } catch (err) {
        o.log(`relay: writing to herdr-core connect failed (${String(err)})`);
        conn.closed = true;
        conn.child.kill();
        ws.close(1011, "herdr-core connect is not accepting input");
      }
    },

    close(ws: RelayWs, code: number, reason: string): void {
      const conn = ws.data.relay;
      if (conn === undefined) return;
      o.log(`relay: closed (code ${code}${reason ? `, ${reason}` : ""})`);
      if (conn.closed) return;
      conn.closed = true;
      if (conn.child === null) return;
      try {
        conn.child.stdin.end();
      } catch (err) {
        o.log(`relay: closing herdr-core connect's stdin failed (${String(err)})`);
      }
      conn.child.kill();
    },
  };
}

export type RelaySocket = ReturnType<typeof relaySocket>;
