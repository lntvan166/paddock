import { createUsageReader, runClaudeUsage } from "@server/usage/claude-usage";
import { writeEnvSecret } from "@server/secrets/env-file";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@server/routes";
import { createDemoSource, DemoSource, DEMO_HOST_ID, demoJournalPage, demoSessionFor, seedDemo } from "@server/demo";
import { demoActions, demoRemote, demoTree } from "@server/demo-actions";
import {
  HerdrStream,
  ProtocolMismatchError,
  checkProtocol,
  request,
  type Subscription,
} from "@server/herdr/socket";
import { connectWithWait, mayRunWithoutHerdr, resolveWaitMs } from "@server/herdr/await-start";
import { readAgentCommands } from "@server/commands/read";
import { claudeHomes } from "@server/journal/files";
import { saveUpload } from "@server/uploads/store";
import { createFileStore } from "@server/files/store";
import { createActions, resolveReadLines, type HerdrActions } from "@server/herdr/actions";
import { LiveScreens } from "@server/herdr-core/live-screen";
import { ScreenStream } from "@server/screen-stream";
import { isCoreId, rawCoreId } from "@shared/origin";
import { StreamKeeper } from "@server/herdr/keeper";
import { toSpaceTree } from "@server/herdr/tree";
import { AgentStore } from "@server/state/store";
import { PresenceStore } from "@server/state/presence";
import { Supervisor } from "@server/supervisor";
import { CoreSupervisor } from "@server/herdr-core/supervisor";
import { CoreClient, CoreGenerationError, locateCoreSocket } from "@server/herdr-core/socket";
import { findCoreBinary, relayArgv, relayBlockedBy, relayEnv, relaySocket } from "@server/herdr-core/relay";
import { createJournalReader, defaultRoots, type JournalReader } from "@server/journal/read";
import { shapeMessage, shapeSummary } from "@server/herdr/shape";
import { Hub } from "@server/ws/hub";
import { hubWebSocket, tryUpgradeWs, type WsData } from "@server/ws/serve";
import { publicHostsFrom } from "@server/origin";
import { readTailscaleConfig, tailnetPortFrom } from "@server/tailscale/config";
import { startTailnetListener, tailnetHosts } from "@server/tailscale/listener";
import { runTailscale, runTailscaleOff } from "@server/tailscale/command";
import { spawnRun, spawnRunWithin } from "@server/lifecycle/service/run";
import { resolvePaddockPath, runRemoteAdd, runRemoteRm } from "@server/remote/command";
import { createRemoteStatus, HC_TIMEOUT_MS, sleepRemote, wakeRemote } from "@server/remote/sleep";
import { runAttach } from "@server/remote/attach";
import { runPipe } from "@server/remote/pipe";
import { buildIdFrom } from "@server/build-id";
import { EMBEDDED } from "@server/embedded";
import { SettingsStore, defaultConfigDir, isConfigured } from "@server/settings/store";
import { checkState, recordState, removeOwnState } from "@server/lifecycle/state";
import { serviceEnv, serviceKindOf } from "@server/lifecycle/service/env";
import { serviceManager } from "@server/lifecycle/service";
import { serviceArgv } from "@server/lifecycle/service/argv";
import { runLocal } from "@server/lifecycle/local";
import { runStatus, runStop } from "@server/lifecycle/commands";
import { startRoute } from "@server/lifecycle/start";
import { sendTelegram } from "@server/notify/telegram";
import { Notifier, type NotifierOpts } from "@server/notify/notifier";
import { PushStore } from "@server/push/store";
import { sendPush } from "@server/push/send";
import { buildPushSender, deltaSink } from "@server/index-wiring";
import { AgentWatch } from "@server/mcp/watch";
import { parseArgs, parseDuration, USAGE } from "@server/cli";
import { HERDR_PROTOCOL, type HerdrSessionSnapshot } from "@shared/herdr-api";
import type { SpaceTree } from "@shared/types";
import { Pairing } from "@server/tunnel/pairing";
import { upstreamAlive } from "@server/tunnel/proxy";
import { preflight, tunnelHint } from "@server/tunnel/preflight";
import { runTunnel } from "@server/tunnel/run";
import { runDetach } from "@server/tunnel/detach";
import { pairFact, runPair } from "@server/tunnel/pair";
import { checkTunnelState } from "@server/tunnel/state";
import { defaultAppHome, herdrAppCli, installMod, selfBinary } from "@server/herdr-mod/install";
import { stopTunnel } from "@server/tunnel/stop";
import { removeTunnelState } from "@server/tunnel/state";
import { useColour } from "@server/term";
import { VERSION } from "@server/version";
import { runDoctor } from "@server/doctor";
import { detectManagedBy, runUpdate } from "@server/update";
import { noUpdateCheckRequested, scheduleUpdateChecks } from "@server/update-check";
import { say, warn } from "@server/term";
import { createAppSocket } from "@server/herdr-core/app-socket";
import { createCoreActions, requireCore } from "@server/herdr-core/actions";
import { corePaneOf, mergeTrees, readCoreSpaces } from "@server/herdr-core/tree";
import { inScope } from "@server/herdr-core/adapter";
import { CoreError } from "@server/herdr-core/socket";
import { BackendUnavailable } from "@server/action-errors";
import type { TreePane } from "@shared/types";
import type { CoreTerminal } from "@shared/herdr-core-api";
import { actionsByOrigin, requireHerdr } from "@server/actions-by-origin";
import { createSpacesReader } from "@server/spaces-read";
import { BootLog } from "@server/boot-log";
import {
  errorCode,
  herdrNeverAppearedMessage,
  herdrUnreachableMessage,
  herdrWaitingMessage,
  isDiagnosableHerdrFailure,
  listeningLine,
  nonLoopbackBindWarning,
  portInUseMessage,
  resolveHost,
} from "@server/startup-errors";

const { command, flags, values, verb, args } = parseArgs(Bun.argv.slice(2));
const DEMO = flags.has("--demo");
/** Scrollback kept for an open app terminal; see `coreScreens`. */
const CORE_HISTORY_LINES = 2_000;
const PORT = Number(process.env.PADDOCK_PORT ?? 8787);
// The tailnet listener `tailscale serve` forwards to. Bound by the service only.
const TAILNET_PORT = tailnetPortFrom(process.env);
// Loopback by default; exposure is normally the tunnel's job. `PADDOCK_HOST`
// exists for the one case that cannot use loopback: in a container, a published
// port arrives on the container's own interface, so a loopback listener refuses
// it. A non-loopback bind warns at startup — see `nonLoopbackBindWarning`.
const HOSTNAME = resolveHost(process.env);

// Reserved, and routed through the parser like every other verb. This used to
// scan raw `Bun.argv` instead — two argv mechanisms in one function, which is
// also how `paddock --demo agent` came out as `serve` from parseArgs and as
// `agent` from here. Exit code 2 and the roadmap pointer are unchanged.
if (command === "agent" || command === "hub") {
  warn(`paddock ${command}: not implemented — see docs/roadmap.md`);
  process.exit(2);
}

// An unrecognised verb must NOT fall through to serve. `paddock updte` used to
// launch a dashboard, which on a branch whose whole purpose is introducing
// verbs is the "never swallow errors" shape — the operator asked for something
// that does not exist and got a working-looking server instead of being told.
if (command === "unknown") {
  warn(`paddock: unknown command '${verb}'`);
  warn(USAGE);
  process.exit(2);
}

// Before anything opens a socket or binds a port — asking what the tool does
// must never start it. See parseArgs for what `--help` used to do here.
if (command === "help") {
  say(USAGE);
  process.exit(0);
}

if (flags.has("--version") || flags.has("-V")) {
  console.log(VERSION);
  process.exit(0);
}

// Must run before any server setup below: `paddock update` should not open a
// herdr socket or bind a port.
if (command === "update") {
  process.exit(await runUpdate({
    // MUST be process.execPath, not Bun.argv[0]. In a COMPILED binary
    // (`bun build --compile`, which is what this ships as), Bun.argv[0] is
    // the literal string "bun" — not a path at all — when the binary is
    // invoked as a bare name off PATH (measured by compiling a probe and
    // running it as a bare name: argv0 was "bun", execPath was the probe's
    // real absolute path). dirname("bun") is ".", so using Bun.argv[0] here
    // would write .paddock.new into the operator's CURRENT WORKING
    // DIRECTORY and rename over ./paddock — a stray file wherever they
    // happened to be standing, and the real install never touched.
    // process.execPath is the compiled binary's actual absolute path in
    // both the compiled and interpreted (`bun src/server/index.ts`) cases.
    // In a source checkout it resolves to the operator's own bun
    // installation — Ruling P1 (the 0.0.0-dev refusal above) is what makes
    // that case safe, not this path choice.
    selfPath: process.execPath,
    platform: process.platform,
    arch: process.arch,
    current: VERSION,
    checkOnly: flags.has("--check"),
    /**
     * Whatever is still serving the binary that is about to be replaced. The
     * state file is the only thing that knows, and `update.ts` deliberately
     * does not read it — see `UpdateOpts.running`.
     */
    running: async () => {
      // Default logger, NOT a silencer: `checkState` announces a state file
      // it had to ignore, and swallowing that here would hide a broken record
      // at the one moment an operator is already watching output.
      const got = await checkState(defaultConfigDir());
      return got.kind === "running"
        ? {
          pid: got.state.pid, port: got.state.port, version: got.state.version,
          managedBy: got.state.managedBy,
        }
        : null;
    },
  }));
}

// Must run before any server setup below, same reasoning as `update` above:
// `status` should not open a herdr socket or bind a port just to answer a
// question that only needs the state file and a signal-0 probe.
if (command === "status") {
  process.exit(await runStatus({
    dir: defaultConfigDir(), port: PORT, service: serviceManager({ configDir: defaultConfigDir() }),
    tailnetPort: TAILNET_PORT,
    json: flags.has("--json"),
    pairInfo: (control) => pairFact(control),
  }));
}

