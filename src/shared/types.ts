import type { Origin } from "@shared/origin";
import type { ScreenPatch } from "@shared/screen";

export type NotifyTrigger = "blocked" | "done";

/** What GET /api/settings returns. The token is NEVER a member. */
export interface SettingsView {
  telegram: { configured: boolean; hint: string | null; chatId: string | null };
  notify: {
    /**
     * Whether TELEGRAM may deliver. Named for the transport rather than for
     * notifications as a whole, which is what it used to be called and no
     * longer is: push has its own switch in `push.enabled`, and a single
     * `enabled` gating both meant unchecking one silenced the other.
     *
     * Two transports, two switches, and no master above them — both off is
     * already "send nothing", so a third flag would only be a way for the
     * three to disagree.
     */
    telegram: boolean;
    triggers: NotifyTrigger[];
    /** Per trigger, how long the state must hold before a message is sent.
     *  0 fires on the edge, which is what v2 did unconditionally. */
    settleMs: Record<NotifyTrigger, number>;
    /** Epoch ms. Notifications are suppressed while `serverNow < mutedUntil`.
     *  An absolute instant rather than a schedule: it has no timezone to be
     *  misread by a phone in one zone and a server in another. */
    mutedUntil: number | null;
    cooldownMs: number;
    /**
     * Withhold a push from a device that is currently showing that agent's
     * pane, until it stops showing it.
     *
     * Push ONLY. A device key identifies one browser; a Telegram chat can be
     * read from a laptop, so presence can make no claim about it.
     */
    skipWhileViewing: boolean;
  };
  push: {
    enabled: boolean;
    /** How many devices will buzz. NOT whether THIS device is subscribed —
     *  the server knows a set of endpoints and cannot tell which one is the
     *  browser asking; that question is answered client-side by
     *  `registration.pushManager.getSubscription()`. */
    devices: number;
    /** Rides along so subscribing is one fetch rather than two. The PRIVATE
     *  key is never a member, exactly as the Telegram token never is. */
    vapidPublicKey: string | null;
    /** Non-null when push.json failed to load. Surfaced, never swallowed. */
    error: string | null;
  };
  publicUrl: string | null;
  /** The MCP bridge at `/mcp`; see docs/settings.md. */
  bridge: { enabled: boolean };
  /**
   * Which machines' agents paddock lists. `machines` is the value in force;
   * `envOverride` is non-null when `PADDOCK_MACHINES` set it, in which case
   * the stored value is ignored and the UI shows the control as locked.
   */
  agents: { machines: MachineScope; envOverride: MachineScope | null };
  /**
   * Non-null only while `paddock tunnel` is running. The UI renders its
   * "add a device" control from this, so `null` means the section is absent
   * rather than empty — a paddock served the ordinary way has no tunnel to
   * describe and must not offer to pair one.
   */
  tunnel: { url: string; pairedDevices: number } | null;
  /** The server's clock at the moment this view was built. The UI renders
   *  "muted until 07:14 (in 6h 22m)" from `mutedUntil`, and the phone's clock
   *  is not the server's — so the offset is computed from this, not Date.now(). */
  serverNow: number;
  /** Non-null when settings.json failed to load. Surfaced, never swallowed. */
  error: string | null;
}

export interface SettingsPatch {
  telegram?: { token?: string | null; chatId?: string | null };
  /** `mutedUntil` is deliberately absent: mute is POST /api/settings/mute, so
   *  the server stamps the instant from a client-supplied duration, and so
   *  that "applies immediately" is structural rather than a convention. */
  notify?: Partial<Omit<SettingsView["notify"], "mutedUntil">>;
  /** Only `enabled`. The keypair is never patchable, and subscriptions arrive
   *  through their own routes so the validation there cannot be bypassed by
   *  writing a settings field. */
  push?: { enabled?: boolean };
  publicUrl?: string | null;
  bridge?: { enabled?: boolean };
  agents?: { machines?: MachineScope };
}

/**
 * Which herdr-core machines' terminals paddock shows. The Herdr app can add
 * another machine over SSH, and herdr-core then lists that machine's
 * terminals (`build-box/t7`) beside this one's. `local` keeps only this
 * machine's; `all` keeps both. Terminal herdr has no remote machines, so it
 * is unaffected either way.
 */
export type MachineScope = "local" | "all";

/**
 * A machine the Herdr app added, as herdr-core's `machine.list` reports it:
 * what paddock calls it (`build-box` in `build-box/t7`), its hostname, and
 * its line now. `GET /api/machines`'s success body is `{ machines: [...] }`.
 */
export interface MachineInfo {
  name: string;
  host: string;
  /** connecting, connected, needs_login or unreachable. */
  state: string;
  /** Since when it is not connected, ms since the epoch. */
  sinceMs: number | null;
  /** The core's reason, when it is not connected. */
  why: string | null;
}

export function isMachineScope(v: unknown): v is MachineScope {
  return v === "local" || v === "all";
}

/** A Telegram inline keyboard. Declared in the shared contract because the
 *  notifier composes it and the transport serialises it. */
export interface InlineKeyboard {
  inline_keyboard: { text: string; url: string }[][];
}

/**
 * `error` exists only for core agents: herdr-core reports a failed run, which
 * terminal herdr has no word for. It is never answerable.
 */
export type AgentState = "blocked" | "done" | "working" | "idle" | "error";

