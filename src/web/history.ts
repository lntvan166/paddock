/**
 * Accumulating a scrollback transcript from viewport snapshots.
 *
 * paddock cannot stream output: herdr exposes snapshots of a fixed-size
 * viewport and no byte stream (there is no output-changed event either — all
 * 27 subscribable kinds were checked). So history has to be RECONSTRUCTED by
 * noticing what scrolled off the top between one snapshot and the next.
 *
 * The naive version — append whatever is new — is badly wrong, because the
 * bottom of a coding agent's screen is rewritten constantly by spinners and
 * elapsed-time counters. Measured across 23 consecutive snapshots of a live
 * agent, 22 changed ONLY their tail and none was a clean whole-screen scroll.
 * Appending on any difference would paste the same timer line into history
 * dozens of times.
 *
 * What that measurement does show is that the TOP is stable, which is exactly
 * what makes the scroll offset findable: match a window of lines from the top
 * of the new snapshot against the previous one, and the offset where they line
 * up is how far the view scrolled. Only lines above that offset have provably
 * left the screen, and only those are committed.
 *
 * Pure, and deliberately free of React, the DOM and ANSI. This is the piece
 * most likely to need tuning against a new agent TUI, and that tuning should
 * be a change to one file with tests rather than a change to a component.
 */

/**
 * Lines of reconstructed scrollback kept per agent, oldest trimmed first.
 *
 * Sized for the case it exists to serve: re-reading an agent's analysis while
 * deciding how to answer it. That decision happens while the agent is BLOCKED,
 * and herdr refuses every scrollback source in that state (`agent_not_idle`,
 * measured) — so whatever is not already held here cannot be fetched at the
 * moment it is wanted. The cap is the entire budget for that.
 *
 * At ~75 characters per line with colour, 4000 lines is roughly 300 KB per
 * agent, and `pane-cache.ts` evicts an agent's copy as soon as it disappears,
 * so the total tracks the agents that actually exist rather than every one
 * ever opened.
 */
export const HISTORY_CAP = 4_000;

/**
 * Lines that must line up before a scroll is believed.
 *
 * Too small and a screen padded with blanks matches at any offset, inventing
 * scrolls and duplicating real content. Too large and it exceeds the stable
 * region, so a genuine scroll is never recognised and history stays empty.
 * Twelve sits inside the ~60% of the viewport measured as stable while still
 * being far too specific to match by accident.
 */
const MATCH_WINDOW = 12;

export interface History {
  /** Lines that have scrolled off screen, oldest first. */
  settled: string[];
  /** Times reconciliation failed and history is therefore not continuous. */
  gaps: number;
  /** The snapshot this history was last reconciled against. */
  last?: string[];
}

