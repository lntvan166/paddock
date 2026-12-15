import { afterEach, expect, test } from "bun:test";
import { connect } from "node:net";
import type { WebSocketHandler } from "bun";
import { startTailnetListener, tailnetHosts } from "@server/tailscale/listener";
import { hubWebSocket, parseClientMessage, type WsData } from "@server/ws/serve";
import { relayBlockedBy, relaySocket } from "@server/herdr-core/relay";
import { createApp } from "@server/routes";
import { AgentStore } from "@server/state/store";
import { Hub } from "@server/ws/hub";

/**
 * The tailnet listener, through REAL sockets.
 *
 * `tests/tailscale-gate.test.ts` covers the decision in isolation. This file
 * covers the property that decision is worth nothing without: that it runs
 * BEFORE every route this listener serves, including the `/ws` upgrade, which
 * never reaches `app.fetch` and so could never be gated by app middleware.
 *
 * Requests go over a raw socket, not `fetch`, because `fetch` drops a scripted
 * `Host` header, and the `/ws` same-origin check reads `Host` — the same trap
 * `tests/origin-tunnel.test.ts` documents.
 */

const LOGIN = "operator@github";
const HOST = "dev-box.example-tailnet.ts.net";

let stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops) s();
  stops = [];
});

function harness() {
  const calls: string[] = [];
  const opened: number[] = [];
  const app = {
    fetch(req: Request): Response {
      calls.push(new URL(req.url).pathname);
      return new Response("app", { status: 200 });
    },
  };
  const websocket: WebSocketHandler<WsData> = {
    open() { opened.push(1); },
    message() {},
    close() {},
  };
  const r = startTailnetListener({
    app, websocket, port: 0, login: LOGIN, publicHosts: () => tailnetHosts([], HOST),
  });
  if (!r.ok) throw new Error(`listener did not start: ${r.error}`);
  stops.push(r.stop);
  return { ...r, calls, opened };
}

/** One request as raw bytes; resolves to the status code and body. */
function raw(
  port: number,
  o: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  const body = o.body ?? "";
  const headers: Record<string, string> = {
    Host: HOST,
    connection: "close",
    ...(body === "" ? {} : { "content-type": "application/json", "content-length": String(body.length) }),
    ...o.headers,
  };
  const lines = [
    `${o.method ?? "GET"} ${o.path} HTTP/1.1`,
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    "",
    body,
  ];
  return new Promise((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port }, () => sock.write(lines.join("\r\n")));
    let out = "";
    const finish = () => {
      const m = /^HTTP\/1\.1 (\d{3})/.exec(out);
      if (m === null) return reject(new Error(`no status line: ${out.slice(0, 120)}`));
      const at = out.indexOf("\r\n\r\n");
      resolve({ status: Number(m[1]), body: at === -1 ? "" : out.slice(at + 4) });
    };
    sock.on("data", (d) => {
      out += d.toString("latin1");
      // A 101 never closes on its own; the head is all this test needs.
      if (/^HTTP\/1\.1 101/.test(out) && out.includes("\r\n\r\n")) {
        sock.destroy();
        finish();
      }
    });
    sock.on("error", reject);
    sock.on("close", finish);
  });
}

const WS_HEADERS = {
  Upgrade: "websocket",
  Connection: "Upgrade",
  "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  "Sec-WebSocket-Version": "13",
  Origin: `https://${HOST}`,
};

test("forwards an allowed request to the app", async () => {
  const h = harness();
  const res = await raw(h.port, { path: "/", headers: { "Tailscale-User-Login": LOGIN } });
  expect(res.status).toBe(200);
  expect(res.body).toContain("app");
  expect(h.calls).toEqual(["/"]);
});

test("403s a request without identity before the app runs", async () => {
  const h = harness();
  const res = await raw(h.port, { path: "/api/health" });
  expect(res.status).toBe(403);
  expect(JSON.parse(res.body).detail).toStartWith("tailnet: ");
  expect(h.calls).toEqual([]);
});

