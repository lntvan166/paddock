import { carryAcknowledged, type Agent, type AgentState, type MachineScope } from "@shared/types";
import type { CoreEvent, CoreMachineView, CoreStatus, CoreTerminal } from "@shared/herdr-core-api";
import type { HerdrAgentSession } from "@shared/herdr-api";
import { coreId } from "@shared/origin";

/**
 * The only place a herdr-core terminal becomes a paddock `Agent`. Mirrors
 * `herdr/adapter.ts`: all field mapping lives here, so a protocol change
 * touches this file and `socket.ts` and nothing else.
 */

const KNOWN_STATES: ReadonlySet<string> = new Set(["idle", "working", "done", "blocked", "error"]);

/** Status words already reported, so a new word is logged once, not per event. */
const loggedUnknown = new Set<string>();

/**
 * The program's own word, narrowed to a state paddock renders. The API only
 * grows, so an unknown word is tolerated as `idle` (the one state that never
 * raises an alarm or hides an agent) and said once at INFO, never silently.
 */
export function toState(word: string): AgentState {
  if (KNOWN_STATES.has(word)) return word as AgentState;
  if (!loggedUnknown.has(word)) {
    loggedUnknown.add(word);
    console.info(`herdr-core: unknown status word "${word}", treating as idle`);
  }
  return "idle";
}

/** `claude-code` is what Claude Code reports; paddock's harness id is `claude`. */
export function toHarness(app: string | undefined): string {
  if (!app) return "";
  return app === "claude-code" ? "claude" : app;
}

/** "api-space / 1" is the app's `where` label: the space name, then the tab. */
export function spaceLabel(labels: Record<string, string>): string | null {
  const where = labels["where"];
  if (!where) return null;
  const i = where.indexOf(" / ");
  return (i === -1 ? where : where.slice(0, i)) || null;
}

/**
 * What the app calls an unnamed agent: its tab, from `where`. A tab the
 * operator never named is known by its number ("gt / 2"), which alone is no
 * name, so it is said with its space ("gt 2"); the first tab is the space
 * alone ("gt / 1" is "gt").
 */
export function tabName(labels: Record<string, string>): string | null {
  const where = labels["where"];
  if (!where) return null;
  const i = where.indexOf(" / ");
  if (i === -1) return null;
  const tab = where.slice(i + 3).trim();
  if (!tab) return null;
  if (!/^\d+$/.test(tab)) return tab;
  // The FIRST tab is just its space: a list of "personal 1", "hermesmax 1",
  // "shopify-indie-app 1", one tab each, read as noise, reported from use.
  // Tab 2 on keeps its number, so two unnamed tabs of a space still differ.
  return tab === "1" ? where.slice(0, i) : `${where.slice(0, i)} ${tab}`;
}

/** The agent's own name, else its tab's, else its address — never its folder. */
function nameOf(t: Pick<CoreTerminal, "name" | "address">, labels: Record<string, string>): string {
  return t.name ?? tabName(labels) ?? t.address;
}

/**
 * Whether a terminal lives on a machine the Herdr app ADDED (over SSH), not
 * on this one. herdr-core says so itself: it lists this machine's terminals by
 * bare address (`t7`) and an added machine's as `machine/t7`, the machine
 * being one of `terminal.list`'s `machines`; its events carry the same
 * `machine/t7` in `terminal` and the name in `machine`. Never inferred from
 * `cwd`: two machines can hold the same path, and one machine many.
 */
export function isRemoteTerminal(address: string, machine?: string | null): boolean {
  return (machine !== undefined && machine !== null && machine !== "") || address.includes("/");
}

/** The added machine's name from a `machine/t7` address; null on this machine. */
export function machineOf(address: string): string | null {
  const i = address.indexOf("/");
  return i === -1 ? null : address.slice(0, i);
}

const MIRROR_MACHINE = /^[a-z0-9][a-z0-9-]*$/;
const MIRROR_TERMINAL = /^t[0-9a-z]+$/;

/**
 * Whether a terminal on THIS machine is a tab mirroring another machine's
 * terminal: its argv ends `hc attach <machine>/<t>` (the paddock-remote mod).
 * Either those three words alone, or the Herdr tab wrapper
 * `[shell, "-ic", "…", shell, "hc", "attach", "mac/t7"]`, recognised by the
 * word before `hc` repeating argv[0]. That word must be a DIFFERENT element
 * from argv[0]: in `["ssh", "hc", "attach", …]` it is argv[0] itself, which
 * proves nothing, and `ssh box hc attach …` is not a tab of this machine.
 * argv is fixed when the terminal starts, so this is read where the record is
 * built and never patched by an event.
 */
