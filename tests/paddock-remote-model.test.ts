import { expect, test } from "bun:test";
// @ts-expect-error plain JS mod module, no type declarations
import * as model from "../herdr/paddock-remote/mods/paddock-remote/model.js";
import { displayState, sectionFor, type Agent } from "@shared/types";

const {
  groupAgents, attachAddress, notOpenableReason, findAttachTerminal, planOpen, headerState, GROUPS, sectionOf, shownState,
  reattachSteps, configNotice,
} = model;

const agent = (agentId: string, state: string, stateSince: number, name = agentId) => ({ agentId, name, task: "", state, stateSince });

test("groupAgents orders groups, drops empty ones, newest first", () => {
  expect(GROUPS).toEqual(["needs-you", "ready", "working", "idle"]);
  const out = groupAgents([
    agent("hc.t1", "working", 10, "api-refactor"),
    agent("hc.t2", "blocked", 5, "flaky-test-fix"),
    agent("hc.t3", "working", 20, "docs-cleanup"),
  ]);
  expect(out.map((g: any) => g.label)).toEqual(["Needs you", "Working"]);
  expect(out[1].agents.map((a: any) => a.agentId)).toEqual(["hc.t3", "hc.t1"]);
  expect(groupAgents([])).toEqual([]);
});

// The mod cannot import src/shared (QuickJS, no bundler), so it mirrors sectionFor. This table pins
// the mirror to the real thing: a finished core agent whose turn was seen is Idle, not Done.
const core = (state: string, turn: number | null, seen: number | null, acknowledgedAt: number | null = null) =>
  ({ ...agent("hc.t1", state, 1), origin: "core", turn, seen, acknowledgedAt });
const cases = [
  core("done", 280, 278), core("done", 128, 128), core("done", null, null), core("done", 5, null),
  core("idle", 3, 3), core("working", 9, 3), core("blocked", 4, 4), core("error", 1, 1),
  { ...agent("w1:p1", "done", 1), origin: "herdr", turn: null, seen: null, acknowledgedAt: null },
  { ...agent("w1:p1", "done", 1), origin: "herdr", turn: null, seen: null, acknowledgedAt: 7 },
];
const SECTION_TO_GROUP: Record<string, string> = { "needs-you": "needs-you", "ready-unseen": "ready", working: "working", idle: "idle" };

test("sectionOf and shownState agree with paddock's sectionFor and displayState", () => {
  for (const c of cases) {
    expect([c.state, c.turn, c.seen, sectionOf(c)]).toEqual([c.state, c.turn, c.seen, SECTION_TO_GROUP[sectionFor(c as unknown as Agent)]]);
    expect([c.state, c.turn, c.seen, shownState(c)]).toEqual([c.state, c.turn, c.seen, displayState(c as unknown as Agent)]);
  }
});

test("a finished agent whose turn was seen sits under Idle", () => {
  const out = groupAgents([core("done", 280, 278), { ...core("done", 128, 128), agentId: "hc.t7" }]);
  expect(out.map((g: any) => [g.label, g.agents.map((a: any) => a.agentId)])).toEqual([["Done", ["hc.t1"]], ["Idle", ["hc.t7"]]]);
});

test("attachAddress maps hc agents, refuses nested and foreign ids", () => {
  expect(attachAddress("hc.t7", "mac")).toBe("mac/t7");
  expect(attachAddress("hc.vps/t7", "mac")).toBeNull();
  expect(attachAddress("herdr.w1:p2", "mac")).toBeNull();
});

test("attachAddress refuses ids and machines a shell would read as code", () => {
  for (const id of ["hc.t7;rm", "hc.$(x)", "hc.", "", "hc.t7 x", "hc.T7", "hc.7"]) {
    expect(attachAddress(id, "mac")).toBeNull();
  }
  expect(attachAddress("hc.t6r", "mac")).toBe("mac/t6r");
  expect(attachAddress("hc.t7", "mac;x")).toBeNull();
  expect(attachAddress("hc.t7", "")).toBeNull();
});

