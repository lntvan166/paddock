import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRemoteConfig } from "@server/remote/command";
import { writeRecord } from "@server/lifecycle/state";
import { createRemoteStatus, sleepRemote, wakeRemote, NO_REMOTE } from "@server/remote/sleep";
import { demoRemote } from "@server/demo-actions";
import { createApp } from "@server/routes";
import { AgentStore } from "@server/state/store";
import { Hub } from "@server/ws/hub";

/*
 * Sleep and Wake for the remote `paddock remote add` registered. Sleep forgets
 * the hc machine (its terminals keep running there); Wake registers it again,
 * exactly as `paddock remote add` does, from remote.json alone. Invented names
 * only: `mac` and `mac.example-team.ts.net`.
 */

const URL_ = "https://mac.example-team.ts.net";
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "paddock-sleep-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const writeRemote = () => writeRecord(dir, join(dir, "remote.json"), { url: URL_, machine: "mac" });

const relay = (name: string, state = "connected") => ({
  name, host: name, id: `id-${name}`, state, version: "0.1.23",
  temporary: true, via: true, target: `/usr/bin/paddock pipe ${URL_}`,
});
const sshMachine = (name: string) => ({
  name, host: name, id: `id-${name}`, state: "connected", version: "0.1.23", target: `ssh://${name}.example-team.ts.net`,
});

function fakeRun(o: { machines?: object[]; lsCode?: number; rmCode?: number; rmErr?: string } = {}) {
  const calls: string[][] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    const key = argv.slice(0, 3).join(" ");
    if (key === "hc --version") return { code: 0, out: "hc 0.1.23\n", err: "" };
    if (key === "hc machine ls") {
      if (o.lsCode) return { code: o.lsCode, out: "", err: "no hc server" };
      return { code: 0, out: JSON.stringify({ machines: o.machines ?? [] }), err: "" };
    }
    if (key === "hc machine rm") return { code: o.rmCode ?? 0, out: "", err: o.rmErr ?? "" };
    return { code: 0, out: "{}", err: "" };
  };
  return { calls, run };
}

const healthyRemote = (async () =>
  new Response(JSON.stringify({ remoteTerminals: true, core: { version: "0.1.23" } }))) as unknown as typeof fetch;

// --- sleep -------------------------------------------------------------------

test("sleep runs hc machine rm with the machine remote.json names", async () => {
  await writeRemote();
  const r = fakeRun({ machines: [relay("mac")] });
  const out = await sleepRemote({ run: r.run, configDir: dir, warn: () => {} });
  expect(out).toEqual({ ok: true, state: "asleep" });
  expect(r.calls.at(-1)).toEqual(["hc", "machine", "rm", "mac", "--json"]);
  // remote.json stays: it is what Wake reads.
  expect(await readRemoteConfig(dir)).toEqual({ url: URL_, machine: "mac" });
});

test("sleep on a machine hc no longer lists is already asleep, and runs no rm", async () => {
  await writeRemote();
  const r = fakeRun({ machines: [] });
  expect(await sleepRemote({ run: r.run, configDir: dir, warn: () => {} })).toEqual({ ok: true, state: "asleep" });
  expect(r.calls.some((c) => c[2] === "rm")).toBe(false);
});

test("an 'unknown machine' answer from hc machine rm counts as asleep", async () => {
  await writeRemote();
  const r = fakeRun({ machines: [relay("mac")], rmCode: 1, rmErr: "error: unknown machine: mac" });
  expect(await sleepRemote({ run: r.run, configDir: dir, warn: () => {} })).toEqual({ ok: true, state: "asleep" });
});

test("any other rm failure is a refusal that says what hc said", async () => {
  await writeRemote();
  const r = fakeRun({ machines: [relay("mac")], rmCode: 2, rmErr: "the hc server is not running" });
  const out = await sleepRemote({ run: r.run, configDir: dir, warn: () => {} });
  expect(out.ok).toBe(false);
  if (!out.ok) expect(out.detail).toContain("the hc server is not running");
});