// Before any server setup, like `status`: `local` hands the serving to the
// service manager and only waits for it. The paddock it registers is a plain
// `paddock` with no verb, started by systemd/launchd, not by this process.
if (command === "local") {
  const dir = defaultConfigDir();
  const service = serviceManager({ configDir: dir });
  process.exit(await runLocal({
    dir,
    port: PORT,
    tailnetPort: TAILNET_PORT,
    service,
    argv: serviceArgv(),
    env: service.ok ? serviceEnv(process.env, service.manager.kind) : {},
  }));
}

// Must run before any server setup below, same reasoning as `update` and
// `status` above: `stop` should not open a herdr socket or bind a port just
// to signal a pid it reads from the state file.
if (command === "stop") {
  process.exit(await runStop({
    dir: defaultConfigDir(), port: PORT, force: flags.has("--force"),
    service: serviceManager({ configDir: defaultConfigDir() }),
    tailnetPort: TAILNET_PORT,
  }));
}

/**
 * `paddock pair` — the URL, code and QR of whatever tunnel is running.
 *
 * Reads and prints; starts nothing. Placed with the other read-only verbs and
 * above every line that builds a paddock, for the same reason `status` is: a
 * command that answers a question must not open a herdr socket to do it.
 */
if (command === "pair") {
  process.exit(await runPair({ dir: defaultConfigDir() }));
}

/**
 * `paddock tunnel stop` — close the tunnel and nothing else: the dashboard
 * and its service keep running (`paddock stop` takes all of them down). For
 * the Herdr app mod's Close button. Same policy as `stop`'s tunnel half:
 * SIGTERM, never SIGKILL (that would orphan cloudflared).
 */
if (command === "tunnel" && args[0] === "stop") {
  if (args.length > 1) {
    warn(`paddock tunnel stop: unknown argument '${args.slice(1).join(" ")}'`);
    process.exit(2);
  }
  // stopTunnel is silent when there is none (`paddock stop` calls it every
  // run); asked for directly, "nothing to close" is the answer.
  if ((await checkTunnelState(defaultConfigDir())).kind === "none") {
    say("no tunnel is running");
    process.exit(0);
  }
  process.exit((await stopTunnel({ dir: defaultConfigDir(), log: say })).code);
}

/**
 * `paddock pipe <url>` — the byte pipe `hc machine add --via` runs. Needs no
 * herdr socket and no port. stdout is hc's protocol stream, so only `runPipe`
 * writes to it; hc appends a "remote line" after the URL, which is ignored.
 */
if (command === "pipe") {
  const url = args[0];
  if (url === undefined) {
    warn("paddock pipe: expected `paddock pipe <url>`");
    process.exit(2);
  }
  process.exit(await runPipe({
    url, stdin: Bun.stdin.stream(),
    stdout: (b) => new Promise<void>((res, rej) => {
      process.stdout.write(b, (err) => (err ? rej(err) : res()));
    }),
    stderr: warn,
  }));
}

/**
 * `paddock attach <machine>/<tN>` — the paddock-remote mod's tab program: `hc
 * attach` with retries, and the tab closed when the attach ends for real.
 */
if (command === "attach") {
  let stopping = false;
  process.on("SIGINT", () => { stopping = true; process.exit(130); });
  process.exit(await runAttach({
    address: args[0] ?? "",
    spawn: async (argv) => {
      const child = Bun.spawn(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      return await child.exited;
    },
    sleep: (ms) => (stopping ? Promise.resolve() : Bun.sleep(ms)),
    stderr: warn,
    env: process.env,
  }));
}

/**
 * `paddock remote add <url> [--name <n>]` / `paddock remote rm` — register a
 * remote paddock as an hc machine (a full Herdr machine) for the Herdr app. No herdr
 * socket, no port.
 */
if (command === "remote") {
  const sub = args[0];
  const dir = defaultConfigDir();
  if (sub === "add" && args.length === 2) {
    if (flags.has("--name") && !values.get("--name")) {
      warn("paddock remote: --name needs a machine name");
      process.exit(1);
    }
    process.exit(await runRemoteAdd({
      url: args[1]!, name: values.get("--name"), run: spawnRun, fetch, configDir: dir,
      paddockPath: resolvePaddockPath(Bun.which("paddock"), process.execPath),
      log: say, warn,
    }));
  }
  if (sub === "rm" && args.length === 1) {
    process.exit(await runRemoteRm({ run: spawnRun, configDir: dir, log: say, warn }));
  }
  warn("paddock remote: expected `paddock remote add <url> [--name <n>]` or `paddock remote rm`");
  process.exit(2);
}

/**
 * `paddock mod install [--layout <name>] [--no-button | --button-only]` — the
 * Herdr app mod (`herdr/paddock/`). Writes files under the app's home, and
 * asks `herdr-app` which layout the window shows (and to copy Herdr's own);
 * no herdr socket, no port.
 */
if (command === "mod") {
  if (args[0] !== "install" || args.length > 1) {
    warn(`paddock mod: expected \`paddock mod install [--layout <name>] [--no-button | --button-only]\`, got '${args.join(" ")}'`);
    process.exit(2);
  }
  if (flags.has("--layout") && !values.get("--layout")) {
    warn("paddock: --layout needs the name of one of your Herdr app layouts");
    process.exit(1);
  }
  if (flags.has("--no-button") && (flags.has("--button-only") || flags.has("--layout"))) {
    warn("paddock: --no-button adds no button, so it takes neither --button-only nor --layout");
    process.exit(2);
  }
  process.exit(await installMod({
    appHome: defaultAppHome(), bin: selfBinary(), layout: values.get("--layout"),
    files: !flags.has("--button-only"), button: !flags.has("--no-button"),
    app: herdrAppCli, log: say,
  }));
}

/**
 * `paddock tailscale [off]` — publish the service on the tailnet, or stop.
 *
 * Up here with the other early verbs: it never opens a herdr socket or binds a
 * port. It writes `tailscale.json` and restarts the service, which binds the
 * tailnet listener itself.
 */
if (command === "tailscale") {
  const sub = args[0];
  if (args.length > 1 || (sub !== undefined && sub !== "off")) {
    warn(`paddock tailscale: unknown argument '${args.join(" ")}'`);
    warn(USAGE);
    process.exit(2);
  }
  // A trailing `--login` with nothing after it must not silently mean "the owner".
  if (flags.has("--login") && !values.get("--login")) {
    warn("paddock: --login needs a Tailscale login name (e.g. `--login operator@github`)");
    process.exit(1);
  }
  if (flags.has("--allow-remote-terminals") && flags.has("--no-remote-terminals")) {
    warn("paddock: --allow-remote-terminals and --no-remote-terminals contradict each other");
    process.exit(1);
  }
  const dir = defaultConfigDir();
  const opts = {
    dir,
    tailnetPort: TAILNET_PORT,
    loginOverride: values.get("--login"),
    remoteTerminals: flags.has("--allow-remote-terminals") ? true
      : flags.has("--no-remote-terminals") ? false : undefined,
    service: serviceManager({ configDir: dir }),
    colour: useColour(process.env, Boolean(process.stdout.isTTY)),
    columns: process.stdout.columns ?? 0,
    rows: process.stdout.rows ?? 0,
  };
  process.exit(sub === "off" ? await runTailscaleOff(opts) : await runTailscale(opts));
}


/**
 * `paddock tunnel` is dispatched in TWO halves, and this is the first of them.
 *
 * The refusals belong up here with the other early verbs for the reason
 * preflight.ts states: a command that is going to fail must not bind a port or
 * open a herdr socket on its way to failing. But there is a sharper reason it
 * cannot go down beside `runTunnel` at the bottom of this file. By that point
 * `recordState` has written THIS process's pid and command line into
 * paddock.state.json, and `preflight` asks `checkState` whether a paddock is
 * already running — which probes that pid with signal 0, finds itself alive,
 * matches its own args, and answers "running". Every `paddock tunnel` would
 * refuse to start, quoting its own pid back at the operator.
 *
 * The second half — the pairing gate, the second listener and the child — is
 * at the very bottom, after the signal handlers, because it must not run
 * before there is a handler able to tear it down. See the comment there.
 */
let tunnelBin: string | undefined;
let tunnelPublishRunning = false;
let tunnelDeadlineMs: number | null = null;
// `start` joins here: it is `tunnel --detach`, below, with `--publish-running`
// chosen for it. It never binds a port itself — `runDetach` spawns the child
// that does, and waits for it.
if (command === "tunnel" || command === "start") {
  const raw = values.get("--for");
  // `--for` with nothing after it. The parser leaves a trailing value flag
  // unconsumed, so `values` has no entry and `raw` is indistinguishable from
  // "the flag was never given" — which would make the typo mean NO DEADLINE,
  // silently, on the one flag whose entire job is bounding how long a public
  // URL lives. `flags` is what tells the two apart.
  if (flags.has("--for") && raw === undefined) {
    warn("paddock: --for needs a duration (try `45s`, `90m`, `2h`, `7d`)");
    process.exit(1);
  }
  const parsed = raw === undefined ? null : parseDuration(raw);
  if (raw !== undefined && parsed === null) {
    warn(`paddock: --for ${raw} is not a duration (try \`45s\`, \`90m\`, \`2h\`, \`7d\`)`);
    process.exit(1);
  }
  tunnelDeadlineMs = parsed;

  // `--publish-running`: publish the paddock ALREADY serving here, instead of
  // being a second one. See `tunnel/proxy.ts` — this process gets no store, no hub, no
  // notifier and no herdr stream, only the gate and a proxy. That is what makes
  // it safe to run beside an instance the plain form must refuse to.
  tunnelPublishRunning = flags.has("--publish-running");

  // `start` is `tunnel --detach` that chooses `--publish-running` itself. See
  // `lifecycle/start.ts` for the three cases.
  if (command === "start") {
    const service = serviceManager({ configDir: defaultConfigDir() });
    const route = startRoute(
      await checkState(defaultConfigDir()),
      service.ok ? await service.manager.inspect() : "absent",
    );
    if (route.kind === "refuse") {
      warn(route.message);
      process.exit(1);
    }
    if (route.kind === "publish-running") tunnelPublishRunning = true;
  }

  const pre = await preflight({ dir: defaultConfigDir(), publishRunning: tunnelPublishRunning });
  if (!pre.ok) {
    warn(pre.message);
    process.exit(1);
  }
  tunnelBin = pre.bin;

  /**
   * `--detach` — spawn this same command in the background and report what it
   * published.
   *
   * AFTER preflight, deliberately. Both parent and child run it, and running it
   * here first means a missing cloudflared or an already-running paddock is
   * refused at the terminal, with the message that names the remedy — rather
   * than by a detached child whose output the operator has to go and find.
   *
   * Above everything that builds a paddock, like the `--publish-running` block
   * below: this process spawns and exits, so a store, hub, notifier or herdr
   * stream built here would be constructed and thrown away — and in the
   * notifier's case would have sent a startup notification from a process that
   * publishes nothing.
   */
  if (flags.has("--detach") || command === "start") {
    process.exit(await runDetach({
      dir: defaultConfigDir(),
      forSpec: values.get("--for"),
      publishRunning: tunnelPublishRunning,
      demo: DEMO,
      colour: useColour(process.env, Boolean(process.stdout.isTTY)),
      columns: process.stdout.columns ?? 0,
      rows: process.stdout.rows ?? 0,
    }));
  }
}

const socketPath =
  process.env.PADDOCK_HERDR_SOCKET ?? join(homedir(), ".config", "herdr", "herdr.sock");

// Must run before any server setup below, same reasoning as the four verbs
// above: asking whether paddock can talk to herdr must not bind a port or open
// the event stream. It sits here rather than beside them only because it needs
// socketPath — everything between that and here builds plain objects.
if (command === "doctor") {
  process.exit(await runDoctor({
    socketPath,
    core: async () => {
      const path = locateCoreSocket(process.env, process.getuid?.() ?? 0, (p) => existsSync(p));
      if (path === null) return { kind: "absent" };
      try {
        const hello = await new CoreClient(path, 3000).hello();
        return { kind: "answered", version: hello.version };
      } catch (e) {
        if (e instanceof CoreGenerationError) return { kind: "incompatible", message: e.message };
        // A stale socket file (the app quit) is no app; the reason is still shown.
        return { kind: "absent", detail: (e as Error).message };
      }
    },
  }));
}

/*
 * PUBLISHING AN ALREADY-RUNNING PADDOCK — and it exits here, above everything.
 *
 * Placement is the design. Every line below builds a paddock: a store, a hub,
 * a notifier, a herdr stream. A publishing run must build NONE of them, because
 * a second notifier is precisely what `preflight` refuses the plain form for —
 * every blocked agent would notify twice. Exiting above that state is what
 * makes "no second notifier" structural rather than a promise.
 *
 * So this process is the gate and a proxy, nothing else. The paddock being
 * published is the one already running, with its own single herdr stream and
 * its own single notifier, exactly as it was before the tunnel started.
 */
if (command === "tunnel" && tunnelPublishRunning) {
  const upstream = { host: HOSTNAME, port: PORT };

  // Checked BEFORE cloudflared starts. Publishing nothing would hand out a
  // URL that answers 502 for as long as it lives, and a link already handed
  // out is worse than a refusal at the terminal.
  if (!(await upstreamAlive(upstream))) {
    warn([
      `paddock: nothing is serving on ${upstream.host}:${upstream.port} to publish`,
      "",
      "  `--publish-running` publishes a paddock ALREADY running here. Start one",
      "  first, or drop the flag and let this command serve the dashboard itself:",
      "",
      "    paddock            # in another terminal, then re-run with the flag",
      "    paddock tunnel     # or let this one serve it",
    ].join("\n"));
    process.exit(1);
  }

  const pairing = new Pairing();
  let publicUrl: string | null = null;

  /**
   * THIS BLOCK'S OWN SHUTDOWN, and it must be its own.
   *
   * The shared handler further down cannot serve this path twice over. It is
   * registered hundreds of lines below — so `onShutdown` there is still in its
   * temporal dead zone from here, and assigning it threw
   * `ReferenceError: Cannot access 'onShutdown' before initialization` on every
   * `--publish-running` run. (Found by running the command, not by reading it:
   * nothing type-checks a TDZ read, and the suite never started this path as a
   * process.) It also disposes a `notifier` and clears a `stateDir` that this
   * process deliberately never built.
   *
   * Without a handler at all, a ^C here would kill this process while
   * `cloudflared` was still running — a public URL still resolving with nothing
   * behind it, from a terminal that has returned to a prompt. That is the worst
   * failure this feature has, so the teardown is awaited before the exit,
   * exactly as the shared handler does it.
   */
  let teardown: (() => Promise<boolean>) | null = null;
  let closing = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      void (async () => {
        let status = 0;
        try {
          // `undefined` means the tunnel had not got as far as registering.
          if ((await teardown?.()) === false) status = 1;
        } catch (e) {
          console.error(`paddock: shutdown step failed (${String(e)})`);
          status = 1;
        }
        // The record and the socket, so `pair` does not report a tunnel that
        // has gone. `runTunnel`'s teardown does this too; repeated here for the
        // path where it never registered one.
        await removeTunnelState(defaultConfigDir()).catch((e: unknown) =>
          console.error(`paddock: could not clear the tunnel record (${String(e)})`),
        );
        process.exit(status);
      })();
    });
  }

  const code = await runTunnel({
    upstream,
    pairing,
    port: Number(process.env.PADDOCK_TUNNEL_PORT ?? 8788),
    bin: tunnelBin,
    deadlineMs: tunnelDeadlineMs,
    setPublicUrl: (u) => { publicUrl = u; },
    // So `paddock pair` and `paddock status` can find this run, and so a
    // detached one can be asked for its code at all.
    record: { dir: defaultConfigDir(), publishing: upstream.port },
    // This process holds no settings of its own, and the upstream's
    // `publicUrl` is its business rather than this one's. The tunnel hostname
    // is the only origin this listener ever needs to accept.
    publicHosts: () => (publicUrl === null ? [] : [new URL(publicUrl).host]),
    registerShutdown: (fn) => { teardown = fn; },
  });

  /**
   * NOT `process.exit(code)` unconditionally — that is a RACE, and it cost an
   * afternoon to find.
   *
   * `runTunnel` returns as soon as the cloudflared child is dead, which on a
   * signal is the FIRST thing its teardown does. So the handler above is still
   * awaiting that teardown — still to close the listener, the control socket,
   * and remove the tunnel record — when this line runs and exits the process
   * out from under it. The visible symptom was a `paddock.tunnel.json` and a
   * `tunnel.sock` surviving every clean shutdown, which made `paddock pair`
   * report a stale tunnel for one that had exited properly.
   *
   * When a signal is already in flight the handler owns the exit, so this waits
   * for it rather than competing. Nothing resumes here: the handler calls
   * `process.exit` once its cleanup has actually finished.
   */
  if (closing) await new Promise<never>(() => {});
  process.exit(code);
}

