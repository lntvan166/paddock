// Pure model for the paddock-remote mod: grouping, open planning, header state.
// No herdr / gpui-kit imports and no Node/Bun APIs, so the mod (QuickJS) and
// `bun test` can both load it.

/** @typedef {{agentId: string, name: string, task: string, state: string, stateSince: number}} Agent */
/** @typedef {{address: string, argv?: string[] | null, foreground?: {argv?: string[]} | null}} LocalTerminal */

export const GROUPS = ["blocked", "done", "working", "idle"];
export const GROUP_LABELS = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };

/**
 * @param {Agent[]} agents
 * @returns {{state: string, label: string, agents: Agent[]}[]}
 */
export function groupAgents(agents) {
  return GROUPS.map((state) => ({
    state,
    label: GROUP_LABELS[state],
    agents: agents.filter((a) => a.state === state).sort((a, b) => b.stateSince - a.stateSince),
  })).filter((g) => g.agents.length > 0);
}

/**
 * `hc.t7` -> `<machine>/t7`. Nested (`hc.vps/t7`) and non-hc ids cannot be attached.
 * @param {string} agentId
 * @param {string} machine
 * @returns {string | null}
 */
export function attachAddress(agentId, machine) {
  if (!agentId.startsWith("hc.")) return null;
  const terminal = agentId.slice(3);
  if (terminal === "" || terminal.includes("/")) return null;
  return `${machine}/${terminal}`;
}

/**
 * @param {string} agentId
 * @returns {string | null}
 */
export function notOpenableReason(agentId) {
  if (!agentId.startsWith("hc.")) return "not a herdr-core agent";
  if (agentId.slice(3).includes("/")) return "on a machine the remote reaches";
  return null;
}

/** `b` equals the last `b.length` items of `a`. */
function endsWith(a, b) {
  if (!Array.isArray(a) || a.length < b.length) return false;
  const off = a.length - b.length;
  return b.every((v, i) => a[off + i] === v);
}

/**
 * The local terminal for `hc attach <address>`. Herdr wraps a tab's argv in the user's shell
 * (`[shell, "-ic", "\"$@\"; exec \"$0\" -i", shell, "hc", "attach", address]`), so `argv` only
 * ENDS with the attach; what runs now is `foreground.argv`. Live: the attach is the foreground.
 * Stale: the attach ended and the wrapper's `exec "$0" -i` left a shell in the tab. A live match
 * wins over a stale one.
 * @param {LocalTerminal[]} terminals
 * @param {string} address
 * @returns {{terminal: string, live: boolean} | null}
 */
export function findAttachTerminal(terminals, address) {
  const want = ["hc", "attach", address];
  let stale = null;
  for (const t of terminals) {
    const fg = t.foreground?.argv;
    if (Array.isArray(fg) && fg.length === want.length && fg.every((v, i) => v === want[i])) {
      return { terminal: t.address, live: true };
    }
    if (stale === null && endsWith(t.argv, want)) stale = { terminal: t.address, live: false };
  }
  return stale;
}

/**
 * focus: a tab already attached. reattach: a tab whose attach ended (attach again in it).
 * tab: a new tab in the space named `spaceName`. space: that space, made with the tab.
 * @param {{address: string, spaceName: string, spaces: {id: string, name: string}[], terminals: LocalTerminal[]}} o
 */
export function planOpen(o) {
  const argv = ["hc", "attach", o.address];
  const found = findAttachTerminal(o.terminals, o.address);
  if (found?.live) return { kind: "focus", terminal: found.terminal };
  if (found) return { kind: "reattach", terminal: found.terminal, argv };
  const space = o.spaces.find((s) => s.name === o.spaceName);
  if (space) return { kind: "tab", space: space.id, argv };
  return { kind: "space", name: o.spaceName, argv };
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
