import type { Agent, AgentState, HealthBody, ServerMessage, SettingsView, Space } from "@shared/types";
import { isCoreId } from "@shared/origin";
import { diffScreens, digestOf } from "@shared/screen";
import { DEMO_JOURNAL_AGENT_ID, DEMO_JOURNAL_LINES } from "@shared/demo-history";
import {
  APP_DEMO_OPTIONS,
  blockedScreen, DEMO_OPTIONS, DONE_SCREEN, IDLE_DOCS_SCREEN, SCREENS, WORKING_SCREEN,
} from "@web/demo/screens";

/**
 * A synthetic paddock backend that runs entirely in the browser.
 *
 * GitHub Pages serves static files: there is no Bun server, no WebSocket
 * endpoint and no herdr socket. So the demo replaces `fetch` and `WebSocket`
 * at boot and answers the same routes the real server does, which means the
 * UI runs completely unmodified — no demo branches in components, no `if
 * (demo)` anywhere in the product code, and therefore no way for the demo to
 * quietly diverge from the thing it is demonstrating.
 *
 * What it CANNOT show is honest to state: it demonstrates the interface, not
 * the herdr integration. Nothing here proves paddock can talk to a real agent.
 *
 * Every name, path and line of output is invented — see `demo/screens.ts`.
 */

const HOST_ID = "demo-box";

const SEED: Array<{ id: string; name: string; task: string; state: AgentState; ageMs: number; harness: string }> = [
  // A mix of harnesses, not all "claude" — this seed is what README
  // screenshots come from, and a mix is what exercises the tile's
  // per-harness colouring.
  { id: "d1:p1", name: "schema-migration", task: "Apply migration to staging", state: "blocked", ageMs: 120_000, harness: "claude" },
  { id: "d2:p1", name: "lint-config", task: "Align eslint with the style guide", state: "done", ageMs: 300_000, harness: "codex" },
  { id: "d3:p1", name: "api-refactor", task: "Extract auth middleware", state: "working", ageMs: 15_000, harness: "claude" },
  { id: "d4:p1", name: "perf-audit", task: "Profile the request path", state: "working", ageMs: 45_000, harness: "codex" },
  { id: "d5:p1", name: "docs-cleanup", task: "Rewrite the getting-started guide", state: "idle", ageMs: 900_000, harness: "claude" },
  { id: "d6:p1", name: "flaky-test-fix", task: "Stabilise the upload suite", state: "idle", ageMs: 3_600_000, harness: "codex" },
];

const agents: Agent[] = SEED.map((s) => ({
  hostId: HOST_ID,
  agentId: s.id,
  name: s.name,
  task: s.task,
  state: s.state,
  workspaceId: s.id.split(":")[0]!,
  workspaceLabel: null,
  cwd: "/work/demo",
  harness: s.harness,
  stateSince: Date.now() - s.ageMs, stateSinceExact: true,
  updatedAt: Date.now(),
  acknowledgedAt: null,
  // Only ONE seeded agent claims a journal. The point of this fixture is to
  // demonstrate both paths side by side — "Show earlier" reading a real log
  // vs. falling back to client-side reconstruction — not to pretend every
  // demo agent has one. `DEMO_JOURNAL_AGENT_ID` and the transcript below are
  // shared with `server/demo.ts` (the CLI's `--demo` backend) so both hosts
  // tell the same invented story rather than two that could drift.
  hasJournal: s.id === DEMO_JOURNAL_AGENT_ID,
  origin: "herdr",
  turn: null,
  seen: null,
}));

/**
 * Two agents from the Herdr app (origin "core"), in one app space with two
 * tabs — the same story `server/demo.ts` tells for `paddock --demo`. Invented.
 * Their ids are core ids (`hc.…`), and every write to one is REFUSED below:
 * the TUI half simulates its keys and replies, the app half does not, so a
 * screenshot never shows an app answer that no code path produced.
 */