test("403s a different login before the app runs", async () => {
  const h = harness();
  const res = await raw(h.port, { path: "/", headers: { "Tailscale-User-Login": "intruder@github" } });
  expect(res.status).toBe(403);
  expect(h.calls).toEqual([]);
});

// Every shape of route this listener serves: the static shell and the service
// worker (which an application token would have broken — CLAUDE.md), the MCP
// endpoint, and an action that types into an agent. None may reach the app.
for (const r of [
  { method: "GET", path: "/" },
  { method: "GET", path: "/sw.js" },
  { method: "POST", path: "/mcp", body: "{}" },
  { method: "POST", path: "/api/agents/x/key", body: "{}" },
]) {
  test(`${r.method} ${r.path} without identity is 403 and never reaches the app`, async () => {
    const h = harness();
    const res = await raw(h.port, r);
    expect(res.status).toBe(403);
    expect(h.calls).toEqual([]);
  });
}

test(`/ws upgrade with the allowed login and Origin https://${HOST} and Host ${HOST} is upgraded`, async () => {
  const h = harness();
  const res = await raw(h.port, { path: "/ws", headers: { ...WS_HEADERS, "Tailscale-User-Login": LOGIN } });
  expect(res.status).toBe(101);
  expect(h.calls).toEqual([]);
});

test("/ws without identity is 403 and never upgraded", async () => {
  const h = harness();
  const res = await raw(h.port, { path: "/ws", headers: WS_HEADERS });
  expect(res.status).toBe(403);
  expect(JSON.parse(res.body).detail).toStartWith("tailnet: ");
  // Give a wrongly-accepted socket the chance to open before asserting it did not.
  await Bun.sleep(20);
  expect(h.opened).toEqual([]);
  expect(h.calls).toEqual([]);
});

test("/ws from a foreign Origin is refused even with the allowed login", async () => {
  const h = harness();
  const res = await raw(h.port, {
    path: "/ws",
    headers: { ...WS_HEADERS, Origin: "https://evil.example.net", "Tailscale-User-Login": LOGIN },
  });
  expect(res.status).toBe(403);
  expect(h.opened).toEqual([]);
});

test("binds 127.0.0.1 regardless of PADDOCK_HOST", () => {
  const before = process.env.PADDOCK_HOST;
  process.env.PADDOCK_HOST = "0.0.0.0";
  try {
    const h = harness();
    expect(h.hostname).toBe("127.0.0.1");
  } finally {
    if (before === undefined) delete process.env.PADDOCK_HOST;
    else process.env.PADDOCK_HOST = before;
  }
});

test("tailnetHosts appends the tailnet host to the shared list, deduplicated", () => {
  expect(tailnetHosts([], HOST)).toEqual([HOST]);
  expect(tailnetHosts(["paddock.example.com"], HOST)).toEqual(["paddock.example.com", HOST]);
  expect(tailnetHosts([HOST], HOST)).toEqual([HOST]);
});

test("port in use → {ok:false}, not a throw", () => {
  const h = harness();
  const again = startTailnetListener({
    app: { fetch: () => new Response("app") },
    websocket: { message() {} },
    port: h.port,
    login: LOGIN,
    publicHosts: () => [],
  });
  expect(again.ok).toBe(false);
  if (!again.ok) expect(again.error).toContain(String(h.port));
});

/**
 * The default 8787 listener must never read Tailscale identity headers: there
 * the header would be trusted from any local caller and from cloudflared. The
 * gate is therefore referenced from exactly two files — its own and this
 * listener's — and a new call site anywhere else fails here.
 */
test("tailnetRefusal is used only by the tailnet listener", async () => {
  const glob = new Bun.Glob("src/**/*.{ts,tsx}");
  const users: string[] = [];
  for await (const f of glob.scan(".")) {
    if ((await Bun.file(f).text()).includes("tailnetRefusal")) users.push(f);
  }
  expect(users.sort()).toEqual(["src/server/tailscale/gate.ts", "src/server/tailscale/listener.ts"]);
});

