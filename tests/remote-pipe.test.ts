import { afterEach, expect, test } from "bun:test";
import { coreSocketUrl, MAX_FRAME, runPipe } from "@server/remote/pipe";

const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const k of chunks) c.enqueue(k);
      c.close();
    },
  });
}

function collect() {
  const out: Uint8Array[] = [];
  const err: string[] = [];
  return {
    out, err,
    stdout: (b: Uint8Array) => { out.push(b.slice()); },
    stderr: (s: string) => { err.push(s); },
    bytes: () => Buffer.concat(out),
  };
}

test("coreSocketUrl maps http(s) to ws(s) and drops any path", () => {
  expect(coreSocketUrl("https://mac.example-team.ts.net")).toBe("wss://mac.example-team.ts.net/api/core");
  expect(coreSocketUrl("https://mac.example-team.ts.net/")).toBe("wss://mac.example-team.ts.net/api/core");
  expect(coreSocketUrl("https://mac.example-team.ts.net/some/path/?q=1")).toBe("wss://mac.example-team.ts.net/api/core");
  expect(coreSocketUrl("http://127.0.0.1:8788/x")).toBe("ws://127.0.0.1:8788/api/core");
});

test("coreSocketUrl refuses anything that is not an http(s) URL", () => {
  expect(() => coreSocketUrl("ftp://h")).toThrow("paddock pipe: ftp://h is not an http(s) URL");
  expect(() => coreSocketUrl("nonsense")).toThrow("paddock pipe: nonsense is not an http(s) URL");
});

test("1 MiB through an echo socket comes back byte-identical, with no Origin header", async () => {
  let origin: string | null | undefined;
  const server = Bun.serve<undefined>({
    port: 0,
    fetch(req, srv) {
      origin = req.headers.get("origin");
      return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      message(ws, m) { ws.send(m); },
    },
  });
  servers.push(server);

  const data = crypto.getRandomValues(new Uint8Array(1024 * 1024));
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < data.length; i += 16 * 1024) chunks.push(data.subarray(i, i + 16 * 1024));
  const c = collect();
  const code = await runPipe({
    url: `http://127.0.0.1:${server.port}/ignored`, stdin: streamOf(...chunks),
    stdout: c.stdout, stderr: c.stderr,
  });
  expect(code).toBe(0);
  expect(c.err).toEqual([]);
  expect(c.bytes().length).toBe(data.length);
  expect(Buffer.compare(c.bytes(), Buffer.from(data))).toBe(0);
  expect(origin, "the relay refuses a foreign Origin, so the pipe sends none").toBeNull();
});

test("one 3 MiB stdin chunk arrives intact, in frames no larger than MAX_FRAME", async () => {
  let largest = 0;
  const server = Bun.serve<undefined>({
    port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      // The tailnet listener's cap: a bigger frame closes the socket (1009).
      maxPayloadLength: 1024 * 1024,
      message(ws, m) {
        largest = Math.max(largest, typeof m === "string" ? m.length : m.byteLength);
        ws.send(m);
      },
    },
  });
  servers.push(server);

  const data = new Uint8Array(3 * 1024 * 1024);
  // getRandomValues fills at most 64 KiB per call.
  for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
  const c = collect();
  const code = await runPipe({
    url: `http://127.0.0.1:${server.port}`, stdin: streamOf(data),
    stdout: c.stdout, stderr: c.stderr,
  });
  expect(c.err).toEqual([]);
  expect(code).toBe(0);
  expect(c.bytes().length).toBe(data.length);
  expect(Buffer.compare(c.bytes(), Buffer.from(data))).toBe(0);
  expect(largest).toBeLessThanOrEqual(MAX_FRAME);
});

test("a server that closes the socket ends the pipe with exit 0", async () => {
  const server = Bun.serve<undefined>({
    port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      open(ws) { ws.send(new Uint8Array([1, 2, 3])); ws.close(1000, "done"); },
      message() {},
    },
  });
  servers.push(server);
  const c = collect();
  // stdin never ends: only the server's close can finish the run.
  const code = await runPipe({
    url: `http://127.0.0.1:${server.port}`, stdin: new ReadableStream({ start() {} }),
    stdout: c.stdout, stderr: c.stderr,
  });
  expect(code).toBe(0);
  expect([...c.bytes()]).toEqual([1, 2, 3]);
});