test("notOpenableReason explains why", () => {
  expect(notOpenableReason("hc.t7")).toBeNull();
  expect(notOpenableReason("hc.vps/t7")).toBe("on a machine the remote reaches");
  expect(notOpenableReason("herdr.w1:p2")).toBe("not a herdr-core agent");
  expect(notOpenableReason("hc.t7;rm")).toBe("unexpected agent id");
  expect(notOpenableReason("hc.$(x)")).toBe("unexpected agent id");
  expect(notOpenableReason("hc.")).toBe("unexpected agent id");
  expect(notOpenableReason("")).toBe("not a herdr-core agent");
});

// The shape Herdr really gives a tab it started: argv wrapped in the user's shell, and what runs
// now in `foreground`. Measured from `terminals()` in the end-to-end check.
const wrapped = (addr: string) => ["/usr/bin/zsh", "-ic", '"$@"; exec "$0" -i', "/usr/bin/zsh", "hc", "attach", addr];
const live = (address: string, addr: string) => ({ address, argv: wrapped(addr), foreground: { argv: ["hc", "attach", addr] } });
const stale = (address: string, addr: string) => ({ address, argv: wrapped(addr), foreground: { argv: ["/usr/bin/zsh", "-i"] } });

const started = (address: string, addr: string, foreground: unknown) => ({ address, argv: wrapped(addr), foreground });

test("findAttachTerminal: a live attach is found by its foreground under the shell wrapper", () => {
  expect(findAttachTerminal([live("t6r", "mac/t7")], "mac/t7")).toEqual({ terminal: "t6r", state: "live" });
});

test("findAttachTerminal: an ended attach that left the wrapper's shell idle is a shell", () => {
  expect(findAttachTerminal([stale("t6r", "mac/t7")], "mac/t7")).toEqual({ terminal: "t6r", state: "shell" });
});

test("findAttachTerminal: no foreground yet is a tab still starting", () => {
  expect(findAttachTerminal([started("a", "mac/t7", null)], "mac/t7")).toEqual({ terminal: "a", state: "starting" });
  expect(findAttachTerminal([{ address: "b", argv: wrapped("mac/t7") }], "mac/t7")).toEqual({ terminal: "b", state: "starting" });
});

test("findAttachTerminal: the wrapper itself in the foreground is still starting, never a shell to type into", () => {
  // Before `hc attach` starts, the foreground is the wrapper: same program as argv[0], but typing
  // into it would queue the line, Enter included, for the attach to forward to the remote agent.
  const fg = { argv: ["/usr/bin/zsh", "-ic", '"$@"; exec "$0" -i', "/usr/bin/zsh", "hc", "attach", "mac/t7"] };
  expect(findAttachTerminal([started("a", "mac/t7", fg)], "mac/t7")).toEqual({ terminal: "a", state: "starting" });
  expect(planOpen({ address: "mac/t7", spaceName: "mac", spaces: [], terminals: [started("a", "mac/t7", fg)] }))
    .toEqual({ kind: "focus", terminal: "a" });
  // Any other run of the same shell is not the idle one either.
  expect(findAttachTerminal([started("b", "mac/t7", { argv: ["/usr/bin/zsh"] })], "mac/t7")).toEqual({ terminal: "b", state: "starting" });
  expect(findAttachTerminal([started("c", "mac/t7", { argv: ["zsh", "-i", "-x"] })], "mac/t7")).toEqual({ terminal: "c", state: "starting" });
  // The idle shell by name, not only by path, is a shell.
  expect(findAttachTerminal([started("d", "mac/t7", { argv: ["zsh", "-i"] })], "mac/t7")).toEqual({ terminal: "d", state: "shell" });
});

