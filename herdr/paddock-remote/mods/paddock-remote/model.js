// Pure model for the paddock-remote mod: grouping, open planning, header state.
// No herdr / gpui-kit imports and no Node/Bun APIs, so the mod (QuickJS) and
// `bun test` can both load it.

/**
 * @typedef {{agentId: string, name: string, task: string, state: string, stateSince: number,
 *   origin?: string, turn?: number | null, seen?: number | null, acknowledgedAt?: number | null}} Agent
 */
/** @typedef {{address: string, argv?: string[] | null, foreground?: {argv?: string[]} | null}} LocalTerminal */

export const GROUPS = ["needs-you", "ready", "working", "idle"];
export const GROUP_LABELS = { "needs-you": "Needs you", ready: "Done", working: "Working", idle: "Idle" };
/** The theme colour each group's heading uses. */
export const GROUP_COLORS = { "needs-you": "blocked", ready: "done", working: "working", idle: "idle" };

/**
 * paddock's `sectionFor` (src/shared/types.ts), which this module cannot import: QuickJS loads it
 * without a bundler. A test holds the two together. `done` is "finished, not yet read": a core
 * agent is read once `herdr.seen` reaches its turn, a herdr agent once it was dismissed.
 * @param {Agent} a
 * @returns {"needs-you" | "ready" | "working" | "idle"}
 */
export function sectionOf(a) {
  if (a.state === "blocked" || a.state === "error") return "needs-you";
  if (a.origin === "core" && a.seen != null && a.state !== "working") {
    return a.turn != null && a.turn > a.seen ? "ready" : "idle";
  }
  if (a.state === "done") return a.acknowledgedAt == null ? "ready" : "idle";
  if (a.state === "working") return "working";
  return "idle";
}

/**
 * paddock's `displayState`: the state a row shows, agreeing with its group.
 * @param {Agent} a
 */
export function shownState(a) {
  return a.state === "done" && sectionOf(a) === "idle" ? "idle" : a.state;
}

/**
 * @param {Agent[]} agents
 * @returns {{state: string, label: string, color: string, agents: Agent[]}[]}
 */
export function groupAgents(agents) {
  return GROUPS.map((state) => ({
    state,
    label: GROUP_LABELS[state],
    color: GROUP_COLORS[state],
    agents: agents.filter((a) => sectionOf(a) === state).sort((a, b) => b.stateSince - a.stateSince),
  })).filter((g) => g.agents.length > 0);
}

// What an address may be made of. It is typed into a shell when a tab is reattached, and the
// agent id comes from the remote, so anything else (`hc.t7;cmd`, `hc.$(cmd)`) is refused.
const TERMINAL_ID = /^t[0-9a-z]+$/;
const MACHINE_NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * `hc.t7` -> `<machine>/t7`. Nested (`hc.vps/t7`), non-hc and malformed ids cannot be attached.
 * @param {string} agentId
 * @param {string} machine
 * @returns {string | null}
 */
export function attachAddress(agentId, machine) {
  if (notOpenableReason(agentId) !== null || !MACHINE_NAME.test(machine)) return null;
  return `${machine}/${agentId.slice(3)}`;
}

/**
 * @param {string} agentId
 * @returns {string | null}
 */
export function notOpenableReason(agentId) {
  if (!agentId.startsWith("hc.")) return "not a herdr-core agent";
  const terminal = agentId.slice(3);
  if (terminal.includes("/")) return "on a machine the remote reaches";
  if (!TERMINAL_ID.test(terminal)) return "unexpected agent id";
  return null;
}

/** The programs a tab may attach with: paddock attach (retries), hc attach (older tabs). */
const ATTACHERS = ["paddock", "hc"];

const base = (p) => String(p).split("/").pop().replace(/^-/, "");

/**
 * The local terminal for `hc attach <address>`.
 *
 * Herdr wraps a tab's argv in the user's shell: `[shell, "-ic", "\"$@\"; exec \"$0\" -i", shell,
 * "hc", "attach", address]`. So `argv` only ENDS with the attach (with the wrapper's `$0`, equal
 * to `argv[0]`, just before it); what runs now is `foreground.argv`. A terminal is:
 * - `live`: the attach is the foreground;
 * - `starting`: started as the attach, and either no foreground is known yet (a tab just opened)
 *   or the foreground is the wrapper itself (`zsh -ic …`, same program as `argv[0]`), which an
 *   interactive shell with a real rc file can stay in for hundreds of ms. Typing then would queue
 *   the line, Enter included, for the attach about to start, which forwards it to the remote
 *   agent: so this is focused, never typed into;
 * - `shell`: started as the attach, which ended; the foreground is exactly what the wrapper's
 *   `exec "$0" -i` leaves, `[argv[0], "-i"]`, an idle shell the attach can be typed into;
 * - skipped: started as the attach, and something else runs now (vim, ssh, ...): never typed into.
 * Preference: live, then starting, then shell.
 * @param {LocalTerminal[]} terminals
 * @param {string} address
 * @returns {{terminal: string, state: "live" | "starting" | "shell"} | null}
 */