const hostId = DEMO ? DEMO_HOST_ID : (process.env.PADDOCK_HOST_ID ?? "local");
const store = new AgentStore(hostId);
/**
 * Who is looking at what, right now — written by `ws/serve.ts` from the
 * `viewing` frame on every socket this process serves (both listeners share
 * `hubWebSocket`). Read by the notifier below via `viewers`, to decide
 * whether to withhold a push; its own `onChange` is wired to `reconsider`
 * further down, so a viewer leaving (or its TTL expiring) releases anything
 * that was held. See `state/presence.ts`.
 */
const presence = new PresenceStore();
presence.startSweep();
/**
 * The build currently on disk, re-read rather than captured at startup.
 *
 * `make dev` rebuilds the UI without restarting this process, so a value read
 * once would go stale in exactly the workflow that most needs it. Cached
 * against the file's mtime, so the common case is a stat rather than a read,
 * and a rebuild is picked up on the next heartbeat.
 */
const STATIC_DIR = process.env.PADDOCK_STATIC_DIR ?? "dist";

let buildCache: { mtimeMs: number; id: string | null } | null = null;

function currentBuildId(): string | null {
  try {
    // Read from what is SERVED, not from where the source happened to be
    // built: a compiled binary serves `EMBEDDED["/index.html"]` from memory,
    // and reading `dist/` instead made this null on every installed paddock —
    // see `indexHtmlFor`. `mtimeMs` still keys the cache where a real file is
    // behind it; an embedded document cannot change under a running process,
    // so its id is computed once and kept.
    const bundled = EMBEDDED["/index.html"];
    if (bundled !== undefined) {
      if (buildCache === null) {
        buildCache = { mtimeMs: 0, id: buildIdFrom(readFileSync(bundled, "utf8")) };
      }
      return buildCache.id;
    }

    const file = `${STATIC_DIR}/index.html`;
    const { mtimeMs } = statSync(file);
    if (buildCache?.mtimeMs !== mtimeMs) {
      buildCache = { mtimeMs, id: buildIdFrom(readFileSync(file, "utf8")) };
    }
    return buildCache.id;
  } catch {
    // No built UI at all (dev through Vite, or a fresh checkout). Null means
    // "cannot tell", and the client treats that as "no update to announce"
    // rather than announcing one on every heartbeat forever.
    return null;
  }
}


/**
 * Filled in asynchronously, below, and read on every heartbeat/snapshot (via
 * the Hub, so an already-open tab learns of it too — see shared/types.ts's
 * comment on ServerMessage) and by `health()` on every request.
 *
 * Fired WITHOUT awaiting — a version check must never delay the server
 * binding its port, and this variable simply stays `null` (its honest "don't
 * know yet" value) until the one background check resolves.
 *
 * `scheduleUpdateChecks` rather than a bare `void checkForUpdate(...).then(...)`:
 * that form had no `.catch`, and Bun terminates the process on an unhandled
 * rejection — so a check that threw killed a server that had already bound
 * its port and was serving. The rejection handler lives with the check
 * itself now, where it cannot be dropped by an edit to this file.
 *
 * SCHEDULED, not fired once. A single check froze this value at boot, so a
 * paddock running when a release landed reported the state of the world at
 * startup for as long as it stayed up — which is precisely the long-lived case
 * `paddock local` and a dashboard open on a phone are both made of.
 */
let latestKnown: string | null = null;

/**
 * Collects the herdr boot diagnostics so the URL is not the fourth thing
 * printed. See boot-log.ts for why the URL cannot simply move up instead.
 */
