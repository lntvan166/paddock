import { useEffect, useState } from "react";
import type { UsageLimit, UsageReport } from "@shared/types";
import { fetchUsage } from "@web/api";

/** How often the strip asks again while the page is open. The server keeps
 *  its own copy for five minutes, so this costs a `claude` run at most that
 *  often, and only while someone is looking. */
const REFRESH_MS = 5 * 60_000;

/**
 * The account's usage limits over the agent list: the 5-hour session, the
 * week, and any week scoped to one model, each with when it resets. Asked
 * for from a phone, to see the limits without the desk's status bar.
 *
 * Absent, not an error, when the machine cannot read them (no `claude` CLI,
 * the demo, a failed read): it is a glance, and the server logs why.
 */
export function UsageStrip() {
  const [usage, setUsage] = useState<UsageReport | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => {
      void fetchUsage().then((u) => { if (live) setUsage(u); }, (err: unknown) => {
        console.info(`paddock: usage limits not loaded (${err instanceof Error ? err.message : String(err)})`);
      });
    };
    load();
    const timer = setInterval(() => { if (document.visibilityState === "visible") load(); }, REFRESH_MS);
    const onVisible = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { live = false; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, []);

  if (!usage || usage.limits.length === 0) return null;
  return (
    <p className="usage-strip" aria-label="Usage limits">
      {usage.limits.map((l) => (
        <span key={`${l.kind}:${l.label}`} className="usage-limit" data-severity={severityOf(l)}>
          <span className="usage-label">{l.label}</span>{" "}
          <b className="usage-percent">{Math.round(l.percent)}%</b>
          {l.resetsAt !== null && <span className="usage-reset"> · resets {resetLabel(l.resetsAt, Date.now())}</span>}
        </span>
      ))}
    </p>
  );
}

/** The CLI's own word, narrowed to the three the page colours. */
function severityOf(l: UsageLimit): "normal" | "warning" | "critical" {
  if (l.severity === "normal") return "normal";
  if (l.severity === "warning") return "warning";
  return "critical";
}

/** "16:00" within a day, else "Sat 18:00", in the viewer's own time. */
export function resetLabel(at: number, now: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return at - now < 24 * 3600_000 ? time : `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
}