// ---- /api/core: the herdr-core relay ------------------------------------------

/** A listener with a relay whose child is a fake that records what reaches stdin. */
function relayHarness(enabled: boolean, blockedBy: string | null = null) {
  const stdin: Uint8Array[] = [];
  const spawned: string[][] = [];
  const consulted: string[] = [];
  let exit!: (c: number) => void;
  const socket = relaySocket({
    argv: () => { consulted.push("argv"); return ["/x/herdr-core", "connect"]; },
    spawn: (argv) => {
      spawned.push(argv);
      return {
        stdin: { write: (b) => { stdin.push(new Uint8Array(b)); }, flush() {}, end() {} },
        stdout: { async *[Symbol.asyncIterator]() {} },
        exited: new Promise<number>((r) => { exit = r; }),
        kill: () => exit(143),
      };
    },
    log: () => {},
  });
  const calls: string[] = [];
  const r = startTailnetListener({
    app: { fetch: (req) => { calls.push(new URL(req.url).pathname); return new Response("app"); } },
    websocket: { message() {} },
    port: 0,
    login: LOGIN,
    publicHosts: () => tailnetHosts([], HOST),
    relay: { enabled, socket, blockedBy },
  });
  if (!r.ok) throw new Error(`listener did not start: ${r.error}`);
  stops.push(r.stop);
  return { ...r, stdin, spawned, consulted, calls };
}

const RELAY_WS = {
  Upgrade: "websocket",
  Connection: "Upgrade",
  "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  "Sec-WebSocket-Version": "13",
};

/**
 * A WebSocket client over a raw socket. Not the global `WebSocket`: the suite
 * runs in one process and a component test's happy-dom replaces that global
 * (`tests/support/dom.ts`), so a test using it passes alone and fails in
 * `make test`. Client frames are masked, as RFC 6455 requires.
 */