const bootLog = new BootLog();

/**
 * Where the dashboard keeps its data: settings, push subscriptions, the
 * update-check cache, uploads.
 *
 * In `--demo`, a fresh EMPTY directory, removed on exit. The demo used to read
 * the operator's real `~/.config/paddock`: its Settings screen showed their
 * Telegram chat id, their own domain and how many phones get pushes, and the
 * demo is where README screenshots come from (CLAUDE.md). It also WROTE there:
 * toggling a notification in the demo changed the real settings.json. A demo
 * is synthetic end to end, its settings included.
 *
 * NOT the state record (`paddock.state.json`, below): that says which paddock
 * runs on which port, so `status` and `stop` can find a demo like any other,
 * and two paddocks never fight over a port unseen.
 */
const CONFIG_DIR = DEMO ? mkdtempSync(join(tmpdir(), "paddock-demo-")) : defaultConfigDir();
if (DEMO) {
  process.on("exit", () => {
    try { rmSync(CONFIG_DIR, { recursive: true, force: true }); }
    catch (e) { console.error(`paddock: could not remove the demo's config dir ${CONFIG_DIR}: ${(e as Error).message}`); }
  });
}

/**
 * Set once the banner has printed WITHOUT an update result in hand, so a result
 * arriving later still reaches the terminal. Null means "already announced, or
 * too early to" — the banner reads it, the update callback clears it.
 */
let bannerPrinted = false;
/** The version the terminal has already named, so it says it once per version. */
let announcedVersion: string | null = null;
const updateChecks = scheduleUpdateChecks(
  // A factory: `now` must be fresh on every tick, or the 24h cache never looks
  // expired. See scheduleUpdateChecks.
  () => ({
    dir: CONFIG_DIR,
    current: VERSION,
    now: Date.now(),
    disabled: noUpdateCheckRequested(),
  }),
  (v) => {
    latestKnown = v;
    // Before the banner, the banner will say it — printing here would put the
    // notice above the URL it is meant to sit under. After the banner, this is
    // the only route to the terminal, which is the case that matters for a
    // release published while paddock was already running.
    if (v !== null && bannerPrinted && v !== announcedVersion) updateLine(v);
  },
);

/**
 * Which package manager owns this binary, resolved ONCE at boot.
 *
 * A constant, unlike `latestKnown`: the path of a running executable does not
 * change, and `update` refuses inside a keg so it will not be swapped
 * underneath either. It rides the WS envelope because the client cannot know
 * which upgrade command applies — `paddock update` declines under Homebrew,
 * so a banner naming it there would label the notice with an action that
 * refuses.
 */
const managedBy = await detectManagedBy(process.execPath);

// `spaces` is a getter because `readTree` is assigned below, in the non-demo
// branch: the header must not offer a Spaces control on a server that has no
// tree to show it (a control that always errors is worse than an absent one),
// and a value captured here would be captured before that decision was made.
const hub = new Hub({
  build: currentBuildId, latestKnown: () => latestKnown, managedBy,
  spaces: () => readTree !== undefined,
});

// No environment in --demo: PADDOCK_TELEGRAM_* would seed the demo with the
// operator's real bot, and its Settings screen would show it.
const settings = new SettingsStore(CONFIG_DIR, DEMO ? {} : process.env);
await settings.load();
// Never log settings.error's cause verbatim if that ever changes to include
// file contents — today it is only "unreadable" / "not valid JSON" messages,
// never the token, but the rule is never swallow errors either way.
if (settings.error) console.error(`[settings] ${settings.error}`);

/**
 * Push subscriptions and the VAPID keypair, beside settings.json.
 *
 * Reported at boot as well as in the settings view: an operator who broke this
 * file should see it on the terminal they are already looking at, not only
 * after opening a screen they have no reason to open.
 */
const push = await PushStore.load(CONFIG_DIR);
if (push.error) console.error(`[push] ${push.error}`);

/**
 * The live quick-tunnel URL, or null. IN MEMORY ONLY, deliberately: it must
 * reach the notifier so a Telegram deeplink points somewhere the phone can
 * open, and it must NEVER be written to settings.json, where `publicUrl` may
 * already hold the real hostname of a named-tunnel deployment.
 */
let tunnelUrl: string | null = null;

/**
 * The push sender, or `undefined` when there is nothing to send with.
 *
 * The `enabled` preference is checked ABOVE the fan-out, not inside the
 * per-device send. Inside, a disabled push would log one "push is off" line
 * per subscribed device on every notification — noise proportional to how many
 * phones the operator owns, describing a setting they chose on purpose.
 *
 * Read per send rather than captured, like the Telegram branch reads its own
 * config: a setting changed in the dashboard must take effect without a
 * restart.
 *
 * `undefined` and not a no-op: `NotifierOpts.sendPush` being absent is how the
 * notifier skips push entirely, rather than calling something that can only
 * fail.
 */
function pushSender(): NotifierOpts["sendPush"] {
  const fan = buildPushSender(push, async (target, keys, payload) =>
    sendPush({ target, payload, keys }));
  if (fan === null) return undefined;
  return async (payload) => {
    if (!settings.current().push.enabled) return;
    await fan(payload);
  };
}

const notifier = new Notifier({
  settings,
  // A getter, so the notifier reads whatever is live at send time rather than
  // capturing a URL that did not exist yet when it was constructed.
  publicUrlOverride: () => tunnelUrl,
  send: async (text, replyMarkup) => {
    const s = settings.current();
    // The same `isConfigured` the store's view() and the routes use — one
    // definition, four call sites. Falsiness here and `!== null` in the
    // notifier used to disagree over an empty-string token.
    if (!isConfigured(s.telegram.token) || !isConfigured(s.telegram.chatId)) {
      return { ok: false, detail: "not configured" };
    }
    return sendTelegram({ token: s.telegram.token, chatId: s.telegram.chatId, text, replyMarkup });
  },
  /**
   * The second transport, or nothing at all.
   *
   * `?? undefined` rather than a no-op sender: `buildPushSender` returns null
   * when there is no keypair, and `NotifierOpts.sendPush` being absent is how
   * the notifier skips push entirely rather than calling something that can
   * only fail. The `enabled` preference is read per send, below, for the same
   * reason the Telegram branch reads its config there — a setting changed in
   * the dashboard must take effect without a restart.
   */
  sendPush: pushSender(),
  viewers: (agentId) => presence.viewers(agentId),
  // A synchronous read of what `push.json` already stores — see
  // `StoredSubscription.deviceKey` for why it is not hashed here.
  pushDeviceKeys: () => push.deviceKeys(),
});

// A viewer leaving is what releases a withheld notification. Includes TTL
// expiry, which the presence store emits as an ordinary change.
presence.onChange((agentId) => notifier.reconsider(agentId));

/**
 * The protocol the LIVE herdr reported, or null before it answered.
 *
 * Recorded rather than assumed equal to HERDR_PROTOCOL, because paddock now
 * accepts a herdr NEWER than the one it was built against — so the two numbers
 * genuinely differ in normal operation, and `/api/health` is where an operator
 * sees that without reading a log.
 */
let herdrProtocol: number | null = null;

let supervisor: Supervisor | null = null;
// Is the Herdr app up (its command socket accepts)? `health()` is synchronous,
// so a probe every few seconds feeds it; never longer than that, because the
// app is opened and closed by hand.
let appRunning = false;
// Also the core actions' route to the app (space and tab names). Null in demo.
const appSocket = DEMO ? null : createAppSocket();
if (appSocket) {
  const probe = () => { void appSocket.available().then((up) => { appRunning = up; }); };
  probe();
  setInterval(probe, 3000).unref();
}

// herdr-core (the Herdr app's runtime): optional, absent in --demo. It feeds the
// same store; a missing core is a logged state, never an error.
let coreSupervisor: CoreSupervisor | null = null;
let demo: DemoSource | null = null;
// Demo has no herdr to act on, so the herdr-backed action routes stay unset
// and 404 honestly rather than pretending to answer a synthetic agent. `/ack`
// is unaffected: it is registered unconditionally in routes.ts because it
// touches only paddock's own store, so dismissing a finished agent works in
// `--demo` too — which is the mode README screenshots come from.
// In `--demo` these are the SHIM, not undefined — see `demo-actions.ts`.
//
// They used to be left unset, so every herdr-backed route was never registered
// and 404'd. That was honest and it had a cost `CLAUDE.md` records: the
// terminal pane and both Spaces screens rendered as errors, leaving no
// permitted source of a screenshot for the two screens that show what paddock
// is FOR. The shim serves synthetic reads and REFUSES every write with a
// message, which is the one shape that does not become a mislabelled control.
let actions: HerdrActions | undefined;
// The app terminals' live mirrors, shared by the core actions (which read
// them) and the screen stream (which is told when they move).
// 2000 lines of scrollback, not terminal herdr's 400: an app agent with no
// journal reads its "Show earlier" from here, and it is one mirror per open
// terminal (`maxViews` of them at most).
const coreScreens = new LiveScreens({ history: CORE_HISTORY_LINES });
let readTree: (() => Promise<SpaceTree>) | undefined;
let lookupPane: ((id: string) => Promise<TreePane | undefined>) | undefined;
let readTreeFor: ((id: string) => Promise<SpaceTree>) | undefined;
// Health reads the stream itself rather than a cached boolean: a flag can go
// stale (and did — a failed reopen left it saying `true` with no stream at
// all), whereas `stream.connected` cannot disagree with reality.
let stream: HerdrStream | null = null;
// One watch for both wirings below, so a bridge wait sees demo and herdr
// deltas through the same tap.
const watch = new AgentWatch();

