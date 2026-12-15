// Another machine's agents, under your own: read from that machine's paddock (`GET <url>/api/agents`)
// and opened here as a tab running `hc attach <machine>/<t>`, in a local space named after it.
//
// Its only configuration is `remote.json` ({url, machine}) in paddock's config dir, written by
// `paddock remote add <url>`. Without it the block draws nothing, so one layout shared between
// machines shows no empty or self-pointing list on the machine that has no remote.
//
// It never runs a program from render: reading is a `cx.spawn` loop started in init, and the
// commands (Reconnect, opening an agent) run from click handlers.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, run, theme, home, readTextFile, spaces, terminals, checking, layout, shared, setShared, nextCommand, props, window as hostWindow } from "herdr";
import { groupAgents, shownState, viewOf, attachAddress, notOpenableReason, planOpen, headerState, reattachSteps, configNotice } from "./model.js";

const POLL_FOCUSED = 3000, POLL_UNFOCUSED = 15000;
/** How often `remote.json`, `hc machine ls` and `/api/health` are read again. */
const SLOW_EVERY = 30000;
/** While the remote is unreachable the interval doubles, up to this. */
const BACKOFF_MAX = 60000;

// Images are named from the app's folder (~/.config/herdr-app), and the host tells a mod nothing
// of its own folder (`import.meta.url` is undefined there), so the folder is written down once,
// as the paddock mod does. A copy installed under another name changes this line.
const MOD_DIR = "mods/paddock-remote";

const message = (e) => (e && e.message) || String(e);

/** The last useful lines of a failed command. */
function failure(r) {
  const text = `${r.stderr ?? ""}\n${r.stdout ?? ""}`.trim().split("\n").filter((l) => l.trim()).slice(-3).join("\n");
  return text || `exited with code ${r.code}`;
}

/**
 * One word for a POSIX shell, single-quoted. The address is already limited to safe characters
 * by attachAddress; this is the second fence, because the line is typed into a live shell.
 */
const shellWord = (w) => `'${String(w).replace(/'/g, "'\\''")}'`;

/** As agent-cards writes it: <1m, 12m, 3h, 2d. */
function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** A remote paddock agent, cut to what the list uses. `error` is a failed run: it needs you. */
function toAgent(a) {
  return {
    agentId: String(a.agentId ?? ""),
    name: String(a.name ?? a.agentId ?? ""),
    task: String(a.task ?? ""),
    state: a.state === "error" ? "blocked" : String(a.state ?? "idle"),
    stateSince: Number(a.stateSince) || 0,
    exact: a.stateSinceExact !== false,
    // The read marker: a finished agent whose turn was seen is Idle, not Done (model.sectionOf).
    origin: a.origin == null ? undefined : String(a.origin),
    turn: typeof a.turn === "number" ? a.turn : null,
    seen: typeof a.seen === "number" ? a.seen : null,
    acknowledgedAt: typeof a.acknowledgedAt === "number" ? a.acknowledgedAt : null,
  };
}

const COLLAPSED_KEY = "paddock-remote.collapsed";
/**
 * Headless (props.role "headless"): draw nothing, publish the list here for another list to draw
 * (a patched agent-cards), and take its clicks as commands: paddock-remote.open (the agent in
 * shared REQUEST_KEY), .sleep, .wake, .reconnect.
 */
const VIEW_KEY = "paddock-remote.view";
const REQUEST_KEY = "paddock-remote.request";
/** Asleep: no request to the remote, and its hc machine removed (remote.json is kept). */
const SLEEPING_KEY = "paddock-remote.sleeping";
/** The header's height: what a collapsed block keeps. */
const HEADER_PX = 41;

/** The layout node this mod is drawn in, found by its content. */
function ownNode(node = layout()) {
  if (node?.content?.mod === "paddock-remote") return node;
  for (const child of node?.children ?? []) { const f = ownNode(child); if (f) return f; }
  return null;
}