export interface Agent {
  hostId: string;
  agentId: string;
  /** Operator-assigned name. The PRIMARY label. Never derived from cwd. */
  name: string;
  /** Live task line, from terminal_title_stripped. */
  task: string;
  state: AgentState;
  workspaceId: string;
  workspaceLabel: string | null;
  cwd: string;
  /**
   * The harness running in this pane — "claude", "codex" — as herdr reports it
   * in `HerdrAgentRaw.agent`.
   *
   * It was always on the wire. `toAgent` used it as a truthiness gate and threw
   * the value away, so the UI had no way to tell one harness from another.
   *
   * Required, not optional, on the same reasoning as `hasJournal`: an optional
   * field lets a future edit drop it silently, and every tile would fall back
   * to a placeholder with nothing to notice. Safe to require because `toAgent`
   * returns null for any raw agent whose `agent` is falsy — a surviving Agent
   * always had one.
   */
  harness: string;
  /** Epoch ms of the earliest moment paddock can vouch for this state. */
  stateSince: number;
  /**
   * Whether `stateSince` is the real transition, or only the moment paddock
   * started watching.
   *
   * herdr's `agent.list` row carries NO timestamp — `state_change_seq` and
   * `revision` are sequence numbers, not clocks — so an agent paddock meets for
   * the first time has an age paddock cannot know. `toAgent` stamps `ctx.now`
   * because that is the only defensible floor, and the consequence was a screen
   * that lied: five agents idle for days all read `1h` because that is how long
   * paddock had been up, and every one of them shared the identical
   * `stateSince` to the millisecond.
   *
   * False means "at least this long", and the UI says so with a `+`. True means
   * paddock saw the transition, via `pane.agent_status_changed` or a reconcile
   * that caught the change, and the number is the real one.
   *
   * Required, not optional, for the reason `harness` gives: optional lets a
   * future edit drop it silently, and the failure mode is a number that reads
   * as fact when it is a floor.
   */
  stateSinceExact: boolean;
  updatedAt: number;
  /**
   * Epoch ms when the operator dismissed this agent's `done` from paddock,
   * or null.
   *
   * herdr derives `done` from idle-plus-*unseen*, and reading over the socket
   * does not clear it — so without this, finished agents accumulate in Needs
   * you and can never be cleared from a phone. This flag is paddock's own:
   * herdr's `done` stays true, paddock just stops surfacing it.
   */
  acknowledgedAt: number | null;
  /**
   * Whether paddock can read this agent's own session log, which decides
   * WHICH history source the terminal view uses (see
   * `docs/design/2026-08-20-journal-history-design.md`).
   *
   * A boolean and nothing more, deliberately. The session id it is derived
   * from is a filesystem key that stays on the server: the UI's only question
   * is "fetch, or use my local reconstruction?".
   *
   * Required, not optional — an optional field lets a future edit drop it
   * silently, and the terminal would fall back to reconstruction for every
   * agent with nothing to notice.
   */
  hasJournal: boolean;
  /** Which backend the agent comes from. The terminal herdr adapter sets "herdr". */
  origin: Origin;
  /**
   * Core agents only: the agent's turn counter, and the last turn the operator
   * saw (`herdr.seen`). Both null for a herdr agent, and `seen` is null for a
   * core agent nobody has opened yet.
   */
  turn: number | null;
  seen: number | null;
  /**
   * Core agents on a machine the Herdr app added over SSH: herdr-core's name
   * for that machine (`build-box` in `build-box/t7`). Absent or null for an
   * agent on this machine, and always for terminal herdr. Shown as a mark so
   * `all` can tell two machines' agents apart; see `MachineScope`.
   */
  machine?: string | null;
  /**
   * Core agents only: set when this terminal is THIS machine's Herdr tab
   * running `hc attach <machine>/<terminal>`, i.e. another machine's agent
   * opened here (the paddock-remote mod). Claude Code inside the tab still
   * reports its status, so the local core lists the attach terminal as an
   * agent. Unlike `machine`, the terminal itself is local, so the pane view
   * works as for any agent; but the agent belongs to `machine`, whose own
   * paddock lists and notifies for it. So the dashboard files it in that
   * machine's own section, outside every count, and the notifier stays
   * silent. Absent or null for every other agent.
   */
  mirrorOf?: { machine: string; terminal: string } | null;
}

/** Whether an agent is another machine's, mirrored here. See `Agent.mirrorOf`. */
export function isMirror(agent: Agent): boolean {
  return agent.mirrorOf !== undefined && agent.mirrorOf !== null;
}

/**
 * The one rule for carrying `acknowledgedAt` across a state update: preserved
 * while the agent is still `done`, cleared the moment it is not.
 *
 * Used on BOTH paths that can move an agent's state — the 30s reconcile
 * (`AgentStore.replaceAll`) and the real-time push event
 * (`applyStatusEvent`) — for the same reason `compareAgents` and `sectionFor`
 * are each a single function: two copies of a state rule are free to drift,
 * and push is the PRIMARY path here, not reconcile. A rule that only lived on
 * the healing (reconcile) side would leave any agent whose run is shorter
 * than the reconcile interval to slip through: acknowledge → done leaves via
 * a push event → done returns via a push event, all without an intervening
 * reconcile, and a stale flag would permanently suppress every future finish
 * for that agent.
 */
export function carryAcknowledged(prev: Agent, nextState: AgentState): number | null {
  return nextState === "done" ? prev.acknowledgedAt : null;
}

export interface PromptOption {
  /** The option's text EXACTLY as the agent rendered it. Never rewritten. */
  label: string;
  /** The key to send via agent.send_keys — the option's digit. */
  key: string;
  /** True when the agent's `❯` cursor sits on this option. */
  selected: boolean;
}

