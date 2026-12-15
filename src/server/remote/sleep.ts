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
  o: { run: Run; configDir: string; warn: (m: string) => void },
): Promise<RemoteOutcome> {
  const cfg = await readRemoteConfig(o.configDir, o.warn);
  if (cfg === null) return { ok: false, status: 404, detail: NO_REMOTE };
  const machines = await listMachines(o.run);
  if (typeof machines === "string") return { ok: false, status: 502, detail: machines };
  if (!machines.some((m) => m.name === cfg.machine)) return { ok: true, state: "asleep" };
  // The same rule `paddock remote add` keeps: only a machine paddock made may
  // be removed. An ssh machine the operator added under this name since holds
  // their spaces in the Herdr app.
  if (!relayMachines(machines).has(cfg.machine)) {
    return { ok: false, status: 409, detail: `the hc machine named ${cfg.machine} is not a paddock relay; not removing it` };
  }
  const rm = await o.run(["hc", "machine", "rm", cfg.machine, "--json"]);
  if (rm.code === 0) return { ok: true, state: "asleep" };
  // Gone between the list and the rm: what Sleep wanted.
  if (/unknown machine|no (such )?machine|not found/i.test(said(rm))) return { ok: true, state: "asleep" };
  const detail = `hc machine rm ${cfg.machine} failed (exit ${rm.code}): ${said(rm)}`;
  o.warn(`[remote] ${detail}`);
  return { ok: false, status: 502, detail };
}

export async function wakeRemote(
  o: Omit<RemoteOpts, "url" | "name">,
): Promise<RemoteOutcome> {
  const cfg = await readRemoteConfig(o.configDir, o.warn);
  if (cfg === null) return { ok: false, status: 404, detail: NO_REMOTE };
  // runRemoteAdd says a refusal as its last warning; an earlier one (an hc
  // version difference) does not stop it.
  const warned: string[] = [];
  const code = await runRemoteAdd({
    ...o, url: cfg.url, name: cfg.machine,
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
  run: Run; configDir: string; warn: (m: string) => void; now?: () => number; ttlMs?: number;
}): { current(): RemoteHealth | null; refresh(): Promise<RemoteHealth | null> } {
  const now = o.now ?? Date.now;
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
    const machines = await listMachines(o.run);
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

  function refresh(): Promise<RemoteHealth | null> {
    inflight ??= read()
      .then((v) => { value = v; readAt = now(); return v; })
      .finally(() => { inflight = null; });
    return inflight;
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