export function findAttachTerminal(terminals, address) {
  // A tab runs `paddock attach <address>` (since 0.18.1: retries, closes the tab at the end), or
  // `hc attach <address>` (older tabs). Its foreground is either one, by path or by name.
  const wants = ATTACHERS.map((p) => [p, "attach", address]);
  const same = (a) => Array.isArray(a) && a.length === 3 && ATTACHERS.includes(base(a[0])) && a[1] === "attach" && a[2] === address;
  const RANK = { live: 3, starting: 2, shell: 1 };
  let best = null;
  for (const t of terminals) {
    const fg = t.foreground?.argv;
    let state = null;
    if (same(fg)) state = "live";
    else if (wants.some((want) => startedAsAttach(t.argv, want))) {
      if (!Array.isArray(fg) || fg.length === 0) state = "starting";
      else if (isLeftoverShell(fg, t.argv[0])) state = "shell";
      else if (base(fg[0]) === base(t.argv[0])) state = "starting";
    }
    if (state && (!best || RANK[state] > RANK[best.state])) best = { terminal: t.address, state };
  }
  return best;
}

/** The foreground the wrapper's `exec "$0" -i` leaves: `[shell, "-i"]`, by path or by name. */
function isLeftoverShell(fg, shell) {
  const name = String(shell).split("/").pop();
  return fg.length === 2 && fg[1] === "-i" && (fg[0] === shell || fg[0] === name);
}

/** argv is Herdr's shell wrapper around exactly `want`: it ends with `[$0, ...want]`, $0 = argv[0]. */
function startedAsAttach(argv, want) {
  if (!Array.isArray(argv) || argv.length < want.length + 2) return false;
  const off = argv.length - want.length;
  return argv[off - 1] === argv[0] && want.every((v, i) => argv[off + i] === v);
}

/**
 * focus: a tab attached now, or one still starting. reattach: a tab whose attach ended and left
 * an idle shell (attach again in it). tab: a new tab in the space named `spaceName`. space: that
 * space, made with the tab.
 * @param {{address: string, spaceName: string, spaces: {id: string, name: string}[], terminals: LocalTerminal[]}} o
 */
export function planOpen(o) {
  const argv = ["paddock", "attach", o.address];
  const found = findAttachTerminal(o.terminals, o.address);
  if (found && found.state !== "shell") return { kind: "focus", terminal: found.terminal };
  if (found) return { kind: "reattach", terminal: found.terminal, argv };
  const space = o.spaces.find((s) => s.name === o.spaceName);
  if (space) return { kind: "tab", space: space.id, argv };
  return { kind: "space", name: o.spaceName, argv };
}

/**
 * The `hc` commands that type the attach into a leftover shell, in order. Ctrl-U first kills
 * whatever half-typed line the shell holds, so it cannot become the prefix of the attach; `hc
 * send` then pastes the line and presses Enter. A failed step stops the rest.
 * @param {string} terminal
 * @param {string} line
 * @returns {string[][]}
 */
export function reattachSteps(terminal, line) {
  return [["keys", terminal, "ctrl+u"], ["send", terminal, line]];
}

/**
 * The line under the header when `remote.json` could not be read again while an earlier read is
 * still in use, or null. Without a config the error is the whole block instead.
 * @param {{url: string} | null} config
 * @param {string | null} configError
 * @returns {string | null}
 */
export function configNotice(config, configError) {
  if (!config || !configError) return null;
  return `${configError}; still using ${config.url}`;
}

/** @param {number} ms */
function ago(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/**
 * Precedence: unconfigured > unreachable > relay-off > not-connected > ok.
 * @param {{config: object | null, health: {remoteTerminals?: boolean} | null, error: string | null,
 *   machinePresent: boolean, lastOkAt: number | null, now: number}} o
 * @returns {{kind: "unconfigured" | "unreachable" | "relay-off" | "not-connected" | "ok", line: string}}
 */
export function headerState(o) {
  if (!o.config) return { kind: "unconfigured", line: "No remote set. Run: paddock remote add" };
  // Asleep on purpose: nothing is read and the machine is removed, so no other state applies.
  if (o.sleeping) return { kind: "sleeping", line: `Asleep: not connected to ${o.config.machine}. Wake it to reconnect.` };
  if (o.error) {
    const seen = o.lastOkAt === null ? "never reached" : `last seen ${ago(o.now - o.lastOkAt)}`;
    return { kind: "unreachable", line: `Remote unreachable (${o.error}), ${seen}` };
  }
  if (o.health && o.health.remoteTerminals === false) {
    return { kind: "relay-off", line: "Remote terminals are off. Run on the remote: paddock tailscale --allow-remote-terminals" };
  }
  if (!o.machinePresent) {
    return { kind: "not-connected", line: "Remote not connected as a machine. Run: paddock remote add" };
  }
  return { kind: "ok", line: "Connected" };
}

/**
 * What this mod publishes (shared "paddock-remote.view") so another list, such as a patched
 * agent-cards, can draw the remote's agents as its own rows and open them through this mod's
 * commands. Agents come in group order, newest first; `status` is what a row shows.
 * @param {{config: {url: string, machine: string} | null, head: {kind: string, line: string},
 *   sleeping: boolean, busy: boolean, agents: Agent[]}} o
 */
export function viewOf(o) {
  if (!o.config) return null;
  return {
    machine: o.config.machine,
    head: o.head,
    sleeping: o.sleeping,
    busy: o.busy,
    agents: groupAgents(o.agents).flatMap((g) => g.agents.map((a) => ({
      agentId: a.agentId,
      name: a.name,
      task: a.task,
      status: shownState(a),
      section: g.state,
      stateSince: a.stateSince,
      exact: /** @type {any} */ (a).exact !== false,
      reason: notOpenableReason(a.agentId),
    }))),
  };
}
