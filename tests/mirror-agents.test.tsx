// FIRST: React reads `document` at import time — see tests/terminal-render.test.tsx.
import "./support/dom";

import { afterEach, expect, test } from "bun:test";
import { mirrorOf, toCoreAgent } from "@server/herdr-core/adapter";
import { Dashboard } from "@web/components/Dashboard";
import { mirrorGroups, unmirrored } from "@web/components/Section";
import { useStore, type ClientState } from "@web/store";
import type { CoreTerminal } from "@shared/herdr-core-api";
import fixtures from "./fixtures/core-terminals.json";
import { agent, render, settle, stubFetch, textsOf, unmount } from "./support/render";

/**
 * Another machine's agents, opened here as `hc attach <machine>/<t>` tabs.
 * Claude Code inside such a tab still reports its status, so THIS core lists
 * the attach terminal as an agent. paddock files those rows under the
 * machine's own section and never counts them as this machine's.
 */

const SHELL = "/bin/zsh";
const WRAP = [SHELL, "-ic", "\"$@\"; exec \"$0\" -i", SHELL];

test("the Herdr tab wrapper around hc attach is a mirror", () => {
  expect(mirrorOf([...WRAP, "hc", "attach", "mac/t7"])).toEqual({ machine: "mac", terminal: "t7" });
});

test("a bare hc attach is a mirror", () => {
  expect(mirrorOf(["hc", "attach", "build-box/t1a"])).toEqual({ machine: "build-box", terminal: "t1a" });
});

test("anything else is not a mirror", () => {
  expect(mirrorOf(undefined)).toBeNull();
  expect(mirrorOf([])).toBeNull();
  expect(mirrorOf(["claude"])).toBeNull();
  // ssh runs hc on ANOTHER box: not a tab of this one.
  expect(mirrorOf(["ssh", "box", "hc", "attach", "x/t1"])).toBeNull();
  // Four words: the word before `hc` IS argv[0], which proves nothing.
  expect(mirrorOf(["ssh", "hc", "attach", "x/t1"])).toBeNull();
  // A wrapper whose repeated word is not the shell it started.
  expect(mirrorOf([SHELL, "-ic", "x", "/bin/bash", "hc", "attach", "mac/t7"])).toBeNull();
  // A bare address is this machine's own terminal.
  expect(mirrorOf(["hc", "attach", "t7"])).toBeNull();
  expect(mirrorOf(["hc", "attach", "Mac/t7"])).toBeNull();
  expect(mirrorOf(["hc", "attach", "mac/x7"])).toBeNull();
  expect(mirrorOf(["hc", "attach", "mac/t7", "--extra"])).toBeNull();
  expect(mirrorOf(["hc", "observe", "mac/t7"])).toBeNull();
});

test("toCoreAgent marks a mirror tab, and only a mirror tab", () => {
  const f = fixtures as unknown as Record<string, CoreTerminal>;
  const mirror = toCoreAgent({ ...f.reporting!, argv: [...WRAP, "hc", "attach", "mac/t7"] }, "dev-box")!;
  expect(mirror.mirrorOf).toEqual({ machine: "mac", terminal: "t7" });
  expect(toCoreAgent(f.reporting!, "dev-box")!.mirrorOf).toBeNull();
  // An added machine's terminal is not THIS machine's tab.
  const added = toCoreAgent({ ...f.reporting!, address: "box/t3", argv: ["hc", "attach", "mac/t7"] }, "dev-box")!;
  expect(added.mirrorOf).toBeNull();
});

const M = { machine: "mac", terminal: "t7" };

test("mirrors leave the local list and group by machine, in triage order", () => {
  const local = agent({ agentId: "hc.t1", name: "api-refactor", origin: "core" });
  const idle = agent({ agentId: "hc.t2", name: "docs-cleanup", state: "idle", stateSince: 9, mirrorOf: M });
  const blocked = agent({ agentId: "hc.t3", name: "flaky-test-fix", state: "blocked", stateSince: 1, mirrorOf: M });
  const other = agent({ agentId: "hc.t4", name: "schema-migration", mirrorOf: { machine: "build-box", terminal: "t2" } });
  const all = [idle, local, other, blocked];
  expect(unmirrored(all).map((a) => a.name)).toEqual(["api-refactor"]);
  expect(mirrorGroups(all).map((g) => [g.machine, g.agents.map((a) => a.name)])).toEqual([
    ["build-box", ["schema-migration"]],
    ["mac", ["flaky-test-fix", "docs-cleanup"]],
  ]);
});

const REAL_CONNECT = useStore.getState().connect;
const REAL_FETCH = globalThis.fetch;
const INITIAL: Partial<ClientState> = {
  agents: [], hostId: null, connected: false, lastMessageAt: null,
  build: null, updateAvailable: false, latestKnown: null, managedBy: null, treeStaleAt: 0,
};

afterEach(async () => {
  await unmount();
  useStore.setState({ ...INITIAL, connect: REAL_CONNECT });
  globalThis.fetch = REAL_FETCH;
});

test("the dashboard files a mirror under its machine, never under Needs you", async () => {
  globalThis.fetch = stubFetch({}).fn as typeof fetch;
  useStore.setState({
    connect: () => {}, connected: true, lastMessageAt: Date.now(),
    agents: [
      agent({ agentId: "hc.t1", name: "api-refactor", state: "working", origin: "core" }),
      agent({ agentId: "hc.t9", name: "flaky-test-fix", state: "blocked", origin: "core", mirrorOf: M }),
    ],
  });
  const host = await render(<Dashboard />);
  await settle();
  const heads = textsOf(host, ".sec-head");
  expect(heads).toEqual(["Working1", "mac1"]);
  // Not counted as this machine's: nothing here needs the operator.
  expect(textsOf(host, ".finding")[0]).toContain("Nothing needs you");
  expect(textsOf(host, ".finding")[0]).not.toContain("flaky-test-fix");
  // The row is a real one, which opens the agent like any other.
  const mac = [...host.querySelectorAll("section")].find((s) => s.querySelector(".sec-head")?.textContent?.startsWith("mac"))!;
  expect(mac.textContent).toContain("flaky-test-fix");
});

test("mirrorOf also reads the paddock attach tab the mod opens now", () => {
  expect(mirrorOf([...WRAP, "paddock", "attach", "mac/t7"])).toEqual({ machine: "mac", terminal: "t7" });
  expect(mirrorOf(["paddock", "attach", "mac/t7"])).toEqual({ machine: "mac", terminal: "t7" });
  expect(mirrorOf(["ssh", "box", "paddock", "attach", "mac/t7"])).toBeNull();
  expect(mirrorOf([...WRAP, "paddock", "pipe", "mac/t7"])).toBeNull();
});

test("a relay machine's agent, listed by address, is filed under that machine like a mirror tab", async () => {
  // The supervisor marks every agent of a machine reached through
  // `paddock pipe` with `mirrorOf`, so it needs nothing of its own here.
  globalThis.fetch = stubFetch({}).fn as typeof fetch;
  useStore.setState({
    connect: () => {}, connected: true, lastMessageAt: Date.now(),
    agents: [
      agent({ agentId: "hc.t1", name: "docs-cleanup", state: "working", origin: "core" }),
      agent({ agentId: "hc.mac/t17", name: "api-refactor", state: "blocked", origin: "core", machine: "mac", mirrorOf: { machine: "mac", terminal: "t17" } }),
    ],
  });
  const host = await render(<Dashboard />);
  await settle();
  expect(textsOf(host, ".sec-head")).toEqual(["Working1", "mac1"]);
  expect(textsOf(host, ".finding")[0]).toContain("Nothing needs you");
});
