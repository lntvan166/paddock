import { relayMachines } from "@server/herdr-core/adapter";
import type { Run } from "@server/lifecycle/service/types";
import { readRemoteConfig, runRemoteAdd, type RemoteOpts } from "@server/remote/command";
import type { RemoteHealth, RemoteMachineState } from "@shared/types";
import type { CoreMachineView } from "@shared/herdr-core-api";

/**
 * Sleep and Wake for the remote `paddock remote add` registered, from the PWA.
 *
 * Sleep forgets the hc machine (`hc machine rm`): this desktop disconnects and
 * the terminals keep running on the remote. Wake registers it again through
 * `runRemoteAdd` itself, with the url and name `remote.json` holds. Neither
 * takes anything from the client: the routes have no body, so a request can
 * never point hc at a URL or a machine of its choosing.
 */

export const NO_REMOTE = "no remote set: run paddock remote add <url>";

/** What a route answers. `status` only on a refusal. */
export type RemoteOutcome =
  | { ok: true; state: "asleep" | "connected" }
  | { ok: false; status: 404 | 409 | 502; detail: string };

const said = (r: { out: string; err: string }) => r.err.trim() || r.out.trim();

/** How long one hc call may take before it is given up on. */
export const HC_TIMEOUT_MS = 10_000;

/** Exit code a bounded call reports when it ran over (as `timeout(1)` does). */
export const TIMED_OUT = 124;

/**
 * `run`, bounded: a call that has not answered in `ms` resolves as exit 124
 * with a one-line reason. A hung hc (a stuck daemon) would otherwise leave
 * health on its last reading for ever and Sleep / Wake unanswered. This only
 * stops WAITING; the real runner (`spawnRunWithin`) also kills the child.
 */