export function mirrorOf(argv: readonly string[] | undefined): { machine: string; terminal: string } | null {
  if (!argv || argv.length < 3) return null;
  const n = argv.length;
  // `hc attach`, or `paddock attach` (which runs hc attach with retries; what
  // the paddock-remote mod opens since 0.18.1).
  if ((argv[n - 3] !== "hc" && argv[n - 3] !== "paddock") || argv[n - 2] !== "attach") return null;
  if (n !== 3 && !(n >= 5 && argv[n - 4] === argv[0])) return null;
  const target = argv[n - 1]!;
  const i = target.indexOf("/");
  if (i === -1) return null;
  const machine = target.slice(0, i);
  const terminal = target.slice(i + 1);
  if (!MIRROR_MACHINE.test(machine) || !MIRROR_TERMINAL.test(terminal)) return null;
  return { machine, terminal };
}

/**
 * Machines reached through `paddock pipe`: a machine whose `--via` command is
 * paddock itself (temporary or, since 0.18.3, a full Herdr machine), i.e.
 * another paddock's relay. That machine's own paddock already lists and
 * announces its terminals; this one lists them too (the operator's phone may
 * use only this one), each marked as that machine's (`relayMirror`), so the
 * dashboard files them under it and the notifier leaves them alone.
 */
export function relayMachines(machines: readonly CoreMachineView[]): ReadonlySet<string> {
  return new Set(
    machines
      .filter((m) => m.via === true && /\bpaddock\b.*\bpipe\b/.test(m.target))
      .map((m) => m.name),
  );
}

/**
 * The `Agent.mirrorOf` of a terminal at `address`: `{ machine, terminal }`
 * when it lives on a relay machine (`relayMachines`), else null. The same
 * field a local `paddock attach` tab carries, so both kinds share the
 * dashboard's machine sections and the notifier's skip.
 */
export function relayMirror(address: string, relays: ReadonlySet<string>): { machine: string; terminal: string } | null {
  const machine = machineOf(address);
  if (machine === null || !relays.has(machine)) return null;
  return { machine, terminal: address.slice(machine.length + 1) };
}

/** Whether `scope` shows a terminal at `address` (on `machine`, if said). */
export function inScope(scope: MachineScope, address: string, machine?: string | null): boolean {
  return scope === "all" || !isRemoteTerminal(address, machine);
}

/**
 * The label the Revive mod (herdr-app) writes with a Claude Code session's
 * id, taken from Claude Code's own hook. herdr-core itself does not say which
 * session a terminal holds, so this is the one place to learn it; a terminal
 * without it keeps the screen's history, as every app agent did before.
 */
export const REVIVE_SESSION = "revive.session";
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Claude Code session whose journal holds this terminal's conversation,
 * or null. Only on THIS machine: a journal is a file on this disk, and an
 * added machine's agent writes its own on its own disk.
 */
export function coreJournalSession(
  address: string, labels: Record<string, string>, harness: string,
): HerdrAgentSession | null {
  if (harness !== "claude" || isRemoteTerminal(address)) return null;
  const id = labels[REVIVE_SESSION];
  if (!id || !SESSION_ID.test(id)) return null;
  return { agent: "claude", kind: "id", source: "revive", value: id };
}

/** Raw space id for a terminal the app has not put in a space. */
export const CORE_UNGROUPED = "ungrouped";

/** Never an empty raw id: a terminal without a space label is "ungrouped". */
function workspaceIdOf(labels: Record<string, string>): string {
  return coreId(labels["herdr.space"] || CORE_UNGROUPED);
}

