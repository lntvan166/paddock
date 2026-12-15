import { expect, test } from "bun:test";
import { CoreSupervisor, type CoreClientLike } from "@server/herdr-core/supervisor";
import { AgentStore, type Delta } from "@server/state/store";
import { createApp } from "@server/routes";
import { Hub } from "@server/ws/hub";
import { Notifier } from "@server/notify/notifier";
import type { MachineScope } from "@shared/types";
import type { CoreEvent, CoreSubscribeResult, CoreTerminal, CoreUnknownEvent } from "@shared/herdr-core-api";

const term = (address: string, state = "idle", over: Partial<CoreTerminal> = {}): CoreTerminal => ({
  address, argv: [], cols: 80, rows: 24, created_ms: 1, cwd: "/path/to/proj", labels: {},
  screen: "exact", state: "live", name: `agent-${address}`, title: "", turn: 1,
  status: { state, app: "claude", title: "t", msg: "" } as never, status_ms: 5, ...over,
});

class FakeClient implements CoreClientLike {
  onSnapshot!: (s: CoreSubscribeResult) => void;
  onEvent!: (e: CoreEvent | CoreUnknownEvent) => void;
  onClose!: (r: Error) => void;
  closed = false;
  hello = async () => ({ core: { id: "c", name: "c" }, features: [], framed: false, generation: 1, methods: [] }) as never;
  statusFails = false;
  machines: unknown[] = [];
  listFails = false;
  /** When set, `terminal.list` answers only once it resolves (a slow list). */
  listGate: Promise<void> | null = null;
  request = async (method: string) => {
    if (method === "terminal.list" && this.listGate) await this.listGate;
    if (method === "terminal.list" && this.listFails) throw new Error("list refused");
    if (method === "terminal.list") return { hidden_finished: 0, machines: this.machines, terminals: [] } as never;
    if (method !== "server.status") throw new Error(`unexpected ${method}`);
    if (this.statusFails) throw new Error("status refused");
    return { core: { id: "c", name: "c" }, version: "9.9.9", pid: 1 } as never;
  };
  subscribe = async (a: any, b: any, c: any) => { this.onSnapshot = a; this.onEvent = b; this.onClose = c; return () => {}; };
  close = () => { this.closed = true; };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
function setup(clients: (FakeClient | null)[], retryMs = 10, scope: MachineScope = "all") {
  const store = new AgentStore("dev-box");
  const deltas: Delta[] = [];
  let i = 0;
  const sup = new CoreSupervisor({ connect: () => clients[Math.min(i++, clients.length - 1)] as never, store, onDelta: (d) => deltas.push(d), retryMs, scope: () => scope });
  return { store, deltas, sup, attempts: () => i };
}
const ids = (s: AgentStore) => s.snapshot().map((a) => a.agentId).sort();

test("snapshot fills core agents", async () => {
  const c = new FakeClient();
  const { store, sup } = setup([c]);
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1"), term("t2")] });
  expect(ids(store)).toEqual(["hc.t1", "hc.t2"]);
  expect(sup.health()).toMatchObject({ connected: true, generation: 1, version: "9.9.9", detail: null });
  sup.stop();
});

test("status event updates one agent and emits a delta", async () => {
  const c = new FakeClient();
  const { store, deltas, sup } = setup([c]);
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1", "working"), term("t2")] });
  deltas.length = 0;
  c.onEvent({ seq: 2, terminal: "t1", type: "status", data: { status: { state: "blocked", app: "claude" }, records: {}, reported: true } } as never);
  expect(store.snapshot().find((a) => a.agentId === "hc.t1")!.state).toBe("blocked");
  expect(deltas.length).toBe(1);
  expect(deltas[0]!.upserted.map((a) => a.agentId)).toEqual(["hc.t1"]);
  // An event at or below the snapshot seq is dropped.
  c.onEvent({ seq: 2, terminal: "t1", type: "removed", data: {} } as never);
  expect(store.has("hc.t1")).toBe(true);
  c.onEvent({ seq: 3, terminal: "t3", type: "created", data: term("t3") } as never);
  expect(store.has("hc.t3")).toBe(true);
  c.onEvent({ seq: 4, terminal: "t3", type: "removed", data: {} } as never);
  expect(store.has("hc.t3")).toBe(false);
  sup.stop();
});

test("a missed event replaces core agents from its snapshot", async () => {
  const c = new FakeClient();
  const { store, sup } = setup([c]);
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1"), term("t2")] });
  c.onSnapshot({ channel: null, seq: 9, terminals: [term("t2"), term("t4")] });
  expect(ids(store)).toEqual(["hc.t2", "hc.t4"]);
  sup.stop();
});

test("core supervisor drops core agents and reconnects after the socket closes", async () => {
  const a = new FakeClient(); const b = new FakeClient();
  const { store, deltas, sup, attempts } = setup([a, b]);
  sup.start(); await tick();
  a.onSnapshot({ channel: null, seq: 1, terminals: [term("t1")] });
  deltas.length = 0;
  a.onClose(new Error("gone"));
  expect(ids(store)).toEqual([]);
  expect(deltas[0]!.removedIds).toEqual(["hc.t1"]);
  expect(sup.health()).toMatchObject({ connected: false, detail: "gone" });
  await new Promise((r) => setTimeout(r, 40));
  expect(attempts()).toBe(2);
  b.onSnapshot({ channel: null, seq: 1, terminals: [term("t5")] });
  expect(ids(store)).toEqual(["hc.t5"]);
  expect(sup.health().connected).toBe(true);
  sup.stop();
});

test("no core socket means no core agents and one INFO line, not an error loop", async () => {
  const lines: string[] = []; const errs: unknown[] = [];
  const info = console.info; const err = console.error;
  console.info = (...a: unknown[]) => { lines.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { errs.push(a); };
  try {
    const { store, sup, attempts } = setup([null], 5);
    sup.start();
    await new Promise((r) => setTimeout(r, 50));
    sup.stop();
    expect(attempts()).toBeGreaterThan(2);
    expect(ids(store)).toEqual([]);
    expect(lines.filter((l) => l.startsWith("herdr-core: not running"))).toEqual(["herdr-core: not running (no herdr-core socket found)"]);
    expect(errs).toEqual([]);
  } finally { console.info = info; console.error = err; }
});

test("/api/health reports core state", async () => {
  const c = new FakeClient();
  const { store, sup } = setup([c]);
  const health = () => ({
    ok: true, hostId: "dev-box", agents: store.snapshot().length, clients: 0, herdrConnected: true,
    core: sup.health(), app: null, lastEventAt: null, lastNotifyError: null, version: "0.0.0-dev",
    latestKnown: null, managedBy: null, herdrProtocol: null, schemaWarning: null, remoteTerminals: false, remote: null,
  });
  const app = createApp({ store, hub: new Hub(), health });
  const get = async () => (await (await app.request("/api/health")).json()).core;
  sup.start(); await tick();
  expect(await get()).toMatchObject({ connected: false });
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1")] });
  expect(await get()).toEqual({ connected: true, lastEventAt: expect.any(Number), generation: 1, version: "9.9.9", detail: null });
  sup.stop();
});

test("a resync that changes only turn or seen emits an upsert", async () => {
  const c = new FakeClient();
  const { deltas, sup } = setup([c]);
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1"), term("t2")] });
  deltas.length = 0;
  c.onSnapshot({ channel: null, seq: 2, terminals: [term("t1", "idle", { turn: 2 }), term("t2")] });
  expect(deltas.flatMap((d) => d.upserted.map((a) => a.agentId))).toEqual(["hc.t1"]);
  deltas.length = 0;
  c.onSnapshot({ channel: null, seq: 3, terminals: [term("t1", "idle", { turn: 2 }), term("t2", "idle", { labels: { "herdr.seen": "1" } })] });
  expect(deltas.flatMap((d) => d.upserted.map((a) => a.agentId))).toEqual(["hc.t2"]);
  sup.stop();
});

test("a failed server.status leaves version null and logs once at INFO", async () => {
  const c = new FakeClient(); c.statusFails = true;
  const lines: string[] = [];
  const info = console.info;
  console.info = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try {
    const { sup } = setup([c]);
    sup.start(); await tick();
    c.onSnapshot({ channel: null, seq: 1, terminals: [] });
    expect(sup.health().version).toBeNull();
    expect(sup.health().connected).toBe(true);
    expect(lines.filter((l) => l.includes("server.status"))).toHaveLength(1);
    sup.stop();
  } finally { console.info = info; }
});

test("actions get the live client only while the core is connected", async () => {
  const c = new FakeClient();
  const { sup } = setup([c, null], 10_000);
  expect(sup.connection()).toBeNull();
  sup.start(); await tick();
  // Connected but no snapshot yet: not up, so no client for actions.
  expect(sup.connection()).toBeNull();
  c.onSnapshot({ channel: null, seq: 1, terminals: [] });
  expect(sup.connection()).toBe(c);
  c.onClose(new Error("gone"));
  expect(sup.connection()).toBeNull();
  sup.stop();
});

test("its records stay a faithful terminal list, and it remembers each document's version", async () => {
  // The Spaces screen reads these instead of asking the core (terminal.list
  // crosses every added machine's line on every call).
  const c = new FakeClient();
  const { sup } = setup([c]);
  expect(sup.terminals()).toBeNull(); // not up yet
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1"), term("t2")] });
  c.onEvent({ seq: 2, terminal: "t1", type: "title", data: { title: "building" } } as never);
  c.onEvent({ seq: 3, terminal: "t1", type: "size", data: { cols: 120, rows: 40 } } as never);
  c.onEvent({ seq: 4, terminal: "t2", type: "finished", data: { reason: "exited", exit_code: 0, signal: null, finished_ms: 9 } } as never);
  c.onEvent({ seq: 5, type: "doc", data: { name: "herdr-app", version: 12 } } as never);
  const byAddr = new Map(sup.terminals()!.map((t) => [t.address, t]));
  expect(byAddr.get("t1")).toMatchObject({ title: "building", cols: 120, rows: 40, state: "live" });
  expect(byAddr.get("t2")).toMatchObject({ state: "finished", exit_code: 0 });
  expect(sup.docVersion("herdr-app")).toBe(12);
  expect(sup.docVersion("other")).toBeNull();
  sup.stop();
});

const RELAY = { name: "mac", host: "m", id: "i", state: "connected", target: "/usr/local/bin/paddock pipe https://mac.example-team.ts.net", temporary: true, via: true, version: "1" };
const VPS = { name: "vps", host: "v", id: "v", state: "connected", target: "ssh://vps.example-team.ts.net", version: "1" };
const mirrorOfIn = (s: AgentStore, id: string) => s.snapshot().find((a) => a.agentId === id)?.mirrorOf;

// A machine reached through `paddock pipe` is another paddock: its agents are
// listed here (the operator's phone uses THIS paddock), each marked as that
// machine's (`mirrorOf`), so the dashboard files them under it and the
// notifier leaves them to their own paddock. Hidden until 0.18.x; see
// docs/decisions.md 38.
test("a machine reached through paddock pipe is listed under scope all, every agent marked as that machine's", async () => {
  const c = new FakeClient();
  c.machines = [VPS, RELAY];
  const { store, sup } = setup([c]);
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1"), term("mac/t7"), term("vps/t8")] });
  expect(ids(store)).toEqual(["hc.mac/t7", "hc.t1", "hc.vps/t8"]);
  expect(mirrorOfIn(store, "hc.mac/t7")).toEqual({ machine: "mac", terminal: "t7" });
  // An added machine that is NOT a relay is filed under its machine as before.
  expect(mirrorOfIn(store, "hc.vps/t8")).toBeNull();
  expect(mirrorOfIn(store, "hc.t1")).toBeNull();
  c.onEvent({ seq: 2, terminal: "mac/t9", type: "created", machine: "mac", data: term("mac/t9") } as never);
  expect(mirrorOfIn(store, "hc.mac/t9")).toEqual({ machine: "mac", terminal: "t9" });
  // An event that rebuilds the agent from its record keeps the mark.
  c.onEvent({ seq: 3, terminal: "mac/t7", type: "labels", machine: "mac", data: { labels: { "herdr.tab": "x" }, record: term("mac/t7", "blocked") } } as never);
  expect(mirrorOfIn(store, "hc.mac/t7")).toEqual({ machine: "mac", terminal: "t7" });
  c.onEvent({ seq: 4, terminal: "mac/t7", type: "status", machine: "mac", data: { status: { state: "working", app: "claude" }, records: {}, reported: true } } as never);
  expect(store.snapshot().find((a) => a.agentId === "hc.mac/t7")).toMatchObject({ state: "working", mirrorOf: { machine: "mac", terminal: "t7" } });
  sup.stop();
});

test("a relay machine's agents stay out under scope local, like any other machine's", async () => {
  const c = new FakeClient();
  c.machines = [RELAY];
  const { store, sup } = setup([c], 10, "local");
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1"), term("mac/t7")] });
  c.onEvent({ seq: 2, terminal: "mac/t9", type: "created", machine: "mac", data: term("mac/t9") } as never);
  expect(ids(store)).toEqual(["hc.t1"]);
  sup.stop();
});

test("a terminal on a machine not yet known is held back until the list says how to mark it, never published unmarked", async () => {
  const c = new FakeClient();
  c.machines = [RELAY];
  let open!: () => void;
  c.listGate = new Promise<void>((r) => { open = r; });
  const { store, deltas, sup } = setup([c]);
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1"), term("mac/t7")] });
  c.onEvent({ seq: 2, terminal: "mac/t9", type: "created", machine: "mac", data: term("mac/t9") } as never);
  expect(ids(store)).toEqual(["hc.t1"]);
  open(); await tick();
  expect(ids(store)).toEqual(["hc.mac/t7", "hc.mac/t9", "hc.t1"]);
  // No delta ever carried a mac agent without its mark.
  for (const d of deltas) {
    for (const a of d.upserted) if (a.machine === "mac") expect(a.mirrorOf).toEqual({ machine: "mac", terminal: a.agentId.slice("hc.mac/".length) });
  }
  sup.stop();
});

test("a failed machine list holds unknown machines back, then a later list publishes them, relays marked", async () => {
  const c = new FakeClient();
  c.machines = [RELAY, VPS];
  c.listFails = true;
  const { store, sup } = setup([c]);
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("t1"), term("mac/t7"), term("vps/t8")] });
  await tick();
  expect(ids(store)).toEqual(["hc.t1"]);
  c.listFails = false;
  // The next terminal seen on an unknown machine retries the list.
  c.onEvent({ seq: 2, terminal: "mac/t9", type: "created", machine: "mac", data: term("mac/t9") } as never);
  await tick();
  expect(ids(store)).toEqual(["hc.mac/t7", "hc.mac/t9", "hc.t1", "hc.vps/t8"]);
  expect(mirrorOfIn(store, "hc.mac/t9")).toEqual({ machine: "mac", terminal: "t9" });
  expect(mirrorOfIn(store, "hc.vps/t8")).toBeNull();
  sup.stop();
});

