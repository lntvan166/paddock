import { expect, test } from "bun:test";
import { claudeInputVisible, claudeLoginCodeField, readClaudeDraft, sameDraft } from "@shared/draft";

/*
 * Claude Code's input box, read off the ANSI screen. Every fixture line below
 * is a line captured from a live Claude Code through herdr-core during the
 * probe recorded in docs/gotchas.md; only the draft words are invented.
 */

const RULE = "─".repeat(60);
const FOOT = ["  Opus 5.5  --", "  ⏵⏵ auto mode on (shift+tab to cycle)"];
const box = (...lines: string[]) => ["● earlier transcript", "", RULE, ...lines, RULE, ...FOOT];

/** What Claude Code draws after `❯`: a NO-BREAK space, measured. */
const M = "❯\u00a0";
const SUGGESTION = M + '\u001b[0m\u001b[2mTry "write a test for <filepath>"\u001b[0m';

test("an empty box shows a dim suggestion, and reads as empty, not as a draft", () => {
  expect(readClaudeDraft(box(SUGGESTION))).toEqual({ kind: "empty" });
  // The whole point of reading ANSI: the same line as plain text looks typed.
  expect(readClaudeDraft(box(M + 'Try "write a test for <filepath>"'))).toEqual({
    kind: "text", text: 'Try "write a test for <filepath>"',
  });
});

test("a typed draft has no SGR and reads as text, Vietnamese included", () => {
  expect(readClaudeDraft(box(M + "sửa lỗi auth giúp mình"))).toEqual({ kind: "text", text: "sửa lỗi auth giúp mình" });
});

test("a multi-line draft joins its lines; a continuation is indented by two", () => {
  expect(readClaudeDraft(box(M + "dòng một", "  dòng hai"))).toEqual({ kind: "text", text: "dòng một\ndòng hai" });
  // An empty line inside the draft is kept; trailing empty lines are not.
  expect(readClaudeDraft(box(M + "một", "", "  ba", ""))).toEqual({ kind: "text", text: "một\n\nba" });
});

test("a collapsed paste or an image is refused: its content is not on screen", () => {
  expect(readClaudeDraft(box(M + "xem cái này [Pasted text #1 +11 lines]"))).toEqual({ kind: "unknown" });
  expect(readClaudeDraft(box(M + "[Image #1] what is this"))).toEqual({ kind: "unknown" });
});

test("anything outside the measured shape is unknown, never a guess", () => {
  // Colour other than dim (a mode, a highlight): not measured.
  expect(readClaudeDraft(box(M + "\u001b[38;2;177;185;249mhi\u001b[0m"))).toEqual({ kind: "unknown" });
  // Dim beside typed text.
  expect(readClaudeDraft(box(M + "typed \u001b[2mghost\u001b[0m"))).toEqual({ kind: "unknown" });
  // A dialog's `❯ 1. Yes` is not under a rule.
  expect(readClaudeDraft(["Do you want to proceed?", "❯ 1. Yes", "  2. No"])).toEqual({ kind: "unknown" });
  // No closing rule.
  expect(readClaudeDraft(["", RULE, "❯ half"])).toEqual({ kind: "unknown" });
  // A continuation that is not indented.
  expect(readClaudeDraft(box(M + "one", "two"))).toEqual({ kind: "unknown" });
  // A bash-mode box (`!`) is not the input this reads.
  expect(readClaudeDraft(box("! ls"))).toEqual({ kind: "unknown" });
});

test("the bottom-most box is the input; a box higher up is transcript", () => {
  const screen = ["", RULE, "❯ old quoted prompt", RULE, "● reply", ...box(SUGGESTION)];
  expect(readClaudeDraft(screen)).toEqual({ kind: "empty" });
});

test("an ordinary space after the mark is accepted too", () => {
  expect(readClaudeDraft(box("❯ plain space"))).toEqual({ kind: "text", text: "plain space" });
});

test("two reads of one draft agree despite what a screen cannot show", () => {
  expect(sameDraft("abc  ", "abc")).toBe(true);
  expect(sameDraft("a\nb\n\n", "a\nb")).toBe(true);
  expect(sameDraft("a b", "ab")).toBe(false);
});

// A `/btw` answer, as captured: it REPLACES the input box (its top edge is
// `▔`, not a rule), and its footer lists single-letter keys.
const BTW = [
  "● earlier transcript", "", RULE, M + "earlier quoted prompt", RULE, "● reply",
  "▔".repeat(60),
  "  /btw trả lời đúng một chữ: ok",
  "    ok",
  "  ⇧←/→ to browse · c to copy · f to fork · x to clear history · Esc to close",
];

test("the input box is visible on an ordinary screen, and not while a /btw answer covers it", () => {
  expect(claudeInputVisible(box(SUGGESTION))).toBe(true);
  expect(claudeInputVisible(box(M + "a draft"))).toBe(true);
  expect(claudeInputVisible(BTW)).toBe(false);
  expect(readClaudeDraft(BTW)).toEqual({ kind: "unknown" });
});

// `/login`'s code field, as captured from a throwaway Claude Code (the URL's
// token is invented). It replaces the input box, yet it takes a pasted code.
const LOGIN = [
  "       █████████      *",
  "",
  " Browser didn't open? Use the URL below to sign in (c to copy)",
  "",
  "https://claude.ai/oauth/authorize?z-invented-token",
  "",
  " Paste code here if prompted",
  " ╭" + "─".repeat(60) + "╮",
  " │" + " ".repeat(60) + "│",
  " ╰" + "─".repeat(60) + "╯",
  "",
  " Esc to go back",
];

test("the login code field is recognised; the /btw overlay and the ordinary box are not it", () => {
  expect(claudeInputVisible(LOGIN)).toBe(false);
  expect(claudeLoginCodeField(LOGIN)).toBe(true);
  // The hint varies ("Esc to cancel" was seen on another machine).
  expect(claudeLoginCodeField([...LOGIN.slice(0, -1), " Esc to cancel"])).toBe(true);
  expect(claudeLoginCodeField(BTW)).toBe(false);
  expect(claudeLoginCodeField(box(SUGGESTION))).toBe(false);
  // Something drawn under the field (a menu, an error) is not the field.
  expect(claudeLoginCodeField([...LOGIN, " ❯ 1. Retry"])).toBe(false);
  // The prompt without its box is not the field either.
  expect(claudeLoginCodeField(LOGIN.filter((l) => !/[╭│╰]/.test(l)))).toBe(false);
});

// A named session draws its name into the box's top rule (captured after
// `/rename`; a resumed session shows "Continue last work"), and its empty box
// may show `❯` with no suggestion at all.
test("a box under a rule carrying the session's name is still the box", () => {
  const named = ["● reply", "", RULE + " Continue last work ─", "❯ ", RULE, ...FOOT];
  expect(claudeInputVisible(named)).toBe(true);
  expect(readClaudeDraft(named)).toEqual({ kind: "empty" });
  expect(readClaudeDraft(["● reply", RULE + " probe-label ─", M + "tiếp đi", RULE, ...FOOT]))
    .toEqual({ kind: "text", text: "tiếp đi" });
  // A rule with text in it is still a rule only when it ends in `─`.
  expect(claudeInputVisible(["● reply", RULE + " not a rule", "❯ ", RULE, ...FOOT])).toBe(false);
});
