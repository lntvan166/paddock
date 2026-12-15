/**
 * `HerdrActions` for herdr-core terminals. Every target or id argument is a
 * paddock core id (`hc.…`); `rawCoreId` strips it and refuses anything else,
 * so a terminal-herdr id can never reach the core.
 *
 * THE ANSWER PATH is measured, not inferred (docs/probes/2026-11-09-herdr-core.md,
 * steps 3 and 4):
 *  - a blocked prompt is answered with `terminal.keys` and ONE digit per call,
 *    the digit being the parsed option's own key;
 *  - `terminal.send {force:true}` APPROVED a command when asked to answer "No"
 *    (the pasted digit is not a key press, and send's Enter commits the cursor
 *    row). No request in this file sends `force`, and none may.
 *  - an option digit or dialog key is pressed only while the LIVE status is
 *    a blocked `permission` or `question` prompt (`promptAllowed` gates the
 *    buttons the same way); `auth` and a missing kind get nothing;
 *  - a question dialog (probe step 7) takes the same keys it does under
 *    terminal herdr: arrows, digits, backspace; text with no key (`à`, `?`)
 *    is typed through `CoreClient.typeText`, which never presses Enter;
 *  - `sendReply` reads the live status first and refuses while blocked:
 *    `terminal.send` presses Enter, and that Enter would answer the dialog.
 */
import type { CoreListResult, CoreReadResult, CoreTerminal } from "@shared/herdr-core-api";
import { coreId, rawCoreId as baseRawCoreId } from "@shared/origin";
import type { MachineScope, NavKey } from "@shared/types";
import { BackendUnavailable, Unsupported } from "@server/action-errors";
import {
  HISTORY_LINES,
  resolveWaitTimeoutMs,
  type CreateOpts,
  type HerdrActions,
} from "@server/herdr/actions";
import { OPEN_HERDR_TO_RENAME, type AppSocket } from "./app-socket";
import type { CoreClient } from "./socket";
import { LiveScreens } from "./live-screen";
import { inScope, isRemoteTerminal, mirrorOf, relayMachines, toHarness } from "./adapter";
import { claudeBoxText, claudeInputVisible, claudeLoginCodeField, claudeLoginCodeText, countImageChips, readClaudeDraft, sameDraft } from "@shared/draft";
import { inlinePaths, replyParts } from "@shared/image-tokens";

/** The slice of `CoreClient` these actions use, so a test can fake it. */
/** `observe` is optional: without it, screens are read as plain text. */
/** `typeText` too: without it, a dialog takes only the characters that have a key. */
export type CoreRequester = Pick<CoreClient, "request"> & Partial<Pick<CoreClient, "observe" | "typeText" | "requestAlone">>;

/**
 * paddock's key names to herdr-core's (`hc keys --help`: "enter, esc, tab, up,
 * ctrl+c, alt+x, f5, a, ..."). A `Record` over `NavKey`, so a key added to the
 * closed set does not compile until it has a core name here.
 *
 * Unlike terminal herdr, every ctrl key goes as a key: `terminal.keys` encodes
 * named keys "for the program's current keyboard modes", so there is no
 * allowlist that forces control bytes down a text path.
 *
 * `space` and `backspace` are named by analogy with the documented examples;
 * they have not been measured against a live core.
 */
export const NAV_TO_CORE: Record<NavKey, string> = {
  up: "up", down: "down", left: "left", right: "right",
  enter: "enter", esc: "esc", tab: "tab", space: "space", backspace: "backspace",
  "ctrl-a": "ctrl+a", "ctrl-b": "ctrl+b", "ctrl-c": "ctrl+c", "ctrl-d": "ctrl+d",
  "ctrl-e": "ctrl+e", "ctrl-f": "ctrl+f", "ctrl-g": "ctrl+g", "ctrl-h": "ctrl+h",
  "ctrl-i": "ctrl+i", "ctrl-j": "ctrl+j", "ctrl-k": "ctrl+k", "ctrl-l": "ctrl+l",
  "ctrl-m": "ctrl+m", "ctrl-n": "ctrl+n", "ctrl-o": "ctrl+o", "ctrl-p": "ctrl+p",
  "ctrl-q": "ctrl+q", "ctrl-r": "ctrl+r", "ctrl-s": "ctrl+s", "ctrl-t": "ctrl+t",
  "ctrl-u": "ctrl+u", "ctrl-v": "ctrl+v", "ctrl-w": "ctrl+w", "ctrl-x": "ctrl+x",
  "ctrl-y": "ctrl+y", "ctrl-z": "ctrl+z",
};

/**
 * One digit, 1-9, and nothing else. The route's `OPTION_KEY_RE` admits two
 * digits; this cannot. A dialog commits on the digit as it lands (probe step
 * 3), so "10" sent as keys would answer option 1. Checked here because this
 * is the function that presses the key.
 */