/**
 * The question dialog's notes field, when it has one.
 *
 * MEASURED on a live agent, because the interaction is not what it looks like.
 * While the field is OPEN every keystroke types into it — a digit types a digit
 * rather than choosing an option — and Enter submits the note ALONE, discarding
 * whichever option the cursor is visibly sitting on. Pressing Esc first closes
 * the field, KEEPS the note, and lets Enter commit the option and the note
 * together.
 *
 * So `open` is not decoration: it is the difference between an answer that
 * carries the operator's choice and one that silently throws it away.
 */
export interface PromptNotes {
  /** What the dialog currently holds, "" when empty. Never the placeholder. */
  text: string;
  /** Keys type into the field, and Enter would submit the note with no option. */
  open: boolean;
}

export interface ParsedPrompt {
  /** The question line, e.g. "Do you want to proceed?". Null when not found. */
  question: string | null;
  /**
   * The parsed options, or null when the snapshot could not be parsed.
   *
   * null is an OUTCOME, not an error: the UI falls back to raw output plus a
   * free-text reply. A mislabelled Approve button is worse than no button.
   */
  options: PromptOption[] | null;
  /**
   * The line the agent's `❯` cursor sits on, marker stripped, or null.
   *
   * Reported INDEPENDENTLY of `options`, and that independence is the point.
   * The keypad's ↓ wraps from the last option back to the first, and the
   * middle option of a permission prompt is routinely a persistent grant
   * ("and don't ask again"), so one tap too many can commit a standing
   * permission. The wrap is not really the hazard — the wrap being invisible
   * is. Showing what Enter will commit removes it, and keeps working on
   * prompt shapes the option parser deliberately refuses to read.
   */
  selected: string | null;
  /**
   * The notes field, or null when this prompt has none.
   *
   * null is the ordinary case: a permission prompt has no notes, and offering
   * a control that sends `n` there would be a keystroke the dialog has no use
   * for.
   */
  notes: PromptNotes | null;
  /**
   * How this prompt is answered.
   *
   * `digit` is the permission prompt: sending "1" answers it, which is what
   * `/answer` has always done.
   *
   * `cursor` is the question dialog, and it is NOT the same. Measured on a live
   * agent, a digit sent to it changed nothing — the cursor stayed put, the
   * dialog stayed up, the agent stayed blocked, and the wait for an unblock
   * timed out and reported a failure for a keystroke that never did anything.
   * Its footer says what it wants: "Enter to select · ↑/↓ to navigate". So the
   * cursor is walked onto the option and Enter commits it.
   *
   * Answering the wrong way is not a degraded answer, it is a button that
   * claims to choose and does not — the mislabelled control CLAUDE.md bans.
   */
  commit: "digit" | "cursor";
  /**
   * The structured dialog, when the screen is one paddock fully recognises.
   *
   * Null is the ordinary case and means "render the existing controls": a
   * permission prompt, another harness, or a dialog shape the parser refuses.
   * It is an OUTCOME, exactly as `options: null` is.
   */
  dialog: AskDialog | null;
  /** The snapshot as read. Always present, so the UI can always show something. */
  raw: string;
}

/**
 * One tab in a question dialog's tab bar: a question, or the Submit tab.
 *
 * `isSubmit` rather than a separate field on `AskDialog`, because the bar is one
 * strip on screen and Submit is a position in it — the operator arrows onto it
 * exactly as they arrow onto a question.
 */
export interface DialogQuestion {
  /** The tab's label, verbatim. */
  label: string;
  /** `☒` in the bar — this question already has an answer. */
  answered: boolean;
  /**
   * Whether this tab is the one on screen.
   *
   * Comes from an ANSI background colour, the only place the screen records it.
   * False for every tab when the read carried no colour, which is honest: the
   * alternative is marking the first tab and being wrong whenever the operator
   * has moved.
   */
  current: boolean;
  /** The `✔ Submit` tab, a review screen rather than a question. */
  isSubmit: boolean;
}

/** One numbered row of a question dialog's option list. */
export interface DialogOption {
  /** The digit to send. The agent's own, never derived. */
  key: string;
  /** The label as rendered, with any checkbox or tick marker removed. */
  label: string;
  /** Multi-select only: `[✔]` vs `[ ]`. Undefined means "not a checkbox list". */
  checked?: boolean;
  /** Single-select only: the trailing `✔` marking the current pick. */
  picked?: boolean;
  /**
   * The free-text row — the one that takes typed characters.
   *
   * Identified by two signals because neither survives alone: the label still
   * reads "Type something", OR it is the last option and the only one with no
   * description. A label-only rule breaks the moment the operator types,
   * because the label then IS the text.
   */
  freeText: boolean;
  /**
   * What the operator has typed into the free-text row so far, or undefined
   * while it still reads "Type something".
   *
   * On screen the typed text REPLACES the label, so the two are the same field
   * and only this flag tells them apart. Modelled here rather than pattern-
   * matched at each use: the UI needs it to show what is already there, and the
   * type route needs its length to erase it before writing.
   */
  typed?: string;
  /** The description line beneath the option, when it has one. */
  detail?: string;
}

/**
 * Claude Code's `AskUserQuestion` dialog, as read off the screen.
 *
 * Every field is derived from the CURRENT screen on every read — nothing here is
 * cached. When the dialog closes the next parse returns null and the controls
 * disappear with it, so a stale button cannot survive.
 *
 * See `docs/design/2026-08-28-question-dialog-design.md` for what each key does
 * to this thing, measured on a live agent. The same key means different things
 * on different rows, which is the whole reason this shape is worth parsing.
 */
