import { expect, test } from "bun:test";
import { scrollbackAbove } from "@web/history";
import { coreJournalSession, REVIVE_SESSION, toCoreAgent } from "@server/herdr-core/adapter";
import type { CoreTerminal } from "@shared/herdr-core-api";

/*
 * An app agent's history: its terminal's real scrollback, and its Claude Code
 * journal when the Revive mod has labelled the session. Invented content.
 */

test("what is above the screen is found by matching the screen, not by counting rows", () => {
  const all = ["$ build", "ok", "● reply one", "● reply two", "────", "❯ ", "────", ""];
  const screen = ["● reply two", "────", "❯ ", "────"];
  expect(scrollbackAbove(all, screen)).toEqual(["$ build", "ok", "● reply one"]);
});

test("a screen that cannot be found gives nothing rather than a seam", () => {
  expect(scrollbackAbove(["a", "b"], ["not there"])).toBeNull();
});

test("an empty screen leaves the whole history, without its trailing blank lines", () => {
  expect(scrollbackAbove(["a", "b", "", ""], [])).toEqual(["a", "b"]);
});

const ID = "1fe182a2-9371-4584-88a8-90a3a71be174";
const term = (over: Partial<CoreTerminal> = {}): CoreTerminal => ({
  address: "t7", argv: ["claude"], cols: 80, rows: 24, created_ms: 1, cwd: "/srv/project",
  labels: { [REVIVE_SESSION]: ID }, screen: "exact", state: "live",
  status: { state: "idle", app: "claude-code" }, ...over,
});

test("a Claude Code terminal labelled with its session reads that session's journal", () => {
  expect(coreJournalSession("t7", { [REVIVE_SESSION]: ID }, "claude")).toEqual({ agent: "claude", kind: "id", source: "revive", value: ID });
  expect(toCoreAgent(term(), "dev-box")?.hasJournal).toBe(true);
});

test("no journal without the label, for another harness, on another machine, or for a value that is not an id", () => {
  expect(toCoreAgent(term({ labels: {} }), "dev-box")?.hasJournal).toBe(false);
  expect(coreJournalSession("t7", { [REVIVE_SESSION]: ID }, "codex")).toBeNull();
  expect(coreJournalSession("build-box/t7", { [REVIVE_SESSION]: ID }, "claude")).toBeNull();
  expect(coreJournalSession("t7", { [REVIVE_SESSION]: "../../etc/passwd" }, "claude")).toBeNull();
});

test("plain stitched history meets a coloured screen: matched without colour", () => {
  // The core stitches a full-screen app's history as plain text; the screen
  // comes from the coloured mirror.
  const all = ["earlier one", "earlier two", "● reply", "❯ Try"];
  const screen = ["\x1b[1m● reply\x1b[0m", "❯ \x1b[2mTry\x1b[0m"];
  expect(scrollbackAbove(all, screen)).toEqual(["earlier one", "earlier two"]);
});

test("a screen of blank lines is not matched anywhere", () => {
  expect(scrollbackAbove(["a", "", "", "b"], ["", "", "x"])).toBeNull();
});

test("blank rows at the top of the screen are skipped when matching, and not kept twice", () => {
  // Measured shape (invented words): the screen opened on TWO blank rows where
  // the stitched history had one, and a head that included them matched
  // nowhere, so a long history read as none.
  const all = ["● earlier", "❯ what next", "", "⏺ A few options:", "  1. flaky-test-fix", "  2. docs-cleanup", "❯ "];
  const screen = ["", "", "⏺ A few options:", "  1. flaky-test-fix", "  2. docs-cleanup", "❯ "];
  expect(scrollbackAbove(all, screen)).toEqual(["● earlier", "❯ what next"]);
});

test("plain history gets Claude Code's colours back, on its own marks only", async () => {
  const { recolourTranscript } = await import("@web/history");
  const lines = [
    "● an answer", "", "❯ fix the flaky test", "  and run it twice", "",
    "● Web Search(\"flaky test retries\")", "  ⎿  Did 1 search in 5s",
    "● Bash(npm test)", "  ⎿  Error: exit 1",
    "  Ran 1 shell command", "✻ Brewed for 17s · done 11:18 AM", "  ❯ not a prompt", "plain words",
  ];
  const out = recolourTranscript(lines);
  const bare = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
  // Same words, nothing moved.
  expect(out.map(bare)).toEqual(lines.map((l) => l.trimEnd()));
  // Prompt and its continuation, on the captured ground.
  expect(out[2]).toContain("48;2;55;55;55m");
  expect(out[3]).toContain("48;2;55;55;55m");
  // A tool call: green dot, bold name; a failed one keeps a grey dot.
  expect(out[5]).toStartWith("\x1b[38;2;78;186;101m● \x1b[0m\x1b[1mWeb Search\x1b[0m(");
  expect(out[7]).toStartWith("\x1b[38;2;153;153;153m● ");
  // An answer's dot is white; results, summaries and timing are grey.
  expect(out[0]).toStartWith("\x1b[38;2;255;255;255m●");
  for (const i of [6, 8, 9, 10]) expect(out[i]).toContain("38;2;153;153;153m");
  // Blanks, an indented `❯` and plain words are untouched.
  for (const i of [1, 4, 11, 12]) expect(out[i]).toBe(lines[i]!);
  // A line that already has colour is left as it is.
  const coloured = "\x1b[2m❯ already styled\x1b[0m";
  expect(recolourTranscript([coloured])).toEqual([coloured]);
});