const ONE_DIGIT = /^[1-9]$/;

/** Shown when a typed reply would land in a blocked dialog. */
/** The draft refusals, named so the route and the UI can say what happened. */
/** A send refused because something covers Claude Code's input. */
export const INPUT_COVERED =
  "Claude Code is showing something over its input (a /btw answer or a menu), which would take the text as its own keys; nothing was sent. Close it with Esc first.";

/** An image sent while Claude Code's login code field is up. */
export const LOGIN_TEXT_ONLY = "Claude Code is asking for its login code, which takes text only; nothing was sent";

/** A blocked agent, with no dialog drawn, is typed into as text only. */
export const BLOCKED_TEXT_ONLY = "the agent is blocked, so only text can be typed into it; nothing was sent";
/** A blocked agent's box already holds something; typing would add to it. */
export const BLOCKED_BOX_NOT_EMPTY = "the agent is blocked and its input box is not empty; nothing was sent";
/** Typed into a blocked agent, but the text never showed in its box. */
export const TYPED_NOT_SEEN = "the text did not show in the agent's input, so Enter was not pressed";

export const DRAFT_NOT_CLAUDE = "only Claude Code's input box can be read; the reply was not sent";
export const DRAFT_BUSY = "the agent is not idle, so its input box was left alone; the reply was not sent";
export const DRAFT_CHANGED = "the unsent text at the desk changed since it was pulled in; the reply was not sent";
export const DRAFT_NOT_CLEARED = "the unsent text at the desk could not be cleared; the reply was not sent";

/**
 * After pasting an image's path, how long to wait for Claude Code to turn it
 * into an `[Image #N]` chip, and how often to look. Waited on, not slept: it
 * read the file and inserted the chip in ~100 ms for an image it had seen
 * and well past 400 ms for a new one, when a fixed sleep let Enter go first
 * and the chip landed in the box after the prompt had gone without it.
 */
const IMAGE_ATTACH_MS = 5_000;
const IMAGE_POLL_MS = 100;

/** A reply with images stopped short of Enter because one did not attach. */
export const IMAGE_NOT_ATTACHED =
  "an image did not attach in time, so the reply was not submitted; what was typed is still in the agent's input";
/** Between two text parts: enough for a paste to land in order. */
const PART_PASTE_MS = 80;
/** Typing into a blocked agent: how long to look for the text, and how often. */
const TYPED_SEEN_MS = 3_000;
const TYPED_POLL_MS = 100;

/** How long `terminal.interrupt` watches for the agent to stop, in seconds. */
const INTERRUPT_WATCH_S = 5;

/** herdr-core's own cap on one `terminal.put` (schema: "at most 8 MB raw"). */
export const MAX_PUT_BYTES = 8 * 1024 * 1024;
/** A put to another machine crosses its SSH line; a screenshot takes seconds. */
const PUT_TIMEOUT_MS = 60_000;

/** How far back a scrollback read asks the core to go. */
const STITCH_LINES = 2_000;

/** A held call's own limit: past the core's ~3 s key gate and a slow start,
 *  well under the edge's ~100 s cut. */
const HELD_CALL_TIMEOUT_MS = 30_000;

/** See `send`: past herdr-core's default draft wait, under the edge's idle cut. */
export const SEND_TIMEOUT_MS = 75_000;

/** How long, and how often, to look for the cleared input after the keys. */
const DRAFT_CLEAR_POLLS = 10;
const DRAFT_CLEAR_POLL_MS = 150;

export const ANSWER_THE_OPTIONS = "this agent is waiting on a dialog: answer the dialog's options";

/** A dialog key or option digit sent to anything but a live permission prompt or question. */
export const NOT_AN_ANSWERABLE_PROMPT = "this app agent is not showing a permission prompt or a question; nothing was sent";

/** What a dialog key list holding something that is not one key is refused with. */
export const NOT_ONE_KEY = "is not one key";

/**
 * Answers need a live, blocked PERMISSION prompt or QUESTION dialog, the two
 * the probes measured. `status.kind` may remove buttons, never add them: an
 * auth prompt or a missing kind means no buttons.
 */
function isAnswerablePrompt(t: CoreTerminal): boolean {
  return t.state === "live" && t.status?.state === "blocked"
    && (t.status.kind === "permission" || t.status.kind === "question");
}

/** A run of dialog input: key names for `terminal.keys`, or text to type. */
type InputRun = { keys: string[] } | { text: string };

/**
 * The route's dialog key list (`sendChars`: one key name or one character
 * each, as terminal herdr takes it) as runs for the core, checked in full
 * before anything is sent. A key name goes as the core's key; a character
 * with a MEASURED key (probe step 6) goes as that key, so digits stay key
 * presses; any other printable character is typed as text. A word, a key
 * name the closed set does not have, or a control character (one would be a
 * key press nobody chose: `\r` commits the dialog) refuses the whole list.
 */