test("findAttachTerminal skips a tab running something else in the leftover shell", () => {
  expect(findAttachTerminal([started("a", "mac/t7", { argv: ["vim", "notes.md"] })], "mac/t7")).toBeNull();
  expect(findAttachTerminal([started("a", "mac/t7", { argv: ["ssh", "dev-box"] })], "mac/t7")).toBeNull();
});

test("findAttachTerminal prefers live, then starting, then shell", () => {
  expect(findAttachTerminal([stale("a", "mac/t7"), live("b", "mac/t7")], "mac/t7")).toEqual({ terminal: "b", state: "live" });
  expect(findAttachTerminal([stale("a", "mac/t7"), started("c", "mac/t7", null)], "mac/t7")).toEqual({ terminal: "c", state: "starting" });
});

test("findAttachTerminal: no match for other addresses, extra args, an attach inside another command, or no argv", () => {
  const terminals = [
    live("a", "mac/t8"),
    { address: "b", argv: [...wrapped("mac/t7"), "--ro"], foreground: { argv: ["hc", "attach", "mac/t7", "--ro"] } },
    { address: "c", argv: null, foreground: null },
    { address: "d" },
    // `ssh dev-box hc attach mac/t7` ends with the attach, but not after the wrapper's $0.
    { address: "e", argv: ["/usr/bin/zsh", "-ic", '"$@"; exec "$0" -i', "/usr/bin/zsh", "ssh", "dev-box", "hc", "attach", "mac/t7"], foreground: { argv: ["/usr/bin/zsh", "-i"] } },
  ];
  expect(findAttachTerminal(terminals, "mac/t7")).toBeNull();
  expect(findAttachTerminal([], "mac/t7")).toBeNull();
});

test("planOpen: focus live or starting, reattach an idle shell, else tab in the space, else new space", () => {
  const argv = ["paddock", "attach", "mac/t7"];
  const spaces = [{ id: "s1", name: "work" }, { id: "s2", name: "mac" }];
  const plan = (terminals: unknown[], sp = spaces) => planOpen({ address: "mac/t7", spaceName: "mac", spaces: sp, terminals });
  expect(plan([live("x", "mac/t7")])).toEqual({ kind: "focus", terminal: "x" });
  expect(plan([started("x", "mac/t7", null)])).toEqual({ kind: "focus", terminal: "x" });
  expect(plan([stale("y", "mac/t7")])).toEqual({ kind: "reattach", terminal: "y", argv });
  expect(plan([started("z", "mac/t7", { argv: ["vim"] })])).toEqual({ kind: "tab", space: "s2", argv });
  expect(plan([])).toEqual({ kind: "tab", space: "s2", argv });
  expect(plan([], [spaces[0]!])).toEqual({ kind: "space", name: "mac", argv });
});

test("headerState precedence and lines", () => {
  const base = { config: { url: "https://x" }, health: { remoteTerminals: true }, error: null, machinePresent: true, lastOkAt: null, now: 1_000_000 };
  expect(headerState({ ...base, config: null })).toMatchObject({ kind: "unconfigured" });
  expect(headerState({ ...base, config: null }).line).toContain("paddock remote add");
  const un = headerState({ ...base, error: "timeout", lastOkAt: 1_000_000 - 120_000, health: { remoteTerminals: false } });
  expect(un.kind).toBe("unreachable");
  expect(un.line).toContain("last seen 2m ago");
  expect(headerState({ ...base, error: "timeout" }).kind).toBe("unreachable");
  const off = headerState({ ...base, health: { remoteTerminals: false }, machinePresent: false });
  expect(off.kind).toBe("relay-off");
  expect(off.line).toContain("--allow-remote-terminals");
  expect(headerState({ ...base, machinePresent: false }).kind).toBe("not-connected");
  expect(headerState(base).kind).toBe("ok");
});

test("reattachSteps clears the shell's half-typed line with ctrl+u, then sends the attach", () => {
  expect(reattachSteps("t6r", "'hc' 'attach' 'mac/t7'")).toEqual([
    ["keys", "t6r", "ctrl+u"],
    ["send", "t6r", "'hc' 'attach' 'mac/t7'"],
  ]);
});

