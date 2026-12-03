import { expect, test } from "bun:test";
import { createUsageReader, parseUsage } from "@server/usage/claude-usage";
import { createApp } from "@server/routes";
import { AgentStore } from "@server/state/store";
import { Hub } from "@server/ws/hub";

/*
 * The account's usage limits, from Claude Code's own `get_usage` control
 * request. The reply's shape was captured from Claude Code 2.1.335; the
 * numbers are invented.
 */

const reply = (limits: object[], extra: object = {}) => [
  '{"type":"system","subtype":"init"}',
  JSON.stringify({
    type: "control_response",
    response: { subtype: "success", request_id: "paddock-usage", response: { subscription_type: "team", rate_limits: { limits }, ...extra } },
  }),
  "",
].join("\n");

const LIMITS = [
  { kind: "session", group: "session", percent: 15, severity: "normal", resets_at: "2026-12-03T09:00:00.342385+00:00", scope: null },
  { kind: "weekly_all", group: "weekly", percent: 55, severity: "warning", resets_at: "2026-12-06T11:00:00.342413+00:00", scope: null },
  { kind: "weekly_scoped", group: "weekly", percent: 3, severity: "normal", resets_at: "2026-12-06T11:00:00+00:00", scope: { model: { id: null, display_name: "Fable" }, surface: null } },
];

test("the CLI's reply becomes the session, the week and the model's week, with resets", () => {
  const r = parseUsage(reply(LIMITS), 1000);
  expect(r.plan).toBe("team");
  expect(r.readAt).toBe(1000);
  expect(r.limits).toEqual([
    { kind: "session", label: "5h", percent: 15, resetsAt: Date.parse("2026-12-03T09:00:00.342385+00:00"), severity: "normal" },
    { kind: "weekly_all", label: "Week", percent: 55, resetsAt: Date.parse("2026-12-06T11:00:00.342413+00:00"), severity: "warning" },
    { kind: "weekly_scoped", label: "Fable", percent: 3, resetsAt: Date.parse("2026-12-06T11:00:00+00:00"), severity: "normal" },
  ]);
});

test("no reply, or a failed one, is an error that says why", () => {
  expect(() => parseUsage('{"type":"system"}\n', 0)).toThrow("did not answer");
  const failed = JSON.stringify({ type: "control_response", response: { subtype: "error", error: "not logged in" } });
  expect(() => parseUsage(failed, 0)).toThrow("not logged in");
});

test("the reader asks at most once per interval, one ask at a time, and keeps the last good report", async () => {
  let t = 0;
  let calls = 0;
  let fail = false;
  const reader = createUsageReader({
    ttlMs: 60_000,
    now: () => t,
    run: async () => { calls++; if (fail) throw new Error("cli gone"); return reply(LIMITS); },
  });
  const [a, b] = await Promise.all([reader(), reader()]);
  expect(calls).toBe(1);
  expect(a).toBe(b);
  t = 30_000;
  await reader();
  expect(calls).toBe(1);
  // Past the interval a failed ask answers with the last good report.
  t = 61_000;
  fail = true;
  expect((await reader()).limits.length).toBe(3);
  expect(calls).toBe(2);
});

test("with no report ever read, a failure is an error, not an empty report", async () => {
  const reader = createUsageReader({ run: async () => { throw new Error("no claude"); } });
  await expect(reader()).rejects.toThrow("no claude");
});

test("the route answers the report, null without a reader (the demo), and null with the reason on a failure", async () => {
  const base = { store: new AgentStore("dev-box"), hub: new Hub(), health: () => ({}) as never };
  const report = parseUsage(reply(LIMITS), 5);
  const ok = createApp({ ...base, readUsage: async () => report });
  expect(await (await ok.request("/api/usage")).json()).toEqual({ ok: true, usage: report, detail: null });

  const none = await createApp(base).request("/api/usage");
  expect(none.status).toBe(200);
  expect((await none.json()).usage).toBeNull();

  const broken = createApp({ ...base, readUsage: async () => { throw new Error("no claude"); } });
  expect(await (await broken.request("/api/usage")).json()).toEqual({ ok: true, usage: null, detail: "no claude" });
});
