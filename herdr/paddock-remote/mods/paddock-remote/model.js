// Pure model for the paddock-remote mod: grouping, open planning, header state.
// No herdr / gpui-kit imports and no Node/Bun APIs, so the mod (QuickJS) and
// `bun test` can both load it.

/** @typedef {{agentId: string, name: string, task: string, state: string, stateSince: number}} Agent */
/** @typedef {{address: string, argv?: string[]}} LocalTerminal */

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

/**
 * The local terminal already running exactly `hc attach <address>`.
 * @param {LocalTerminal[]} terminals
 * @param {string} address
 * @returns {string | null}
 */
export function findAttachTerminal(terminals, address) {
  const want = ["hc", "attach", address];
  for (const t of terminals) {
    const argv = t.argv;
    if (argv && argv.length === want.length && argv.every((v, i) => v === want[i])) return t.address;
  }
  return null;
}

/**
 * @param {{address: string, spaceName: string, spaces: {id: string, name: string}[], terminals: LocalTerminal[]}} o
 */
export function planOpen(o) {
  const existing = findAttachTerminal(o.terminals, o.address);
  if (existing !== null) return { kind: "focus", terminal: existing };
  const argv = ["hc", "attach", o.address];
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