test("configNotice shows a remote.json error only while an earlier config is still in use", () => {
  const cfg = { url: "https://mac.example-team.ts.net", machine: "mac" };
  expect(configNotice(cfg, null)).toBeNull();
  expect(configNotice(null, "cannot read remote.json: EACCES")).toBeNull();
  expect(configNotice(cfg, "cannot read remote.json: EACCES"))
    .toBe("cannot read remote.json: EACCES; still using https://mac.example-team.ts.net");
});

test("headerState says sleeping before anything else but a missing config", () => {
  const base = { config: { url: "https://mac.example-team.ts.net", machine: "mac" }, health: null, error: "boom", machinePresent: false, lastOkAt: null, now: 0 };
  expect(headerState({ ...base, sleeping: true })).toEqual({ kind: "sleeping", line: "Asleep: not connected to mac. Wake it to reconnect." });
  expect(headerState({ ...base, sleeping: false }).kind).toBe("unreachable");
  expect(headerState({ ...base, config: null, sleeping: true }).kind).toBe("unconfigured");
});

test("viewOf publishes what another mod needs to draw and open the remote's agents", () => {
  const { viewOf } = model;
  const config = { url: "https://mac.example-team.ts.net", machine: "mac" };
  const head = { kind: "ok", line: "Connected" };
  const agents = [
    { ...core("done", 280, 278), name: "api-refactor", task: "Fix login", stateSince: 5, exact: true },
    { ...core("done", 9, 9), agentId: "hc.t7", name: "docs-cleanup", task: "", stateSince: 9, exact: false },
    { ...core("blocked", 2, 2), agentId: "hc.vps/t2", name: "flaky-test-fix", task: "", stateSince: 1, exact: true },
  ];
  const v = viewOf({ config, head, sleeping: false, busy: false, agents });
  expect(v).toEqual({
    machine: "mac", head, sleeping: false, busy: false,
    agents: [
      { agentId: "hc.vps/t2", name: "flaky-test-fix", task: "", status: "blocked", section: "needs-you", stateSince: 1, exact: true, reason: "on a machine the remote reaches" },
      { agentId: "hc.t1", name: "api-refactor", task: "Fix login", status: "done", section: "ready", stateSince: 5, exact: true, reason: null },
      { agentId: "hc.t7", name: "docs-cleanup", task: "", status: "idle", section: "idle", stateSince: 9, exact: false, reason: null },
    ],
  });
  expect(viewOf({ config: null, head, sleeping: false, busy: false, agents })).toBeNull();
});

test("a tab the mod opens with paddock attach is found live, starting or as a leftover shell", () => {
  const W = ["/usr/bin/zsh", "-ic", '"$@"; exec "$0" -i', "/usr/bin/zsh", "paddock", "attach", "mac/t7"];
  expect(findAttachTerminal([{ address: "p", argv: W, foreground: { argv: ["/path/to/bin/paddock", "attach", "mac/t7"] } }], "mac/t7"))
    .toEqual({ terminal: "p", state: "live" });
  expect(findAttachTerminal([{ address: "p", argv: W, foreground: { argv: ["hc", "attach", "mac/t7"] } }], "mac/t7"))
    .toEqual({ terminal: "p", state: "live" });
  expect(findAttachTerminal([{ address: "p", argv: W, foreground: null }], "mac/t7")).toEqual({ terminal: "p", state: "starting" });
  expect(findAttachTerminal([{ address: "p", argv: W, foreground: { argv: ["/usr/bin/zsh", "-i"] } }], "mac/t7")).toEqual({ terminal: "p", state: "shell" });
  expect(findAttachTerminal([{ address: "p", argv: W, foreground: { argv: ["paddock", "attach", "mac/t8"] } }], "mac/t7")).toBeNull();
});