const APP_SPACE = { spaceId: "hc.docs-site", label: "docs-site" };
const APP_SEED: Array<{ id: string; name: string; task: string; state: AgentState; ageMs: number; harness: string; turn: number; seen: number; tab: { tabId: string; label: string } }> = [
  { id: "hc.t1", name: "release-notes", task: "Build the docs site", state: "blocked", ageMs: 90_000, harness: "claude", turn: 2, seen: 2, tab: { tabId: "hc.tab-build", label: "build" } },
  { id: "hc.t2", name: "changelog-sync", task: "Sync the changelog with merged work", state: "working", ageMs: 30_000, harness: "codex", turn: 5, seen: 4, tab: { tabId: "hc.tab-notes", label: "notes" } },
];
for (const s of APP_SEED) {
  agents.push({
    hostId: HOST_ID,
    agentId: s.id,
    name: s.name,
    task: s.task,
    state: s.state,
    workspaceId: APP_SPACE.spaceId,
    workspaceLabel: APP_SPACE.label,
    cwd: "/work/demo-docs",
    harness: s.harness,
    stateSince: Date.now() - s.ageMs, stateSinceExact: true,
    updatedAt: Date.now(),
    acknowledgedAt: null,
    hasJournal: false,
    origin: "core",
    turn: s.turn,
    seen: s.seen,
  });
}
// One agent of ANOTHER machine, opened here as an `hc attach build-box/t4`
// tab — the same invented mirror `server/demo.ts` seeds — so the demo shows
// the per-machine section. Core id, so its writes are refused like the rest.
agents.push({
  hostId: HOST_ID,
  agentId: "hc.t3",
  name: "cache-warmup",
  task: "Prime the build cache",
  state: "working",
  workspaceId: APP_SPACE.spaceId,
  workspaceLabel: APP_SPACE.label,
  cwd: "/work/demo-docs",
  harness: "claude",
  stateSince: Date.now() - 240_000, stateSinceExact: true,
  updatedAt: Date.now(),
  acknowledgedAt: null,
  hasJournal: false,
  origin: "core",
  turn: 3,
  seen: null,
  mirrorOf: { machine: "build-box", terminal: "t4" },
});
const appTabOf = new Map(APP_SEED.map((s) => [s.id, s.tab]));

/**
 * The space tree, derived from the agents: one space per TUI agent (each sits
 * in its own, which is what `workspaceId` already says), and the app's agents
 * grouped into their space, one tab each.
 */
function spacesFrom(list: Agent[]): Space[] {
  const pane = (a: Agent) => ({
    paneId: a.agentId,
    harness: a.harness,
    name: a.name,
    title: null,
    // Tilde-ised, like `toSpaceTree` does — the create sheet's folder
    // field round-trips this form, so a raw path would come back wrong.
    cwd: a.origin === "core" ? "~/work/demo-docs" : "~/work/demo",
    state: a.state,
  });
  const tui: Space[] = list.filter((a) => a.origin === "herdr").map((a) => ({
    spaceId: a.workspaceId,
    label: a.name,
    origin: a.origin,
    tabCount: 1,
    paneCount: 1,
    tabs: [{ tabId: `${a.workspaceId}:t1`, label: null, panes: [pane(a)] }],
  }));
  // The mirror is another machine's agent: this tree shows this machine's.
  const app = list.filter((a) => a.origin === "core" && !a.mirrorOf);
  if (app.length === 0) return tui;
  return [...tui, {
    spaceId: APP_SPACE.spaceId,
    label: APP_SPACE.label,
    origin: "core",
    tabCount: app.length,
    paneCount: app.length,
    tabs: app.map((a) => ({ ...appTabOf.get(a.agentId)!, panes: [pane(a)] })),
  }];
}

/**
 * A settings view with nothing configured.
 *
 * Deliberately unconfigured: `configured: false` and a null hint keep any
 * token-shaped string out of the demo bundle, and out of every screenshot taken
 * from it. `scripts/check-private.sh` scans for that shape.
 */
function demoSettings(mutedUntil: number | null = null): SettingsView {
  return {
    telegram: { configured: false, hint: null, chatId: null },
    notify: {
      telegram: false,
      triggers: ["blocked"],
      settleMs: { blocked: 5_000, done: 10_000 },
      mutedUntil,
      cooldownMs: 60_000,
      // Matches `defaults().notify.skipWhileViewing` in settings/store.ts —
      // the demo is a fresh install's settings view, and a fresh install now
      // starts with this on.
      skipWhileViewing: true,
    },
    // No keypair, because the demo is a static bundle with no server behind it
    // — there is nothing to subscribe TO. A null public key is the honest
    // answer and renders as "this server has push turned off" rather than an
    // enable button that could only fail.
    push: { enabled: false, devices: 0, vapidPublicKey: null, error: null },
    bridge: { enabled: false },
    agents: { machines: "all", envOverride: null },
    publicUrl: null,
    // No tunnel: a paddock served the ordinary way has none, and the demo must
    // not offer to pair a device it cannot pair.
    tunnel: null,
    serverNow: Date.now(),
    error: null,
  };
}

