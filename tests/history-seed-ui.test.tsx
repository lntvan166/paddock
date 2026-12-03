// FIRST: React reads `document` at import time.
import "./support/dom";

import { afterEach, expect, test } from "bun:test";
import { AgentTerminal } from "@web/components/AgentTerminal";
import { digestOf } from "@shared/screen";
import { prunePanes, rememberHistory } from "@web/pane-cache";
import { act } from "react";
import { agent, click, render, settle, unmount } from "./support/render";

/*
 * An app agent with no journal: "Show earlier" reads the terminal's own
 * scrollback (the core stitches an idle app's history by scrolling it) when
 * TAPPED, and shows it in place of the reconstructed history. Reported: a
 * pane that already held reconstructed lines showed them instead, with lines
 * repeated, passages missing and one session spliced into another.
 */

const realFetch = globalThis.fetch;
afterEach(async () => { await unmount(); prunePanes(new Set()); globalThis.fetch = realFetch; });

const SCREEN = ["● reply two", "❯ "];
const ALL = ["$ build", "ok", "● reply one", ...SCREEN];

/** `/output`: the screen, or with `scrollback: true` the stitched history. */
function stub(scrollback: string[]) {
  const asked: boolean[] = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    asked.push(body.scrollback === true);
    const lines = body.scrollback === true ? scrollback : SCREEN;
    return new Response(JSON.stringify({ lines, source: "visible", digest: digestOf(lines) }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return asked;
}

const core = () => agent({ agentId: "hc.t11", origin: "core", hasJournal: false, state: "idle" });
const count = (el: HTMLElement, text: string) => (el.textContent ?? "").split(text).length - 1;

test("Show earlier reads the scrollback at the tap, not before", async () => {
  const asked = stub(ALL);
  const el = await render(<AgentTerminal agent={core()} onBack={() => {}} />);
  await settle();
  expect(asked.includes(true)).toBe(false);
  expect(el.textContent).not.toContain("$ build");

  await click(el.querySelector(".term-earlier"));
  await settle();
  expect(asked.includes(true)).toBe(true);
  expect(el.textContent).toContain("$ build");
  expect(el.textContent).toContain("● reply one");
  // The screen is not repeated above itself.
  expect(count(el, "● reply two")).toBe(1);
});

test("a stale reconstruction in the cache is replaced by the scrollback, never spliced into it", async () => {
  stub(ALL);
  // What a previous visit or a previous session left behind.
  rememberHistory("hc.t11", { settled: ["thuật dễ vấp", "thuật dễ vấp", "an older session's line"], gaps: 2 });
  const el = await render(<AgentTerminal agent={core()} onBack={() => {}} />);
  await settle();

  await click(el.querySelector(".term-earlier"));
  await settle();
  expect(el.textContent).toContain("$ build");
  expect(el.textContent).not.toContain("thuật dễ vấp");
  expect(el.textContent).not.toContain("an older session's line");
});

test("when the app cannot be scrolled (the read is the screen alone), the reconstruction is shown", async () => {
  stub(SCREEN);
  rememberHistory("hc.t11", { settled: ["a line paddock saw scroll off"], gaps: 0 });
  const el = await render(<AgentTerminal agent={core()} onBack={() => {}} />);
  await settle();

  await click(el.querySelector(".term-earlier"));
  await settle();
  expect(el.textContent).toContain("a line paddock saw scroll off");
});

test("a long scrollback is revealed a page at a time from the bottom", async () => {
  const long = [...Array.from({ length: 450 }, (_, i) => `line ${i}`), ...SCREEN];
  stub(long);
  const el = await render(<AgentTerminal agent={core()} onBack={() => {}} />);
  await settle();

  await click(el.querySelector(".term-earlier"));
  await settle();
  expect(el.textContent).toContain("line 449");
  expect(el.textContent).toContain("line 250");
  expect(el.textContent).not.toContain("line 249 ");
  expect(el.querySelector(".term-earlier")?.textContent).toContain("250 lines");

  await click(el.querySelector(".term-earlier"));
  await click(el.querySelector(".term-earlier"));
  await settle();
  expect(el.textContent).toContain("line 0");
  // All shown: nothing more to offer.
  expect(el.querySelector(".term-earlier")).toBeNull();
});

test("when the agent stops working, the reconstruction on the page is replaced by its real history", async () => {
  // Reported: while it worked, a prompt fell into a gap and a redrawn answer
  // was kept twice, in the live view. Once idle, the page shows the truth.
  const truth = ["● the earlier answer", "❯ the operator's message", "● the new answer", ...SCREEN];
  stub(truth);
  const working = agent({ agentId: "hc.t11", origin: "core", hasJournal: false, state: "working" });
  const el = await render(<AgentTerminal agent={working} onBack={() => {}} />);
  // What the reconstruction settled while it worked: a repeat, no prompt.
  rememberHistory("hc.t11", { settled: ["● the earlier answer", "● the earlier answer", "● the new ans"], gaps: 1 });
  await render(<AgentTerminal agent={{ ...working, state: "done" }} onBack={() => {}} />, el);
  await act(async () => { await new Promise((r) => setTimeout(r, 1_700)); });
  await settle();
  expect(el.textContent).toContain("❯ the operator's message");
  expect(count(el, "● the earlier answer")).toBe(1);
  expect(el.textContent).not.toContain("● the new ans\n");
});
