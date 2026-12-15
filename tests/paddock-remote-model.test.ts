import { expect, test } from "bun:test";
// @ts-expect-error plain JS mod module, no type declarations
import * as model from "../herdr/paddock-remote/mods/paddock-remote/model.js";

const { groupAgents, attachAddress, notOpenableReason, findAttachTerminal, planOpen, headerState, GROUPS } = model;

const agent = (agentId: string, state: string, stateSince: number, name = agentId) => ({ agentId, name, task: "", state, stateSince });

test("groupAgents orders groups, drops empty ones, newest first", () => {
  expect(GROUPS).toEqual(["blocked", "done", "working", "idle"]);
  const out = groupAgents([
    agent("hc.t1", "working", 10, "api-refactor"),
    agent("hc.t2", "blocked", 5, "flaky-test-fix"),
    agent("hc.t3", "working", 20, "docs-cleanup"),
  ]);
  expect(out.map((g: any) => g.label)).toEqual(["Needs you", "Working"]);
  expect(out[1].agents.map((a: any) => a.agentId)).toEqual(["hc.t3", "hc.t1"]);
  expect(groupAgents([])).toEqual([]);
});

test("attachAddress maps hc agents, refuses nested and foreign ids", () => {
  expect(attachAddress("hc.t7", "mac")).toBe("mac/t7");
  expect(attachAddress("hc.vps/t7", "mac")).toBeNull();
  expect(attachAddress("herdr.w1:p2", "mac")).toBeNull();
});

test("notOpenableReason explains why", () => {
  expect(notOpenableReason("hc.t7")).toBeNull();
  expect(notOpenableReason("hc.vps/t7")).toBe("on a machine the remote reaches");
  expect(notOpenableReason("herdr.w1:p2")).toBe("not a herdr-core agent");
});

// The shape Herdr really gives a tab it started: argv wrapped in the user's shell, and what runs
// now in `foreground`. Measured from `terminals()` in the end-to-end check.
const wrapped = (addr: string) => ["/usr/bin/zsh", "-ic", '"$@"; exec "$0" -i', "/usr/bin/zsh", "hc", "attach", addr];
const live = (address: string, addr: string) => ({ address, argv: wrapped(addr), foreground: { argv: ["hc", "attach", addr] } });
const stale = (address: string, addr: string) => ({ address, argv: wrapped(addr), foreground: { argv: ["/usr/bin/zsh", "-i"] } });

test("findAttachTerminal: a live attach is found by its foreground under the shell wrapper", () => {
  expect(findAttachTerminal([live("t6r", "mac/t7")], "mac/t7")).toEqual({ terminal: "t6r", live: true });
});

test("findAttachTerminal: an ended attach (a shell left in the tab) is stale", () => {
  expect(findAttachTerminal([stale("t6r", "mac/t7")], "mac/t7")).toEqual({ terminal: "t6r", live: false });
});

test("findAttachTerminal prefers a live match over a stale one", () => {
  expect(findAttachTerminal([stale("a", "mac/t7"), live("b", "mac/t7")], "mac/t7")).toEqual({ terminal: "b", live: true });
});

test("findAttachTerminal: no match for other addresses, extra args, or no argv", () => {
  const terminals = [
    live("a", "mac/t8"),
    { address: "b", argv: [...wrapped("mac/t7"), "--ro"], foreground: { argv: ["hc", "attach", "mac/t7", "--ro"] } },
    { address: "c", argv: null, foreground: null },
    { address: "d" },
  ];
  expect(findAttachTerminal(terminals, "mac/t7")).toBeNull();
  expect(findAttachTerminal([], "mac/t7")).toBeNull();
});

test("planOpen: focus a live attach, reattach a stale one, else tab in the space, else new space", () => {
  const argv = ["hc", "attach", "mac/t7"];
  const spaces = [{ id: "s1", name: "work" }, { id: "s2", name: "mac" }];
  expect(planOpen({ address: "mac/t7", spaceName: "mac", spaces, terminals: [live("x", "mac/t7")] }))
    .toEqual({ kind: "focus", terminal: "x" });
  expect(planOpen({ address: "mac/t7", spaceName: "mac", spaces, terminals: [stale("y", "mac/t7")] }))
    .toEqual({ kind: "reattach", terminal: "y", argv });
  expect(planOpen({ address: "mac/t7", spaceName: "mac", spaces, terminals: [] }))
    .toEqual({ kind: "tab", space: "s2", argv });
  expect(planOpen({ address: "mac/t7", spaceName: "mac", spaces: [spaces[0]], terminals: [] }))
    .toEqual({ kind: "space", name: "mac", argv });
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