test("an abnormal close is exit 1 with one line carrying the reason", async () => {
  const server = Bun.serve<undefined>({
    port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      open(ws) { ws.close(1011, "herdr-core connect exited with 2"); },
      message() {},
    },
  });
  servers.push(server);
  const c = collect();
  const code = await runPipe({
    url: `http://127.0.0.1:${server.port}`, stdin: new ReadableStream({ start() {} }),
    stdout: c.stdout, stderr: c.stderr,
  });
  expect(code).toBe(1);
  expect(c.err).toHaveLength(1);
  expect(c.err[0]).toContain("herdr-core connect exited with 2");
  expect(c.bytes().length).toBe(0);
});

test("a refused upgrade prints the status and the server's detail, once", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return Response.json({ ok: false, detail: "remote terminals are off; run paddock tailscale --allow-remote-terminals" }, { status: 403 });
    },
  });
  servers.push(server);
  const c = collect();
  const code = await runPipe({
    url: `http://127.0.0.1:${server.port}`, stdin: streamOf(),
    stdout: c.stdout, stderr: c.stderr,
  });
  expect(code).toBe(1);
  expect(c.err).toEqual([
    "paddock pipe: 403 remote terminals are off; run paddock tailscale --allow-remote-terminals",
  ]);
  expect(c.bytes().length).toBe(0);
});

test("an unreachable host is exit 1 with one line naming the URL", async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = probe.port;
  probe.stop(true);
  const url = `http://127.0.0.1:${port}`;
  const c = collect();
  const code = await runPipe({ url, stdin: streamOf(), stdout: c.stdout, stderr: c.stderr });
  expect(code).toBe(1);
  expect(c.err).toHaveLength(1);
  expect(c.err[0]).toContain(url);
  expect(c.err[0]!.startsWith("paddock pipe: ")).toBe(true);
});

test("a URL that is not http(s) is exit 1 with the one line, no socket opened", async () => {
  const c = collect();
  const code = await runPipe({ url: "ftp://h", stdin: streamOf(), stdout: c.stdout, stderr: c.stderr });
  expect(code).toBe(1);
  expect(c.err).toEqual(["paddock pipe: ftp://h is not an http(s) URL"]);
});

test("a slow stdout sink still receives all 4 MiB the server sent before runPipe resolves", async () => {
  const frame = new Uint8Array(64 * 1024).fill(7);
  const server = Bun.serve<undefined>({
    port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      open(ws) {
        for (let i = 0; i < 64; i++) ws.send(frame);
        // Bun drops what is still queued if it closes at once; let it flush.
        setTimeout(() => ws.close(1000, "done"), 300);
      },
      message() {},
    },
  });
  servers.push(server);
  let got = 0;
  const err: string[] = [];
  const code = await runPipe({
    url: `http://127.0.0.1:${server.port}`, stdin: new ReadableStream({ start() {} }),
    stdout: async (b) => { await new Promise((r) => setTimeout(r, 5)); got += b.length; },
    stderr: (s) => { err.push(s); },
  });
  expect(code).toBe(0);
  expect(got).toBe(4 * 1024 * 1024);
  expect(err).toEqual([]);
});

test("a failing stdout sink is exit 1 with one line", async () => {
  const server = Bun.serve<undefined>({
    port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
    websocket: { open(ws) { ws.send(new Uint8Array(4)); ws.close(1000, "done"); }, message() {} },
  });
  servers.push(server);
  const err: string[] = [];
  const code = await runPipe({
    url: `http://127.0.0.1:${server.port}`, stdin: new ReadableStream({ start() {} }),
    stdout: () => { throw new Error("EPIPE"); }, stderr: (s) => { err.push(s); },
  });
  expect(code).toBe(1);
  expect(err).toEqual(["paddock pipe: writing stdout failed: EPIPE"]);
});