export function dialogRuns(chars: string[]): InputRun[] {
  const runs: InputRun[] = [];
  const push = (r: InputRun) => {
    const last = runs.at(-1);
    if (last && "keys" in r && "keys" in last) last.keys.push(...r.keys);
    else if (last && "text" in r && "text" in last) last.text += r.text;
    else runs.push(r);
  };
  for (const c of chars) {
    if (Object.hasOwn(NAV_TO_CORE, c)) { push({ keys: [NAV_TO_CORE[c as NavKey]] }); continue; }
    const points = [...c];
    const cp = c.codePointAt(0) ?? 0;
    if (points.length !== 1 || cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      throw new Unsupported(`${JSON.stringify(c)} ${NOT_ONE_KEY}; nothing was sent`);
    }
    if (c === " ") push({ keys: ["space"] });
    else if (TYPED_AS_ITSELF.has(c)) push({ keys: [c] });
    else if (c >= "A" && c <= "Z") push({ keys: [`shift+${c.toLowerCase()}`] });
    else push({ text: c });
  }
  return runs;
}

/** Text with no key, and no typing connection to type it with. */
export const CANNOT_TYPE_TEXT = "can't be typed into an app agent from this connection; nothing was sent";

/**
 * Characters whose key name was measured to type exactly that character into
 * a shell (docs/probes/2026-11-09-herdr-core.md, step 6). A bare uppercase
 * key name types the LOWERCASE letter, so `A` goes as `shift+a`; `+`, `|`,
 * `_`, `:`, `~` and the other symbols are refused by the core as unknown keys
 * and `shift+` does not reach them. Nothing outside this table is sent.
 */
const TYPED_AS_ITSELF = new Set([..."abcdefghijklmnopqrstuvwxyz0123456789',-./;=[\\]`"]);

/** What the operator is told when a character has no measured key. */
export const CANNOT_TYPE_CHARS = "can't be typed into an app terminal from paddock yet";

/** `text` as measured key names, or an `Unsupported` naming what has none. */
export function shellKeys(text: string): string[] {
  const keys: string[] = [];
  const missing = new Set<string>();
  for (const ch of text) {
    if (ch === " ") keys.push("space");
    else if (TYPED_AS_ITSELF.has(ch)) keys.push(ch);
    else if (ch >= "A" && ch <= "Z") keys.push(`shift+${ch.toLowerCase()}`);
    else missing.add(ch);
  }
  if (missing.size > 0) {
    const list = [...missing].map((c) => JSON.stringify(c)).join(" ");
    throw new Unsupported(`${list} ${CANNOT_TYPE_CHARS}; nothing was typed`);
  }
  return keys;
}

/** Neither herdr-core nor the app has a call that renames a running terminal. */
export const CANNOT_RENAME_AGENT = "herdr can't rename a running app terminal";

/** How often `waitUntilUnblocked` re-reads the status. */
const WAIT_POLL_MS = 150;

const SPACE = "herdr.space";
const TAB = "herdr.tab";
const SEEN = "herdr.seen";

/** `"sp"` or `"tb"` plus 32 hex digits: the app's own id shape. */
function freshId(prefix: "sp" | "tb"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return prefix + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Same rule as the terminal-herdr reads: CRLF endings, and "" is no lines. */
function toLines(text: string): string[] {
  return text === "" ? [] : text.split("\n").map((l) => l.replace(/\r$/, ""));
}

export interface CoreActionsOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Injectable for tests; one per actions object otherwise. */
  screens?: LiveScreens;
  /** Which machines' terminals may be reached (see `MachineScope`). Read per
   *  call, so a change applies at once. Defaults to `all`. */
  scope?: () => MachineScope;
  /** Machines reached through `paddock pipe`, never listed; the supervisor's last known set. */
  hidden?: () => ReadonlySet<string>;
}

/** The refusal for a terminal on another machine while `local` is in force. */
export const NOT_ON_THIS_MACHINE =
  "that terminal is on another machine, and paddock is set to show this machine's agents only";

/**
 * `client` is asked for on every call, so the actions always use the
 * supervisor's CURRENT connection. It throws `BackendUnavailable` when the
 * core is not connected; that refusal reaches the route as a 503.
 */
