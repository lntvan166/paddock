/**
 * `paddock attach <machine>/<tN>` — what the paddock-remote Herdr mod runs in a
 * tab to show another machine's agent here.
 *
 * `hc attach` alone rides out a short drop (it says "line lost; reconnecting")
 * but gives up when the remote's core is lost for longer, leaving the tab at a
 * bare shell (Herdr runs `exec "$0" -i` after a tab's program), where the
 * person's shell startup can then run anything. So this retries a lost attach
 * with a growing wait, and when the attach ends for real (the remote program
 * exited, or the person detached) it ends its own terminal, which closes the
 * pane: a tab never outlives the agent it shows.
 *
 * `hc attach` exits 0 when it ends normally and non-zero when it could not stay
 * attached; that is the only signal used.
 */

const FIRST_WAIT_MS = 2000;
const MAX_WAIT_MS = 30000;
const ADDRESS = /^[a-z0-9][a-z0-9-]*\/t[0-9a-z]+$/;

/** `mac/t7`: a machine name and a terminal id, nothing a shell would read. */
export function isAttachAddress(address: string): boolean {
  return ADDRESS.test(address);
}

export interface AttachDeps {
  address: string;
  /** Runs argv with this terminal's stdio; resolves to its exit code. */
  spawn: (argv: string[]) => Promise<number>;
  sleep: (ms: number) => Promise<void>;
  stderr: (line: string) => void;
  env: Record<string, string | undefined>;
}

export async function runAttach(o: AttachDeps): Promise<number> {
  if (!isAttachAddress(o.address)) {
    o.stderr(`paddock attach: expected machine/tN (like mac/t7), got '${o.address}'`);
    return 2;
  }
  let wait = FIRST_WAIT_MS;
  for (;;) {
    const code = await o.spawn(["hc", "attach", o.address]);
    if (code === 0) break;
    o.stderr(`[paddock: lost ${o.address} (hc attach exited ${code}); retrying in ${wait / 1000}s, Ctrl-C to stop]`);
    await o.sleep(wait);
    wait = Math.min(wait * 2, MAX_WAIT_MS);
  }
  const self = o.env.HC_TERMINAL_ID;
  if (self) {
    const code = await o.spawn(["hc", "kill", self]);
    if (code !== 0) o.stderr(`paddock attach: could not close this tab (hc kill ${self} exited ${code}); close it by hand`);
  }
  return 0;
}