if (DEMO) {
  // Every tick goes through the store, so `/api/agents` and a browser that
  // loads the page an hour in both see current state — not startup state.
  //
  // `deltaSink(hub, null)` — the null is the point. A demo must never fire real
  // Telegram messages or pushes about synthetic agents, and this says so as an
  // ARGUMENT rather than by quietly omitting the notifier. The two modes are now
  // one call, so an edit cannot make the herdr branch look like this one by
  // accident; see `index-wiring.ts`.
  demo = createDemoSource({ store, onDelta: deltaSink(hub, null, watch) });
  seedDemo(store, demo.snapshot(), Date.now());
  // Reads answer, writes refuse. `demoTree` is read fresh on every call so its
  // `readAt` is the moment it was asked — the Spaces screen renders "as of 3s
  // ago" from that, and a frozen timestamp would age visibly on screen.
  actions = demoActions();
  readTree = async () => demoTree(Date.now());
  demo.start();
  console.info("paddock: demo mode — synthetic agents, no herdr connection");
} else {
  // The stream is the only long-lived connection. Requests each open their own.
  let keeper: StreamKeeper | null = null;

  const herdrStream = new HerdrStream({
    path: socketPath,
    onEvent: (e) => supervisor?.handleEvent(e),
    onStateChange: (up) => {
      if (bootLog.inBoot) bootLog.noteStream(up);
      else console.info(`herdr event stream ${up ? "connected" : "disconnected"}`);
      // A drop we did not ask for: start recovering. HerdrStream calls this
      // with `false` only when there is genuinely no stream left and nobody
      // asked for that — a real drop, or a reopen that tore down a live
      // socket and then failed to replace it. A routine resubscribe that
      // SUCCEEDS reports nothing but the final `true`, so this does not fire
      // on every ordinary agent start/exit.
      if (!up) keeper?.notifyClosed();
    },
  });
  stream = herdrStream;
  // One object over both backends: core ids (`hc.…`) go to herdr-core, the
  // rest to terminal herdr. The core side asks the supervisor for its live
  // client on every call, so a core that is down is a 503 naming it, and a
  // reconnect needs no rewiring.
  actions = actionsByOrigin(
    // Guarded like the core: a terminal herdr that is not running is a 503
    // naming it (and app-only harness kinds fall back to the core's), not a
    // socket error per call. The stream is what knows whether it is up —
    // `up`, not `connected`, which is false during every routine resubscribe.
    requireHerdr(createActions(socketPath), () => herdrStream.up),
    createCoreActions(requireCore(() => coreSupervisor?.connection() ?? null), appSocket!, {
      scope: () => settings.machines(),
      hidden: () => coreSupervisor?.hiddenMachines() ?? new Set<string>(),
      screens: coreScreens,
    }),
  );
  const client = {
    request: <T,>(method: string, params?: object) => request<T>(socketPath, method, params),
    openStream: (subs: Subscription[]) => herdrStream.open(subs),
  };
  // Both backends' spaces, terminal herdr's first. Each side fails on its own
  // (`spaces-read.ts`): a terminal herdr that is not running still shows the
  // app's spaces, and a core that is not connected adds nothing, so a
  // TUI-only setup reads exactly what it read before.
  // The live core client is looked up per read, because the core comes and goes.
  const herdrTree = async () => {
    const snap = await client.request<{ snapshot: HerdrSessionSnapshot }>("session.snapshot", {});
    return toSpaceTree(snap.snapshot, Date.now(), { home: process.env.HOME });
  };
  // A pane route checks ONE id, so it asks that id's backend alone: one
  // `terminal.get` for an app terminal (an id names it forever, so a live
  // read of it is the whole answer), terminal herdr's session for one of its
  // own. See `AppDeps.lookupPane`.
  lookupPane = async (id: string) => {
    if (!isCoreId(id)) return (await herdrTree()).spaces.flatMap((s) => s.tabs).flatMap((t) => t.panes).find((p) => p.paneId === id);
    const core = coreSupervisor?.connection() ?? null;
    if (!core) throw new BackendUnavailable("herdr-core is not running");
    const raw = rawCoreId(id);
    if (!inScope(settings.machines(), raw, null, coreSupervisor?.hiddenMachines())) return undefined;
    try {
      return corePaneOf(await core.request<CoreTerminal>("terminal.get", { terminal: raw }), process.env.HOME) ?? undefined;
    } catch (err) {
      if (err instanceof CoreError && err.kind === "not_found") return undefined;
      throw err;
    }
  };
  const coreSource = {
    terminals: () => coreSupervisor?.terminals() ?? null,
    hidden: () => coreSupervisor?.hiddenMachines() ?? new Set<string>(),
    docVersion: (name: string) => coreSupervisor?.docVersion(name) ?? null,
  };
  readTreeFor = async (id: string) => {
    if (!isCoreId(id)) return herdrTree();
    const core = coreSupervisor?.connection() ?? null;
    if (!core) throw new BackendUnavailable("herdr-core is not running");
    const spaces = await readCoreSpaces(core, process.env.HOME, settings.machines(), coreSource);
    return { spaces: spaces ?? [], readAt: Date.now() };
  };
  readTree = createSpacesReader({
    herdr: herdrTree,
    core: () => {
      const core = coreSupervisor?.connection() ?? null;
      // The supervisor's own copy of every terminal and the layout's
      // version, so a Spaces read asks the core only for a layout that moved.
      return core ? readCoreSpaces(core, process.env.HOME, settings.machines(), coreSource) : Promise.resolve(null);
    },
    merge: mergeTrees,
  });
  supervisor = new Supervisor({
    client,
    store,
    // Fan out, do not replace: the hub keeps every browser current, and the
    // notifier is a leaf hanging off the composition root so that neither
    // store.ts nor hub.ts has to learn that Telegram exists.
    onDelta: deltaSink(hub, notifier, watch),
    // The event-driven refreshes and the 30s healing reconcile are awaited by
    // nobody, so a rejection there used to be a log line and nothing more.
    // Arming the keeper makes a background failure self-heal instead.
    onBackgroundFailure: () => keeper?.notifyClosed(),
    // A contract change, not a connection failure — the stream is healthy and
    // herdr is answering, so the keeper has nothing to recover. Announced only
    // on CHANGE (see Supervisor.noteShape), which is what keeps a 30s
    // reconcile from burying the one line that mattered.
    onSubscribed: (panes) => {
      if (bootLog.inBoot) bootLog.notePanes(panes);
      else console.info("herdr: subscribed", { panes });
    },
    // Structural events only (see socket.ts's STRUCTURAL_SUBSCRIPTIONS) —
    // absent in `--demo`, which has no herdr session tree to invalidate.
    onTreeStale: () => hub.sendTreeStale(),
    onShapeChange: (verdict) => {
      // Three explicit branches. `shapeMessage` returns null for BOTH `ok` and
      // `unknown`, so a two-branch version announced "every field present" when
      // nothing had been inspected at all — a reassurance about data that was
      // never read.
      // A broken shape is announced in FULL even during boot: it is the one
      // verdict that must never be compressed into a status line.
      if (bootLog.inBoot && verdict.kind !== "broken") {
        bootLog.noteShape(verdict.kind);
        return;
      }
      if (verdict.kind === "broken") {
        // `shapeMessage` is typed `string | null` because it returns null for
        // `ok` and `unknown`. This branch is `broken`, so a null here would be
        // a bug in shape.ts — reported, never quietly passed over.
        warn(
          shapeMessage(verdict, herdrProtocol ?? 0) ??
            "paddock: herdr's agent.list does not match what paddock reads, and shapeMessage gave no detail",
        );
      } else if (verdict.kind === "ok") {
        console.info("herdr: agent.list carries every field paddock reads");
      } else {
        console.info("herdr: no panes to inspect — the agent.list contract is unverified");
      }
    },
  });

  // The pane set after a herdr restart is usually IDENTICAL to what it was
  // before — same agents, dead socket. Supervisor.resubscribe() skips
  // re-opening the stream when the computed pane set matches what it already
  // believes is live, so invalidateSubscription() must run first to clear
  // that belief; otherwise refresh() would reconcile, compute the same key,
  // take the early return, and never re-open the stream at all.
  //
  // invalidateSubscription() is a plain synchronous setter with no mutex and
  // is called immediately here, not queued behind Supervisor's own
  // refreshLoop/refreshQueued coalescing. It no longer needs to be: the
  // invalidation now also bumps a generation counter that resubscribe()
  // captures before awaiting openStream(), so an invalidation landing while
  // an UNRELATED refresh() is mid-open can no longer be overwritten by that
  // refresh's post-await `openPaneKey` write. The losing side is the stale
  // claim, not the invalidation — worst case one extra reopen.
  keeper = new StreamKeeper({
    refresh: async () => {
      // Re-ping, so `health.herdrProtocol` is the daemon actually answering
      // rather than the one that answered at boot. A herdr upgraded underneath
      // a running paddock is the ordinary case — the protocol is read only when
      // the daemon is first reached — and without this the reported number went
      // stale in exactly the scenario the field exists for, including printing
      // a boot-time protocol next to a genuinely missing field.
      //
      // A ProtocolMismatchError here is fatal by the keeper's own rule: an
      // OLDER daemon cannot be retried into compatibility. Deliberately NOT
      // logged on the newer path — recovery can run repeatedly, and the drift
      // was already announced once at startup.
      const recheck = await checkProtocol(socketPath);
      herdrProtocol = recheck.kind === "newer" ? recheck.herdr : HERDR_PROTOCOL;

      supervisor!.invalidateSubscription();
      return supervisor!.refresh();
    },
    onFatal: () => process.exit(1),
  });

  // herdr-core is optional and never blocks boot for long: the supervisor logs
  // its own state, so a missing app costs one INFO line. Started BEFORE the
  // herdr wait when its socket is on disk, so boot knows whether paddock can
  // run on the app alone (`mayRunWithoutHerdr`). With no core socket at all,
  // the herdr path below runs exactly as it did before there was a core.
  const coreSocketPath = () => locateCoreSocket(process.env, process.getuid?.() ?? 0, (p) => existsSync(p));
  const startCore = (): CoreSupervisor => {
    if (coreSupervisor) return coreSupervisor;
    coreSupervisor = new CoreSupervisor({
      connect: () => {
        const path = coreSocketPath();
        return path ? new CoreClient(path) : null;
      },
      store,
      onDelta: deltaSink(hub, notifier, watch),
      scope: () => settings.machines(),
    });
    settings.onChange(() => coreSupervisor?.rescope());
    coreSupervisor.start();
    return coreSupervisor;
  };
  /** Is a core connected? Starts it when its socket is there; bounded, because
   *  a core that accepts and never answers must not hold boot for the request
   *  timeout. */
  const coreConnected = async (): Promise<boolean> => {
    const path = coreSocketPath();
    if (!coreSupervisor && (path === null || !existsSync(path))) return false;
    const sup = startCore();
    await Promise.race([sup.firstAttempt(), Bun.sleep(3_000)]);
    return sup.connection() !== null;
  };
  const coreFirst = await coreConnected();

  // Bounded wait rather than a bare try/catch: a herdr that is not up YET is
  // not the same failure as a herdr answering with an incompatible protocol,
  // and this used to exit for both. See `herdr/await-start.ts` for which
  // failures are waited on and why the wait has a ceiling.
  //
  // With a core already connected there is no wait: paddock has something to
  // serve, and a herdr that starts later is picked up in the background.
  const waitMs = resolveWaitMs(process.env);
  const connectHerdr = async () => {
    const check = await checkProtocol(socketPath);
    // Before `start()`, so a shape message printed during it names the
    // protocol actually answering rather than "0".
    herdrProtocol = check.kind === "newer" ? check.herdr : HERDR_PROTOCOL;
    if (check.kind === "newer") {
      // Reported once, at INFO: this is the ordinary case now, not a problem.
      // herdr bumps its protocol often and mostly additively, and the fields
      // paddock reads are verified against live data below.
      console.info(
        `herdr protocol ${check.herdr} is newer than this paddock (built for ${check.paddock});` +
          " verifying the fields paddock reads against agent.list",
      );
    }

    // `!` for the same reason the keeper's refresh() above uses it: assigned
    // unconditionally at construction, but inside a closure TS cannot see it.
    await supervisor!.start();
    return check.kind === "newer" ? check.herdr : HERDR_PROTOCOL;
  };
  const started = await connectWithWait({
    socketPath,
    budgetMs: coreFirst ? 0 : waitMs,
    connect: connectHerdr,
    onWaiting: (_err, pathKind) =>
      warn(herdrWaitingMessage(socketPath, pathKind, waitMs)),
  });

  if (started.kind !== "ready" && mayRunWithoutHerdr(started, coreFirst || (await coreConnected()))) {
    // App only: terminal herdr is absent and the core is up. Said once, at
    // INFO, with the reason — the spec's "either backend may be absent".
    // Settings → Connection shows herdr as not connected.
    console.info(
      `paddock: terminal herdr is not running (${socketPath}: ${(started.err as Error)?.message ?? String(started.err)});` +
        " running with herdr-core only — terminal herdr is picked up when it starts",
    );
    // Picked up later, with no wait ceiling and no per-attempt log: the
    // absence was said above. A herdr that then appears WRONG (a protocol
    // mismatch, a path that is not a socket) is said once and left alone —
    // exiting would take the app's agents down with it.
    void connectWithWait({ socketPath, budgetMs: Number.POSITIVE_INFINITY, connect: connectHerdr }).then((later) => {
      if (later.kind === "ready") {
        herdrProtocol = later.protocol;
        // The boot-time shape rule, applied late: rendering every agent in one
        // wrong state is worse than not showing them. At boot that is an exit;
        // here the app's agents are already being served, so terminal herdr is
        // refused instead — its agents removed, its stream closed, and no retry
        // until paddock restarts. `onShapeChange` has already printed the
        // detail, and `health.schemaWarning` keeps saying it.
        if (supervisor!.shape.kind === "broken") {
          console.error(
            "paddock: refusing to show terminal herdr — herdr's agent.list does not match what paddock reads;" +
              " still running with herdr-core only (restart paddock after fixing it)",
          );
          keeper?.stop();
          supervisor!.stop();
          herdrStream.close();
          deltaSink(hub, notifier, watch)(store.removeOrigin("herdr"));
          return;
        }
        console.info("paddock: terminal herdr is up; showing both backends");
        return;
      }
      const { err, pathKind } = later;
      if (err instanceof ProtocolMismatchError) warn(err.message);
      else if (isDiagnosableHerdrFailure(err, pathKind)) warn(herdrUnreachableMessage(socketPath, err, pathKind));
      else console.error(err);
      console.info("paddock: still running with herdr-core only");
    });
  } else if (started.kind !== "ready") {
    // Unchanged reporting: a mismatch speaks for itself, a diagnosable
    // failure gets the sentence built for it, and anything else keeps its
    // stack. `gaveUp` lands here too — after the wait, an absent herdr is
    // exactly the failure it always was.
    const { err, pathKind } = started;
    // Only when it genuinely SLEPT. `waitedMs > 0` was the wrong test: a few
    // milliseconds elapse during the one immediate attempt even with the
    // budget set to 0, so it claimed a wait that never happened. More than one
    // attempt is exactly "it backed off and tried again".
    if (started.kind === "gaveUp" && started.attempts > 1) {
      warn(herdrNeverAppearedMessage(started.waitedMs, started.attempts));
    }
    if (err instanceof ProtocolMismatchError) warn(err.message);
    else if (isDiagnosableHerdrFailure(err, pathKind))
      warn(herdrUnreachableMessage(socketPath, err, pathKind));
    else console.error(err);
    process.exit(1);
  } else {
    herdrProtocol = started.protocol;

    // A core whose socket was not there at boot may still come: the
    // supervisor retries on its own, as it always has.
    startCore();

    // The startup half of the shape check. `start()` has just reconciled, so
    // this verdict is about real data. Refusing here is deliberate: rendering
    // every agent in one wrong state, or every row under the same label, is
    // worse than not starting, because the operator would act on it.
    //
    // Never waited on: this is a LIVE herdr giving a real answer, and it will
    // give the same one in a minute.
    const shape = supervisor.shape;
    if (shape.kind === "broken") {
      // Worded for BOTH causes. A verdict can be broken because a required
      // field is gone OR because agent_status carries a value outside the
      // generated enum, and "missing fields" would misdescribe the second —
      // sending the operator to look for an absent key that is right there.
      console.error(
        "paddock: refusing to start — herdr's agent.list does not match what paddock reads",
      );
      process.exit(1);
    }
  }
}