export interface AskDialog {
  /** The tab bar, in order, including the Submit tab. */
  questions: DialogQuestion[];
  /** The question line above the options. */
  question: string;
  /** Whether options are checkboxes (`multi`) or a single pick (`single`). */
  mode: "multi" | "single";
  options: DialogOption[];
  /** The unnumbered row below the options. Null in single-select, which has none. */
  advance: "Next" | "Submit" | null;
  /** Where the agent's `❯` sits. Null when no marker was found. */
  cursor: { kind: "option"; key: string } | { kind: "advance" } | null;
}

export interface ActionResult {
  ok: boolean;
  detail?: string;
  /**
   * The screen the action produced, when the route settled and read one.
   *
   * Optional because not every action has a screen to report — a rename does
   * not. The pane `/text` and `/key` routes DO: they wait `KEY_SETTLE_MS` and
   * read, so the browser can paint the result on this round trip instead of
   * discovering it on a poll that may have backed off toward ten seconds.
   */
  lines?: string[];
  source?: string;
}

/**
 * The keys the terminal view is allowed to send, as a CLOSED allowlist.
 *
 * These are navigation, not answers. An arrow key makes no claim about what
 * an option means — the operator reads the agent's real screen, watches the
 * agent's own `❯` cursor move, and commits with Enter. That is strictly more
 * faithful than a parsed button, and it is why this path works on prompt
 * shapes the parser cannot read (`options: null`) as well as ones it can.
 *
 * Closed on purpose. `agent.prompt` accepts arbitrary text and `send_keys`
 * accepts arbitrary control sequences, so the boundary is enforced here and
 * at the route rather than trusted to the UI: paddock still has no
 * general-purpose key-send endpoint. Every name below was verified accepted
 * by herdr 0.8.0 on a throwaway pane; `pageup`, `pagedown`, `home` and `end`
 * are rejected by herdr (`invalid_key`) and are therefore absent.
 */
export const NAV_KEYS = [
  "up", "down", "left", "right", "enter", "esc", "tab", "space", "backspace",
] as const;

/**
 * Every letter a Ctrl combination can carry.
 *
 * A tuple rather than a string split, so the TYPE below is the closed set and
 * not merely `string` — a route that validates against `isNavKey` has to be
 * able to refuse `ctrl-☃`.
 */
export const CTRL_LETTERS = [
  "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m",
  "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
] as const;

/** `ctrl-a` … `ctrl-z`. */
export type CtrlKey = `ctrl-${(typeof CTRL_LETTERS)[number]}`;

/**
 * Everything the terminal view may send, as a CLOSED set.
 *
 * Two halves that travel by different roads, which is the whole reason this
 * type is a union rather than one list. The nav names go through
 * `pane.send_keys`, whose allowlist herdr enforces. The `ctrl-*` half goes
 * through `pane.send_text` as a control character, because `send_keys` refuses
 * every control key except `C-c` — measured, after three of them shipped doing
 * nothing.
 */
export type NavKey = (typeof NAV_KEYS)[number] | CtrlKey;

/**
 * Whether this key travels as a control character rather than a key name.
 *
 * A regex, not a lookup, and that is a REVERSAL of the note this file carried
 * when there were eight of these: an explicit table was worth reading while it
 * was eight lines and checkable against `ascii(7)`, and is noise at
 * twenty-six. The rule replaces the table, and `tests/control-keys.test.ts`
 * asserts the rule against a hand-written table of the common ones so the
 * computation still has something independent to be wrong against.
 */
export function isCtrlKey(key: string): key is CtrlKey {
  return /^ctrl-[a-z]$/.test(key);
}

/**
 * The byte a control key sends.
 *
 * `^A` is 0x01 and each letter counts up from there, so the letter's position
 * in the alphabet IS the codepoint. `charCodeAt(5)` reads past `ctrl-`.
 *
 * Verified against live herdr 0.8.2 on a throwaway pane: `^U` and `^W` were
 * sent as bytes and visibly edited a typed line, and `ESC`-prefixed forms
 * (Alt) were accepted with no effect — which is why there is no `altChar`
 * beside this.
 */
export function ctrlChar(key: CtrlKey): string {
  return String.fromCharCode(key.charCodeAt(5) - 96);
}

/**
 * The route's gate. Both halves of the union, and nothing else.
 *
 * A closed set is the property `routes.ts` depends on: a client cannot smuggle
 * an arbitrary escape sequence past this and have it forwarded verbatim. The
 * `ctrl-*` half is closed by the regex — one lowercase letter, no more — so
 * `ctrl-` and `ctrl-ab` are both refused.
 */
export function isNavKey(value: unknown): value is NavKey {
  if (typeof value !== "string") return false;
  return (NAV_KEYS as readonly string[]).includes(value) || isCtrlKey(value);
}

/**
 * A key press plus the screen it produced.
 *
 * The re-read is part of the response rather than a follow-up request because
 * the two are one interaction: pressing ↓ and seeing the cursor move is a
 * single act to the operator, and splitting it into two round trips over a
 * ~250 ms link is what would make navigation feel broken.
 */
export interface KeyResult extends ActionResult {
  lines: string[];
  source: string;
  /**
   * The cursor line after the key landed, so the "Enter will select" preview
   * tracks every ↓ without a second round trip. Null when no cursor is on
   * screen — which is the normal case for an agent that is not being asked
   * anything.
   */
  selected?: string | null;
  /**
   * The re-parsed question dialog after the key landed, for the same reason
   * `selected` is here and learned the same way.
   *
   * The omission was a shipped bug: `/prompt` is fetched once per state change
   * and never polled, so an arrow key moved the agent to the next question
   * while the UI kept rendering the previous one. Reported as "cannot jump to
   * next tab" — the key had worked the whole time.
   *
   * Absent means "this response has nothing to say about it"; `null` means
   * "there is no dialog on screen". A caller must treat only `null` as a
   * clearing signal, never `undefined`.
   */
  dialog?: AskDialog | null;
}

