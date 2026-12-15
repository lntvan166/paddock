import { expect, test } from "bun:test";
import { createApp } from "@server/routes";
import { AgentStore } from "@server/state/store";
import { Hub } from "@server/ws/hub";
import { MAX_IMAGE_BYTES, type SavedUpload } from "@server/uploads/store";
import type { Agent } from "@shared/types";

const NOW = 1_700_000_000_000;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function agent(over: Partial<Agent> = {}): Agent {
  return {
    hostId: "dev-box", agentId: "w1:p1", name: "docs-cleanup",
    task: "Tidy the README", state: "blocked", workspaceId: "w1",
    workspaceLabel: "docs", cwd: "/srv/project", harness: "claude",
    stateSince: NOW, stateSinceExact: true, updatedAt: NOW,
    acknowledgedAt: null, hasJournal: false, origin: "herdr", turn: null, seen: null, ...over,
  };
}

function harness(save?: (bytes: Uint8Array) => Promise<SavedUpload | { refused: string }>) {
  const store = new AgentStore("dev-box");
  store.replaceAll([agent()], NOW, "herdr");
  const seen: number[] = [];
  const app = createApp({
    store,
    hub: new Hub(),
    health: () => ({}) as never,
    saveUpload: save
      ? async (b) => { seen.push(b.byteLength); return save(b); }
      : undefined,
  });
  return { app, seen };
}

const stored: SavedUpload = {
  path: "/srv/config/uploads/2026-08-27-a3f9c1e8.png",
  name: "2026-08-27-a3f9c1e8.png",
  type: "png",
};

const post = (app: ReturnType<typeof harness>["app"], body: BodyInit, headers: Record<string, string> = {}) =>
  app.request("/api/agents/w1:p1/image", { method: "POST", body, headers });

test("an image is stored, and its path is what comes back", async () => {
  // The path is what the client puts in front of the operator's words at send
  // time, so the route has to return it rather than only a name.
  const { app, seen } = harness(async () => stored);

  const res = await post(app, PNG);

  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, path: stored.path, name: stored.name });
  expect(seen, "the bytes reached the writer intact").toEqual([PNG.byteLength]);
});

test("a refusal is a 400 carrying the reason, not a bare failure", async () => {
  const { app } = harness(async () => ({ refused: "that is not a PNG, JPEG, GIF or WebP" }));

  const res = await post(app, new Uint8Array([1, 2, 3]));

  expect(res.status).toBe(400);
  expect((await res.json()).detail).toContain("not a PNG");
});

test("an unknown agent is a 404, and nothing is written", async () => {
  const { app, seen } = harness(async () => stored);

  const res = await app.request("/api/agents/nope/image", { method: "POST", body: PNG });

  expect(res.status).toBe(404);
  expect(seen).toEqual([]);
});

test("with no writer configured the route refuses honestly", async () => {
  // `--demo` omits it. A demo that appeared to accept an upload and silently
  // dropped it would be the mislabelled control this project bans.
  const { app } = harness(undefined);

  const res = await post(app, PNG);

  expect(res.status).toBe(404);
  expect((await res.json()).detail).toContain("not configured");
});

test("an oversized upload is refused before the body is read", async () => {
  // The guard has to be on the DECLARED length, not on the buffer: reading a
  // 500 MB body to discover it is too big is the denial of service.
  const { app, seen } = harness(async () => stored);

  const res = await post(app, PNG, { "content-length": String(50 * 1024 * 1024) });
  expect((await res.clone().json()).detail, "the refusal says what IS accepted").toContain("PDF");

  expect(res.status).toBe(413);
  expect(seen, "the writer never saw it").toEqual([]);
});

test("an empty body is refused", async () => {
  const { app } = harness(async () => ({ refused: "that file is empty" }));

  const res = await post(app, new Uint8Array([]));

  expect(res.status).toBe(400);
});