test("sleep never removes a machine that is not a paddock relay", async () => {
  // The operator may have added an ssh machine under the same name since.
  await writeRemote();
  const r = fakeRun({ machines: [sshMachine("mac")] });
  const out = await sleepRemote({ run: r.run, configDir: dir, warn: () => {} });
  expect(out.ok).toBe(false);
  expect(r.calls.some((c) => c[2] === "rm")).toBe(false);
});

test("sleep with no remote.json: 404 and the command that sets one", async () => {
  const r = fakeRun();
  expect(await sleepRemote({ run: r.run, configDir: dir, warn: () => {} }))
    .toEqual({ ok: false, status: 404, detail: NO_REMOTE });
  expect(NO_REMOTE).toBe("no remote set: run paddock remote add <url>");
  expect(r.calls).toEqual([]);
});

// --- wake --------------------------------------------------------------------

test("wake registers the stored url and name exactly as paddock remote add does", async () => {
  await writeRemote();
  const r = fakeRun({ machines: [] });
  const fetched: string[] = [];
  const f = (async (u: string) => { fetched.push(String(u)); return healthyRemote(u); }) as unknown as typeof fetch;
  const out = await wakeRemote({ run: r.run, fetch: f, configDir: dir, paddockPath: "/usr/bin/paddock", log: () => {}, warn: () => {} });
  expect(out).toEqual({ ok: true, state: "connected" });
  expect(fetched).toEqual([`${URL_}/api/health`]);
  expect(r.calls.at(-1)).toEqual([
    "hc", "machine", "add", "--name", "mac", "--via", `/usr/bin/paddock pipe ${URL_}`, "--json",
  ]);
});

test("wake gives runRemoteAdd's one-line refusal", async () => {
  await writeRemote();
  const r = fakeRun({ machines: [sshMachine("mac")] });
  const out = await wakeRemote({ run: r.run, fetch: healthyRemote, configDir: dir, paddockPath: "/usr/bin/paddock", log: () => {}, warn: () => {} });
  expect(out).toMatchObject({ ok: false, detail: "an hc machine named mac already exists and is not a paddock relay; pass --name <other>" });
  expect(r.calls.some((c) => c[2] === "add")).toBe(false);
});

test("wake with no remote.json: 404, nothing run", async () => {
  const r = fakeRun();
  const out = await wakeRemote({ run: r.run, fetch: healthyRemote, configDir: dir, paddockPath: "/usr/bin/paddock", log: () => {}, warn: () => {} });
  expect(out).toEqual({ ok: false, status: 404, detail: NO_REMOTE });
  expect(r.calls).toEqual([]);
});

// --- health.remote -------------------------------------------------------------

test("health.remote is null with no remote.json", async () => {
  const s = createRemoteStatus({ run: fakeRun().run, configDir: dir, warn: () => {} });
  expect(await s.refresh()).toBeNull();
  expect(s.current()).toBeNull();
});

test("health.remote maps hc's state for the machine, and absent reads as asleep", async () => {
  await writeRemote();
  for (const state of ["connected", "connecting", "unreachable", "needs_login"]) {
    const s = createRemoteStatus({ run: fakeRun({ machines: [relay("mac", state)] }).run, configDir: dir, warn: () => {} });
    expect(await s.refresh()).toEqual({ machine: "mac", state: state as never });
  }
  const s = createRemoteStatus({ run: fakeRun({ machines: [relay("other")] }).run, configDir: dir, warn: () => {} });
  expect(await s.refresh()).toEqual({ machine: "mac", state: "asleep" });
});

