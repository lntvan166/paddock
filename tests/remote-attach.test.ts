import { expect, test } from "bun:test";
import { isAttachAddress, runAttach } from "@server/remote/attach";

function harness(codes: number[], env: Record<string, string | undefined> = { HC_TERMINAL_ID: "t6x" }) {
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const lines: string[] = [];
  let i = 0;
  return {
    calls, sleeps, lines,
    deps: {
      spawn: async (argv: string[]) => { calls.push(argv); return codes[i++] ?? 0; },
      sleep: async (ms: number) => { sleeps.push(ms); },
      stderr: (s: string) => { lines.push(s); },
      env,
    },
  };
}

test("isAttachAddress takes machine/tN only", () => {
  expect(isAttachAddress("mac/t7")).toBe(true);
  expect(isAttachAddress("build-box/t1g")).toBe(true);
  for (const bad of ["t7", "mac/x7", "Mac/t7", "mac/t7;rm", "mac/$(x)", "a/b/t7", ""]) expect(isAttachAddress(bad)).toBe(false);
});

test("an attach that ends normally closes its own terminal", async () => {
  const h = harness([0]);
  expect(await runAttach({ address: "mac/t7", ...h.deps })).toBe(0);
  expect(h.calls).toEqual([["hc", "attach", "mac/t7"], ["hc", "kill", "t6x"]]);
  expect(h.sleeps).toEqual([]);
});

test("a lost attach is retried with a growing wait, then the terminal closes", async () => {
  const h = harness([1, 1, 3, 0]);
  expect(await runAttach({ address: "mac/t7", ...h.deps })).toBe(0);
  expect(h.calls).toEqual([
    ["hc", "attach", "mac/t7"], ["hc", "attach", "mac/t7"], ["hc", "attach", "mac/t7"], ["hc", "attach", "mac/t7"],
    ["hc", "kill", "t6x"],
  ]);
  expect(h.sleeps).toEqual([2000, 4000, 8000]);
  expect(h.lines.length).toBe(3);
  expect(h.lines[0]).toContain("mac/t7");
  expect(h.lines[0]).toContain("Ctrl-C");
});

test("the wait stops growing at 30 s", async () => {
  const h = harness([1, 1, 1, 1, 1, 1, 1, 0]);
  await runAttach({ address: "mac/t7", ...h.deps });
  expect(h.sleeps).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000]);
});

test("outside an hc terminal nothing is killed", async () => {
  const h = harness([0], {});
  expect(await runAttach({ address: "mac/t7", ...h.deps })).toBe(0);
  expect(h.calls).toEqual([["hc", "attach", "mac/t7"]]);
});

test("a bad address runs nothing and fails", async () => {
  const h = harness([0]);
  expect(await runAttach({ address: "mac/t7;rm -rf", ...h.deps })).toBe(2);
  expect(h.calls).toEqual([]);
  expect(h.lines[0]).toContain("machine/tN");
});

test("a failing self-kill is said, and still exits 0", async () => {
  const h = harness([0, 5]);
  expect(await runAttach({ address: "mac/t7", ...h.deps })).toBe(0);
  expect(h.lines.at(-1)).toContain("hc kill t6x");
});
