/**
 * The account's usage limits, from Claude Code's own CLI: one `get_usage`
 * control request to `claude -p`, the way the herdr-app `usage-limits` mod
 * reads them. The CLI authenticates itself; paddock reads no token and no
 * credential file, sends no prompt and starts no turn (`--safe-mode` keeps
 * hooks, MCP servers and customisations out of it).
 *
 * Measured 2026-12-03 (Claude Code 2.1.335): the reply's
 * `response.response.rate_limits.limits` lists `session` (5 hours),
 * `weekly_all`, and `weekly_scoped` with `scope.model.display_name` ("Fable"),
 * each with `percent`, `resets_at` (ISO) and `severity`.
 */
import type { UsageLimit, UsageReport } from "@shared/types";

/** The request, as one stream-json line. */
const REQUEST = JSON.stringify({
  type: "control_request",
  request_id: "paddock-usage",
  request: { subtype: "get_usage", skip_behaviors: true },
}) + "\n";

/** The CLI answers in about a second; past this it is not going to. */
const CLI_TIMEOUT_MS = 15_000;

/** Parse the CLI's output (stream-json lines) into a report, or throw why not. */
export function parseUsage(output: string, now: number): UsageReport {
  let reply: any = null;
  for (const line of output.split("\n")) {
    if (!line.includes("control_response")) continue;
    try { reply = JSON.parse(line); break; } catch { /* a partial line: keep looking */ }
  }
  if (!reply) throw new Error("the claude CLI did not answer the usage request");
  const res = reply.response ?? {};
  if (res.subtype !== "success") throw new Error(String(res.error ?? "the claude CLI could not read usage"));
  const body = res.response ?? {};
  const list: any[] = Array.isArray(body.rate_limits?.limits) ? body.rate_limits.limits : [];
  const limits: UsageLimit[] = list
    .filter((l) => l && typeof l.percent === "number")
    .map((l) => ({
      kind: String(l.kind ?? "limit"),
      label: labelOf(l),
      percent: l.percent,
      resetsAt: toEpoch(l.resets_at),
      severity: String(l.severity ?? "normal"),
    }));
  return { plan: typeof body.subscription_type === "string" ? body.subscription_type : null, limits, readAt: now };
}

function labelOf(l: any): string {
  if (l.kind === "session") return "5h";
  if (l.kind === "weekly_all") return "Week";
  const model = l.scope?.model?.display_name;
  if (typeof model === "string" && model !== "") return model;
  return String(l.kind ?? "limit").replace(/_/g, " ");
}

function toEpoch(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

/** Ask the CLI once: its stdout until the reply shows, then it is stopped. */
export async function runClaudeUsage(bin: string): Promise<string> {
  const proc = Bun.spawn(
    [bin, "-p", "--safe-mode", "--no-session-persistence", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
    { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  );
  proc.stdin.write(REQUEST);
  proc.stdin.flush();
  const timer = setTimeout(() => proc.kill(), CLI_TIMEOUT_MS);
  let out = "";
  try {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      out += decoder.decode(chunk, { stream: true });
      if (out.includes("control_response") && out.slice(out.indexOf("control_response")).includes("\n")) break;
    }
  } finally {
    clearTimeout(timer);
    proc.kill();
  }
  return out;
}

/**
 * A reader that asks at most once per `ttlMs`, one request at a time. On a
 * failed ask it answers with the last good report while there is one (the
 * percentages move slowly, and a blip should not blank the strip), and the
 * failure is logged, once per distinct reason.
 */
export function createUsageReader(opts: {
  run: () => Promise<string>;
  ttlMs?: number;
  now?: () => number;
}): () => Promise<UsageReport> {
  const ttl = opts.ttlMs ?? 5 * 60_000;
  const now = opts.now ?? Date.now;
  let last: UsageReport | null = null;
  let lastTried = -Infinity;
  let inFlight: Promise<UsageReport> | null = null;
  let lastError: string | null = null;
  return () => {
    if (now() - lastTried < ttl) {
      if (inFlight) return inFlight;
      if (last) return Promise.resolve(last);
      return Promise.reject(new Error(lastError ?? "usage is not available"));
    }
    lastTried = now();
    inFlight = opts.run()
      .then((out) => { last = parseUsage(out, now()); lastError = null; return last; })
      .catch((err: unknown) => {
        const why = err instanceof Error ? err.message : String(err);
        if (why !== lastError) console.info(`usage: could not read Claude Code's limits (${why})`);
        lastError = why;
        if (last) return last;
        throw err;
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  };
}