test("a failing hc machine ls reads as unreachable and is said once", async () => {
  await writeRemote();
  const warned: string[] = [];
  let t = 0;
  const s = createRemoteStatus({ run: fakeRun({ lsCode: 1 }).run, configDir: dir, warn: (m) => warned.push(m), now: () => t });
  expect(await s.refresh()).toEqual({ machine: "mac", state: "unreachable" });
  t += 10_000;
  await s.refresh();
  expect(warned).toHaveLength(1);
  expect(warned[0]).toContain("hc machine ls failed");
});

test("current() serves a cached reading and re-reads only after the ttl", async () => {
  await writeRemote();
  const r = fakeRun({ machines: [relay("mac")] });
  let t = 0;
  const s = createRemoteStatus({ run: r.run, configDir: dir, warn: () => {}, now: () => t, ttlMs: 5_000 });
  await s.refresh();
  const lists = () => r.calls.filter((c) => c[2] === "ls").length;
  expect(lists()).toBe(1);
  t = 1_000;
  expect(s.current()).toEqual({ machine: "mac", state: "connected" });
  await Bun.sleep(0);
  expect(lists()).toBe(1);
  t = 6_000;
  s.current();
  await Bun.sleep(5);
  expect(lists()).toBe(2);
});

// --- demo ----------------------------------------------------------------------

test("the demo refuses sleep and wake with the demo sentence", async () => {
  for (const call of [demoRemote().sleep, demoRemote().wake]) {
    let message: string | null = null;
    try { await call(); } catch (e) { message = (e as Error).message; }
    expect(message).toContain("this is the demo");
  }
});

// --- routes --------------------------------------------------------------------

function app(remote?: Parameters<typeof createApp>[0]["remote"]) {
  return createApp({ store: new AgentStore("dev-box"), hub: new Hub(), health: () => ({}) as never, remote });
}

test("POST /api/remote/sleep and /wake answer with the state, from no body at all", async () => {
  const seen: string[] = [];
  const a = app({
    sleep: async () => { seen.push("sleep"); return { ok: true, state: "asleep" }; },
    wake: async () => { seen.push("wake"); return { ok: true, state: "connected" }; },
  });
  const s = await a.request("/api/remote/sleep", { method: "POST" });
  expect(s.status).toBe(200);
  expect(await s.json()).toEqual({ ok: true, state: "asleep" });
  const w = await a.request("/api/remote/wake", { method: "POST" });
  expect(await w.json()).toEqual({ ok: true, state: "connected" });
  expect(seen).toEqual(["sleep", "wake"]);
});

test("a refusal keeps its status and detail", async () => {
  const a = app({
    sleep: async () => ({ ok: false, status: 404, detail: NO_REMOTE }),
    wake: async () => ({ ok: false, status: 502, detail: "cannot reach x" }),
  });
  const s = await a.request("/api/remote/sleep", { method: "POST" });
  expect(s.status).toBe(404);
  expect(await s.json()).toEqual({ ok: false, detail: NO_REMOTE });
  const w = await a.request("/api/remote/wake", { method: "POST" });
  expect(w.status).toBe(502);
});

test("the demo's refusal reaches the client as a non-2xx detail", async () => {
  const a = app(demoRemote());
  const s = await a.request("/api/remote/sleep", { method: "POST" });
  expect(s.ok).toBe(false);
  expect((await s.json()).detail).toContain("this is the demo");
});

test("cross-origin is refused by the write gate, and GET is not a route", async () => {
  let called = false;
  const a = app({ sleep: async () => { called = true; return { ok: true, state: "asleep" }; }, wake: async () => ({ ok: true, state: "connected" }) });
  const res = await a.request("http://dev-box:8787/api/remote/sleep", { method: "POST", headers: { origin: "https://evil.example.com" } });
  expect(res.status).toBe(403);
  expect(called).toBe(false);
  expect((await a.request("/api/remote/sleep")).status).toBe(404);
});

test("no remote dependency: the routes 404", async () => {
  expect((await app().request("/api/remote/sleep", { method: "POST" })).status).toBe(404);
});