/**
 * Earlier turns from the agent's own session log — the success body of
 * `POST /api/agents/:id/history`.
 *
 * `source: "reconstruction"` is not an error: it is the server saying "I have
 * no journal for this agent," and it always arrives with `lines: []` — the
 * caller falls back to its existing client-side reconstruction silently, the
 * same way it does today.
 *
 * `cursor` is OPAQUE. The client echoes it back as the next request's
 * `before` and never constructs one; the server refuses anything that is not
 * a run of digits with a 400.
 */
export interface HistoryResult {
  lines: string[];
  source: "journal" | "reconstruction";
  hasMore: boolean;
  cursor: string | null;
  detail: string | null;
}

/**
 * A read response, which may say "nothing changed" instead of resending.
 *
 * Measured on a live working agent: consecutive 3s polls differ by 3 lines out
 * of 63, so ~95% of a 10.8 KB response is bytes the client already has. The
 * client sends the digest of the screen it is holding; when it still matches,
 * the server answers `{ unchanged: true }` and no screen is transmitted.
 *
 * This is deliberately an application-level revalidation rather than an HTTP
 * `ETag`: these are POST routes (spec §12 — payloads must never reach a query
 * string, and a GET would put read parameters in edge access logs), and
 * browsers do not perform conditional revalidation on POST.
 */
export type OutputResult =
  | { unchanged: true }
  /**
   * Only the lines that moved. The common case by a wide margin: measured on
   * a live agent at 250ms, the MEDIAN changed update touched ONE line of 63,
   * because a thinking agent redraws only its spinner and token counter.
   * Sending the whole screen for that cost ~2052 B gzipped against ~211 B for
   * the lines alone — about 30 MB/hour versus 3.
   *
   * `digest` is the digest of the screen the patch should PRODUCE, so the
   * client can verify after applying and ask for a full screen if it
   * disagrees. A patch that silently mis-applies would show terminal output
   * that never existed.
   */
  | { unchanged?: false; patch: ScreenPatch; source: string }
  | { unchanged?: false; lines: string[]; source: string; digest: string };

/**
 * The success body of `POST /api/panes/:id/output` — a pane with NO agent.
 *
 * No `digest`, and no `unchanged` variant, because there is nothing on the
 * server to revalidate against: the screen cache is keyed by agent id and a
 * shell pane is deliberately not in the store (§3). The client computes its
 * own digest to decide whether a screen moved; see `applyResult` in
 * `PaneTerminal.tsx`, which is also where the polling cadence that follows
 * from this route's cost is argued.
 */
export interface PaneOutput {
  lines: string[];
  source: string;
}

export type ServerMessage =
  | {
      type: "snapshot"; hostId: string; agents: Agent[]; serverTime: number;
      build?: string | null;
      /**
       * The newest paddock version `checkForUpdate` has seen, or `null` if
       * none is known yet or the running build is already current. Carried
       * here (and on `heartbeat`, below) rather than fetched once from
       * `/api/health`: `App` mounts once and never unmounts for the life of
       * the tab (same reasoning as `build`, right above), so a single fetch
       * racing the server's own unawaited startup check would read `null`
       * and never learn of a real update for as long as the tab stays open.
       * The WS envelope already has working reconnect and a 20s heartbeat;
       * riding it gives eventual consistency for free.
       */
      latestKnown?: string | null;
      /**
       * The package manager that owns this install, or null for the ordinary
       * case (the installer's `~/.local/bin`, a container, a source build).
       *
       * On the wire because the UPGRADE COMMAND differs and the client cannot
       * know which one applies: `paddock update` refuses inside a Homebrew keg
       * (see `update.ts`), so a banner naming it would be telling the operator
       * to run something that declines. Absent and null are different claims —
       * "this frame does not say" versus "nothing owns it" — and the store
       * distinguishes them.
       */
      managedBy?: ManagedBy | null;
      /**
       * Whether this server can read a session tree at all — the capability
       * behind `GET /api/spaces`, and therefore behind the Spaces control in
       * the header.
       *
       * On the wire because the CLIENT cannot know it. In `--demo` there is no
       * herdr session to read, so `/api/spaces` 404s honestly — and the header
       * offered the button anyway, which is a control that always errors, in
       * the mode README screenshots come from. `routes.ts` records the same
       * defect class for `/ack`'s Dismiss button.
       *
       * A CAPABILITY, not a demo flag: nothing in the client branches on
       * `--demo`, and this stays true of the browser-only demo backend too,
       * which simply does not send the field. Absent therefore means "this
       * server does not say it has a tree", and the control is not offered —
       * an absent control being strictly better than one that errors.
       *
       * Snapshot only. It cannot change while the process runs, so putting it
       * on the heartbeat would be twenty bytes every twenty seconds to restate
       * a constant.
       */
      spaces?: boolean;
    }
  | { type: "delta"; upserted: Agent[]; removedIds: string[]; serverTime: number }
  /**
   * "I am still here" — carries no agent data and changes nothing on screen.
   *
   * Its own variant rather than an empty delta on purpose: an empty delta
   * states "nothing changed", which is a different claim from "the link is
   * alive", and a client is entitled to treat a delta as agent news. The
   * client counts any received message as liveness, so this is what keeps a
   * genuinely quiet overnight session — every agent idle, zero traffic — from
   * declaring itself stale at T+60s and leaving the operator unable to tell
   * "nothing is happening" from "the link died".
   */
  /**
   * Carries the server's current build id so an ALREADY-OPEN tab can notice it
   * is running stale JavaScript. `index.html` is `no-cache`, which fixes fresh
   * loads and does nothing for a tab left open on a phone for days.
   */
  | {
      type: "heartbeat";
      serverTime: number;
      build?: string | null;
      latestKnown?: string | null;
      managedBy?: ManagedBy | null;
    }
  /**
   * "The session tree changed — refetch it if you are looking at it."
   *
   * Payload-free by design. The tree is read on demand (design doc §5.2), so
   * this is an INVALIDATION, not a delivery: sending the tree here would
   * replicate it onto the delta path, which is exactly what §3 refuses.
   *
   * Its own variant rather than an empty delta, for the same reason
   * `heartbeat` is: a delta states "these agents changed", and a client is
   * entitled to believe it.
   */
  | { type: "tree-stale"; serverTime: number }
  /**
   * The screen of the agent this client is showing, pushed because it moved
   * (`src/server/screen-stream.ts`). Sent only to a client whose `viewing`
   * frame names that agent, and only where the backend can say its screen
   * moved (herdr-core agents); elsewhere the pane polls as before.
   *
   * `patch` is against the screen with digest `base`, or against an empty
   * screen when `base` is null (a whole screen). A client holding a different
   * screen reads once over HTTP instead of applying it; `patch.digest` is
   * still checked after applying, like a route patch.
   */
  | { type: "screen"; agentId: string; base: string | null; patch: ScreenPatch; source: string };