/** Health for the diagnostics card. Invented, and named like the demo host. */
function demoHealth(): HealthBody {
  return {
    ok: true,
    hostId: HOST_ID,
    agents: agents.length,
    clients: 1,
    herdrConnected: true,
    lastEventAt: Date.now(),
    lastNotifyError: null,
    version: "0.0.0-demo",
    latestKnown: null,
    managedBy: null,
    herdrProtocol: 20,
    // The demo shows app agents, so its core is connected and its app open —
    // the same story `herdrConnected: true` tells. Writes are still refused.
    core: { connected: true, lastEventAt: Date.now(), generation: 1, version: null, detail: null },
    app: { running: true },
    schemaWarning: null,
    remoteTerminals: false,
    // An invented remote, so the Agents screen's Sleep / Wake row renders;
    // both of its POSTs are refused below like every other demo write.
    remote: { machine: "build-box", state: "connected" },
  };
}

/** Cursor position on the blocked agent's menu, moved by the arrow keys. */
let cursor = 0;
/** Screens keyed by agent, so a key press can change what the pane shows. */
const screens: Record<string, string[]> = { ...SCREENS };
/** Recent screens per agent, so `since` can be answered with a patch. */
const recent = new Map<string, { digest: string; lines: string[] }[]>();

function screenFor(id: string): string[] {
  /**
   * The blocked pane is REGENERATED so its ❯ marker tracks up and down — but
   * only while it is still blocked.
   *
   * This used to be unconditional, which made `answer()`'s own
   * `screens[id] = WORKING_SCREEN` dead code: the demo answered the prompt,
   * dropped the option buttons, and then went on showing the permission prompt
   * for ever. Anything else written for this pane — a reply echo — landed in
   * the same slot nothing read.
   */
  const blockedNow = agents.find((a) => a.agentId === id)?.state === "blocked";
  if (id === "d1:p1" && blockedNow) return blockedScreen(cursor);
  return screens[id] ?? IDLE_DOCS_SCREEN;
}

/**
 * The working agents' spinner and token counter advance on a timer, so the
 * demo shows the thing the whole refresh design exists for: a screen where
 * one line changes and sixty-two do not.
 */
let tick = 0;
function liveScreen(id: string): string[] {
  const base = screenFor(id);
  if (id !== "d3:p1" && id !== "d4:p1") return base;
  const secs = 72 + Math.floor(tick / 4);
  const tokens = (3.4 + tick / 40).toFixed(1);
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"];
  return base.map((l) =>
    l.includes("Refactoring…")
      ? `[38;2;136;136;136m${frames[tick % frames.length]} Refactoring… (${Math.floor(secs / 60)}m ${secs % 60}s · ↓ ${tokens}k tokens)[0m`
      : l,
  );
}