export function createCoreActions(
  client: () => CoreRequester,
  app: AppSocket,
  opts: CoreActionsOptions = {},
): HerdrActions {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const scope = opts.scope ?? ((): MachineScope => "all");
  const hidden = opts.hidden ?? ((): ReadonlySet<string> => new Set());

  /**
   * Every terminal id in this file goes through here, so a terminal on
   * another machine is unreachable under `local` even by an id typed
   * straight into a route — the store already hides it as an agent, and this
   * covers the panes the Spaces screen would otherwise reach.
   */
  function rawCoreId(id: string): string {
    const raw = baseRawCoreId(id);
    if (!inScope(scope(), raw, null, hidden())) throw new Unsupported(NOT_ON_THIS_MACHINE);
    return raw;
  }

  /**
   * Where `terminal.put` may write for `id`: whatever `rawCoreId` allows, and
   * ONE exception — a remote terminal that a live tab on THIS machine is
   * attached to (`paddock attach mac/t7`, see `mirrorOf`). That agent is shown
   * to the operator as the local tab, so scope and relay-hiding, which keep
   * the remote terminal out of the list, must not keep its files from it.
   *
   * Narrow by construction: only `terminal.put` asks, only for the exact
   * address a local tab's argv names, and only while that tab is live. Keys,
   * reads and every other call still go through `rawCoreId` and stay refused.
   */
  async function putAddress(id: string): Promise<string> {
    const raw = baseRawCoreId(id);
    if (inScope(scope(), raw, null, hidden())) return raw;
    const res = await call<CoreListResult>("terminal.list", {});
    const mirrored = res.terminals.some((t) => {
      if (t.state !== "live" || isRemoteTerminal(t.address)) return false;
      const m = mirrorOf(t.argv);
      return m !== null && `${m.machine}/${m.terminal}` === raw;
    });
    if (!mirrored) throw new Unsupported(NOT_ON_THIS_MACHINE);
    return raw;
  }

  async function call<T>(method: string, params: object): Promise<T> {
    return client().request<T>(method, params);
  }

  /**
   * A call the core may HOLD, on a connection of its own. Measured: a plain
   * connection serves one call at a time, and `terminal.keys` waits ~3 s
   * after a person's last key (2.7 s, against 34 ms with nobody typing);
   * `terminal.run` waits for a program to start, `terminal.kill` for it to
   * end. On the shared connection each held every read, label and list
   * behind it.
   */
  async function callAlone<T>(method: string, params: object, timeoutMs = HELD_CALL_TIMEOUT_MS): Promise<T> {
    const c = client();
    return c.requestAlone ? c.requestAlone<T>(method, params, timeoutMs) : c.request<T>(method, params);
  }

  async function read(id: string, lines: number): Promise<string> {
    // `lines` is history ABOVE the screen (schema: "Lines of history above the
    // screen", default 0). Zero is the live screen, like terminal herdr's
    // `visible`.
    const res = await call<CoreReadResult>("terminal.read", { terminal: rawCoreId(id), lines });
    return res.text;
  }

  // One log line per distinct reason, not one per poll of an open terminal.
  const colourMisses = new Set<string>();
  const screens = opts.screens ?? new LiveScreens({ history: HISTORY_LINES });

  /**
   * The screen with its colours, from a live observer mirror
   * (`live-screen.ts`): the first read attaches, later polls read the
   * mirror. Null when the client cannot observe or the view failed; the
   * caller then reads plain text, and the reason is logged, once.
   */
  async function styled(id: string, scrollback: boolean): Promise<string[] | null> {
    const c = client();
    if (!c.observe) return null;
    try {
      return await screens.read({ request: c.request.bind(c), observe: c.observe.bind(c) }, rawCoreId(id), scrollback);
    } catch (e) {
      if (e instanceof BackendUnavailable) throw e;
      const why = e instanceof Error ? e.message : String(e);
      if (!colourMisses.has(why)) {
        colourMisses.add(why);
        console.info(`herdr-core: showing ${id} without colour (${why})`);
      }
      return null;
    }
  }

  async function get(id: string): Promise<CoreTerminal> {
    return call<CoreTerminal>("terminal.get", { terminal: rawCoreId(id) });
  }

  async function press(id: string, key: string): Promise<void> {
    await callAlone("terminal.keys", { terminal: rawCoreId(id), keys: [key] });
  }


  /**
   * Type `text` as a paste, then press Enter as a key: for a blocked Claude
   * Code with no dialog drawn, which `terminal.send` refuses. Enter goes only
   * once the text shows in the box (or, in the login code field, once the
   * field holds something), so it can never submit an empty box or overtake
   * the paste.
   */
  async function typeThenEnter(id: string, t: CoreTerminal, text: string, field: boolean): Promise<void> {
    const c = client();
    if (!c.typeText) throw new Unsupported(ANSWER_THE_OPTIONS);
    await c.typeText(rawCoreId(id), `\x1b[200~${text}\x1b[201~`, { cols: t.cols, rows: t.rows });
    const first = text.split("\n")[0]!.trim().slice(0, 40);
    for (let waited = 0; waited < TYPED_SEEN_MS; waited += TYPED_POLL_MS) {
      await sleep(TYPED_POLL_MS);
      const screen = await styled(id, false);
      if (!screen) continue;
      const landed = field
        ? !!claudeLoginCodeText(screen)
        : (claudeBoxText(screen) ?? "").includes(first) || /\[Pasted text #\d+/.test(claudeBoxText(screen) ?? "");
      if (landed) { await press(id, "enter"); return; }
    }
    throw new Error(TYPED_NOT_SEEN);
  }

  async function send(id: string, text: string): Promise<void> {
    // No `force`, ever: see the file header.
    //
    // On a connection of its own, with its own, longer timeout. The core
    // HOLDS a send while a person's draft is fresh (`draft_wait`, 60 s after
    // their last key, then a 3 s quiet pause). On the shared connection that
    // hold stalled every other request (a plain connection serves one call at
    // a time), and a timed-out send was still delivered a minute later, so a
    // retry sent it twice. Alone, it blocks nothing, and giving up closes the
    // connection, which the core reads as a cancel. 75 s is past the default
    // wait and under Cloudflare's ~100 s idle cut. See docs/gotchas.md, "A
    // draft in Claude Code's input".
    const c = client();
    const params = { terminal: rawCoreId(id), text };
    if (c.requestAlone) await c.requestAlone("terminal.send", params, SEND_TIMEOUT_MS);
    else await c.request("terminal.send", params);
  }

  /** Live terminals carrying `key=value`. Filtered here too, so a core that
   *  ignored the filter could never cost the operator someone else's terminal. */
  async function labelled(key: string, value: string): Promise<CoreTerminal[]> {
    const res = await call<CoreListResult>("terminal.list", { labels: { [key]: value } });
    const relays = relayMachines(res.machines ?? []);
    return res.terminals.filter((t) => t.state === "live" && t.labels[key] === value && inScope(scope(), t.address, null, relays));
  }

  async function killAll(key: string, id: string, what: string): Promise<void> {
    const raw = rawCoreId(id);
    const terms = await labelled(key, raw);
    if (terms.length === 0) throw new Error(`no live terminal in that ${what}`);
    for (const t of terms) await callAlone("terminal.kill", { terminal: t.address });
  }

  /** A named create needs the app; refuse BEFORE anything exists. */
  async function requireAppForName(label: string | undefined): Promise<void> {
    if (label !== undefined && !(await app.available())) throw new Unsupported(OPEN_HERDR_TO_RENAME);
  }

  /**
   * Name a space or tab the app has only just been told about. The app adopts
   * an unknown id when the first terminal carrying it appears; how quickly is
   * unmeasured. Its answer for an id it does not know yet is measured (probe
   * step 5c: `no space "<id>"`), so only that answer is retried, briefly; any
   * other error, or the last attempt's, reaches the operator.
   */
  async function nameIt(kind: "space" | "tab", raw: string, label: string): Promise<void> {
    const rename = kind === "space" ? app.renameSpace : app.renameTab;
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(raw, label);
        return;
      } catch (e) {
        const msg = (e as Error).message;
        if (attempt < 10 && msg.startsWith(`no ${kind}`)) { await sleep(200); continue; }
        throw new Error(`the ${kind} was created, but not named: ${msg}`);
      }
    }
  }

  /** With a harness, the new terminal IS the agent (`argv[0]` may name a
   *  template); without one, the core's own shell. A task goes second: a
   *  template appends it to its opening instructions, a plain program takes
   *  it as its first argument. */
  function asProgram(o: CreateOpts): object {
    if (!o.harness) return {};
    const { kind, name, task } = o.harness;
    return { argv: task ? [kind, task] : [kind], name };
  }

  async function run(labels: Record<string, string>, cwd: string | undefined, extra: object = {}): Promise<CoreTerminal> {
    return callAlone<CoreTerminal>("terminal.run", {
      ...extra,
      ...(cwd !== undefined ? { cwd } : {}),
      keep: true,
      labels: { ...labels, [SEEN]: "0" },
    });
  }

  return {
    async readOutput(target, _state, _lines, scrollback = false) {
      // The core decides itself whether a full-screen app can be scrolled
      // (it is not, while working or blocked); the state is not needed here.
      const source = scrollback ? "recent_unwrapped" : "visible";
      const coloured = await styled(target, scrollback);
      if (!scrollback) return coloured ? { lines: coloured, source } : { lines: toLines(await read(target, 0)), source };
      // A full-screen app (Claude Code runs on the alternate screen) leaves
      // the TERMINAL no scrollback, so the mirror holds one screen and no
      // more. The core reads such an app's history by scrolling it while it
      // is idle ("stitched"): measured on two idle agents, 1043 and 607
      // lines, against one 43-row screen from the mirror. Plain text, so it
      // is taken only when it holds more than the coloured read.
      const screen = coloured ? await styled(target, false) : null;
      if (coloured && screen && coloured.length > screen.length) return { lines: coloured, source };
      const plain = toLines(await read(target, STITCH_LINES));
      return { lines: !coloured || plain.length > coloured.length ? plain : coloured, source };
    },

    async readPane(paneId) {
      const coloured = await styled(paneId, true);
      return { lines: coloured ?? toLines(await read(paneId, HISTORY_LINES)), source: "recent_unwrapped" };
    },

    async readPromptScreen(target) {
      // WITH colour, like terminal herdr's: the parsers strip what they need,
      // and a question dialog marks its current tab only with a background
      // (measured: the plain read leaves every tab looking the same). The
      // screen alone, from the live mirror; plain text if that fails.
      const coloured = await styled(target, false);
      return coloured ? coloured.join("\n") : read(target, 0);
    },

    async promptAllowed(target) {
      return isAnswerablePrompt(await get(target));
    },

    async sendOptionKey(target, key) {
      if (!ONE_DIGIT.test(key)) {
        throw new Unsupported(`option ${JSON.stringify(key)} has no single key on an app terminal; use the arrow keys and Enter`);
      }
      // Gated on the LIVE status, at the moment of sending: a digit is pressed
      // only into a permission prompt or question dialog, the two the probes
      // measured. An auth dialog, or a prompt answered at the desk a moment
      // ago, gets nothing. This also covers /dialog-key, which comes here.
      if (!isAnswerablePrompt(await get(target))) throw new Unsupported(NOT_AN_ANSWERABLE_PROMPT);
      await press(target, key);
    },

    async sendNavKey(target, key) {
      await press(target, NAV_TO_CORE[key]);
    },

    async sendPaneKey(paneId, key) {
      await press(paneId, NAV_TO_CORE[key]);
    },

    async sendReply(target, text, images = []) {
      // Refuse typing into a blocked dialog, from the LIVE status, not the store.
      const t = await get(target);
      const claude = toHarness(t.status?.app) === "claude";
      const blocked = t.status?.state === "blocked";
      // Blocked takes text only when the core says it is a login problem
      // (`kind: "auth"`) on Claude Code: a permission prompt or question
      // takes its options, a missing kind could be either, and any other
      // harness's blocked screen was never measured.
      if (blocked && !(claude && t.status?.kind === "auth")) throw new Unsupported(ANSWER_THE_OPTIONS);
      // Claude Code only, where the box was measured: an overlay (a `/btw`
      // answer, Rewind) REPLACES its input and takes letters as hotkeys, so a
      // paste plus Enter vanished into it while this reported success. When
      // the coloured screen cannot be read, the send goes ahead as it always
      // did; it is the check that is skipped, not the send. Not while
      // blocked: there the screen is the only thing that says no dialog is up.
      if (claude) {
        const coloured = await styled(target, false);
        if (!coloured && blocked) throw new Unsupported(ANSWER_THE_OPTIONS);
        const field = coloured && !claudeInputVisible(coloured) ? claudeLoginCodeField(coloured) : false;
        // `/login`'s code field covers the box too, but it is a text field:
        // the reply is the code, pasted and submitted as it is.
        if (coloured && !claudeInputVisible(coloured) && !field) throw new Unsupported(INPUT_COVERED);
        if (field && images.length > 0) throw new Unsupported(LOGIN_TEXT_ONLY);
        if (blocked) {
          // Blocked with no dialog drawn: an expired login ("Login reached
          // its time limit · Please run /login") is `blocked` with the input
          // box plainly on screen, and the core's `terminal.send` refuses a
          // blocked terminal unless forced, which this file never does. So
          // the text is typed and Enter pressed as a key, only into an EMPTY
          // box (the core's draft wait is not in this path) or the code field.
          if (images.length > 0) throw new Unsupported(BLOCKED_TEXT_ONLY);
          if (!field && readClaudeDraft(coloured!).kind !== "empty") throw new Unsupported(BLOCKED_BOX_NOT_EMPTY);
          await typeThenEnter(target, t, text, field);
          return;
        }
        if (field) { await send(target, text); return; }
      }
      const c = client();
      if (images.length === 0 || !claude || !c.typeText) {
        // One paste: every path where its token was. The images still reach
        // the agent, as paths it opens itself.
        await send(target, inlinePaths(text, images));
        return;
      }
      // Claude Code: each image's path pasted ALONE becomes `[Image #N]`
      // (measured), so the reply goes in as parts, the image where its token
      // was, and the last part goes through `send`, which presses Enter
      // behind the core's own gates. Bracketed, as a paste: unbracketed text
      // with a newline in it would submit early.
      const parts = replyParts(text, images);
      const last = parts.at(-1)!;
      const lead = "text" in last ? parts.slice(0, -1) : parts;
      const raw = rawCoreId(target);
      const chips = async () => {
        const coloured = await styled(target, false);
        const text = coloured ? claudeBoxText(coloured) : null;
        return text === null ? null : countImageChips(text);
      };
      for (const p of lead) {
        const before = "image" in p ? await chips() : null;
        const piece = "image" in p ? p.image : p.text;
        await c.typeText(raw, `\x1b[200~${piece}\x1b[201~`, { cols: t.cols, rows: t.rows });
        if (!("image" in p)) { await sleep(PART_PASTE_MS); continue; }
        // Wait for the chip. Without a readable box (no colour), the count
        // cannot be taken, and the reply stops here rather than risk Enter
        // overtaking the image.
        let attached = false;
        for (let waited = 0; waited < IMAGE_ATTACH_MS; waited += IMAGE_POLL_MS) {
          await sleep(IMAGE_POLL_MS);
          const now = await chips();
          if (before !== null && now !== null && now > before) { attached = true; break; }
        }
        if (!attached) throw new Error(IMAGE_NOT_ATTACHED);
      }
      // A reply ending on an image still needs something to submit with.
      await send(target, "text" in last ? last.text : " ");
    },

    async interrupt(target) {
      const c = client();
      const params = { terminal: rawCoreId(target), timeout: INTERRUPT_WATCH_S };
      // Its own connection: the core watches for the effect for up to
      // `timeout` seconds before it answers, and the shared one would wait.
      const res = c.requestAlone
        ? await c.requestAlone<{ key: string; outcome: string }>("terminal.interrupt", params, (INTERRUPT_WATCH_S + 5) * 1000)
        : await c.request<{ key: string; outcome: string }>("terminal.interrupt", params);
      const known = ["stopped", "exited", "still_working", "unknown"] as const;
      const outcome = (known as readonly string[]).includes(res.outcome) ? res.outcome as typeof known[number] : "unknown";
      return { key: res.key, outcome };
    },

    async putImage(target, name, bytes) {
      if (bytes.length > MAX_PUT_BYTES) {
        throw new Unsupported(`files sent to an agent on another machine are limited to ${MAX_PUT_BYTES / (1024 * 1024)} MB`);
      }
      const c = client();
      const params = { terminal: await putAddress(target), name, data: Buffer.from(bytes).toString("base64") };
      // Its own connection, like `send`: a put to another machine can take
      // seconds, and the shared connection serves one call at a time.
      const res = c.requestAlone
        ? await c.requestAlone<{ path: string }>("terminal.put", params, PUT_TIMEOUT_MS)
        : await c.request<{ path: string }>("terminal.put", params);
      return res.path;
    },

    async clearDraft(target, expected) {
      const t = await get(target);
      if (toHarness(t.status?.app) !== "claude") throw new Unsupported(DRAFT_NOT_CLAUDE);
      // Esc interrupts a working agent and answers a dialog: only an agent
      // waiting for input may be sent it.
      const state = t.status?.state;
      if (state !== "idle" && state !== "done") throw new Unsupported(DRAFT_BUSY);

      const box = async () => {
        const coloured = await styled(target, false);
        // The ANSI screen only: on plain text the dim suggestion an empty box
        // shows reads exactly like a typed draft.
        if (!coloured) throw new Unsupported(DRAFT_NOT_CLEARED);
        return readClaudeDraft(coloured);
      };
      const before = await box();
      if (before.kind !== "text" || !sameDraft(before.text, expected)) throw new Unsupported(DRAFT_CHANGED);

      // TWO Escs in ONE call, measured: Claude Code clears the whole box only
      // on the second Esc within its double-press window ("esc again to
      // clear"), and two separate calls land too far apart. Sent only after
      // the box was read as holding text, because the same pair on an EMPTY
      // box opens Rewind.
      await callAlone("terminal.keys", { terminal: rawCoreId(target), keys: ["esc", "esc"] });

      for (let i = 0; i < DRAFT_CLEAR_POLLS; i++) {
        await sleep(DRAFT_CLEAR_POLL_MS);
        const after = await box();
        if (after.kind === "empty") return;
      }
      // Whatever is on screen now is not a cleared box. One Esc cancels a menu
      // the pair may have opened, and is harmless on an idle input.
      await callAlone("terminal.keys", { terminal: rawCoreId(target), keys: ["esc"] });
      throw new Error(DRAFT_NOT_CLEARED);
    },

    async sendChars(target, chars) {
      // Every entry checked before the live status is even asked for, and
      // the status before anything is sent: keys meant for a dialog that has
      // closed would land in the agent's prompt.
      const runs = dialogRuns(chars);
      const t = await get(target);
      if (!isAnswerablePrompt(t)) throw new Unsupported(NOT_AN_ANSWERABLE_PROMPT);
      const c = client();
      if (!c.typeText && runs.some((r) => "text" in r)) {
        const missing = runs.flatMap((r) => ("text" in r ? [r.text] : [])).join("");
        throw new Unsupported(`${JSON.stringify(missing)} ${CANNOT_TYPE_TEXT}`);
      }
      // In order, each awaited: `terminal.keys` answers once its keys are
      // pressed, `typeText` once its text is in.
      const raw = rawCoreId(target);
      for (const r of runs) {
        if ("keys" in r) await callAlone("terminal.keys", { terminal: raw, keys: r.keys });
        else await c.typeText!(raw, r.text, { cols: t.cols, rows: t.rows });
      }
    },

    async sendPaneText(paneId, text) {
      // TYPED, not sent: `terminal.send` pastes and then presses Enter, and
      // this call must leave the command on the line — the pane route presses
      // Enter itself only when the operator asked to run it. So one key per
      // character, through the MEASURED table only (probe step 6). Every
      // character is checked before anything is sent: half a command typed
      // and then refused would leave a different command on the line.
      //
      // A character with no measured key (`"`, `|`, `~`, Vietnamese) is
      // TYPED instead, the whole line through the core's typing attach, which
      // never presses Enter. Measured 2026-12-03 on zsh: `echo "làm thông
      // báo" | tr a-z A-Z ~ :x` landed verbatim and ran only on Enter. Never
      // a control character: a newline typed raw would run the line early.
      let keys: string[];
      try {
        keys = shellKeys(text);
      } catch (err) {
        const c = client();
        if (!(err instanceof Unsupported) || !c.typeText || /[\u0000-\u001f\u007f-\u009f]/.test(text)) throw err;
        const t = await get(paneId);
        await c.typeText(rawCoreId(paneId), text, { cols: t.cols, rows: t.rows });
        return;
      }
      await callAlone("terminal.keys", { terminal: rawCoreId(paneId), keys });
    },

    async waitUntilUnblocked(target, timeoutMs) {
      // Polled with `terminal.get`, NOT `terminal.wait`: that call waits
      // until the program is "not working", so it returns at once while the
      // dialog is still up (blocked is not working) and, once an approval
      // starts the tool, holds for the whole turn. Neither is "left blocked".
      const deadline = now() + resolveWaitTimeoutMs(timeoutMs);
      for (;;) {
        const t = await get(target);
        if (t.state !== "live" || t.status?.state !== "blocked") return;
        if (now() >= deadline) throw new Error(`${rawCoreId(target)} is still blocked`);
        await sleep(WAIT_POLL_MS);
      }
    },

    async renameAgent() {
      throw new Unsupported(CANNOT_RENAME_AGENT);
    },

    async renameTab(tabId, label) {
      await app.renameTab(tabId, label);
    },

    async renameSpace(spaceId, label) {
      await app.renameSpace(spaceId, label);
    },

    async closeTab(tabId) {
      // Killing its terminals closes the tab by the app's own rule.
      await killAll(TAB, tabId, "tab");
    },

    async closeSpace(spaceId) {
      await killAll(SPACE, spaceId, "space");
    },

    async createSpace(o: CreateOpts) {
      await requireAppForName(o.label);
      const space = freshId("sp");
      const tab = freshId("tb");
      const t = await run({ [SPACE]: space, [TAB]: tab }, o.cwd, asProgram(o));
      if (o.label !== undefined) await nameIt("space", space, o.label);
      return { spaceId: coreId(space), tabId: coreId(tab), paneId: coreId(t.address) };
    },

    async createTab(spaceId, o: CreateOpts) {
      await requireAppForName(o.label);
      const space = rawCoreId(spaceId);
      // No folder given: the space's own, so the tab does not open in the
      // core's working directory.
      const cwd = o.cwd ?? (await labelled(SPACE, space))[0]?.cwd;
      const tab = freshId("tb");
      const t = await run({ [SPACE]: space, [TAB]: tab }, cwd, asProgram(o));
      if (o.label !== undefined) await nameIt("tab", tab, o.label);
      return { tabId: coreId(tab), paneId: coreId(t.address) };
    },

    async startAgent(paneId, kind, name, args) {
      // The core cannot start a program inside an existing terminal, so the
      // agent gets its own, in the pane's space and tab (the app places it
      // beside the pane).
      const pane = await get(paneId);
      const space = pane.labels[SPACE];
      const tab = pane.labels[TAB];
      if (!space || !tab) throw new Unsupported("this terminal is not in an app space");
      await run({ [SPACE]: space, [TAB]: tab }, pane.cwd, { argv: [kind, ...(args ?? [])], name });
    },

    async harnessKinds() {
      const res = await call<{ templates: { name: string; error?: string | null }[] }>("templates.list", {});
      return res.templates.filter((t) => !t.error).map((t) => t.name);
    },

    async markSeen(target, turn) {
      await call("terminal.label", { terminal: rawCoreId(target), labels: { [SEEN]: String(turn) } });
    },
  };
}

/** For the composition root: the supervisor's live client, or the refusal. */
export function requireCore(get: () => CoreRequester | null): () => CoreRequester {
  return () => {
    const c = get();
    if (!c) throw new BackendUnavailable("herdr-core is not running");
    return c;
  };
}