/**
 * The ONLY thing a browser may say on this socket, and the first thing it has
 * ever been allowed to say.
 *
 * `viewing` is presence: which device this is, and which pane it is SHOWING
 * (null for the list, for Settings, and for a page that is hidden). The server
 * uses it to withhold a push from a device already displaying the agent the
 * push is about.
 *
 * It deliberately cannot ask for anything. Every state change still goes
 * through a POST route, where `docs/decisions.md` put them — a socket that can
 * mutate is a socket whose every frame needs the origin and body validation
 * those routes already have.
 */
export type ClientMessage =
  | {
      type: "viewing"; deviceKey: string | null; agentId: string | null;
      /**
       * "The screen you pushed me does not line up with mine": answered with
       * the last pushed screen whole (`screen-stream.ts`). Still a statement
       * about this client's own screen, never a request to change anything.
       * Its own flag because `viewing` already repeats on every heartbeat.
       */
      resync?: true;
    };

/**
 * A package manager that owns a paddock install and therefore owns its
 * upgrades. One member today; a union rather than a boolean because the
 * command to print differs per manager, so a second entry adds a case rather
 * than a second field.
 */
export type ManagedBy = "homebrew";

/**
 * The command that actually upgrades THIS install.
 *
 * One definition, because there are now two places that print it and
 * `paddock update` REFUSES inside a Homebrew keg (`src/server/update.ts`) —
 * a stale second copy would tell a brew user to run something that declines.
 * Named from what owns the install, never guessed.
 */
export function upgradeCommand(managedBy: ManagedBy | null): string {
  return managedBy === "homebrew" ? "brew upgrade paddock" : "paddock update";
}

/** What GET /api/health returns. */
export interface HealthBody {
  ok: boolean;
  hostId: string;
  agents: number;
  clients: number;
  herdrConnected: boolean;
  /**
   * The herdr-core backend (the Herdr desktop app's runtime). Optional in the
   * world, required here for the usual reason: a dropped field must be a type
   * error. `detail` is why it is not connected ("demo", "no herdr-core socket
   * found", ...) and `null` when it is.
   */
  core: {
    connected: boolean;
    lastEventAt: number | null;
    generation: number | null;
    version: string | null;
    detail: string | null;
  };
  /**
   * The Herdr desktop app itself (its command socket answers), which is what
   * renaming a space or tab needs. `null` in demo, where there is no app.
   */
  app: { running: boolean } | null;
  /**
   * Epoch ms of the last herdr event. Exposed deliberately: a stuck event stream
   * is otherwise invisible, which is how a comparable system dropped every
   * event while reporting success.
   */
  lastEventAt: number | null;
  /**
   * The notifier's last send failure (a bad token, an unreachable API), or
   * `null` if the most recent attempt succeeded or none has been made yet.
   * Required, not optional: a broken token must be visible within seconds via
   * `/api/health`, and an optional field lets a future edit to `health()`
   * silently drop it with nothing — neither the type checker nor a test —
   * to notice.
   */
  lastNotifyError: string | null;
  /**
   * The running build's own version string (see `@server/version`).
   * Required for the same reason as `lastNotifyError`: an operator debugging
   * a report against "whatever paddock happened to be running" should never
   * have to guess it from a binary that may since have been replaced.
   */
  version: string;
  /**
   * The newest version `checkForUpdate` has seen on GitHub, or `null` if none
   * is known yet or none is newer than `version`. Required, not optional —
   * the same reasoning as `lastNotifyError`: a future edit that drops this
   * field from `health()` must be a type error, not a silently missing key.
   */
  latestKnown: string | null;
  /**
   * The package manager that owns this install, or null for the ordinary case.
   *
   * Exposed because the UPGRADE COMMAND depends on it: `paddock update`
   * refuses inside a Homebrew keg, so anything telling an operator to run it
   * there is wrong. Required rather than optional, for the same reason as
   * `latestKnown` above — a future edit to `health()` that drops it must be a
   * type error, not a silently missing key a phone then reads as "unmanaged".
   */
  managedBy: ManagedBy | null;
  /**
   * The protocol the LIVE herdr reports, or null before it has answered.
   *
   * A fact, not a warning — paddock now accepts a herdr newer than the one it
   * was built against (see `herdr/socket.ts`), so drift is normal and this is
   * how an operator sees it without reading a log. Required for the same reason
   * as `lastNotifyError`: an optional field lets a future edit to `health()`
   * drop it silently, with neither the type checker nor a test to notice.
   */
  herdrProtocol: number | null;
  /**
   * Set when herdr's `agent.list` stopped carrying a field paddock reads — the
   * failure a protocol number never caught, and the one this exists for.
   *
   * `null` is the healthy answer AND the answer when no panes are open, because
   * you cannot conclude a field is gone from zero rows. See `herdr/shape.ts`.
   */
  schemaWarning: string | null;
  /**
   * True only while the tailnet listener is running with the `/api/core`
   * relay enabled. `paddock remote add` reads it to tell a desktop operator
   * whether this host can serve remote terminals. Required, like
   * `lastNotifyError`: a dropped field must be a type error.
   */
  remoteTerminals: boolean;
  /**
   * The remote `paddock remote add` registered here (`remote.json`), and its hc
   * machine's state; `asleep` when hc no longer lists it (Sleep forgot it).
   * `null` when no remote is set. Required, like `lastNotifyError`.
   */
  remote: RemoteHealth | null;
}