export function bounded(run: Run, ms: number): Run {
  return (argv) => new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve({
      code: TIMED_OUT, out: "", err: `\`${argv.slice(0, 3).join(" ")}\` timed out after ${ms / 1000} s`,
    }), ms);
    run(argv).then(
      (r) => { clearTimeout(t); resolve(r); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

/**
 * hc's answer for a name it does not know: `{"error":{"kind":"machine_unknown",
 * ...}}` (exit 4), on stdout or stderr. Parsed, not pattern-matched: "command
 * not found" must never read as a Sleep that worked.
 */
function isMachineUnknown(r: { out: string; err: string }): boolean {
  for (const text of [r.out, r.err]) {
    try {
      const j = JSON.parse(text) as { error?: { kind?: unknown } } | null;
      if (j?.error?.kind === "machine_unknown") return true;
    } catch {
      // Not JSON: not hc's structured error, so not this answer.
      continue;
    }
  }
  return false;
}

/** `hc machine ls`, or the line that says why it failed. */
async function listMachines(run: Run): Promise<CoreMachineView[] | string> {
  const r = await run(["hc", "machine", "ls", "--json"]);
  if (r.code !== 0) return `hc machine ls failed (exit ${r.code}): ${said(r)}`;
  try {
    return (JSON.parse(r.out) as { machines?: CoreMachineView[] }).machines ?? [];
  } catch (e) {
    return `hc machine ls printed something that is not JSON (${e instanceof Error ? e.message : String(e)})`;
  }
}

export async function sleepRemote(
  o: { run: Run; configDir: string; warn: (m: string) => void; timeoutMs?: number },
): Promise<RemoteOutcome> {
  const cfg = await readRemoteConfig(o.configDir, o.warn);
  if (cfg === null) return { ok: false, status: 404, detail: NO_REMOTE };
  const run = bounded(o.run, o.timeoutMs ?? HC_TIMEOUT_MS);
  const machines = await listMachines(run);
  if (typeof machines === "string") return { ok: false, status: 502, detail: machines };
  if (!machines.some((m) => m.name === cfg.machine)) return { ok: true, state: "asleep" };
  // The same rule `paddock remote add` keeps: only a machine paddock made may
  // be removed. An ssh machine the operator added under this name since holds
  // their spaces in the Herdr app.
  if (!relayMachines(machines).has(cfg.machine)) {
    return { ok: false, status: 409, detail: `the hc machine named ${cfg.machine} is not a paddock relay; not removing it` };
  }
  const rm = await run(["hc", "machine", "rm", cfg.machine, "--json"]);
  if (rm.code === 0) return { ok: true, state: "asleep" };
  // Gone between the list and the rm: what Sleep wanted.
  if (isMachineUnknown(rm)) return { ok: true, state: "asleep" };
  const detail = `hc machine rm ${cfg.machine} failed (exit ${rm.code}): ${said(rm)}`;
  o.warn(`[remote] ${detail}`);
  return { ok: false, status: 502, detail };
}

export async function wakeRemote(
  o: Omit<RemoteOpts, "url" | "name"> & { timeoutMs?: number },
): Promise<RemoteOutcome> {
  const cfg = await readRemoteConfig(o.configDir, o.warn);
  if (cfg === null) return { ok: false, status: 404, detail: NO_REMOTE };
  // runRemoteAdd says a refusal as its last warning; an earlier one (an hc
  // version difference) does not stop it.
  const warned: string[] = [];
  const { timeoutMs, ...opts } = o;
  const code = await runRemoteAdd({
    ...opts, run: bounded(o.run, timeoutMs ?? HC_TIMEOUT_MS), url: cfg.url, name: cfg.machine,
    warn: (m) => { warned.push(m); o.warn(m); },
  });
  if (code === 0) return { ok: true, state: "connected" };
  return { ok: false, status: 502, detail: warned.at(-1) ?? `paddock remote add exited ${code}` };
}

const HC_STATES: ReadonlySet<string> = new Set(["connected", "connecting", "unreachable", "needs_login"]);

/**
 * `health.remote`, cached: `/api/health` is synchronous and polled, so it
 * serves the last reading and starts a fresh one when that is older than
 * `ttlMs`. A failing `hc machine ls` reads as `unreachable` and is said once
 * per run of failures, not on every poll.
 */
export function createRemoteStatus(o: {
  run: Run; configDir: string; warn: (m: string) => void; now?: () => number; ttlMs?: number; timeoutMs?: number;
}): {
  current(): RemoteHealth | null;
  refresh(opts?: { fresh?: boolean }): Promise<RemoteHealth | null>;
} {
  const now = o.now ?? Date.now;
  const run = bounded(o.run, o.timeoutMs ?? HC_TIMEOUT_MS);
  const ttl = o.ttlMs ?? 5_000;
  let value: RemoteHealth | null = null;
  let readAt = -Infinity;
  let inflight: Promise<RemoteHealth | null> | null = null;
  let lastWarning: string | null = null;
  const warnOnce = (m: string) => {
    if (m === lastWarning) return;
    lastWarning = m;
    o.warn(m);
  };

  async function read(): Promise<RemoteHealth | null> {
    const cfg = await readRemoteConfig(o.configDir, warnOnce);
    if (cfg === null) return null;
    const machines = await listMachines(run);
    if (typeof machines === "string") {
      warnOnce(`[remote] ${machines}`);
      return { machine: cfg.machine, state: "unreachable" };
    }
    lastWarning = null;
    const m = machines.find((x) => x.name === cfg.machine);
    if (!m) return { machine: cfg.machine, state: "asleep" };
    if (HC_STATES.has(m.state)) return { machine: cfg.machine, state: m.state as RemoteMachineState };
    warnOnce(`[remote] hc reports ${cfg.machine} in a state paddock does not know (${m.state}); shown as unreachable`);
    return { machine: cfg.machine, state: "unreachable" };
  }

  /**
   * One read at a time. `fresh` (after a Sleep or Wake) never joins a read
   * that started BEFORE the change, which would answer with the old state: it
   * waits that one out and reads again.
   */
  function refresh(opts: { fresh?: boolean } = {}): Promise<RemoteHealth | null> {
    if (inflight !== null && !opts.fresh) return inflight;
    const before: Promise<unknown> = inflight ?? Promise.resolve();
    const p: Promise<RemoteHealth | null> = before
      .catch(() => undefined) // that read's own caller sees its failure
      .then(read)
      .then((v) => { value = v; readAt = now(); return v; })
      .finally(() => { if (inflight === p) inflight = null; });
    inflight = p;
    return p;
  }

  return {
    current() {
      if (now() - readAt >= ttl && inflight === null) {
        refresh().catch((e) => warnOnce(`[remote] cannot read the remote's state: ${e instanceof Error ? e.message : String(e)}`));
      }
      return value;
    },
    refresh,
  };
}