export default class PaddockRemote extends View {
  init(_props, cx) {
    this.config = null;       // {url, machine} from remote.json
    this.configError = null;  // remote.json exists and cannot be used
    this.agents = [];
    this.etag = null;
    this.error = null;        // why the last /api/agents read failed
    this.lastOkAt = null;
    this.health = null;
    this.needHealth = true;
    this.machinePresent = true; // until `hc machine ls` says otherwise
    this.slowAt = 0;
    this.polling = false;
    this.busy = false;        // Reconnect running
    this.actionError = null;  // Reconnect's failure
    this.loopError = null;    // a round that threw: shown, and the loop goes on
    this.healthError = null;  // the last /api/health failure, logged once
    this.machinesError = null; // the last `hc machine ls` failure, logged once
    this.delay = 0;
    this.collapsed = shared(COLLAPSED_KEY) === true;
    this.sleeping = shared(SLEEPING_KEY) === true;
    this.headless = props()?.role === "headless";
    this.published = "";
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (!this.config) continue;
        if (c === "open") {
          const want = /** @type {any} */ (shared(REQUEST_KEY))?.agentId;
          const a = this.agents.find((x) => x.agentId === want);
          if (a) this.open(a, cx);
          else console.log(`paddock-remote: open: no agent ${String(want)} on ${this.config.machine}`);
        } else if (c === "sleep") this.setSleeping(true, cx);
        else if (c === "wake") this.setSleeping(false, cx);
        else if (c === "reconnect") this.reconnect(cx);
        else console.log(`paddock-remote: unknown command ${c}`);
        this.changed(cx);
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          await this.poll();
          this.loopError = null;
        } catch (e) {
          const why = message(e);
          if (why !== this.loopError) console.log(`paddock-remote: reading the remote failed: ${why}`);
          this.loopError = why;
        }
        this.changed(cx);
        const base = hostWindow()?.active ? POLL_FOCUSED : POLL_UNFOCUSED;
        // Unreachable: back off instead of two failing requests every few seconds.
        this.delay = this.sleeping ? POLL_UNFOCUSED
          : this.error || this.loopError ? Math.min(Math.max(this.delay, base) * 2, BACKOFF_MAX) : base;
        await cx.sleep(this.delay);
      }
    });
  }

  /** Redraw, and publish the list when it changed (shared state re-renders every mod). */
  changed(cx) {
    const view = viewOf({ config: this.config, head: this.head(), sleeping: this.sleeping, busy: this.busy, agents: this.agents });
    const text = JSON.stringify(view);
    if (text !== this.published) { this.published = text; setShared(VIEW_KEY, view); }
    cx.notify();
  }

  head() {
    return headerState({
      config: this.config, health: this.health, error: this.error,
      machinePresent: this.machinePresent, lastOkAt: this.lastOkAt, now: Date.now(), sleeping: this.sleeping,
    });
  }

  /** One round of reads. Reconnect calls it too; a round already running is not doubled. */
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const slow = Date.now() - this.slowAt >= SLOW_EVERY;
      if (slow) {
        this.slowAt = Date.now();
        await this.readConfig();
      }
      if (!this.config || this.sleeping) return;
      await this.readAgents();
      if (slow || this.needHealth) await this.readHealth();
      if (slow) await this.readMachines();
    } finally {
      this.polling = false;
    }
  }

  async readConfig() {
    const path = `${home()}/.config/paddock/remote.json`;
    let text = null;
    // A read that fails keeps the config already loaded: shown under the header, logged once.
    try { text = await readTextFile(path); }
    catch (e) { this.setConfigError(`cannot read ${path}: ${message(e)}`); return; }
    let next = null;
    let why = null;
    if (text !== null) {
      try {
        const j = JSON.parse(text);
        if (typeof j?.machine === "string" && j.machine && !/^[a-z0-9][a-z0-9-]*$/.test(j.machine)) {
          why = `${path} names machine '${j.machine}', which is not a usable hc machine name`;
        } else if (typeof j?.url === "string" && j.url && typeof j?.machine === "string" && j.machine) {
          next = { url: j.url.replace(/\/+$/, ""), machine: j.machine };
        } else why = `${path} has no url and machine; run: paddock remote add <url>`;
      } catch (e) { why = `${path} is not valid JSON (${message(e)})`; }
    }
    this.setConfigError(why);
    if (next?.url !== this.config?.url || next?.machine !== this.config?.machine) {
      this.agents = []; this.etag = null; this.error = null; this.lastOkAt = null;
      this.health = null; this.needHealth = true; this.machinePresent = true;
    }
    this.config = next;
  }

  /** Logged on a change of reason only, not on every slow round. */
  setConfigError(why) {
    if (why !== null && why !== this.configError) console.log(`paddock-remote: ${why}`);
    this.configError = why;
  }

  async readAgents() {
    const headers = this.etag ? { "If-None-Match": this.etag } : {};
    let r;
    try { r = await fetch(`${this.config.url}/api/agents`, { headers }); }
    catch (e) { this.failed(message(e)); return; }
    if (r.status === 304) { this.ok(); return; }
    if (!r.ok) { this.failed(`HTTP ${r.status}`); return; }
    try {
      const j = JSON.parse(await r.text());
      this.agents = Array.isArray(j?.agents) ? j.agents.map(toAgent) : [];
    } catch (e) { this.failed(`not JSON: ${message(e)}`); return; }
    // The host's fetch may not hand headers over; without one every poll is a full read.
    const h = /** @type {any} */ (r).headers;
    this.etag = typeof h?.get === "function" ? h.get("etag") : null;
    this.ok();
  }

  ok() {
    if (this.error) console.log(`paddock-remote: ${this.config.url} answers again`);
    this.error = null;
    this.lastOkAt = Date.now();
  }

  /** Logged on a change of reason only, not on every failing poll. */
  failed(why) {
    if (why !== this.error) console.log(`paddock-remote: ${this.config.url}/api/agents failed: ${why}`);
    this.error = why;
    this.etag = null;
    this.needHealth = true;
  }

  async readHealth() {
    try {
      const r = await fetch(`${this.config.url}/api/health`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      this.health = await r.json();
      this.needHealth = false;
      this.healthError = null;
    } catch (e) {
      const why = message(e);
      if (why !== this.healthError) console.log(`paddock-remote: ${this.config.url}/api/health failed: ${why}`);
      this.healthError = why;
      this.health = null;
    }
  }

  async readMachines() {
    try {
      const r = await exec("hc", ["machine", "ls", "--json"], { timeout: 15000 });
      if (r.code !== 0) throw new Error(failure(r));
      const names = (JSON.parse(r.stdout).machines ?? []).map((m) => m.name);
      this.machinePresent = names.includes(this.config.machine);
      this.machinesError = null;
    } catch (e) {
      // Unknown is not "absent": keep the last answer rather than offer a Reconnect on a guess.
      const why = message(e);
      if (why !== this.machinesError) console.log(`paddock-remote: hc machine ls failed: ${why}`);
      this.machinesError = why;
    }
  }

  /** `paddock remote add <url> --name <machine>`; ~/.local/bin is tried when PATH lacks it. */
  reconnect(cx) {
    if (this.busy || !this.config) return;
    const { url, machine } = this.config;
    const args = ["remote", "add", url, "--name", machine];
    this.busy = true; this.actionError = null;
    this.changed(cx);
    cx.spawn(async (cx) => {
      try {
        let r;
        try { r = await exec("paddock", args, { timeout: 60000 }); }
        catch (e) {
          console.log(`paddock-remote: paddock not on PATH (${message(e)}); trying ~/.local/bin/paddock`);
          r = await exec(`${home()}/.local/bin/paddock`, args, { timeout: 60000 });
        }
        if (r.code !== 0) this.actionError = `Reconnect failed: ${failure(r)}`;
      } catch (e) {
        this.actionError = `Reconnect failed: ${message(e)}`;
      }
      this.busy = false;
      this.slowAt = 0;
      try { await this.poll(); this.loopError = null; }
      catch (e) { this.loopError = message(e); console.log(`paddock-remote: reading the remote failed: ${this.loopError}`); }
      this.changed(cx);
    });
  }

  open(a, cx) {
    const { machine } = this.config;
    const address = attachAddress(a.agentId, machine);
    if (!address) return;
    const plan = planOpen({
      address,
      spaceName: machine,
      // A local space the person named after the machine: not one on another machine, and not
      // an unnamed one that only reads the same because its folder has that name.
      spaces: spaces().filter((s) => !s.machine && s.named).map((s) => ({ id: s.id, name: s.name })),
      terminals: terminals().map((t) => ({ address: t.address, argv: t.argv, foreground: t.foreground })),
    });
    this.markOpened(a, cx);
    if (plan.kind === "focus") run("pane.focus", { terminal: plan.terminal });
    else if (plan.kind === "reattach") this.reattach(plan.terminal, plan.argv.map(shellWord).join(" "), cx);
    // In home, not the focused terminal's folder: the tab's shell (Herdr runs one after its
    // program) would otherwise run that folder's startup hooks, as a project's .zshrc may.
    else if (plan.kind === "tab") run("tab.new", { space: plan.space, name: a.name, argv: plan.argv, folder: home(), focus: true });
    else run("space.new", { name: plan.name, tab: a.name, argv: plan.argv, folder: home() });
  }

  /**
   * Sleep: stop reading the remote and remove its hc machine (`hc machine rm`), which ends the
   * `paddock pipe` connection; open attach tabs fall back to their shell. Wake: register it again
   * (`paddock remote add`, as Reconnect does) and read at once. Kept across restarts.
   */
  setSleeping(sleeping, cx) {
    if (this.busy || !this.config) return;
    this.sleeping = sleeping;
    setShared(SLEEPING_KEY, sleeping);
    this.actionError = null;
    if (!sleeping) { this.reconnect(cx); return; }
    this.agents = []; this.error = null; this.health = null; this.needHealth = true;
    const { machine } = this.config;
    this.busy = true;
    this.changed(cx);
    cx.spawn(async (cx) => {
      try {
        const r = await exec("hc", ["machine", "rm", machine], { timeout: 15000 });
        // Already gone is what sleeping wants; anything else is shown.
        if (r.code !== 0 && !/not found|no machine|unknown/i.test(`${r.stderr}${r.stdout}`)) {
          this.actionError = `Sleeping: hc machine rm ${machine} failed: ${failure(r)}`;
        }
      } catch (e) {
        this.actionError = `Sleeping: hc machine rm ${machine} failed: ${message(e)}`;
      }
      if (this.actionError) console.log(`paddock-remote: ${this.actionError}`);
      this.machinePresent = false;
      this.busy = false;
      this.changed(cx);
    });
  }

  /**
   * Tell the remote paddock its agent was opened, as its own dashboard does: it raises the
   * agent's `herdr.seen` to its turn, so a finished agent moves from Done to Idle on every screen.
   * A background courtesy (204 when there is nothing to write); a failure is only logged.
   */
  markOpened(a, cx) {
    const url = `${this.config.url}/api/agents/${encodeURIComponent(a.agentId)}/opened`;
    cx.spawn(async (cx) => {
      try {
        const r = await fetch(url, { method: "POST" });
        if (!r.ok) console.log(`paddock-remote: marking ${a.agentId} opened: HTTP ${r.status}`);
      } catch (e) {
        console.log(`paddock-remote: marking ${a.agentId} opened failed: ${message(e)}`);
      }
      this.slowAt = 0;
      this.changed(cx);
    });
  }

  /**
   * Fold the block to its header, or open it again. The block keeps its place: collapsed it is
   * resized to the header's height, opened it goes back to the weight it had.
   */
  toggle(cx) {
    const node = ownNode();
    this.collapsed = !this.collapsed;
    setShared(COLLAPSED_KEY, this.collapsed);
    if (node?.id) {
      if (this.collapsed) {
        if (node.size?.weight != null) setShared("paddock-remote.weight", node.size.weight);
        run("layout.resize", { id: node.id, px: HEADER_PX });
      } else {
        run("layout.resize", { id: node.id, weight: Number(shared("paddock-remote.weight")) || 1 });
      }
    } else {
      console.log("paddock-remote: no layout block shows this mod; folding the list only");
    }
    this.changed(cx);
  }

  /**
   * The tab's attach ended and left its shell (Herdr's wrapper ends in `exec "$0" -i`): type the
   * attach into that shell rather than open a second tab. Ctrl-U clears a half-typed line first,
   * then `hc send` pastes and presses Enter (`reattachSteps`); a failed step stops the rest.
   */
  reattach(terminal, line, cx) {
    this.actionError = null;
    cx.spawn(async (cx) => {
      for (const step of reattachSteps(terminal, line)) {
        try {
          const r = await exec("hc", step, { timeout: 15000 });
          if (r.code !== 0) this.actionError = `Reopening ${terminal} failed: hc ${step[0]}: ${failure(r)}`;
        } catch (e) {
          this.actionError = `Reopening ${terminal} failed: hc ${step[0]}: ${message(e)}`;
        }
        if (this.actionError) break;
      }
      if (this.actionError) console.log(`paddock-remote: ${this.actionError}`);
      run("pane.focus", { terminal });
      this.changed(cx);
    });
  }

  status(t, state) {
    if (state === "working") return svg(`${MOD_DIR}/spinner.svg`).size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (state === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(t[state] ?? t.dim);
  }

  row(t, a, now, stale) {
    const reason = notOpenableReason(a.agentId);
    const time = a.stateSince ? `${duration(now - a.stateSince)}${a.exact ? "" : "+"}` : "";
    return h_flex()
      .id(`ra-${a.agentId}`)
      .px(8).h(44).flex_none().rounded(8).items_center().gap(10)
      .when(stale || Boolean(reason), (el) => el.opacity(0.55))
      .when(!reason, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.open(a, cx)))
      .when(Boolean(reason), (el) => el.tooltip(a.task || a.name))
      .child(this.status(t, shownState(a)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().h(18).gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(reason ? t.muted : t.foreground).child(a.name))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(time)))
        .child(div().min_w(0).truncate().text_size(12).text_color(reason ? t.dim : t.muted).child(reason ? `Can't open: ${reason}` : a.task)));
  }

  render(cx) {
    if (this.headless) return div();
    const t = theme();
    if (!this.config && !this.configError) return div();
    const now = Date.now();
    if (!this.config) {
      return v_flex().bg(t.chrome).border_t(1).border_color(t.border).px(16).py(10)
        .child(div().text_size(11.5).text_color(t.muted).child(this.configError));
    }
    const { machine } = this.config;
    const head = headerState({
      config: this.config, health: this.health, error: this.error,
      machinePresent: this.machinePresent, lastOkAt: this.lastOkAt, now, sleeping: this.sleeping,
    });
    const dot = head.kind === "ok" ? t.ansi2 : head.kind === "unreachable" ? t.blocked : (t.unknown ?? t.dim);
    const stale = head.kind === "unreachable";
    const groups = groupAgents(this.agents);
    const count = groups.reduce((n, g) => n + g.agents.length, 0);
    const notice = configNotice(this.config, this.configError);

    const rows = groups.flatMap((g) => [
      h_flex().id(`rg-${g.state}`).px(8).pt(8).h(30).flex_none().gap(6).items_center().text_size(11).font_medium()
        .child(div().truncate().text_color(t[g.color] ?? t.dim).child(g.label))
        .child(div().text_color(t.dim).child(String(g.agents.length))),
      ...g.agents.map((a) => this.row(t, a, now, stale)),
    ]);

    return v_flex()
      .size_full().min_h(0).bg(t.chrome).border_t(1).border_color(t.border).text_size(13)
      .child(h_flex().id("rr-head").px(16).h(HEADER_PX).pt(14).pb(5).flex_none().gap(8).items_center()
        .cursor_pointer().on_click((_e, cx) => this.toggle(cx))
        .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(this.collapsed ? "▸" : "▾"))
        .child(div().w(7).h(7).flex_none().rounded_full().bg(dot))
        .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.dim).child(machine))
        .child(div().text_size(11.5).text_color(t.dim).child(String(count)))
        .child(div().flex_1())
        .child(div().id("rr-sleep").px(8).h(22).flex().flex_none().items_center().rounded(6).bg(t.raised)
          .text_size(11).text_color(this.busy ? t.dim : t.foreground)
          .when(!this.busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); this.setSleeping(!this.sleeping, cx); }))
          .child(this.busy ? "…" : this.sleeping ? "Wake" : "Sleep"))
        .when(head.kind === "not-connected", (el) => el.child(this.busy
          ? div().text_size(11).text_color(t.muted).child("Reconnecting…")
          : div().id("rr-reconnect").px(8).h(22).flex().items_center().rounded(6).bg(t.raised)
            .text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(cx); })
            .child("Reconnect"))))
      .when(!this.collapsed && head.kind !== "ok", (el) => el.child(div().px(16).pb(6).text_size(11.5).text_color(t.muted).child(head.line)))
      .when(!this.collapsed && Boolean(notice), (el) => el.child(div().px(16).pb(6).text_size(11.5).text_color(t.blocked).child(notice)))
      .when(!this.collapsed && Boolean(this.loopError), (el) => el.child(div().px(16).pb(6).text_size(11.5).text_color(t.blocked).child(`Reading the remote failed: ${this.loopError}`)))
      .when(!this.collapsed && Boolean(this.actionError), (el) => el.child(div().px(16).pb(6).text_size(11.5).text_color(t.blocked).child(this.actionError)))
      .when(!this.collapsed && count === 0 && head.kind === "ok" && this.lastOkAt !== null, (el) => el.child(div().px(16).text_size(12).text_color(t.dim).child(`No agents on ${machine}.`)))
      .when(!this.collapsed, (el) => el.child(v_flex().id("ra-list").flex_1().min_h(0).px(8).overflow_y_scrollbar().children(rows)));
  }
}