/** What hc says of the remote machine, plus `asleep`: not registered at all. */
export type RemoteMachineState = "connected" | "asleep" | "connecting" | "unreachable" | "needs_login";

export interface RemoteHealth {
  machine: string;
  state: RemoteMachineState;
}

/** `POST /api/remote/sleep` and `/wake`. Neither takes a body. */
export type RemoteActionResult = { ok: true; state: "asleep" | "connected" } | { ok: false; detail: string };

export const SECTION_ORDER = ["needs-you", "ready-unseen", "working", "idle"] as const;
export type Section = (typeof SECTION_ORDER)[number];

export function sectionFor(agent: Agent): Section {
  if (agent.state === "blocked" || agent.state === "error") return "needs-you";
  // A core agent carries its own read marker: ready when it has taken a turn
  // the operator has not seen. Without a marker it falls through to the
  // terminal rule below.
  if (agent.origin === "core" && agent.seen !== null && agent.state !== "working") {
    return agent.turn !== null && agent.turn > agent.seen ? "ready-unseen" : "idle";
  }
  // A finish and a block are different urgencies: one wants a decision before
  // work continues, the other is news nobody has read. They shared `needs-you`
  // until now, which let unread news compete with a decision. Once
  // acknowledged, a finish has been dealt with and stops competing with
  // either.
  if (agent.state === "done") return agent.acknowledgedAt === null ? "ready-unseen" : "idle";
  if (agent.state === "working") return "working";
  return "idle";
}

/**
 * The state a row SHOWS, which must agree with the section it sits in.
 *
 * `done` is "finished and not yet read". Once read — a core agent's
 * `herdr.seen` reached its turn, or a herdr agent was dismissed — `sectionFor`
 * files it under Idle, but the raw state stays `done` (herdr-core keeps
 * reporting it). Rendering the raw state put "Finished" under an Idle header,
 * so agents the operator had already opened still read as having news.
 */
export function displayState(agent: Agent): AgentState {
  if (agent.state === "done" && sectionFor(agent) === "idle") return "idle";
  return agent.state;
}

/**
 * THE triage display order (spec §6): section, then most-recently-changed
 * first, then name as a stable tie-break.
 *
 * Exported from the shared contract and used by BOTH sides on purpose. The
 * server sorts its snapshot with it; the client re-sorts after every delta,
 * because merging a delta into a keyed collection preserves each existing
 * entry's original position — so a snapshot-only sort holds for exactly as
 * long as it takes the first delta to arrive, and then decays for the rest of
 * the session. Two copies of this comparison would be free to drift; there is
 * only one.
 */
export function compareAgents(a: Agent, b: Agent): number {
  const sa = SECTION_ORDER.indexOf(sectionFor(a));
  const sb = SECTION_ORDER.indexOf(sectionFor(b));
  if (sa !== sb) return sa - sb;
  if (a.stateSince !== b.stateSince) return b.stateSince - a.stateSince;
  return a.name.localeCompare(b.name);
}

/** The herdr session tree, as read at a single instant. */
export interface SpaceTree {
  spaces: Space[];
  /** Server clock when the snapshot was taken. The UI renders "as of 4s ago"
   *  from this, and the phone's clock is not the server's — the same reason
   *  SettingsView carries `serverNow`. */
  readAt: number;
}

export interface Space {
  spaceId: string;              // herdr workspace_id, or `hc.<id>` for an app space
  label: string | null;
  /** Which backend holds it: terminal herdr, or the Herdr app (herdr-core).
   *  An app space carries the quiet `app` mark, as an app agent does. */
  origin: Origin;
  tabCount: number;
  paneCount: number;
  tabs: Tab[];
}

export interface Tab {
  tabId: string;
  /** herdr returns the tab's NUMBER as a string when no label is set, so an
   *  unlabelled tab arrives as "1". Null here means exactly that: the
   *  operator has never named this tab. See §14.7. */
  label: string | null;
  panes: TreePane[];
}