function toSeen(labels: Record<string, string>): number | null {
  const raw = labels["herdr.seen"];
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function taskOf(status: CoreStatus, fallback: string): string {
  return status.msg || status.title || fallback;
}

/**
 * Normalize one terminal record. Null for anything that is not a live agent
 * with its own pane. `name` falls back to the tab, then the address, and never
 * to `basename(cwd)`: agents share working directories, and every row would
 * read the same.
 */
export function toCoreAgent(t: CoreTerminal, hostId: string): Agent | null {
  if (t.state !== "live") return null;
  const status = t.status;
  if (!status) return null; // never reported: a shell, not an agent
  // A sub-agent without a tab has no pane to show: out of v1.
  if (t.parent && t.labels["herdr.tab"] === undefined) return null;

  const stateSince = t.status_ms ?? t.created_ms;
  return {
    hostId,
    agentId: coreId(t.address),
    name: nameOf(t, t.labels),
    task: taskOf(status, t.title || ""),
    state: toState(status.state),
    workspaceId: workspaceIdOf(t.labels),
    workspaceLabel: spaceLabel(t.labels),
    cwd: t.cwd,
    harness: toHarness(status.app),
    stateSince,
    stateSinceExact: true,
    updatedAt: stateSince,
    acknowledgedAt: null,
    hasJournal: coreJournalSession(t.address, t.labels, toHarness(status.app)) !== null,
    origin: "core",
    turn: t.turn ?? null,
    seen: toSeen(t.labels),
    machine: machineOf(t.address),
    // Only THIS machine's tab is a mirror: an added machine's terminal is
    // already filed under that machine.
    mirrorOf: isRemoteTerminal(t.address) ? null : mirrorOf(t.argv),
  };
}

export interface CoreEventContext {
  /** Needed only when an event creates an agent from nothing. */
  hostId?: string;
  now?: number;
}

/**
 * Apply one event to the agent it concerns (`prev`, or null when the terminal
 * is not currently an agent). Returns the new agent, or null when the terminal
 * is not (or no longer) an agent.
 *
 * `record` is the caller's full, current terminal record. It is how a terminal
 * that was never an agent becomes one (`created`, `restarted`, a `labels`
 * event that newly matches, a first `status`): without prev there is nothing
 * to patch. Event types this generation does not know leave `prev` alone.
 */
export function applyCoreEvent(
  prev: Agent | null,
  e: CoreEvent,
  record?: CoreTerminal,
  ctx: CoreEventContext = {},
): Agent | null {
  // A host is never guessed: with no prev to inherit from, the caller says.
  // Resolved lazily so events that create nothing (removed, finished) need none.
  const host = (): string => {
    const h = ctx.hostId ?? prev?.hostId;
    if (h === undefined) {
      throw new Error(`applyCoreEvent: ctx.hostId is required to build an agent for ${e.terminal ?? "an unknown terminal"} without a previous agent`);
    }
    return h;
  };
  const now = ctx.now ?? Date.now();
  switch (e.type) {
    case "created":
    case "restarted":
      return toCoreAgent((e as Extract<CoreEvent, { type: "created" }>).data, host());
    case "removed":
    case "finished":
      return null;
    case "status": {
      const { status } = (e as Extract<CoreEvent, { type: "status" }>).data;
      if (!status) return null; // cleared: no longer an agent
      if (!prev) return record ? toCoreAgent(record, host()) : null;
      const state = toState(status.state);
      return {
        ...prev,
        state,
        task: taskOf(status, prev.task),
        harness: status.app ? toHarness(status.app) : prev.harness,
        stateSince: state === prev.state ? prev.stateSince : now,
        stateSinceExact: true,
        updatedAt: now,
        acknowledgedAt: carryAcknowledged(prev, state),
      };
    }
    case "turn": {
      if (!prev) return null;
      return { ...prev, turn: (e as Extract<CoreEvent, { type: "turn" }>).data.turn, updatedAt: now };
    }
    case "labels": {
      const { labels, record: matched } = (e as Extract<CoreEvent, { type: "labels" }>).data;
      if (matched) return toCoreAgent(matched, host());
      if (!prev) return record ? toCoreAgent(record, host()) : null;
      return {
        ...prev,
        // A tab rename reaches an unnamed agent here. Without the record the
        // agent's own name is unknown, so the name it has stands.
        name: record ? nameOf(record, labels) : prev.name,
        workspaceId: workspaceIdOf(labels),
        workspaceLabel: spaceLabel(labels),
        seen: toSeen(labels),
        // Revive labels the session after the agent has started.
        hasJournal: coreJournalSession(e.terminal ?? "", labels, prev.harness) !== null,
        updatedAt: now,
      };
    }
    default:
      return prev;
  }
}
