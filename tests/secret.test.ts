import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_NOT_IGNORED, upsertEnv, writeEnvSecret } from "@server/secrets/env-file";
import { createApp } from "@server/routes";
import { AgentStore } from "@server/state/store";
import { Hub } from "@server/ws/hub";
import type { Agent } from "@shared/types";

/*
 * A secret pasted from the phone goes into the agent's project `.env`, and
 * the agent is told its NAME and where it is. Its value must never reach the
 * conversation, a log, or an answer. Invented names and values.
 */

const VALUE = "re_live_invented_7f3a9c";
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
const scratch = async () => { const d = await mkdtemp(join(tmpdir(), "paddock-secret-")); dirs.push(d); return d; };
const ignored = { ignores: async () => true };

test("a new name is appended, an existing one replaced, every other line kept", () => {
  expect(upsertEnv("", "RESEND_API_KEY", "abc")).toBe("RESEND_API_KEY=abc\n");
  const before = "# mail\nRESEND_API_KEY=old\nexport DB_URL=postgres://x\n";
  expect(upsertEnv(before, "RESEND_API_KEY", "new")).toBe("# mail\nRESEND_API_KEY=new\nexport DB_URL=postgres://x\n");
  expect(upsertEnv(before, "DB_URL", "y")).toBe("# mail\nRESEND_API_KEY=old\nDB_URL=y\n");
  // A value with spaces or quotes is quoted, its quotes escaped.
  expect(upsertEnv("", "K", 'a b"c')).toBe('K="a b\\"c"\n');
});

test("written 0600, through a temporary file that does not stay behind", async () => {
  const d = await scratch();
  await writeFile(join(d, ".env"), "OTHER=1\n");
  const file = await writeEnvSecret(d, "RESEND_API_KEY", VALUE, ignored);
  expect(file).toBe(join(d, ".env"));
  expect(await readFile(file, "utf8")).toBe(`OTHER=1\nRESEND_API_KEY=${VALUE}\n`);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const { readdir } = await import("node:fs/promises");
  expect((await readdir(d)).sort()).toEqual([".env"]);
});

test("a .env that git does not ignore is refused, and nothing is written", async () => {
  const d = await scratch();
  await expect(writeEnvSecret(d, "RESEND_API_KEY", VALUE, { ignores: async () => false })).rejects.toThrow(ENV_NOT_IGNORED);
  await expect(stat(join(d, ".env"))).rejects.toThrow();
});

test("against real git: an ignored .env is written, an unignored one refused", async () => {
  const d = await scratch();
  Bun.spawnSync(["git", "init", "-q", d]);
  await expect(writeEnvSecret(d, "K", VALUE)).rejects.toThrow(ENV_NOT_IGNORED);
  await writeFile(join(d, ".gitignore"), ".env\n");
  expect(await writeEnvSecret(d, "K", VALUE)).toBe(join(d, ".env"));
});

const NOW = 1_700_000_000_000;
const agent = (over: Partial<Agent> = {}): Agent => ({
  hostId: "dev-box", agentId: "hc.t11", name: "api-refactor", task: "", state: "idle", workspaceId: "w1",
  workspaceLabel: "", cwd: "/srv/project", harness: "claude", stateSince: NOW, stateSinceExact: true, updatedAt: NOW,
  acknowledgedAt: null, hasJournal: false, origin: "core", turn: null, seen: null, ...over,
});

function harness(a: Agent, save?: (dir: string, name: string, value: string) => Promise<string>) {
  const store = new AgentStore("dev-box");
  store.replaceAll([a], NOW, a.origin);
  const replies: string[] = [];
  const saved: string[] = [];
  // Every action resolves; the reply is what is recorded.
  const actions = new Proxy({}, {
    get: (_t, prop) => prop === "sendReply"
      ? async (_id: string, text: string) => { replies.push(text); }
      : async () => undefined,
  });
  const app = createApp({
    store, hub: new Hub({ now: () => NOW }), actions: actions as never, now: () => NOW,
    health: () => ({}) as never,
    saveSecret: save ?? (async (dir, name) => { saved.push(`${dir}:${name}`); return `${dir}/.env`; }),
  });
  const post = (body: object, id = a.agentId) => app.request(`/api/agents/${encodeURIComponent(id)}/secret`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { post, replies, saved };
}

test("the secret is saved and the agent told its name and place, never its value", async () => {
  const logs: string[] = [];
  const info = console.info;
  console.info = (...a: unknown[]) => { logs.push(a.join(" ")); };
  try {
    const h = harness(agent());
    const res = await h.post({ name: "RESEND_API_KEY", value: VALUE });
    const body = await res.json();
    expect(body).toEqual({ ok: true, file: "/srv/project/.env", told: true, detail: null });
    expect(h.saved).toEqual(["/srv/project:RESEND_API_KEY"]);
    expect(h.replies).toHaveLength(1);
    expect(h.replies[0]).toContain("RESEND_API_KEY");
    expect(h.replies[0]).toContain("/srv/project/.env");
    for (const text of [JSON.stringify(body), ...h.replies, ...logs]) expect(text).not.toContain(VALUE);
  } finally {
    console.info = info;
  }
});

test("a failed write says why without the value, and the agent is not told", async () => {
  const h = harness(agent(), async () => { throw new Error(ENV_NOT_IGNORED); });
  const res = await h.post({ name: "RESEND_API_KEY", value: VALUE });
  expect(res.status).toBe(409);
  const text = await res.text();
  expect(text).toContain("not ignored by git");
  expect(text).not.toContain(VALUE);
  expect(h.replies).toEqual([]);
});

test("a bad name, a multi-line value, another machine's agent: refused, nothing saved", async () => {
  const h = harness(agent());
  expect((await h.post({ name: "1BAD", value: VALUE })).status).toBe(400);
  expect((await h.post({ name: "rm -rf", value: VALUE })).status).toBe(400);
  expect((await h.post({ name: "K", value: "a\nb" })).status).toBe(400);
  expect((await h.post({ name: "K", value: "" })).status).toBe(400);
  const remote = harness(agent({ agentId: "hc.build-box/t7" }));
  expect((await remote.post({ name: "K", value: VALUE }, "hc.build-box/t7")).status).toBe(409);
  expect([...h.saved, ...remote.saved, ...h.replies, ...remote.replies]).toEqual([]);
});
