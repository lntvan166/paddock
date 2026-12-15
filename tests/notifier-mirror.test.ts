import { expect, test } from "bun:test";
import { Notifier } from "@server/notify/notifier";
import type { Agent } from "@shared/types";

/**
 * A mirror tab (`hc attach <machine>/<t>`) is another machine's agent, and
 * that machine's own paddock announces it. Announcing it here as well would
 * ring the operator twice for one event, on both transports.
 */

const NOW = 1_700_000_000_000;
const agent = (over: Partial<Agent> = {}): Agent => ({
  hostId: "dev-box", agentId: "hc.t9", name: "flaky-test-fix",
  task: "Stabilise the upload suite", state: "working", workspaceId: "hc.sp1",
  workspaceLabel: null, cwd: "/srv/project", harness: "claude", stateSince: NOW, stateSinceExact: true,
  updatedAt: NOW, acknowledgedAt: null, hasJournal: false, origin: "core", turn: null, seen: null, ...over,
});

function harness() {
  const telegram: string[] = [];
  const push: string[] = [];
  const n = new Notifier({
    settings: {
      current: () => ({
        telegram: { token: "1:A", chatId: "555" },
        notify: {
          telegram: true, triggers: ["blocked", "done"],
          settleMs: { blocked: 0, done: 0 }, mutedUntil: null, cooldownMs: 60_000,
        },
        publicUrl: "https://paddock.example.com",
      }),
    } as never,
    send: async (text) => { telegram.push(text); return { ok: true, detail: null }; },
    sendPush: async (p) => { push.push(p.name); },
    now: () => NOW,
  });
  return { n, telegram, push };
}

for (const state of ["blocked", "done", "error"] as const) {
  test(`a mirror agent going ${state} notifies on neither transport`, async () => {
    const h = harness();
    const mirrorOf = { machine: "mac", terminal: "t7" };
    h.n.observe({ upserted: [agent({ mirrorOf })], removedIds: [] });
    h.n.observe({ upserted: [agent({ mirrorOf, state })], removedIds: [] });
    await Bun.sleep(5);
    expect(h.telegram).toEqual([]);
    expect(h.push).toEqual([]);
  });
}

test("the same transition on a local agent still notifies", async () => {
  const h = harness();
  h.n.observe({ upserted: [agent({ mirrorOf: null })], removedIds: [] });
  h.n.observe({ upserted: [agent({ mirrorOf: null, state: "blocked" })], removedIds: [] });
  await Bun.sleep(5);
  expect(h.telegram).toHaveLength(1);
  expect(h.push).toEqual(["flaky-test-fix"]);
});