// Named rather than inline so `paddock tunnel` can build a SECOND app from the
// same dependencies plus the pairing gate — one description of the app, not two
// that could drift.
/**
 * The public hostnames this process answers on, for the same-origin gate.
 *
 * ONE definition, handed to every consumer: both apps' write middleware and
 * both listeners' `/ws` upgrade. They must never be able to disagree about
 * which origins are legitimate — a write accepted from an origin the socket
 * refuses (or the reverse) is a gate with a seam in it.
 *
 * Empty until an operator saves a `publicUrl` or a tunnel run sets one, which
 * is `origin.ts`'s documented inactive case rather than a weakening.
 */
const publicHosts = () => publicHostsFrom(settings.current().publicUrl, tunnelUrl);

/**
 * The DEMO's own `JournalReader` — confined to the `DEMO` branch below, never
 * touching a real session log. `--demo` is the mode README screenshots come
 * from (CLAUDE.md), and until this existed every seeded demo agent answered
 * `source: "reconstruction"` unconditionally: `sessionFor` had no supervisor
 * to ask (demo mode never constructs one), so the real `createJournalReader`
 * always got `session: null` — the exact gap this wiring closes.
 *
 * The decision itself (`demoJournalPage`) lives in `@server/demo`, alongside
 * `demoAgents`'s matching `hasJournal` flag and the SAME shared transcript
 * `web/demo/backend.ts` serves for the static build, so both demo hosts tell
 * one story. This object only adapts that decision to the real
 * `JournalReader` interface `routes.ts` expects.
 */
const demoJournal: JournalReader = {
  read: (session) => Promise.resolve(demoJournalPage(session)),
};

// Pushes the open pane's screen over the socket where the backend can say it
// moved — app terminals, through their mirrors. Not in --demo: its actions
// have no mirror, and its panes poll the demo's synthetic screens as before.
const screenStream = new ScreenStream({
  agent: (id) => store.snapshot().find((a) => a.agentId === id) ?? null,
  watch: (id, onChange) => (!DEMO && isCoreId(id) ? coreScreens.watch(rawCoreId(id), onChange) : null),
  read: (id, state) => {
    if (!actions) return Promise.reject(new Error("no backend"));
    return actions.readOutput(id, state, resolveReadLines(undefined), false);
  },
});

// True only once the tailnet listener is up with the relay enabled; the
// health thunk reads it, so it never claims a listener that failed to bind.
let remoteTerminals = false;

// The remote `paddock remote add` registered (`remote.json`), for health and
// the Sleep / Wake routes. Not in --demo: its config dir is a fresh empty one,
// and a demo must never run `hc machine rm` or `add` — its routes refuse.
const remoteWarn = (m: string) => console.warn(`paddock: ${m}`);
// Every hc call here is killed if it runs over: a stuck hc must not freeze
// health or leave a Sleep / Wake unanswered.
const hcRun = spawnRunWithin(HC_TIMEOUT_MS);
const remoteStatus = DEMO ? null : createRemoteStatus({ run: hcRun, configDir: CONFIG_DIR, warn: remoteWarn });
void remoteStatus?.refresh().catch((e) => remoteWarn(`[remote] cannot read the remote's state: ${(e as Error).message}`));
const remoteActions = DEMO ? demoRemote() : {
  async sleep() {
    const out = await sleepRemote({ run: hcRun, configDir: CONFIG_DIR, warn: remoteWarn });
    // Re-read now, so the health the client fetches next says what just happened.
    await remoteStatus?.refresh({ fresh: true });
    return out;
  },
  async wake() {
    const out = await wakeRemote({
      run: hcRun, fetch, configDir: CONFIG_DIR,
      paddockPath: resolvePaddockPath(Bun.which("paddock"), process.execPath),
      log: (m) => console.info(`paddock: ${m}`), warn: remoteWarn,
    });
    await remoteStatus?.refresh({ fresh: true });
    return out;
  },
};

