import { useEffect, useState } from "react";
import type { RemoteHealth, RemoteMachineState } from "@shared/types";
import { fetchHealth, remoteAction } from "@web/api";

/** The word beside the machine's name. */
const STATE_WORD: Record<RemoteMachineState, string> = {
  connected: "connected",
  connecting: "connecting",
  asleep: "asleep",
  unreachable: "unreachable",
  needs_login: "needs login",
};

/** How often the row re-reads health while mounted: a Wake goes through
 *  `connecting` before `connected`, and nothing else would say so. */
const POLL_MS = 15_000;

/**
 * Sleep / Wake for the remote machine `paddock remote add` registered, on the
 * Agents screen beside the machine switch. Shown only when the server says a
 * remote is set (`health.remote`); the server decides which machine and URL,
 * the button only says which of the two to do.
 *
 * Sleep is offered while hc holds the machine (connected, connecting); Wake
 * when it does not (asleep) or cannot reach it (unreachable: adding it again
 * is the retry). `needs_login` offers neither: the fix is `hc machine login`
 * on this desktop, which no button here can do.
 */
export function RemoteRow({ requestTimeoutMs }: { requestTimeoutMs?: number } = {}) {
  const [remote, setRemote] = useState<RemoteHealth | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load(): Promise<void> {
    try {
      const h = await fetchHealth();
      // An older server has no `remote`: nothing to show.
      setRemote(h.remote ?? null);
    } catch (e) {
      console.info(`paddock: remote row not updated (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(t);
  }, []);

  if (remote === null) return null;

  const verb = remote.state === "connected" || remote.state === "connecting" ? "sleep"
    : remote.state === "asleep" || remote.state === "unreachable" ? "wake" : null;

  async function act(v: "sleep" | "wake") {
    setBusy(true);
    setError(null);
    try {
      await remoteAction(v, fetch, requestTimeoutMs);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      await load();
      setBusy(false);
    }
  }

  return (
    <div className="remote-row" data-field="remote-row">
      <div className="remote-row-line">
        <span className="remote-name">{remote.machine}</span>
        <span className="remote-state" data-state={remote.state}>{STATE_WORD[remote.state]}</span>
        {verb && (
          <button type="button" className="btn" disabled={busy} onClick={() => void act(verb)}>
            {busy ? "…" : verb === "sleep" ? "Sleep" : "Wake"}
          </button>
        )}
      </div>
      {error && <p className="remote-error">{error}</p>}
    </div>
  );
}