export interface TreePane {
  paneId: string;
  /** The harness in this pane ("claude", "codex"), or null for a plain shell.
   *  This is the ONLY discriminator between the two cases. */
  harness: string | null;
  /** `agent.list`'s `name`. Null for a shell, and also null for an agent whose
   *  name has been cleared — herdr does not re-derive one. See §14.1. */
  name: string | null;
  /**
   * `terminal_title_stripped`, verbatim — NOT a shell's label, even though it
   * once served as one.
   *
   * For a pane sitting at a prompt, the terminal title IS the prompt
   * (`operator@dev-box:~`), which labels nothing and puts a hostname on a
   * screen an operator may hand to someone or screenshot. A pane with no
   * agent is labelled by its `cwd` instead, falling back to the literal word
   * "shell" (§16.6) — `SpaceRow`'s `shellLabel`, not this field. `title`
   * remains an AGENT pane's fallback label when `name` is null, and is still
   * shown inside the pane's own terminal view, where a prompt is expected
   * output rather than a label.
   */
  title: string | null;
  cwd: string;
  /**
   * Null for a shell, and null is the point.
   *
   * A shell is not `idle`. It has no triage state at all, and inventing one
   * would put it in a section it does not belong in. The same discipline as
   * `stateSinceExact`: do not render a guess as a fact.
   */
  state: AgentState | null;
}

/**
 * `POST /api/tabs/:id/close`'s success body. `label`/`paneCount` are the
 * `Tab` already found on the tree read that validated the id — the route
 * makes no second herdr call to describe what disappeared, so the client
 * gets to say what closed without a refetch.
 */
export interface CloseTabResult extends ActionResult {
  tabId: string;
  label: string | null;
  paneCount: number;
}

/** `POST /api/spaces/:id/close`'s success body. Same reasoning as
 *  `CloseTabResult`, one level up — `tabCount`/`paneCount` are `Space`'s own
 *  fields, already known from the tree read. */
export interface CloseSpaceResult extends ActionResult {
  spaceId: string;
  label: string | null;
  tabCount: number;
  paneCount: number;
}

/**
 * `POST /api/spaces`'s success body — the new space, its first tab, and its
 * first pane, read directly off `workspace.create`'s own envelope (§9.1's
 * correction: there is no second snapshot read to find these ids).
 */
export interface CreateSpaceResult extends ActionResult {
  spaceId: string;
  tabId: string;
  paneId: string;
}

/**
 * `POST /api/spaces/:id/tabs`'s success body — same reasoning one level
 * down, off `tab.create`'s envelope. `root_pane.pane_id` IS the new pane's
 * id; nothing here re-reads the tree to find it.
 */
export interface CreateTabResult extends ActionResult {
  tabId: string;
  paneId: string;
}

/**
 * `POST /api/panes/:id/agent`'s success body.
 *
 * `paneId` is echoed on success the same way `CloseTabResult` echoes what it
 * already knew — the pane the agent started in. A FAILED start is reported
 * through the ordinary `ActionResult.detail` on this same shape (worded to
 * say the pane still exists; see the route), rather than a second response
 * shape — mirroring `/api/panes/:id/text`'s "typed, but not run" precedent.
 */
export interface StartAgentResult extends ActionResult {
  paneId: string;
}

/**
 * `GET /api/harnesses`'s success body — the harness kinds THIS machine has
 * installed (`server.agent_manifests`), for the create sheet's picker. Never
 * hardcoded (§9.3): `AgentStartParams.kind` is a plain string in protocol
 * 20, not an enum, so the only defensible allowlist is what is actually
 * installed.
 */
export interface HarnessesResult extends ActionResult {
  kinds: string[];
}

/**
 * One command an agent's own project offers, for the reply field's
 * autocomplete.
 *
 * Read from the agent's WORKING DIRECTORY, never from the operator's home:
 * `<cwd>/.claude/commands/<name>.md` and `<cwd>/.claude/skills/<name>/SKILL.md`.
 * That
 * choice is why this is per-agent rather than global — two agents in different
 * repositories offer different commands, and paddock already carries `cwd` on
 * every `Agent`, so the list costs no new herdr call.
 *
 * What it deliberately cannot contain: the harness's BUILT-IN commands
 * (`/clear`, `/compact`, `/model`). Those live inside the harness binary and
 * are on no filesystem, which is why Collie ships a hand-curated catalogue
 * instead of enumerating. paddock offers what the project actually declares
 * and does not pretend to know the rest.
 */
export interface AgentCommand {
  /** With its leading slash, as it would be typed. */
  command: string;
  /** First line of the document's frontmatter `description`, or null. */
  description: string | null;
  /**
   * Which layout it came from, shown so an operator can tell one kind from
   * another without opening any of them.
   *
   * `plugin` entries are namespaced in `command` — `/superpowers:brainstorming`,
   * never `/brainstorming` — because that is how the harness accepts them.
   */
  source: "command" | "skill" | "plugin";
}

/**
 * How the file viewer should render a file.
 *
 * Here rather than beside the server's `kindFor`, because it crosses the wire:
 * `POST /api/files` answers with it and the viewer switches on it. Rule 3 —
 * one payload contract, imported by both sides, never redeclared on one.
 */
export type RenderMode = "iframe" | "image" | "text" | "download";

/**
 * One of the account's usage limits, as Claude Code's own `get_usage` reports
 * it: the 5-hour session, the week, and a week scoped to one model.
 */
export interface UsageLimit {
  /** "session", "weekly_all", "weekly_scoped", or another kind as reported. */
  kind: string;
  /** Short, for the strip: "5h", "Week", or the model's name ("Fable"). */
  label: string;
  /** Used, 0-100. */
  percent: number;
  /** When it resets, epoch ms; null when not said. */
  resetsAt: number | null;
  /** The CLI's own word: "normal", "warning", "critical"; passed through. */
  severity: string;
}

/** The account's usage on the machine paddock runs on. */
export interface UsageReport {
  /** "team", "max", "pro"…, or null. */
  plan: string | null;
  limits: UsageLimit[];
  /** When the CLI was asked, epoch ms. */
  readAt: number;
}
