import { expect, test } from "bun:test";
import {
  findCoreBinary,
  relayArgv,
  relayBlockedBy,
  relayEnv,
  relaySocket,
  type ChildLike,
  type RelayConn,
  type RelayWs,
} from "@server/herdr-core/relay";

/**
 * The relay against a fake child: what is spawned, that client bytes are only
 * ever bytes, and that each side's end tears the other down with a logged reason.
 */

function fakeChild() {
  const written: Uint8Array[] = [];
  let push: ((c: Uint8Array) => void) | null = null;
  let endOut: (() => void) | null = null;
  const queue: Uint8Array[] = [];
  let done = false;
  let exit!: (code: number) => void;
  const exited = new Promise<number>((r) => { exit = r; });
  let kills = 0;
  const stdout: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) { yield queue.shift()!; continue; }
        if (done) return;
        await new Promise<void>((r) => { push = (c) => { queue.push(c); r(); }; endOut = r; });
      }
    },
  };
  const child: ChildLike = {
    stdin: { write: (b) => { written.push(b); }, flush() {}, end() {} },
    stdout,
    exited,
    kill: () => { kills++; },
  };
  return {
    child,
    written,
    emit: (c: Uint8Array) => { if (push) push(c); else queue.push(c); },
    exit: (code: number) => { done = true; endOut?.(); exit(code); },
    kills: () => kills,
  };
}

function fakeWs() {
  const sent: Uint8Array[] = [];
  const closes: Array<{ code?: number; reason?: string }> = [];
  const ws: RelayWs = {
    data: { relay: { child: null, closed: false } as RelayConn },
    sendBinary: (b) => { sent.push(b); return b.byteLength; },
    getBufferedAmount: () => 0,
    close: (code, reason) => { closes.push({ code, reason }); },
  };
  return { ws, sent, closes };
}

function setup(argv: string[] | null = ["/x/herdr-core", "connect"]) {
  const f = fakeChild();
  const spawned: string[][] = [];
  const logs: string[] = [];
  const relay = relaySocket({
    spawn: (a) => { spawned.push(a); return f.child; },
    argv: () => argv,
    log: (m) => logs.push(m),
  });
  return { f, spawned, logs, relay, ...fakeWs() };
}

test("relayArgv is connect, plus --session only for a named session", () => {
  expect(relayArgv({ bin: "/x/herdr-core", session: null })).toEqual(["/x/herdr-core", "connect"]);
  expect(relayArgv({ bin: "/x/herdr-core", session: "work" })).toEqual([
    "/x/herdr-core", "connect", "--session", "work",
  ]);
});

test("relayEnv drops HC_SESSION and keeps the rest, so the child attaches to the session paddock lists", () => {
  const env = { PATH: "/usr/bin", HOME: "/path/to/home", HC_SESSION: "work", HC_SOCKET: "/path/to/s.sock", GONE: undefined };
  expect(relayEnv(env)).toEqual({ PATH: "/usr/bin", HOME: "/path/to/home", HC_SOCKET: "/path/to/s.sock" });
  expect(env.HC_SESSION, "the input is not modified").toBe("work");
});

test("relayBlockedBy names PADDOCK_HC_SOCKET when it is set, else null", () => {
  expect(relayBlockedBy({})).toBeNull();
  expect(relayBlockedBy({ PADDOCK_HC_SOCKET: "" })).toBeNull();
  expect(relayBlockedBy({ HC_SESSION: "work" })).toBeNull();
  const why = relayBlockedBy({ PADDOCK_HC_SOCKET: "/path/to/core.sock" });
  expect(why).toContain("PADDOCK_HC_SOCKET");
  expect(why).toContain("herdr-core connect cannot be pointed at a socket path");
});

test("findCoreBinary prefers PATH, then ~/.local/bin, else null", () => {
  const local = "/h/.local/bin/herdr-core";
  expect(findCoreBinary({ which: () => "/usr/bin/herdr-core", home: "/h", exists: () => true }))
    .toBe("/usr/bin/herdr-core");
  expect(findCoreBinary({ which: () => null, home: "/h", exists: (p) => p === local })).toBe(local);
  expect(findCoreBinary({ which: () => null, home: "/h", exists: () => false })).toBeNull();
});

