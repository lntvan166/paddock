import { readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { relayMachines } from "@server/herdr-core/adapter";
import { writeRecord } from "@server/lifecycle/state";
import type { Run } from "@server/lifecycle/service/types";
import type { CoreMachineView } from "@shared/herdr-core-api";

/**
 * `paddock remote add|rm` — run on the desktop. `add` registers a remote
 * paddock as an hc machine (a full Herdr machine) reached through `paddock pipe`, and writes
 * `remote.json` for the Herdr mod to read. Nothing here opens a herdr socket.
 */
export interface RemoteConfig {
  url: string;
  machine: string;
}

export const remoteConfigFile = (dir: string): string => join(dir, "remote.json");

/** null when absent or not a `{url, machine}` pair of strings (said on `warn`). */
export async function readRemoteConfig(
  dir: string,
  warn: (m: string) => void = console.warn,
): Promise<RemoteConfig | null> {
  const file = remoteConfigFile(dir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    warn(`[remote] cannot read ${file}: ${(e as Error).message}`);
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    warn(`[remote] ${file} ignored: not valid JSON (${(e as Error).message})`);
    return null;
  }
  const o = raw as Record<string, unknown> | null;
  if (typeof o?.url !== "string" || typeof o.machine !== "string" || o.machine === "") {
    warn(`[remote] ${file} ignored: expected {"url": string, "machine": string}`);
    return null;
  }
  return { url: o.url, machine: o.machine };
}

/** The first DNS label, lowercased, anything but `a-z0-9-` turned into `-`. */
export function defaultMachineName(url: string): string {
  const host = new URL(url).hostname;
  return host.split(".")[0]!.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

/**
 * The path `--via` runs. It must have basename `paddock`: this machine's own
 * paddock hides a machine whose target looks like `paddock … pipe`, so it never
 * lists the remote's terminals as its own. A dev checkout (`bun run …`) has no
 * `paddock` on PATH; `process.execPath` is the compiled binary there.
 */
export function resolvePaddockPath(which: string | null, execPath: string): string {
  return which !== null && basename(which) === "paddock" ? which : execPath;
}

/** sh-quote a token only when it has anything outside the safe set, so the plain case stays plain. */
export function shQuote(t: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`;
}

export interface RemoteOpts {
  url: string;
  name?: string;
  run: Run;
  fetch: typeof fetch;
  configDir: string;
  paddockPath: string;
  log: (line: string) => void;
  warn: (line: string) => void;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface Health {
  remoteTerminals?: unknown;
  core?: { version?: unknown } | null;
}

/** Numeric dotted compare; negative when a is older than b. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** `hc machine ls`, or the line that says why it failed. */
async function listMachines(run: Run): Promise<CoreMachineView[] | string> {
  const r = await run(["hc", "machine", "ls", "--json"]);
  if (r.code !== 0) return `hc machine ls failed (exit ${r.code}): ${r.err.trim() || r.out.trim()}`;
  try {
    const j = JSON.parse(r.out) as { machines?: CoreMachineView[] };
    return j.machines ?? [];
  } catch (e) {
    return `hc machine ls printed something that is not JSON (${message(e)})`;
  }
}

export async function runRemoteAdd(o: RemoteOpts): Promise<number> {
  const url = o.url.replace(/\/+$/, "");
  let machine: string;
  try {
    machine = o.name ?? defaultMachineName(url);
  } catch {
    o.warn(`paddock remote: ${o.url} is not a URL`);
    return 1;
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(machine)) {
    o.warn(`paddock remote: '${machine}' is not a usable machine name; use --name (letters, digits, -)`);
    return 1;
  }

  // eslint-disable-next-line no-control-regex
  if (/[\s\x00-\x1f\x7f]/.test(url) || !/^https?:\/\//.test(url)) {
    o.warn(`paddock remote: ${o.url} must be an http(s) URL with no spaces or control characters`);
    return 1;
  }
  // The pipe connects to the origin's /api/core, so a path here would make
  // health and the relay talk to different places.
  const parsed = new URL(url);
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || /[?#]/.test(url)) {
    o.warn(`paddock remote: ${o.url} must be the paddock's address alone (like https://mac.example-team.ts.net), with no path, query or fragment`);
    return 1;
  }
  if (basename(o.paddockPath) !== "paddock") {
    o.warn(
      `paddock remote: this is not the installed paddock (${o.paddockPath}); install paddock on PATH so hc can run \`paddock pipe\``,
    );
    return 1;
  }

  let health: Health;
  try {
    const res = await o.fetch(`${url}/api/health`, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) {
      o.warn(`cannot reach ${url} (/api/health answered ${res.status})`);
      return 1;
    }
    health = (await res.json()) as Health;
  } catch (e) {
    o.warn(`cannot reach ${url} (${message(e)})`);
    return 1;
  }
  if (health.remoteTerminals !== true) {
    o.warn(`${url} does not allow remote terminals. On that machine run: paddock tailscale --allow-remote-terminals`);
    return 1;
  }

  const local = await o.run(["hc", "--version"]);
  if (local.code !== 0) {
    o.warn(`hc is not usable here (exit ${local.code}): ${local.err.trim() || local.out.trim()}`);
    return 1;
  }
  const localVersion = local.out.trim().split(/\s+/).pop() ?? "";
  const remoteVersion = typeof health.core?.version === "string" ? health.core.version : null;
  if (remoteVersion !== null && localVersion !== "" && remoteVersion !== localVersion) {
    const older = compareVersions(localVersion, remoteVersion) < 0 ? "here" : "on the remote";
    o.warn(
      `hc versions differ: ${localVersion} here, ${remoteVersion} on the remote; run \`hc update\` ${older} (the older side)`,
    );
  }

  const machines = await listMachines(o.run);
  if (typeof machines === "string") {
    o.warn(machines);
    return 1;
  }
  const names = new Set(machines.map((m) => m.name));
  // Only a machine this command made may be replaced: an ssh machine the
  // operator added under the same name holds their spaces in the Herdr app.
  const relays = relayMachines(machines);
  if (names.has(machine) && !relays.has(machine)) {
    o.warn(`an hc machine named ${machine} already exists and is not a paddock relay; pass --name <other>`);
    return 1;
  }
  const previous = await readRemoteConfig(o.configDir, o.warn);
  const stale = new Set([machine]);
  if (previous !== null) stale.add(previous.machine);
  for (const name of stale) {
    if (!relays.has(name)) continue;
    const rm = await o.run(["hc", "machine", "rm", name]);
    if (rm.code !== 0) {
      o.warn(`hc machine rm ${name} failed (exit ${rm.code}): ${rm.err.trim() || rm.out.trim()}`);
      return 1;
    }
  }

  const add = await o.run([
    "hc", "machine", "add", "--name", machine,
    "--via", `${shQuote(o.paddockPath)} pipe ${shQuote(url)}`, "--json",
  ]);
  if (add.code !== 0) {
    o.warn(`hc machine add failed (exit ${add.code}): ${add.err.trim() || add.out.trim()}`);
    return 1;
  }
  try {
    await writeRecord(o.configDir, remoteConfigFile(o.configDir), { url, machine } satisfies RemoteConfig);
  } catch (e) {
    o.warn(`added ${machine} to hc but cannot write ${remoteConfigFile(o.configDir)} (${message(e)}); run \`paddock remote rm\` to undo`);
    return 1;
  }
  o.log(`added ${machine} (${url}); its agents show in the Herdr app`);
  return 0;
}

export async function runRemoteRm(
  o: Pick<RemoteOpts, "run" | "configDir" | "log" | "warn">,
): Promise<number> {
  const cfg = await readRemoteConfig(o.configDir, o.warn);
  if (cfg === null) {
    o.log("nothing to remove");
    return 0;
  }
  const machines = await listMachines(o.run);
  if (typeof machines === "string") {
    o.warn(machines);
    return 1;
  }
  if (machines.some((m) => m.name === cfg.machine)) {
    const rm = await o.run(["hc", "machine", "rm", cfg.machine]);
    if (rm.code !== 0) {
      o.warn(`hc machine rm ${cfg.machine} failed (exit ${rm.code}): ${rm.err.trim() || rm.out.trim()}`);
      return 1;
    }
  }
  await rm(remoteConfigFile(o.configDir), { force: true });
  o.log(`removed ${cfg.machine}`);
  return 0;
}