function sameLines(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * How far `next` scrolled relative to `prev`, or null if it cannot be told.
 *
 * Returns the SMALLEST offset that fits. A viewport full of blank lines
 * matches itself at many offsets, and taking the largest would report a scroll
 * that never happened, committing lines that are still on screen.
 */
function scrollOffset(prev: string[], next: string[]): number | null {
  // Capped at half the screen, because after scrolling by k the overlap is
  // only `len - k` lines: a window wider than the overlap can never match, and
  // sizing it to the full screen would mean no scroll was ever recognised.
  // The corollary is deliberate — if the view scrolls by MORE than half a
  // screen between polls, there is not enough overlap to place it, and that
  // is reported as a gap rather than guessed at.
  const window = Math.min(MATCH_WINDOW, Math.floor(prev.length / 2), next.length);
  if (window === 0) return null;
  const head = next.slice(0, window);
  for (let k = 0; k + window <= prev.length; k++) {
    let hit = true;
    for (let i = 0; i < window; i++) {
      if (prev[k + i] !== head[i]) { hit = false; break; }
    }
    if (hit) return k;
  }
  return null;
}

/**
 * How far `next` moved DOWN relative to `prev` (its top `m` lines are new
 * above what `prev` began with), or null. The smallest such move, like
 * `scrollOffset`, and over the same window.
 */
function scrollBack(prev: string[], next: string[]): number | null {
  const window = Math.min(MATCH_WINDOW, Math.floor(prev.length / 2), next.length);
  if (window === 0) return null;
  const head = prev.slice(0, window);
  // Not a blank head: a run of blank lines matches anywhere.
  if (head.every((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim() === "")) return null;
  for (let m = 1; m + window <= next.length; m++) {
    let hit = true;
    for (let i = 0; i < window; i++) {
      if (next[m + i] !== head[i]) { hit = false; break; }
    }
    if (hit) return m;
  }
  return null;
}

/**
 * Fold a new snapshot into the history.
 *
 * The first snapshot settles nothing: every line of it is still on screen, and
 * history is only what has LEFT the screen. Committing it here would duplicate
 * the whole first screen the moment anything scrolled.
 */
export function mergeSnapshot(history: History, snapshot: string[]): History {
  const prev = history.last;
  if (!prev) return { ...history, last: snapshot };

  // Identical snapshots are skipped outright rather than left to the offset
  // search. `apply` is reached from four places — the opening load, the poll,
  // a key press and a reply — so the same screen genuinely arrives more than
  // once, and re-running the search on it is both wasted work and one more
  // chance to commit something twice.
  if (sameLines(prev, snapshot)) return history;

  const k = scrollOffset(prev, snapshot);
  if (k === null) {
    // Moved DOWN: lines that had left the top are back. Claude Code does this
    // when a panel under its input (the subagent list) closes. Measured: the
    // reconstruction otherwise committed those lines a second time when they
    // left again, which is the repeated passage reported from a phone. They
    // are on screen, so they leave the history until they scroll off again.
    const m = scrollBack(prev, snapshot);
    if (m !== null && m <= history.settled.length
      && sameLines(history.settled.slice(history.settled.length - m), snapshot.slice(0, m))) {
      return { settled: history.settled.slice(0, history.settled.length - m), gaps: history.gaps, last: snapshot };
    }
    // A full repaint, or several scrolls missed between polls. Appending the
    // old screen would duplicate; appending the new one would lie about
    // ordering. Record the discontinuity and carry on.
    return { settled: history.settled, gaps: history.gaps + 1, last: snapshot };
  }
  if (k === 0) return { ...history, last: snapshot };

  const settled = [...history.settled, ...prev.slice(0, k)];
  return {
    settled: settled.length > HISTORY_CAP ? settled.slice(settled.length - HISTORY_CAP) : settled,
    gaps: history.gaps,
    last: snapshot,
  };
}

/**
 * The part of a terminal's whole scrollback (`all`: history, then the screen)
 * that is ABOVE the screen now shown (`screen`), found by matching rather than
 * by counting rows: the two reads trim trailing blank lines on their own
 * terms, and a boundary off by one would show a line twice or drop one.
 * Null when the screen cannot be found in it (it moved between the reads),
 * so the caller keeps what it had rather than seed a seam.
 */
export function scrollbackAbove(all: string[], screen: string[]): string[] | null {
  const body = screen.slice(0, screen.length - trailingBlank(screen));
  if (body.length === 0) return all.slice(0, all.length - trailingBlank(all));
  // Compared without colour: an app's history can arrive as plain text (the
  // core stitches it by scrolling the app) while the screen is coloured.
  const bare = (l: string) => l.replace(SGR, "").trimEnd();
  // Matched from the screen's first line with text. Blank rows at the top of
  // a screen do not survive the stitch one for one: measured on a live
  // Claude Code, the screen opened on two blank rows where its stitched
  // history had one, so a head that included them matched nowhere and a
  // 1039-line history read as none.
  let lead = 0;
  while (lead < body.length && bare(body[lead]!) === "") lead++;
  const head = body.slice(lead, lead + 3).map(bare);
  // From the end: the screen is the last thing in the scrollback.
  for (let at = all.length - head.length; at >= 0; at--) {
    if (!head.every((line, i) => bare(all[at + i] ?? "") === line)) continue;
    // The blank rows above that line are on the screen: do not keep them twice.
    let end = at;
    for (let n = 0; n < lead && end > 0 && bare(all[end - 1]!) === ""; n++) end--;
    return all.slice(0, end);
  }
  return null;
}

const SGR = /\x1b\[[0-9;]*m/g;

function trailingBlank(lines: string[]): number {
  let n = 0;
  for (let i = lines.length - 1; i >= 0 && lines[i]!.replace(/\x1b\[[0-9;]*m/g, "").trim() === ""; i--) n++;
  return n;
}

/**
 * A PLAIN Claude Code scrollback given back the colours Claude Code gives it
 * on screen. The core stitches an app's history as plain text, so prompts,
 * tool calls and answers all read alike; asked for from a phone ("this is
 * where I answered, can it have colour"; "web search had colour too"). Every
 * SGR here was captured from a live Claude Code (2.1.335) screen:
 *
 *  - the operator's prompt, `❯ ` and the lines under it indented by two up to
 *    a blank line: `❯ ` grey, the words white, on a dark grey ground to the
 *    width of the block;
 *  - a tool call, `● Name(args)` (`⏺` on another build): the dot green, the
 *    name bold. Green says the call succeeded, which plain text cannot show,
 *    so a call whose result starts "Error" or "Interrupted" keeps a grey dot;
 *  - an answer's `●`: white;
 *  - `⎿` results, "Ran 1 shell command"-style summaries and the
 *    "✻ Brewed for 17s" line: grey.
 *
 * Only the line's own marks are coloured, never a guess at its words. A line
 * that already carries colour is left alone: only plain history needs this.
 */
export function recolourTranscript(lines: string[]): string[] {
  const out = [...lines];
  const width = Math.max(0, ...lines.map((l) => [...l].length));
  for (let i = 0; i < out.length; i++) {
    const line = out[i]!;
    if (SGR_ANY.test(line)) continue;
    if (PROMPT.test(line)) {
      let end = i + 1;
      while (end < out.length && /^ {2}\S/.test(out[end]!) && !SGR_ANY.test(out[end]!)) end++;
      for (let j = i; j < end; j++) {
        const l = out[j]!;
        const pad = " ".repeat(Math.max(0, width - [...l].length));
        out[j] = `${PROMPT_MARK}${l.slice(0, 2)}${RESET}${PROMPT_TEXT}${l.slice(2)}${pad}${RESET}`;
      }
      i = end - 1;
      continue;
    }
    const call = TOOL_CALL.exec(line);
    if (call) {
      const result = out.slice(i + 1, i + 3).find((l) => RESULT.test(l)) ?? "";
      const failed = /^\s*⎿[\s\u00a0]+(Error|Interrupted)/.test(result);
      out[i] = `${failed ? GREY : GREEN}${call[1]} ${RESET}${BOLD}${call[2]}${RESET}${line.slice(call[0].length)}`;
      continue;
    }
    if (BULLET.test(line)) { out[i] = `${WHITE}${line.slice(0, 1)} ${RESET}${line.slice(2)}`; continue; }
    const result = RESULT_MARK.exec(line);
    if (result) { out[i] = `${GREY}${result[0]}${RESET}${line.slice(result[0].length)}`; continue; }
    if (GREY_LINE.test(line)) out[i] = `${GREY}${line}${RESET}`;
  }
  return out;
}

const PROMPT = /^❯[ \u00a0]\S/;
/** `● Web Search(` — a capitalised tool name, then its arguments. */
const TOOL_CALL = /^([●⏺]) ([A-Z][A-Za-z0-9_ -]*?)(?=\()/;
const BULLET = /^[●⏺] \S/;
const RESULT = /^\s*⎿/;
const RESULT_MARK = /^\s*⎿[\s\u00a0]/;
/** "✻ Brewed for 17s · done 11:18 AM", "  Ran 1 shell command", "  Read 3 files". */
const GREY_LINE = /^(?:[✻✽✶✳✢*] \S+ for \d|\s{2}(?:Ran|Read|Searched|Listed|Wrote|Edited|Updated|Fetched|Did) \d+ )/;
const SGR_ANY = /\x1b\[/;
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const GREY = "\x1b[38;2;153;153;153m";
const WHITE = "\x1b[38;2;255;255;255m";
const GREEN = "\x1b[38;2;78;186;101m";
const PROMPT_MARK = "\x1b[38;2;153;153;153;48;2;55;55;55m";
const PROMPT_TEXT = "\x1b[38;2;255;255;255;48;2;55;55;55m";