test("open spawns argv() once; a text frame is written as bytes and never run", () => {
  const s = setup();
  s.relay.open(s.ws);
  expect(s.spawned).toEqual([["/x/herdr-core", "connect"]]);
  s.relay.message(s.ws, "rm -rf /");
  expect(s.spawned).toHaveLength(1);
  expect(s.f.written.map((b) => new TextDecoder().decode(b))).toEqual(["rm -rf /"]);
});

test("a binary frame reaches stdin byte for byte", () => {
  const s = setup();
  s.relay.open(s.ws);
  s.relay.message(s.ws, new Uint8Array([1, 0, 255]));
  expect([...s.f.written[0]!]).toEqual([1, 0, 255]);
});

test("child stdout is sent as binary, unchanged", async () => {
  const s = setup();
  s.relay.open(s.ws);
  s.f.emit(new Uint8Array([0, 255, 10]));
  await Bun.sleep(5);
  expect(s.sent.map((b) => [...b])).toEqual([[0, 255, 10]]);
});

test("socket close kills the child once and logs it", () => {
  const s = setup();
  s.relay.open(s.ws);
  s.relay.close(s.ws, 1000, "");
  s.relay.close(s.ws, 1000, "");
  expect(s.f.kills()).toBe(1);
  expect(s.logs.some((l) => l.includes("relay: closed"))).toBe(true);
});

test("child exit closes the socket and logs the code", async () => {
  const s = setup();
  s.relay.open(s.ws);
  s.f.exit(3);
  await Bun.sleep(5);
  expect(s.closes).toEqual([{ code: 1011, reason: "herdr-core connect exited with 3" }]);
  expect(s.logs).toContain("relay: herdr-core connect exited with 3");
  // The socket's own close event, after the child is already gone, kills nothing.
  s.relay.close(s.ws, 1011, "herdr-core connect exited with 3");
  expect(s.f.kills()).toBe(0);
});

test("no binary → close 1011 with the reason, nothing spawned", () => {
  const s = setup(null);
  s.relay.open(s.ws);
  expect(s.spawned).toEqual([]);
  expect(s.closes).toEqual([{ code: 1011, reason: "herdr-core is not installed here" }]);
});

test("frames after the relay closed are dropped, not written", () => {
  const s = setup();
  s.relay.open(s.ws);
  s.relay.close(s.ws, 1000, "");
  s.relay.message(s.ws, "late");
  expect(s.f.written).toEqual([]);
});

test("a clean exit closes 1000", async () => {
  const s = setup();
  s.relay.open(s.ws);
  s.f.exit(0);
  await Bun.sleep(5);
  expect(s.closes).toEqual([{ code: 1000, reason: "herdr-core connect exited with 0" }]);
});

test("output written just before the child exits is sent before the socket closes", async () => {
  const s = setup();
  const order: string[] = [];
  s.ws.sendBinary = (b) => { s.sent.push(b); order.push("send"); return b.byteLength; };
  s.ws.close = (code, reason) => { s.closes.push({ code, reason }); order.push("close"); };
  s.relay.open(s.ws);
  s.f.emit(new TextEncoder().encode("error: version mismatch\n"));
  s.f.exit(2);
  await Bun.sleep(5);
  expect(order).toEqual(["send", "close"]);
  expect(new TextDecoder().decode(s.sent[0])).toBe("error: version mismatch\n");
});

test("a child-side close waits for the send buffer to empty", async () => {
  const s = setup();
  let buffered = 100;
  s.ws.getBufferedAmount = () => buffered;
  s.relay.open(s.ws);
  s.f.exit(0);
  await Bun.sleep(30);
  expect(s.closes).toEqual([]);
  buffered = 0;
  await Bun.sleep(30);
  expect(s.closes).toEqual([{ code: 1000, reason: "herdr-core connect exited with 0" }]);
});

test("under backpressure the pump waits for the buffer before reading the child again", async () => {
  const s = setup();
  let buffered = 0;
  s.ws.sendBinary = (b) => { s.sent.push(b); buffered = 100; return -1; };
  s.ws.getBufferedAmount = () => buffered;
  s.relay.open(s.ws);
  s.f.emit(new Uint8Array([1]));
  await Bun.sleep(5);
  s.f.emit(new Uint8Array([2]));
  await Bun.sleep(30);
  expect(s.sent.map((b) => [...b])).toEqual([[1]]);
  buffered = 0;
  await Bun.sleep(30);
  expect(s.sent.map((b) => [...b])).toEqual([[1], [2]]);
});