// An app agent gets its image ON ITS MACHINE (herdr-core's `terminal.put`):
// a path on paddock's disk means nothing to an agent the Herdr app added over
// SSH. Invented ids: `hc.t7` here, `hc.build-box/t9` on another machine.
function coreHarness(put: (target: string, name: string, bytes: Uint8Array) => Promise<string>) {
  const store = new AgentStore("dev-box");
  store.replaceAll([
    agent({ agentId: "hc.t7", origin: "core" }),
    agent({ agentId: "hc.build-box/t9", origin: "core" }),
  ], NOW, "core");
  const puts: string[] = [];
  const app = createApp({
    store,
    hub: new Hub(),
    health: () => ({}) as never,
    saveUpload: async () => stored,
    actions: { async putImage(t: string, n: string, b: Uint8Array) { puts.push(`${t}:${n}:${b.length}`); return put(t, n, b); } } as never,
  });
  // Encoded as the client encodes it: a remote id carries a `/`.
  const send = (id: string) => app.request(`/api/agents/${encodeURIComponent(id)}/image`, { method: "POST", body: PNG });
  return { send, puts };
}

test("an app agent's image is put beside its terminal, and THAT path comes back", async () => {
  const h = coreHarness(async (t) => `/srv/remote-state/herdr-core/default/files/${t}/x.png`);
  const res = await h.send("hc.build-box/t9");
  expect(await res.json()).toEqual({ ok: true, path: "/srv/remote-state/herdr-core/default/files/hc.build-box/t9/x.png", name: stored.name });
  expect(h.puts).toEqual([`hc.build-box/t9:${stored.name}:${PNG.length}`]);
});

test("a failed put to ANOTHER machine fails, rather than return a path that machine cannot open", async () => {
  const h = coreHarness(async () => { throw new Error("line lost"); });
  const res = await h.send("hc.build-box/t9");
  const body = await res.json();
  expect(body.ok).toBe(false);
  expect(body.detail).toContain("could not send the file to that machine");
});

test("a failed put on THIS machine keeps paddock's own copy, which the agent can open", async () => {
  const h = coreHarness(async () => { throw new Error("core restarting"); });
  const res = await h.send("hc.t7");
  expect(await res.json()).toEqual({ ok: true, path: stored.path, name: stored.name });
});

// ---- PDFs ------------------------------------------------------------------

const PDF = new Uint8Array([..."%PDF-1.7\n"].map((c) => c.charCodeAt(0)));
const storedPdf: SavedUpload = {
  path: "/srv/config/uploads/2026-08-27-b4e0d2f9.pdf",
  name: "2026-08-27-b4e0d2f9.pdf",
  type: "pdf",
};

test("a PDF is stored, and its path is what comes back", async () => {
  const { app, seen } = harness(async () => storedPdf);
  const res = await post(app, PDF, { "content-type": "application/pdf" });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, path: storedPdf.path, name: storedPdf.name });
  expect(seen).toEqual([PDF.byteLength]);
});

test("a PDF larger than an image may be is not refused before it is read", async () => {
  // The declared-length guard cannot know the type, so it allows the largest
  // type's bound and leaves the per-type check to the writer.
  const { app, seen } = harness(async () => storedPdf);
  const res = await post(app, PDF, { "content-length": String(MAX_IMAGE_BYTES + 1) });
  expect(res.status).not.toBe(413);
  expect(seen).toEqual([PDF.byteLength]);
});

test("/file is the same route under the name that fits a PDF", async () => {
  const { app } = harness(async () => storedPdf);
  const res = await app.request("/api/agents/w1:p1/file", { method: "POST", body: PDF });
  expect(await res.json()).toEqual({ ok: true, path: storedPdf.path, name: storedPdf.name });
});

// ---- mirror agents -----------------------------------------------------------
//
// A mirror is a tab on THIS machine running `paddock attach mac/t7`: the agent
// is on `mac`, so a file put beside the local tab would be a path `mac` cannot
// open. It goes beside the remote terminal instead.

function mirrorHarness(put: (target: string, name: string, bytes: Uint8Array) => Promise<string>) {
  const store = new AgentStore("dev-box");
  store.replaceAll([
    agent({ agentId: "hc.t3", origin: "core", name: "api-refactor", mirrorOf: { machine: "mac", terminal: "t7" } }),
  ], NOW, "core");
  const puts: string[] = [];
  const app = createApp({
    store,
    hub: new Hub(),
    health: () => ({}) as never,
    saveUpload: async () => storedPdf,
    actions: { async putImage(t: string, n: string, b: Uint8Array) { puts.push(`${t}:${n}:${b.length}`); return put(t, n, b); } } as never,
  });
  const send = () => app.request(`/api/agents/hc.t3/image`, { method: "POST", body: PDF });
  return { send, puts };
}