test("a relay agent going blocked is not announced here: its own paddock does that", async () => {
  const c = new FakeClient();
  c.machines = [RELAY];
  const telegram: string[] = [];
  const push: string[] = [];
  const notifier = new Notifier({
    settings: {
      current: () => ({
        telegram: { token: "1:A", chatId: "555" },
        notify: { telegram: true, triggers: ["blocked", "done"], settleMs: { blocked: 0, done: 0 }, mutedUntil: null, cooldownMs: 60_000 },
        publicUrl: "https://paddock.example.com",
      }),
    } as never,
    send: async (text) => { telegram.push(text); return { ok: true, detail: null }; },
    sendPush: async (p) => { push.push(p.name); },
  });
  const store = new AgentStore("dev-box");
  const sup = new CoreSupervisor({ connect: () => c as never, store, onDelta: (d) => notifier.observe(d), retryMs: 10 });
  sup.start(); await tick();
  c.onSnapshot({ channel: null, seq: 1, terminals: [term("mac/t7", "working"), term("t1", "working")] });
  c.onEvent({ seq: 2, terminal: "mac/t7", type: "status", machine: "mac", data: { status: { state: "blocked", app: "claude" }, records: {}, reported: true } } as never);
  await Bun.sleep(10);
  expect(telegram).toEqual([]);
  expect(push).toEqual([]);
  // The same transition on this machine's agent still rings.
  c.onEvent({ seq: 3, terminal: "t1", type: "status", data: { status: { state: "blocked", app: "claude" }, records: {}, reported: true } } as never);
  await Bun.sleep(10);
  expect(push).toEqual(["agent-t1"]);
  sup.stop();
});