const appDeps = {
  store,
  watch,
  publicHosts,
  hub,
  actions,
  readTree,
  lookupPane,
  readTreeFor,
  // Not in --demo, for the reason `files` is absent there.
  remoteFiles: DEMO ? undefined : {
    read: async (machine: string, path: string, cwd: string | null) => {
      const core = coreSupervisor?.connection() ?? null;
      if (!core) throw new Error("herdr-core is not running");
      // Its own connection: up to 8 MB across another machine's line, which
      // on the shared one would hold every other call behind it.
      const params = { path, cwd, on: machine };
      const res = core.requestAlone
        ? await core.requestAlone<{ text: string }>("file.read", params, 60_000)
        : await core.request<{ text: string }>("file.read", params);
      return res.text;
    },
    // A private folder per file, under the system temp dir: the original
    // name is kept for the viewer, and two files with one name never meet.
    stage: async (name: string, text: string) => {
      const dir = await mkdtemp(join(tmpdir(), "paddock-remote-"));
      const path = join(dir, name);
      await writeFile(path, text, { mode: 0o600 });
      return path;
    },
  },
  // Not in --demo: there is no core there, and its machines would be the
  // operator's real hostnames.
  machines: DEMO ? undefined : async () => {
    const core = coreSupervisor?.connection() ?? null;
    if (!core) return null;
    const res = await core.request<{ machines: { name: string; host: string; state: string; since_ms?: number | null; why?: string | null }[] }>("machine.list", {});
    return res.machines.map((m) => ({ name: m.name, host: m.host, state: m.state, sinceMs: m.since_ms ?? null, why: m.why ?? null }));
  },
  /**
   * Re-read herdr now, for the one route that needs it.
   *
   * `supervisor` is null in `--demo` (there is no herdr to re-read) and until
   * the real one is constructed, so this is optional-chained rather than
   * captured — a demo rename simply has nothing to reconcile against, which
   * is the same honest 404-shaped answer every other herdr-backed route gives
   * there.
   *
   * Read through the binding rather than bound once, because `supervisor` is
   * assigned after this object is built.
   */
  reconcile: async () => { await supervisor?.reconcile(); },
  // The SAME value `toSpaceTree` tilde-ises with, above. One home directory,
  // read once, used in both directions — a second source for it would let the
  // outbound tilde and the inbound expansion disagree.
  home: process.env.HOME,
  settings,
  push,
  // Confined to the DEMO branch: a demo run must never read a real journal
  // off the operator's own disk, the same reasoning that keeps demo mode
  // from opening a real herdr connection.
  journal: DEMO ? demoJournal : createJournalReader(defaultRoots(process.env, homedir())),
  // Omitted entirely in DEMO, which makes the route answer with an empty list.
  // Two reasons, and the second is the load-bearing one: a demo has no project
  // to read, and README screenshots are taken in this mode — a real
  // enumeration would put the operator's own command names and descriptions
  // into an image destined for a public repository. That is exactly the
  // fixture leak `CLAUDE.md` says gets past reviewers.
  readCommands: DEMO
    ? undefined
    : (cwd: string) => readAgentCommands(cwd, claudeHomes(process.env, homedir())),
  // Omitted in DEMO for the reason `readCommands` is: a screenshot must not
  // carry the operator's real usage. And where no `claude` is on the PATH.
  readUsage: DEMO ? undefined : usageReader(),
  // Omitted in DEMO: a demo must never write to the operator's disk.
  saveSecret: DEMO ? undefined : (dir: string, name: string, value: string) => writeEnvSecret(dir, name, value),
  // Omitted in DEMO for the same reason `readCommands` is, but with a sharper
  // edge: a demo that accepted an upload and dropped it would LOOK like it
  // worked. Absent, the route says "not configured" and means it.
  saveUpload: DEMO
    ? undefined
    : (bytes: Uint8Array) => saveUpload(CONFIG_DIR, bytes, Date.now()),
  // Omitted in DEMO for the reason the two above are, and more sharply: a demo
  // must never serve a real file off the operator's disk, and README
  // screenshots are taken in this mode.
  files: DEMO ? undefined : createFileStore(),
  // For expanding a `~` path the transcript linkified. Absent in DEMO, where
  // the file routes do not exist at all.
  homeDir: DEMO ? undefined : homedir(),
  sessionFor: (id: string) => (DEMO ? demoSessionFor(id)
    : isCoreId(id) ? (coreSupervisor?.sessionFor(id) ?? null)
    : (supervisor?.sessionFor(id) ?? null)),
  health: () => ({
    ok: true,
    hostId,
    agents: store.snapshot().length,
    clients: hub.clientCount,
    // Demo mode has no herdr; otherwise the stream's REPORTED state (`up`),
    // not whether a socket happens to be open this instant: a routine
    // resubscribe (every agent start or exit) has no socket for a moment,
    // and the create sheet read that as terminal herdr not running.
    herdrConnected: DEMO ? true : (stream?.up ?? false),
    lastEventAt: supervisor?.lastEventAt ?? (demo ? Date.now() : null),
    // A broken token fails every send silently otherwise; exposed here so it
    // is visible within seconds rather than never.
    lastNotifyError: notifier.lastError,
    version: VERSION,
    latestKnown,
    managedBy,
    herdrProtocol: DEMO ? HERDR_PROTOCOL : herdrProtocol,
    // The demo shows the app's agents, so it reports a connected core and a
    // running app, the same way it reports `herdrConnected: true`: the screen
    // describes the demo's story. Every write in it is still refused.
    core: DEMO
      ? { connected: true, lastEventAt: Date.now(), generation: 1, version: null, detail: null }
      : (coreSupervisor?.health() ?? {
        connected: false, lastEventAt: null, generation: null, version: null, detail: "not started",
      }),
    app: { running: DEMO ? true : appRunning },
    // Read from the supervisor rather than cached here, for the same reason
    // herdrConnected reads the stream: a copy can go stale and then lie.
    schemaWarning: shapeSummary(supervisor?.shape ?? { kind: "unknown" }),
    remoteTerminals,
    remote: remoteStatus?.current() ?? null,
  }),
  remote: remoteActions,
  staticDir: process.env.PADDOCK_STATIC_DIR ?? "dist",
};

const app = createApp(appDeps);

// One set of socket handlers for every listener in this process, so a socket
// behaviour cannot land on one door and not the other (see ws/serve.ts).
const hubSocket = hubWebSocket({ hub, hostId, store, presence, screens: screenStream });

try {
  Bun.serve<WsData>({
    port: PORT,
    hostname: HOSTNAME,
    fetch(req, server) {
      // The `/ws` interception, the `upgrade failed` 400 and the three hub
      // handlers below are shared with the tunnel's gated listener rather than
      // written out here — `ws/serve.ts` says why. `null` means this request
      // is not the socket route, so it belongs to the app.
      // The hostnames a `/ws` upgrade may claim to come from. Read through a
      // thunk rather than captured: `publicUrl` is editable from the settings UI
      // while the process runs, and `tunnelUrl` is set mid-run by `paddock
      // tunnel`.
      const ws = tryUpgradeWs(req, server, publicHosts());
      if (ws !== null) return ws;
      return app.fetch(req);
    },
    websocket: hubSocket,
  });
} catch (err) {
  // EADDRINUSE only. Everything else rethrows with its stack intact — a
  // catch here that reported every failure as a port conflict would be worse
  // than the trace it replaced, and this project's rules forbid swallowing
  // errors, not formatting the one condition we recognise.
  if (errorCode(err) !== "EADDRINUSE") throw err;
  warn(portInUseMessage(PORT, HOSTNAME));
  process.exit(1);
}

/**
 * The tailnet listener: a SECOND, identity-gated door that `tailscale serve`
 * forwards to. The service only — a foreground `paddock` or `paddock tunnel`
 * never binds it — and only when `tailscale.json` enables it.
 *
 * Its app is the full app with ONE difference: its same-origin list also names
 * the ts.net host. The shared `publicHosts` thunk above is not changed, and
 * nothing on the listener above reads a Tailscale header.
 *
 * A failed bind warns and carries on: the dashboard on PORT is already serving,
 * and taking it down because the optional second door could not open would
 * trade a working dashboard for nothing.
 */
if (command === "serve" && serviceKindOf(process.env) !== undefined) {
  const cfg = await readTailscaleConfig(defaultConfigDir());
  if (cfg !== null) {
    // ONE thunk for the app's write gate and the listener's `/ws` upgrade:
    // decision 17's "a gate with a seam in it", which two copies would invite.
    const tailnetAllowed = () => tailnetHosts(publicHosts(), cfg.host);
    const tailnetApp = createApp({ ...appDeps, publicHosts: tailnetAllowed });
    const tailnetPort = TAILNET_PORT;
    const relayBlocked = cfg.remoteTerminals ? relayBlockedBy(process.env) : null;
    const tailnet = startTailnetListener({
      app: tailnetApp,
      websocket: hubSocket,
      port: tailnetPort,
      login: cfg.login,
      publicHosts: tailnetAllowed,
      relay: { enabled: cfg.remoteTerminals && relayBlocked === null, socket: coreRelaySocket(), blockedBy: relayBlocked },
    });
    if (tailnet.ok) {
      console.info(`tailscale: listening on 127.0.0.1:${tailnet.port} for https://${cfg.host} (allows ${cfg.login})`);
      remoteTerminals = cfg.remoteTerminals && relayBlocked === null;
      if (relayBlocked !== null) console.info(`tailscale: ${relayBlocked}`);
      else console.info(`tailscale: remote terminals (/api/core) are ${cfg.remoteTerminals ? "on" : "off"}`);
    } else {
      warn(
        `paddock: tailnet listener not started — ${tailnet.error}. ` +
          `The dashboard on port ${PORT} keeps serving; free port ${tailnetPort} ` +
          `or set PADDOCK_TAILNET_PORT, then restart the service.`,
      );
    }
  }
}

// A quiet system sends nothing at all, so without this the browser would
// declare a perfectly healthy link stale after 60s of idle agents.
hub.startHeartbeat();

// Boot is over. The single collected diagnostic line first, then the banner —
// so the URL sits under a blank line with nothing competing for the eye. Every
// call site above logs individually from here on.
const bootSummary = bootLog.summary();
if (bootSummary !== null) console.info(bootSummary);
bootLog.end();

say("");
say(listeningLine(HOSTNAME, PORT));

