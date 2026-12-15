import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultMachineName, shQuote, readRemoteConfig, remoteConfigFile, resolvePaddockPath,
  runRemoteAdd, runRemoteRm,
} from "@server/remote/command";

const URL_ = "https://mac.example-team.ts.net";
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "paddock-remote-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

/** A machine `paddock remote add` made: temporary, reached via `paddock pipe`. */
const relay = (name: string) => ({
  name, host: name, id: `id-${name}`, state: "connected", version: "0.1.23",
  temporary: true, via: true, target: `/usr/bin/paddock pipe ${URL_}`,
});
/** A machine the operator added over ssh. */
const sshMachine = (name: string) => ({
  name, host: name, id: `id-${name}`, state: "connected", version: "0.1.23", target: `ssh://${name}.example-team.ts.net`,
});

function setup(o: {
  health?: unknown; fetchFails?: boolean; machines?: object[]; hcVersion?: string; addCode?: number;
} = {}) {
  const calls: string[][] = [];
  const log: string[] = [];
  const warn: string[] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    const key = argv.slice(0, 3).join(" ");
    if (key === "hc --version") return { code: 0, out: `hc ${o.hcVersion ?? "0.1.23"}\n`, err: "" };
    if (key === "hc machine ls") {
      return { code: 0, out: JSON.stringify({ machines: o.machines ?? [] }), err: "" };
    }
    if (key === "hc machine add") return { code: o.addCode ?? 0, out: "{}", err: o.addCode ? "boom" : "" };
    return { code: 0, out: "", err: "" };
  };
  const fetchFn = (async () => {
    if (o.fetchFails) throw new Error("ECONNREFUSED");
    return new Response(JSON.stringify(o.health ?? {
      remoteTerminals: true, core: { connected: true, version: "0.1.23" },
    }));
  }) as unknown as typeof fetch;
  const opts = {
    url: URL_, run, fetch: fetchFn, configDir: dir, paddockPath: "/usr/bin/paddock",
    log: (l: string) => log.push(l), warn: (l: string) => warn.push(l),
  };
  return { calls, log, warn, opts };
}

test("unreachable health: exit 1, nothing written, hc not run", async () => {
  const s = setup({ fetchFails: true });
  expect(await runRemoteAdd(s.opts)).toBe(1);
  expect(s.warn.join("\n")).toContain(`cannot reach ${URL_}`);
  expect(s.calls).toEqual([]);
  expect(await readRemoteConfig(dir)).toBeNull();
});

test("remoteTerminals false names the flag to run on the remote", async () => {
  const s = setup({ health: { remoteTerminals: false, core: { version: "0.1.23" } } });
  expect(await runRemoteAdd(s.opts)).toBe(1);
  expect(s.warn.join("\n")).toContain("paddock tailscale --allow-remote-terminals");
  expect(s.calls).toEqual([]);
  expect(await readRemoteConfig(dir)).toBeNull();
});

test("success adds a temp machine via paddock pipe and writes remote.json", async () => {
  const s = setup();
  expect(await runRemoteAdd(s.opts)).toBe(0);
  expect(s.calls.at(-1)).toEqual([
    "hc", "machine", "add", "--temp", "--name", "mac",
    "--via", `/usr/bin/paddock pipe ${URL_}`, "--json",
  ]);
  expect(JSON.parse(await readFile(remoteConfigFile(dir), "utf8"))).toEqual({ url: URL_, machine: "mac" });
  expect(s.warn).toEqual([]);
});

test("--name overrides the default machine name", async () => {
  const s = setup();
  expect(await runRemoteAdd({ ...s.opts, name: "build-box" })).toBe(0);
  expect(s.calls.at(-1)).toContain("build-box");
  expect((await readRemoteConfig(dir))?.machine).toBe("build-box");
});

test("an existing paddock relay of the same name is removed first, then added", async () => {
  const s = setup({ machines: [relay("mac")] });
  expect(await runRemoteAdd(s.opts)).toBe(0);
  const verbs = s.calls.map((c) => c.slice(0, 3).join(" "));
  expect(s.calls).toContainEqual(["hc", "machine", "rm", "mac"]);
  expect(verbs.indexOf("hc machine rm")).toBeLessThan(verbs.indexOf("hc machine add"));
});

test("an existing ssh machine of the same name is refused: exit 1, nothing removed, added or written", async () => {
  const s = setup({ machines: [sshMachine("mac")] });
  expect(await runRemoteAdd(s.opts)).toBe(1);
  expect(s.warn.at(-1)).toBe("an hc machine named mac already exists and is not a paddock relay; pass --name <other>");
  const verbs = s.calls.map((c) => c.slice(0, 3).join(" "));
  expect(verbs).not.toContain("hc machine rm");
  expect(verbs).not.toContain("hc machine add");
  expect(await readRemoteConfig(dir)).toBeNull();
});

