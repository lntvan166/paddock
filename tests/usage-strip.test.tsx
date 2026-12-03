// FIRST: React reads `document` at import time.
import "./support/dom";

import { afterEach, expect, test } from "bun:test";
import { UsageStrip, resetLabel } from "@web/components/UsageStrip";
import { render, settle, unmount } from "./support/render";

const realFetch = globalThis.fetch;
afterEach(async () => { await unmount(); globalThis.fetch = realFetch; });

const serve = (usage: unknown) => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, usage, detail: null }), {
    headers: { "content-type": "application/json" },
  })) as unknown as typeof fetch;
};

test("each limit shows its share and when it resets; a flagged one carries its severity", async () => {
  const now = Date.now();
  serve({
    plan: "team", readAt: now,
    limits: [
      { kind: "session", label: "5h", percent: 15.4, resetsAt: now + 3600_000, severity: "normal" },
      { kind: "weekly_all", label: "Week", percent: 91, resetsAt: now + 3 * 86_400_000, severity: "critical" },
      { kind: "weekly_scoped", label: "Fable", percent: 3, resetsAt: null, severity: "normal" },
    ],
  });
  const el = await render(<UsageStrip />);
  await settle();
  const items = [...el.querySelectorAll(".usage-limit")];
  expect(items.map((i) => i.querySelector(".usage-label")?.textContent)).toEqual(["5h", "Week", "Fable"]);
  expect(items.map((i) => i.querySelector(".usage-percent")?.textContent)).toEqual(["15%", "91%", "3%"]);
  expect(items[0]!.textContent).toContain("resets");
  expect(items[2]!.textContent).not.toContain("resets");
  expect(items[1]!.getAttribute("data-severity")).toBe("critical");
});

test("nothing is drawn when the machine cannot read its limits", async () => {
  serve(null);
  const el = await render(<UsageStrip />);
  await settle();
  expect(el.querySelector(".usage-strip")).toBeNull();
});

test("a reset within a day is a time; a later one names the day", () => {
  const now = Date.parse("2026-12-03T03:00:00Z");
  expect(resetLabel(now + 5 * 3600_000, now)).not.toMatch(/[A-Za-z]{2}/);
  expect(resetLabel(now + 3 * 86_400_000, now)).toMatch(/[A-Za-z]{2}/);
});