test("a mirror agent's file is put beside the REMOTE terminal, and that path comes back", async () => {
  const there = "/remote/state/herdr-core/default/files/t7/x.pdf";
  const h = mirrorHarness(async () => there);
  const res = await h.send();
  expect(await res.json()).toEqual({ ok: true, path: there, name: storedPdf.name });
  expect(h.puts).toEqual([`hc.mac/t7:${storedPdf.name}:${PDF.length}`]);
});

test("a failed put for a mirror agent fails, rather than return a local path", async () => {
  const h = mirrorHarness(async () => { throw new Error("line lost"); });
  const res = await h.send();
  const body = await res.json();
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(body.ok).toBe(false);
  expect(body.detail).toContain("could not send the file to that machine");
  expect(body.path).toBeUndefined();
});

// ---- the core's 8 MB cap, before the body is read ----------------------------
//
// herdr-core takes at most 8 MB per `terminal.put`. For an agent on another
// machine (or mirrored from one) a larger file can never arrive, so it is
// refused on the declared length before a 32 MB body crosses a phone link.

const OVER_PUT = String(8 * 1024 * 1024 + 1);

test("a mirror agent's file over the core's cap is refused before the body is read", async () => {
  const saved: number[] = [];
  const store = new AgentStore("dev-box");
  store.replaceAll([
    agent({ agentId: "hc.t3", origin: "core", name: "api-refactor", mirrorOf: { machine: "mac", terminal: "t7" } }),
  ], NOW, "core");
  const app = createApp({
    store, hub: new Hub(), health: () => ({}) as never,
    saveUpload: async (b) => { saved.push(b.length); return storedPdf; },
    actions: { async putImage() { return "/remote/x.pdf"; } } as never,
  });
  const res = await app.request("/api/agents/hc.t3/image", { method: "POST", body: PDF, headers: { "content-length": OVER_PUT } });
  expect(res.status).toBe(413);
  const detail = (await res.json()).detail as string;
  expect(detail).toContain("mac");
  expect(detail).toContain("another machine");
  expect(detail).toContain("8 MB");
  expect(saved, "nothing was written").toEqual([]);
});

test("a remote agent's file over the core's cap is refused even with no declared length", async () => {
  const saved: number[] = [];
  const store = new AgentStore("dev-box");
  store.replaceAll([agent({ agentId: "hc.build-box/t9", origin: "core" })], NOW, "core");
  const app = createApp({
    store, hub: new Hub(), health: () => ({}) as never,
    saveUpload: async (b) => { saved.push(b.length); return storedPdf; },
    actions: { async putImage() { return "/remote/x.pdf"; } } as never,
  });
  const big = new Uint8Array(8 * 1024 * 1024 + 1);
  big.set(PDF);
  const res = await app.request(`/api/agents/${encodeURIComponent("hc.build-box/t9")}/image`, { method: "POST", body: big });
  expect(res.status).toBe(413);
  expect((await res.json()).detail).toContain("build-box");
  expect(saved).toEqual([]);
});

test("a LOCAL app agent's large PDF is not held to the remote cap", async () => {
  const store = new AgentStore("dev-box");
  store.replaceAll([agent({ agentId: "hc.t7", origin: "core" })], NOW, "core");
  const app = createApp({
    store, hub: new Hub(), health: () => ({}) as never,
    saveUpload: async () => storedPdf,
    actions: { async putImage() { return "/local/x.pdf"; } } as never,
  });
  const big = await app.request("/api/agents/hc.t7/image", { method: "POST", body: PDF, headers: { "content-length": OVER_PUT } });
  expect(big.status).toBe(200);
});

test("a mirror agent with no herdr-core actions fails rather than return a local path", async () => {
  const store = new AgentStore("dev-box");
  store.replaceAll([
    agent({ agentId: "hc.t3", origin: "core", mirrorOf: { machine: "mac", terminal: "t7" } }),
  ], NOW, "core");
  const app = createApp({ store, hub: new Hub(), health: () => ({}) as never, saveUpload: async () => storedPdf });
  const res = await app.request("/api/agents/hc.t3/image", { method: "POST", body: PDF });
  expect(res.status).toBe(503);
  expect((await res.json()).ok).toBe(false);
});