test("a previous remote.json name now held by an ssh machine is left alone", async () => {
  const s = setup({ machines: [relay("mac")] });
  expect(await runRemoteAdd(s.opts)).toBe(0);
  const t = setup({ machines: [sshMachine("mac")] });
  expect(await runRemoteAdd({ ...t.opts, name: "build-box" })).toBe(0);
  expect(t.calls).not.toContainEqual(["hc", "machine", "rm", "mac"]);
  expect((await readRemoteConfig(dir))?.machine).toBe("build-box");
});

test("a failed hc machine add exits 1 and writes nothing", async () => {
  const s = setup({ addCode: 1 });
  expect(await runRemoteAdd(s.opts)).toBe(1);
  expect(s.warn.join("\n")).toContain("hc machine add failed");
  expect(await readRemoteConfig(dir)).toBeNull();
});

test("differing hc versions warn once, naming both and the older side, and still add", async () => {
  const s = setup({ hcVersion: "0.1.20" });
  expect(await runRemoteAdd(s.opts)).toBe(0);
  expect(s.warn).toHaveLength(1);
  expect(s.warn[0]).toContain("0.1.20");
  expect(s.warn[0]).toContain("0.1.23");
  expect(s.warn[0]).toContain("hc update");
  expect(s.warn[0]).toContain("here");
  expect(await readRemoteConfig(dir)).not.toBeNull();

  const t = setup({ hcVersion: "0.1.30" });
  expect(await runRemoteAdd(t.opts)).toBe(0);
  expect(t.warn[0]).toContain("on the remote");
});

test("rm removes the machine and remote.json", async () => {
  const s = setup({ machines: [relay("mac")] });
  await runRemoteAdd(s.opts);
  s.calls.length = 0;
  expect(await runRemoteRm(s.opts)).toBe(0);
  expect(s.calls).toContainEqual(["hc", "machine", "rm", "mac"]);
  await expect(stat(remoteConfigFile(dir))).rejects.toThrow();
});

test("rm with no remote.json says nothing to remove", async () => {
  const s = setup();
  expect(await runRemoteRm(s.opts)).toBe(0);
  expect(s.log).toEqual(["nothing to remove"]);
  expect(s.calls).toEqual([]);
});

test("defaultMachineName takes the first label, lowercased and sanitised", () => {
  expect(defaultMachineName(URL_)).toBe("mac");
  expect(defaultMachineName("https://My_Box.example.com:8443")).toBe("my-box");
});

test("resolvePaddockPath uses which only when its basename is paddock", () => {
  expect(resolvePaddockPath("/usr/local/bin/paddock", "/x/bun")).toBe("/usr/local/bin/paddock");
  expect(resolvePaddockPath(null, "/x/paddock-bin")).toBe("/x/paddock-bin");
  expect(resolvePaddockPath("/opt/other", "/x/bun")).toBe("/x/bun");
});

test("a paddock path with a space is single-quoted in --via; the plain case is unchanged", async () => {
  const s = setup();
  await runRemoteAdd({ ...s.opts, paddockPath: "/opt/my apps/paddock" });
  expect(s.calls.at(-1)!.join(" ")).toContain(`'/opt/my apps/paddock' pipe ${URL_}`);
  expect(shQuote("a'b")).toBe(`'a'\\''b'`);
});

test("a URL with whitespace or a non-http scheme is refused", async () => {
  const t = setup();
  expect(await runRemoteAdd({ ...t.opts, url: "https://mac.example-team.ts.net/ x" })).toBe(1);
  expect(await runRemoteAdd({ ...t.opts, url: "ftp://mac.example-team.ts.net" })).toBe(1);
  expect(t.calls).toEqual([]);
});

test("a URL with a path, query or fragment is refused with one line; a trailing slash is fine", async () => {
  for (const url of [
    `${URL_}/some/path`, `${URL_}/a;b`, `${URL_}/?x=1`, `${URL_}?`, `${URL_}#top`,
  ]) {
    const t = setup();
    expect(await runRemoteAdd({ ...t.opts, url })).toBe(1);
    expect(t.warn).toHaveLength(1);
    expect(t.warn[0]).toContain("no path, query or fragment");
    expect(t.calls).toEqual([]);
    expect(await readRemoteConfig(dir)).toBeNull();
  }
  const s = setup();
  expect(await runRemoteAdd({ ...s.opts, url: `${URL_}/` })).toBe(0);
  expect(s.calls.at(-1)!.join(" ")).toContain(`pipe ${URL_} --json`);
});

test("a paddockPath whose basename is not paddock is refused, nothing registered", async () => {
  const s = setup();
  expect(await runRemoteAdd({ ...s.opts, paddockPath: "/usr/bin/bun" })).toBe(1);
  expect(s.warn.join("\n")).toContain("install paddock on PATH");
  expect(s.calls).toEqual([]);
});

test("re-adding under a different name removes the machine named in remote.json", async () => {
  const s = setup({ machines: [relay("mac")] });
  await runRemoteAdd(s.opts);
  s.calls.length = 0;
  expect(await runRemoteAdd({ ...s.opts, name: "box" })).toBe(0);
  expect(s.calls).toContainEqual(["hc", "machine", "rm", "mac"]);
  expect((await readRemoteConfig(dir))?.machine).toBe("box");
});