function remember(id: string, digest: string, lines: string[]): void {
  const held = recent.get(id) ?? [];
  if (held[0]?.digest === digest) return;
  recent.set(id, [{ digest, lines }, ...held].slice(0, 8));
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function handle(url: string, body: Record<string, unknown>, method: string, upload?: Blob): Response {
  // The demo is the only sanctioned source of screenshots, so every screen the
  // product has must render here — including settings, which needs a whole
  // SettingsView before it will paint at all.
  //
  // Path, not substring: "/api/settings" is a prefix of
  // "/api/settings/telegram/test" and "/api/settings/mute", so a substring
  // match answered both of those with a settings view — which made the test
  // button render an empty error banner and Mute silently do nothing.
  const path = url.split("?")[0] ?? url;

  /**
   * Every write, refused in the same words the server-side demo uses.
   *
   * `src/server/demo-actions.ts` REFUSES rather than resolving quietly, and
   * `CLAUDE.md` explains why at length: a write that resolved would make every
   * control look live and do nothing, silently, with no test able to notice
   * because a resolved promise is what success looks like. The browser demo
   * has to hold the same line.
   */
  const refuse = () =>
    json({ ok: false, detail: "this is the demo — paddock has no herdr here, so nothing was sent" }, 409);

  if (path.endsWith("/api/settings/telegram/test")) {
    // The real route reports whether the token and chat id actually work.
    // The demo has no bot, and saying so is more honest than claiming success.
    return json({ ok: false, detail: "The demo has no Telegram bot configured." });
  }
  if (path.endsWith("/api/settings/mute")) {
    // The real route stamps the instant server-side from a client-supplied
    // duration and returns the updated view, so the countdown has something to
    // render. Computed, not persisted: the demo has no store, and a mute that
    // appeared to fail would read as a product bug rather than a demo's limit.
    const forMs = typeof body.forMs === "number" ? body.forMs : 0;
    return json(demoSettings(forMs > 0 ? Date.now() + forMs : null));
  }
  if (path.endsWith("/api/settings")) {
    // A PUT returns the same unconfigured view rather than the patch: the demo
    // has no store, and keeping it unconfigured regardless of what anyone types
    // is what keeps a token-shaped string out of every screenshot taken here.
    return json(demoSettings());
  }
  if (path.endsWith("/api/health")) return json(demoHealth());
  if (path.endsWith("/api/remote/sleep") || path.endsWith("/api/remote/wake")) return refuse();
  // Invented numbers, reset times counted from now, so the strip over the
  // list has something true-shaped to show and nothing of anyone's account.
  if (path.endsWith("/api/usage")) {
    const now = Date.now();
    return json({
      ok: true,
      detail: null,
      usage: {
        plan: "team",
        readAt: now,
        limits: [
          { kind: "session", label: "5h", percent: 38, resetsAt: now + 2.5 * 3600_000, severity: "normal" },
          { kind: "weekly_all", label: "Week", percent: 61, resetsAt: now + 3 * 86_400_000, severity: "normal" },
          { kind: "weekly_scoped", label: "Fable", percent: 12, resetsAt: now + 3 * 86_400_000, severity: "normal" },
        ],
      },
    });
  }

  /**
   * The space tree, derived from the SAME `agents` array the dashboard reads.
   *
   * It had no route at all, so `/api/spaces` fell through to the agent regex
   * below and answered 404 — the Spaces screen rendered an error on the hosted
   * demo, which is the one place people look at paddock without running it.
   * The pager made that worse rather than revealed it: all three tabs are
   * mounted now, so the error was there whether or not anyone opened Spaces.
   *
   * Derived rather than hand-written, so the two screens cannot disagree about
   * how many agents exist — see `spacesFrom`.
   */
  if (path.endsWith("/api/spaces")) {
    if (method === "POST") return refuse();
    return json({ readAt: Date.now(), spaces: spacesFrom(agents) });
  }

  /**
   * Every harness the create sheet offers. Without it the picker renders empty
   * and the sheet looks broken rather than restricted.
   */
  if (path.endsWith("/api/harnesses")) return json({ kinds: ["claude", "codex"] });

  /**
   * The file viewer's metadata.
   *
   * It had no route at all, so `/api/files/...` fell through to the agent regex
   * below and answered 404 — the file viewer rendered an error on the hosted
   * demo, which is the same failure `/api/spaces` had above and for the same
   * reason.
   *
   * ONLY the metadata is answered here. `FileViewer` loads the bytes through
   * `<iframe src={fileUrl(id)}>`, and an iframe src is a browser navigation
   * that never passes through the `fetch` this module replaces. The bytes are a
   * real static file under `site/public/api/files/`; mocking them here would
   * leave a blank frame under a correct-looking header, which reads as a
   * product bug rather than a demo's limit.
   */
  if (/\/api\/files\/[0-9a-f]{32}\/meta$/.test(path)) {
    return json({ ok: true, name: "coverage-report.html", render: "iframe" });
  }

  // Space and tab management. All writes, all refused — see `refuse`.
  if (/\/api\/(spaces|tabs)\/[^/]+\/\w+/.test(path)) return refuse();

  const m = /\/api\/agents\/([^/]+)\/(\w+)/.exec(url);
  if (!m) return json({ ok: false, detail: "not found" }, 404);
  const id = decodeURIComponent(m[1]!);
  const route = m[2]!;
  const agent = agents.find((a) => a.agentId === id);
  if (!agent) return json({ ok: false, detail: "unknown agent" }, 404);

  // An app agent answers reads only. Its prompt, screen, commands and history
  // render; every write — an answer, a key, a reply, Dismiss, the open mark —
  // is refused in the same words `paddock --demo` uses.
  if (isCoreId(id) && !APP_READS.has(route)) return refuse();

  /**
   * An attachment, simulated like `text` below: the browser demo has no disk,
   * so nothing is written and the path is synthetic — enough for the chip and
   * the send to be seen. Typed by what the browser says, since there are no
   * bytes worth sniffing; refused in the real route's words otherwise.
   */
  if (route === "image" || route === "file") {
    const ext = upload ? DEMO_UPLOAD_TYPES[upload.type] : undefined;
    if (!ext) {
      return json({ ok: false, detail: "that is not a PNG, JPEG, GIF or WebP image, or a PDF — those are what an agent can read" }, 400);
    }
    const name = `demo-${(demoUploads++).toString(16).padStart(8, "0")}.${ext}`;
    return json({ ok: true, path: `/demo/uploads/${name}`, name });
  }

  if (route === "output") {
    const lines = liveScreen(id);
    const digest = digestOf(lines);
    remember(id, digest, lines);
    const since = typeof body.since === "string" ? body.since : null;
    if (since === digest) return json({ unchanged: true });
    if (since) {
      const base = recent.get(id)?.find((s) => s.digest === since)?.lines;
      if (base) return json({ patch: diffScreens(base, lines), source: "visible" });
    }
    return json({ lines, source: "visible", digest });
  }

  /**
   * The slash-commands the reply field offers.
   *
   * INVENTED, and that is the whole reason this lives here rather than in the
   * server-side demo. `src/server/index.ts` sets `readCommands: undefined` in
   * DEMO deliberately — reading the operator's real `.claude` directory would
   * put their actual project's commands into a README screenshot, which is
   * exactly "the fixture leak CLAUDE.md says gets past reviewers".
   *
   * The browser demo has no disk to leak from, so it can show the feature
   * honestly with fixtures. Without this the field says "No commands in this
   * project" on the hosted demo, which reads as the feature being broken
   * rather than as a demo having no project.
   */
  if (route === "commands") {
    return json({
      ok: true,
      commands: [
        { command: "/review", description: "Review the diff for correctness and reuse", source: "command" },
        { command: "/refactor", description: "Extract a module and update its call sites", source: "command" },
        { command: "/release", description: "Tag, build and publish", source: "command" },
        { command: "/test", description: "Run the suite and summarise failures", source: "command" },
        { command: "/commit", description: "Stage, write a message, and commit", source: "skill" },
      ],
    });
  }

  if (route === "prompt") {
    if (agent.state !== "blocked") return json({ question: null, options: null, selected: null, raw: "" });
    if (agent.origin === "core") {
      return json({
        question: "Do you want to proceed?",
        options: APP_DEMO_OPTIONS,
        selected: `1. ${APP_DEMO_OPTIONS[0]!.label}`,
        raw: liveScreen(id).join("\n"),
      });
    }
    return json({
      question: "Do you want to proceed?",
      options: DEMO_OPTIONS.map((o, i) => ({ ...o, selected: i === cursor })),
      selected: `${cursor + 1}. ${DEMO_OPTIONS[cursor]!.label}`,
      raw: liveScreen(id).join("\n"),
    });
  }

  if (route === "key") {
    const key = body.key;
    if (key === "down") cursor = (cursor + 1) % DEMO_OPTIONS.length;
    if (key === "up") cursor = (cursor + DEMO_OPTIONS.length - 1) % DEMO_OPTIONS.length;
    if (key === "enter" && agent.state === "blocked") answer(agent);
    const lines = liveScreen(id);
    remember(id, digestOf(lines), lines);
    return json({
      ok: true, lines, source: "visible", digest: digestOf(lines),
      selected: agent.state === "blocked" ? `${cursor + 1}. ${DEMO_OPTIONS[cursor]!.label}` : null,
    });
  }

  /**
   * A reply, echoed into the transcript the demo shows.
   *
   * It used to answer `ok: true` with the screen UNCHANGED — so an operator
   * typed, sent, and watched nothing happen. That is the mislabelled control
   * `CLAUDE.md` bans, in the one place people look at paddock without running
   * it.
   *
   * Simulated rather than refused, like `key` and `answer` beside it. The
   * refusal `demo-actions.ts` holds is for writes paddock genuinely cannot
   * perform here; this transcript is synthetic, and appending to it is what
   * actually happened.
   */
  if (route === "text") {
    const typed = typeof body.text === "string" ? body.text.trim() : "";
    if (typed !== "") {
      // The harness's own prompt marker, so the echoed line reads as the
      // operator's turn rather than as more agent output.
      screens[id] = [...screenFor(id), "", `[38;2;255;255;255m❯ ${typed}[0m`];
    }
    const lines = liveScreen(id);
    remember(id, digestOf(lines), lines);
    return json({ ok: true, lines, source: "visible", digest: digestOf(lines) });
  }

  if (route === "answer") {
    if (agent.state !== "blocked") {
      return json({ ok: false, detail: `agent is ${agent.state}, no longer blocked` }, 409);
    }
    answer(agent);
    return json({ ok: true });
  }

  if (route === "history") {
    if (!agent.hasJournal) {
      return json({
        ok: true, lines: [], source: "reconstruction", hasMore: false, cursor: null,
        detail: "no journal for this demo agent",
      });
    }
    return json({
      ok: true, lines: DEMO_JOURNAL_LINES, source: "journal", hasMore: false, cursor: null, detail: null,
    });
  }

  // A TUI agent has nothing to write (an app agent was refused above).
  if (route === "opened") return new Response(null, { status: 204 });

  if (route === "ack") {
    if (agent.state !== "done" || agent.acknowledgedAt !== null) {
      return json({ ok: false, detail: "not a fresh done agent" }, 409);
    }
    agent.acknowledgedAt = Date.now();
    push({ type: "delta", upserted: [agent], removedIds: [], serverTime: Date.now() });
    return json({ ok: true });
  }

  return json({ ok: false, detail: "not found" }, 404);
}

/** The routes an app agent answers in the demo: reads, nothing else. */
const APP_READS = new Set(["output", "prompt", "commands", "history"]);

/** Answering moves the agent on, exactly as a real one would. */
function answer(agent: Agent): void {
  agent.state = cursor === 2 ? "idle" : "working";
  agent.stateSince = Date.now();
  screens[agent.agentId] = agent.state === "working" ? WORKING_SCREEN : DONE_SCREEN;
  push({ type: "delta", upserted: [agent], removedIds: [], serverTime: Date.now() });
}

// ── the socket ─────────────────────────────────────────────────────────────

const sockets = new Set<{ onmessage?: (e: { data: string }) => void }>();

function push(msg: ServerMessage): void {
  for (const s of sockets) s.onmessage?.({ data: JSON.stringify(msg) });
}

/**
 * Enough of a WebSocket for the store to drive. Not a general implementation —
 * only the surface `web/store.ts` actually touches.
 */
class DemoSocket {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 1;

  constructor() {
    sockets.add(this as { onmessage?: (e: { data: string }) => void });
    setTimeout(() => {
      this.onopen?.();
      this.onmessage?.({
        data: JSON.stringify({
          type: "snapshot", hostId: HOST_ID, agents, serverTime: Date.now(), build: "demo",
        } satisfies ServerMessage),
      });
    }, 60);
  }

  send(): void { /* the real socket is server-to-browser only */ }

  close(): void {
    this.readyState = 3;
    sockets.delete(this as { onmessage?: (e: { data: string }) => void });
    this.onclose?.();
  }
}

/** What the demo's attachment route accepts, by declared type. */
const DEMO_UPLOAD_TYPES: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "application/pdf": "pdf",
};
let demoUploads = 1;

/** Install the demo backend. Call before the app mounts. */
export function installDemoBackend(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === "string" ? input : (input as Request).url ?? input);
    let body: Record<string, unknown> = {};
    try { body = init?.body ? JSON.parse(String(init.body)) : {}; } catch { /* not JSON */ }
    // A touch of latency, so the demo feels like a network rather than a
    // local function call — and so loading states are actually visible.
    await new Promise((r) => setTimeout(r, 40));
    // The METHOD matters now: `/api/spaces` is a read on GET and a create on
    // POST, and the demo must answer one and refuse the other.
    const method = (init?.method ?? (typeof input === "object" && "method" in input
      ? (input as Request).method
      : "GET")).toUpperCase();
    return handle(url, body, method, init?.body instanceof Blob ? init.body : undefined);
  }) as typeof fetch;

  (globalThis as { WebSocket: unknown }).WebSocket = DemoSocket;

  setInterval(() => { tick++; }, 250);
  setInterval(() => {
    push({ type: "heartbeat", serverTime: Date.now(), build: "demo" });
  }, 20_000);
}