// After the URL, so it is the line the eye lands on last, and before the tunnel
// hint, which would otherwise separate the warning from what it is about.
const bindWarning = nonLoopbackBindWarning(HOSTNAME, PORT);
if (bindWarning !== null) {
  say("");
  warn(bindWarning);
  // The tunnel hint below is indented like the warning's own lines and reads as
  // part of it otherwise.
  say("");
}

// Nothing to nudge an operator who is already running `paddock tunnel` toward.
if (command !== "tunnel") {
  const hint = tunnelHint(settings.current().publicUrl, false);
  if (hint !== null) say(hint);
}

// What paddock is actually watching, under the labels the dashboard will show.
// This is where the cwd fallback earns its place: an operator who never named
// an agent can see at a glance whether `project p1` is the row they expected,
// instead of finding out by opening the dashboard.
const watching = store.snapshot();
if (watching.length > 0) {
  const names = watching.map((a) => a.name);
  // Truncated rather than wrapped: this is orientation, not the agent list.
  // The dashboard is the place that shows all of them.
  const shown = names.slice(0, 6).join(", ");
  const rest = names.length > 6 ? `, +${names.length - 6} more` : "";
  say(`  watching ${names.length === 1 ? "1 agent" : `${names.length} agents`}: ${shown}${rest}`);
}
say("");

/**
 * A new release, told to the operator where they are certain to look.
 *
 * The dashboard has carried this since the update check existed — `latestKnown`
 * rides the heartbeat to `HostHeader`, which renders it deliberately dim,
 * because an available update is not an alarm. What none of that reaches is the
 * TERMINAL: `paddock` was started there, and nothing printed there ever
 * mentioned a new version, so the only way to find out was to already be
 * looking at the dashboard for another reason.
 *
 * Announced when the answer ARRIVES, not at banner time. The check is async and
 * caches for a day, so the cached case usually resolves before the bind and the
 * uncached case lands seconds after it — printing only at banner time would
 * have silently dropped whichever half of that race lost.
 */
function updateLine(latest: string): void {
  announcedVersion = latest;
  say(`  paddock ${latest} is available — run \`paddock update\``);
  say("");
}
bannerPrinted = true;
if (latestKnown !== null) updateLine(latestKnown);

// Written AFTER the bind, deliberately. A paddock that failed to take the port
// must not overwrite the state of the one already holding it.
//
// recordState never throws and reports its own failures: the dashboard is the
// product, and neither an unwritable config dir nor an unreadable command line
// may take down a paddock that has already bound its port. That is not
// hypothetical for the config dir — oven/bun:1-alpine's passwd has only uid
// 1000, and docker-compose.yml runs `user: "${UID}:${GID}"` from the host, so
// on any host whose UID isn't 1000 `homedir()` resolves to `/` and the write
// is EACCES — the exact shape that, unguarded, previously killed an
// already-bound server via scheduleUpdateChecks (see update-check.ts).
const stateDir = defaultConfigDir();
await recordState(stateDir, {
  pid: process.pid,
  port: PORT,
  version: VERSION,
  startedAt: Date.now(),
  managedBy: serviceKindOf(process.env),
});

/**
 * Extra teardown for whatever this run happens to own, or null.
 *
 * THE ONLY SIGNAL HANDLERS IN THIS PROCESS ARE THE PAIR BELOW. Anything that
 * needs to shut something down on Ctrl-C registers here instead of calling
 * `process.on("SIGINT", …)` itself — `paddock tunnel` does exactly that with
 * `registerShutdown`. Two handlers would run CONCURRENTLY, not in sequence,
 * and this one calls `process.exit(0)`: it would routinely win the race and
 * kill the process while the other was still awaiting a child's death, which
 * for the tunnel means an ORPHANED cloudflared — a public URL still resolving
 * with no paddock behind it, from a terminal that has already returned to a
 * prompt. See the matching comment in `tunnel/run.ts`.
 *
 * It resolves to whether the teardown actually worked, and `false` becomes a
 * non-zero exit status below.
 */
let onShutdown: (() => Promise<boolean>) | null = null;

// Foreground runs write it too, so `status` and `stop` do not depend on how
// paddock was started.
let clearing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (clearing) return;
    clearing = true;
    // Pending settle timers are unref'd, so they cannot hold the process
    // open — but a timer that fires against a torn-down store would report
    // about an agent nobody is watching any more.
    notifier.dispose();
    coreSupervisor?.stop();
    // The sweep timer is unref'd too, but a stale-viewer entry surviving this
    // process's own shutdown would answer `viewers()` on a socket that no
    // longer exists.
    presence.dispose();
    // Unref'd, so it could never hold the process open — cleared anyway, so a
    // tick cannot land mid-teardown and print an update notice underneath the
    // shutdown report.
    updateChecks.stop();
    void (async () => {
      /**
       * 0 ONLY for a shutdown that actually finished.
       *
       * A `cloudflared` that could not be killed is a public URL still
       * resolving with nothing behind it — the one failure `paddock tunnel`
       * exists to prevent — and it is invisible from a terminal that has
       * returned to a prompt. Exiting 0 there would report that as success to
       * everything that reads an exit status: a wrapper script, a systemd
       * unit, `&&` in a shell. The teardown reports the failure on stderr and
       * keeps going, and the status is how the failure leaves this process.
       */
      let code = 0;
      try {
        // AWAITED, and before the exit below: the point of routing the
        // tunnel's teardown through here is that the child is dead before
        // this process is.
        const cleanly = await onShutdown?.();
        // `undefined` means no teardown was registered — a plain `paddock`,
        // with nothing that could have failed to stop.
        if (cleanly === false) code = 1;
      } catch (e) {
        // Reported, then stepped past. A teardown that failed must not stop
        // the state file from being cleared, or `status` reports a running
        // paddock for ever. Non-zero for the same reason as above: a teardown
        // that threw did not finish, and must not look like one that did.
        console.error(`paddock: shutdown step failed (${String(e)})`);
        code = 1;
      }
      await removeOwnState(stateDir, process.pid).catch((e) =>
        console.error(`paddock: could not clear state file (${String(e)})`),
      );
      process.exit(code);
    })();
  });
}

/**
 * The second half of `paddock tunnel` — see the first half near the top.
 *
 * LAST IN THE FILE, deliberately. `runTunnel` spawns cloudflared, and the
 * handler above is what kills it again; dispatching the tunnel any earlier
 * would open a window in which a `SIGTERM` reached a process with no handler
 * registered at all, which is the orphaned-child failure by yet another route.
 *
 * The plain listener above is already bound and behaves exactly as it does for
 * a bare `paddock`. Everything the tunnel adds is a SECOND listener.
 */
if (command === "tunnel") {
  const pairing = new Pairing();
  // Rebuilt WITH `pairing`, because the pairing routes must exist on the app
  // the gated listener serves — and must not exist on the plain one.
  const gatedApp = createApp({ ...appDeps, pairing, tunnelUrl: () => tunnelUrl });
  let code: number;
  try {
    code = await runTunnel({
      app: gatedApp,
      hub,
      hostId,
      store,
      presence,
      screens: screenStream,
      pairing,
      port: Number(process.env.PADDOCK_TUNNEL_PORT ?? 8788),
      bin: tunnelBin,
      deadlineMs: tunnelDeadlineMs,
      setPublicUrl: (u) => { tunnelUrl = u; },
      publicHosts,
      registerShutdown: (fn) => { onShutdown = fn; },
      // `publishing: null` — this form serves the dashboard ITSELF, which is
      // what lets `paddock status` report the whole thing as up rather than
      // saying "paddock not running" while the dashboard is plainly served.
      record: { dir: stateDir, publishing: null },
    });
  } catch (err) {
    // `runTunnel` turns the failures it recognises into exit codes, so this is
    // the unrecognised remainder. The state file is cleared BEFORE the rethrow
    // regardless: a throw out of a top-level await ends the process without
    // running either `removeOwnState` below, and the residue is a state file
    // describing a process that has gone — which `paddock status` then reports
    // as running. The error itself is rethrown untouched, stack and all.
    await removeOwnState(stateDir, process.pid).catch((e) =>
      console.error(`paddock: could not clear state file (${String(e)})`),
    );
    throw err;
  }
  // Reached only when the run ended on its own — `--for` elapsed, or
  // cloudflared died. A Ctrl-C exits from the handler above instead. The state
  // file is cleared here too, or an instance that closed its own tunnel would
  // leave `paddock status` describing a process that no longer exists.
  await removeOwnState(stateDir, process.pid).catch((e) =>
    console.error(`paddock: could not clear state file (${String(e)})`),
  );
  process.exit(code);
}

/**
 * The `/api/core` relay's socket handlers: every connection spawns
 * `herdr-core connect` — paddock watches herdr-core's default session (see
 * `locateCoreSocket`), so no `--session`, and `HC_SESSION` is taken out of the
 * child's env (`relayEnv`) so it cannot pick another one — and stderr is logged
 * line by line at INFO, so a refusal from the core is visible rather than lost.
 */
function coreRelaySocket() {
  const log = (m: string) => console.info(m);
  return relaySocket({
    log,
    argv: () => {
      const bin = findCoreBinary();
      return bin === null ? null : relayArgv({ bin, session: null });
    },
    spawn: (argv) => {
      const child = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: relayEnv(process.env) });
      void (async () => {
        let rest = "";
        const decoder = new TextDecoder();
        for await (const chunk of child.stderr) {
          rest += decoder.decode(chunk, { stream: true });
          const lines = rest.split("\n");
          rest = lines.pop() ?? "";
          for (const line of lines) if (line.trim() !== "") log(`relay: herdr-core connect: ${line}`);
        }
        if (rest.trim() !== "") log(`relay: herdr-core connect: ${rest}`);
      })().catch((err) => log(`relay: reading herdr-core connect's stderr failed (${String(err)})`));
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: child.exited,
        kill: () => child.kill(),
      };
    },
  });
}

/** The usage reader, or undefined when this machine has no `claude` CLI. */
function usageReader() {
  const bin = Bun.which("claude");
  if (!bin) {
    console.info("usage: no claude CLI on the PATH; the limits strip is off");
    return undefined;
  }
  return createUsageReader({ run: () => runClaudeUsage(bin) });
}