function rawWs(port: number, path: string, headers: Record<string, string>) {
  const sock = connect({ host: "127.0.0.1", port });
  let head = "";
  let upgraded = false;
  let closed = false;
  sock.on("close", () => { closed = true; });
  const open = new Promise<void>((resolve, reject) => {
    sock.on("error", reject);
    sock.on("data", (d) => {
      if (upgraded) return;
      head += d.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      if (/^HTTP\/1\.1 101/.test(head)) { upgraded = true; resolve(); }
      else reject(new Error(`not upgraded: ${head.slice(0, 80)}`));
    });
    sock.on("connect", () => {
      const lines = [`GET ${path} HTTP/1.1`, `Host: ${HOST}`, ...Object.entries({ ...RELAY_WS, ...headers }).map(([k, v]) => `${k}: ${v}`), "", ""];
      sock.write(lines.join("\r\n"));
    });
  });
  const send = (opcode: 1 | 2, payload: Uint8Array) => {
    const n = payload.byteLength;
    const len = n < 126 ? [0x80 | n] : n < 65536 ? [0x80 | 126, n >> 8, n & 0xff] : [0x80 | 127, 0, 0, 0, 0, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
    const mask = [0x12, 0x34, 0x56, 0x78];
    const body = new Uint8Array(n);
    for (let i = 0; i < n; i++) body[i] = payload[i]! ^ mask[i & 3]!;
    sock.write(Buffer.concat([Buffer.from([0x80 | opcode, ...len, ...mask]), Buffer.from(body)]));
  };
  return { open, send, isClosed: () => closed, end: () => sock.destroy() };
}

test("/api/core upgrade with the relay off is 403 naming the CLI switch", async () => {
  const h = relayHarness(false);
  const res = await raw(h.port, { path: "/api/core", headers: { ...RELAY_WS, "Tailscale-User-Login": LOGIN } });
  expect(res.status).toBe(403);
  expect(JSON.parse(res.body).detail).toContain("paddock tailscale --allow-remote-terminals");
  expect(h.spawned).toEqual([]);
});

test("/api/core with the relay blocked by the environment is 403 with that detail, nothing spawned", async () => {
  const why = relayBlockedBy({ PADDOCK_HC_SOCKET: "/path/to/core.sock" })!;
  const h = relayHarness(true, why);
  const res = await raw(h.port, { path: "/api/core", headers: { ...RELAY_WS, "Tailscale-User-Login": LOGIN } });
  expect(res.status).toBe(403);
  expect(JSON.parse(res.body)).toEqual({ ok: false, detail: why });
  expect(h.consulted).toEqual([]);
  expect(h.spawned).toEqual([]);
});

test("/api/core without identity is refused by the gate; the relay is never consulted", async () => {
  const h = relayHarness(true);
  const res = await raw(h.port, { path: "/api/core", headers: RELAY_WS });
  expect(res.status).toBe(403);
  expect(JSON.parse(res.body).detail).toStartWith("tailnet: ");
  await Bun.sleep(20);
  expect(h.consulted).toEqual([]);
  expect(h.spawned).toEqual([]);
});

test("/api/core from a foreign Origin is refused even with the relay on", async () => {
  const h = relayHarness(true);
  const res = await raw(h.port, {
    path: "/api/core",
    headers: { ...RELAY_WS, Origin: "https://evil.example.net", "Tailscale-User-Login": LOGIN },
  });
  expect(res.status).toBe(403);
  expect(h.spawned).toEqual([]);
});

test("a plain GET /api/core is 403 when off and 426 when on", async () => {
  const off = relayHarness(false);
  const a = await raw(off.port, { path: "/api/core", headers: { "Tailscale-User-Login": LOGIN } });
  expect(a.status).toBe(403);
  expect(JSON.parse(a.body).detail).toContain("paddock tailscale --allow-remote-terminals");
  const on = relayHarness(true);
  const b = await raw(on.port, { path: "/api/core", headers: { "Tailscale-User-Login": LOGIN } });
  expect(b.status).toBe(426);
  expect(JSON.parse(b.body).detail).toBe("upgrade required");
  expect(on.calls).toEqual([]);
});

test("with the relay on, /api/core upgrades and a 64 KiB binary frame reaches the child intact", async () => {
  const h = relayHarness(true);
  const res = await raw(h.port, { path: "/api/core", headers: { ...RELAY_WS, "Tailscale-User-Login": LOGIN } });
  expect(res.status).toBe(101);

  const frame = new Uint8Array(64 * 1024);
  for (let i = 0; i < frame.length; i++) frame[i] = (i * 31) & 0xff;
  const ws = rawWs(h.port, "/api/core", { "Tailscale-User-Login": LOGIN });
  await ws.open;
  ws.send(2, frame);
  for (let i = 0; i < 50; i++) {
    if (h.stdin.reduce((n, b) => n + b.byteLength, 0) >= frame.length) break;
    await Bun.sleep(10);
  }
  ws.end();
  const got = new Uint8Array(h.stdin.reduce((n, b) => n + b.byteLength, 0));
  let at = 0;
  for (const b of h.stdin) { got.set(b, at); at += b.byteLength; }
  expect(got.byteLength).toBe(frame.length);
  expect(Buffer.from(got).equals(Buffer.from(frame))).toBe(true);
  // Two sockets opened (the raw 101 probe, then this one); each ran only `connect`.
  for (const argv of h.spawned) expect(argv).toEqual(["/x/herdr-core", "connect"]);
});

test("a hub /ws client on the tailnet listener survives a 2 KB frame, which is ignored", async () => {
  const sets: unknown[] = [];
  const presence = { set: (_c: unknown, v: unknown) => { sets.push(v); }, drop() {} };
  const websocket = hubWebSocket({
    hub: new Hub(), hostId: "dev-box", store: new AgentStore("dev-box"), presence: presence as never,
  });
  const r = startTailnetListener({
    app: { fetch: () => new Response("app") }, websocket, port: 0, login: LOGIN,
    publicHosts: () => tailnetHosts([], HOST),
  });
  if (!r.ok) throw new Error(r.error);
  stops.push(r.stop);
  const ws = rawWs(r.port, "/ws", { "Tailscale-User-Login": LOGIN, Origin: `https://${HOST}` });
  await ws.open;
  const big = JSON.stringify({ type: "viewing", deviceKey: null, agentId: "a".repeat(2048) });
  expect(parseClientMessage(big)).toBeNull();
  const enc = new TextEncoder();
  ws.send(1, enc.encode(big));
  ws.send(1, enc.encode(JSON.stringify({ type: "viewing", deviceKey: null, agentId: "api-refactor" })));
  for (let i = 0; i < 50 && sets.length === 0; i++) await Bun.sleep(10);
  expect(ws.isClosed()).toBe(false);
  expect(sets).toEqual([{ deviceKey: null, agentId: "api-refactor" }]);
  ws.end();
});

test("the MAIN listener's app has no /api/core: 404", async () => {
  const app = createApp({
    store: new AgentStore("dev-box"), hub: new Hub(), now: () => 0, health: () => ({}) as never,
  } as never);
  const res = await app.request("/api/core");
  expect(res.status).toBe(404);
});

/**
 * Bun's `ws.close()` does not flush the socket's send buffer: frames queued by
 * `sendBinary` just before it are dropped and the client sees 1006. So a child
 * that writes a lot and exits at once is the case that loses herdr-core's last
 * output. 4 MiB with a reader that stalls once is what overflows the kernel's
 * loopback buffers into Bun's own; 1 MiB fits in the kernel and passes even
 * without the fix. The client is a real `WebSocket` in a separate `bun` process — this
 * process's global may be happy-dom's (tests/support/dom.ts).
 */
test("4 MiB written by a child that exits at once all reaches a real client before a normal close", async () => {
  const TOTAL = 4 << 20;
  const socket = relaySocket({
    argv: () => ["/x/herdr-core", "connect"],
    spawn: () => {
      let exit!: (c: number) => void;
      const exited = new Promise<number>((r) => { exit = r; });
      return {
        stdin: { write() {}, flush() {}, end() {} },
        stdout: {
          async *[Symbol.asyncIterator]() {
            for (let sent = 0; sent < TOTAL; sent += 64 * 1024) yield new Uint8Array(64 * 1024).fill(7);
            exit(0);
          },
        },
        exited,
        kill: () => exit(143),
      };
    },
    log: () => {},
  });
  const r = startTailnetListener({
    app: { fetch: () => new Response("app") }, websocket: { message() {} }, port: 0, login: LOGIN,
    publicHosts: () => [], relay: { enabled: true, socket },
  });
  if (!r.ok) throw new Error(r.error);
  stops.push(r.stop);
  const client = `
    const ws = new WebSocket("ws://127.0.0.1:${r.port}/api/core", { headers: { "Tailscale-User-Login": "${LOGIN}" } });
    ws.binaryType = "arraybuffer";
    let got = 0;
    // A slow reader: stall once on the first frame, so the server's send
    // buffer is full when the child exits.
    ws.onmessage = (e) => { if (got === 0) { const t = Date.now() + 300; while (Date.now() < t) {} } got += e.data.byteLength; };
    ws.onclose = (e) => { console.log(JSON.stringify({ got, code: e.code })); process.exit(0); };
    setTimeout(() => { console.log(JSON.stringify({ got, code: "timeout" })); process.exit(1); }, 10000);
  `;
  const proc = Bun.spawn([process.execPath, "-e", client], { stdout: "pipe", stderr: "inherit" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  expect(JSON.parse(out.trim())).toEqual({ got: TOTAL, code: 1000 });
});
