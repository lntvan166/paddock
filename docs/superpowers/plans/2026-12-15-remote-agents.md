# Remote agents in the Herdr app — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Open another machine's herdr agents as real, interactive terminals in the Herdr app, listed in their own sidebar block, by relaying herdr-core's protocol through that machine's tailnet paddock.

**Architecture:** The remote paddock gains an opt-in WebSocket route `/api/core` on its tailnet listener only, which pipes bytes to a `herdr-core connect` child. The desktop registers the remote as a temporary hc machine whose `--via` is `paddock pipe <url>`, so `hc attach <machine>/<t>` works. A new Herdr mod `paddock-remote` lists the remote's agents from `/api/agents` and opens each as a tab running `hc attach` in a local space named after the remote.

**Tech Stack:** Bun + TypeScript (server, CLI, `bun test`), Hono routes, Herdr app mod (QuickJS, gpui-kit, `herdr` module).

**Spec:** `docs/design/2026-12-15-remote-agents-design.md`

## Global Constraints

- Public repo: no real host names, tailnet names, user names or agent names anywhere (code, tests, docs, commits). Use `mac.example-team.ts.net`, machine `mac`, agents `api-refactor`, `flaky-test-fix`, `docs-cleanup`. `make check-clean` before every commit.
- `/api/core` exists ONLY on the tailnet listener, behind `tailnetRefusal`, and only when `tailscale.json` has `remoteTerminals: true`. Off → `403` JSON `{ok:false, detail}` naming `paddock tailscale --allow-remote-terminals`.
- The relay always spawns `herdr-core connect` (plus `--session <s>` only when paddock watches a non-default session). Nothing a client sends is ever interpreted as a command.
- `remoteTerminals` is stored in `tailscale.json` (CLI-written only), never `settings.json`.
- No swallowed errors: no empty catch, no `2>/dev/null`; relay child exit and socket close are logged at INFO with the reason.
- Never put payloads in a GET query string.
- Dependency direction stays `herdr/socket → adapter → store → hub → web`; herdr-core knowledge stays under `src/server/herdr-core/`.
- The mod never runs a program (`exec`, `run`) from render; only from handlers or `cx.spawn` work started in init/poll.
- `make test` (not bare `bun test`) and `make check` must pass at the end of every task.

## Review Focus

1. **Large and binary output through the pipe** — a full-screen redraw or a history dump is hundreds of KB with NUL and high bytes; expect it byte-identical. Pinned in Task 5 (1 MiB random round trip).
2. **Orphaned children** — closing the tab, the network dropping, or the remote paddock restarting must not leave `herdr-core connect` processes running on the remote. Pinned in Task 2 (socket close kills child; child exit closes socket).
3. **Hub frames on the tailnet listener after raising its payload cap** — the phone's `/ws` through Tailscale must still ignore frames over 1 KB. Pinned in Task 2.
4. **Relay turned off or identity refused** — the pipe must exit non-zero with one readable line, not hang; the list header must say why. Pinned in Task 5 (403 → exit 1 + detail) and Task 8 (header state `relay-off`).
5. **A used screen** — opening an agent that already has a tab must focus that tab, not open a second; opening after the remote space was closed must recreate it. Pinned in Task 8 (`findAttachTerminal`, `planOpen`) and the live check in Task 10.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/server/tailscale/config.ts` (modify) | `remoteTerminals` in `tailscale.json` |
| `src/server/tailscale/command.ts` (modify) | `--allow-remote-terminals` / `--no-remote-terminals` |
| `src/server/herdr-core/relay.ts` (create) | argv of the child; WebSocket ↔ child byte pump |
| `src/server/tailscale/listener.ts` (modify) | upgrade `/api/core`, dispatch relay vs hub sockets |
| `src/server/ws/serve.ts` (modify) | `WsData` gains `relay` |
| `src/server/index.ts` (modify) | wire relay into the tailnet listener; health fields |
| `src/server/routes.ts` (modify) | `ETag` / `304` on `/api/agents` |
| `src/server/remote/pipe.ts` (create) | `paddock pipe <url>` |
| `src/server/remote/command.ts` (create) | `paddock remote add|rm`, `remote.json` |
| `src/server/cli.ts` (modify) | verbs `pipe`, `remote`; usage text |
| `src/server/herdr-core/adapter.ts`, `supervisor.ts`, `tree.ts`, `actions.ts` (modify) | hide relay machines |
| `herdr/paddock-remote/` (create) | the mod: `mods/paddock-remote/{mod.json,main.js,model.js}`, `RECIPE.md` |
| `herdr/paddock/mods/paddock/main.js` (modify) | remote-terminals row in the Tailscale section |
| `docs/architecture.md`, `docs/decisions.md`, `README.md` (modify) | routes table, the decision, the feature |

---

### Task 1: `remoteTerminals` opt-in in `tailscale.json` and the CLI

**Files:**
- Modify: `src/server/tailscale/config.ts`, `src/server/tailscale/command.ts`, `src/server/cli.ts` (usage lines + `VALUE_FLAGS` untouched; the two new flags are boolean)
- Test: `tests/tailscale-config.test.ts`, `tests/tailscale-command.test.ts`

**Interfaces:**
- Produces: `TailscaleConfig.remoteTerminals: boolean` (absent in an older file reads as `false`); `TailscaleOpts.remoteTerminals?: boolean` (`true` from `--allow-remote-terminals`, `false` from `--no-remote-terminals`, `undefined` keeps the stored value).

- [ ] **Step 1: Write failing tests**
  - `readTailscaleConfig` on `{enabled:true,login:"a@b",host:"mac.example-team.ts.net"}` → `remoteTerminals: false`.
  - with `"remoteTerminals": true` → `true`; with `"remoteTerminals": "yes"` → `null` and a log containing `` `remoteTerminals` must be a boolean``.
  - `writeTailscaleConfig` round-trips `remoteTerminals: true`.
  - `runTailscale` with `remoteTerminals: true` writes it; a second run with `remoteTerminals: undefined` keeps `true`; with `false` writes `false`. Its success output mentions `remote terminals: on` / `off`.
  - `runTailscaleOff` with `--allow-remote-terminals` is refused like `--login` (`takes no --allow-remote-terminals`).
- [ ] **Step 2: Run** `bun test tests/tailscale-config.test.ts tests/tailscale-command.test.ts` — expect the new cases to FAIL.
- [ ] **Step 3: Implement** — add `"remoteTerminals"` to `KEYS`, validate optional boolean, carry it through `writeTailscaleConfig`; in `runTailscale` read the existing file first and merge; parse the flags where `--login` is parsed. Usage line: `paddock tailscale [off] [--allow-remote-terminals | --no-remote-terminals]`.
- [ ] **Step 4: Run** the same tests + `make check` — PASS.
- [ ] **Step 5: Commit** `feat(tailscale): opt-in for remote terminals, CLI-only in tailscale.json`

### Task 2: The core relay on the tailnet listener

**Files:**
- Create: `src/server/herdr-core/relay.ts`
- Modify: `src/server/ws/serve.ts` (`WsData`), `src/server/tailscale/listener.ts`, `src/server/index.ts` (pass `relay` into `startTailnetListener`)
- Test: `tests/core-relay.test.ts`, `tests/tailscale-listener.test.ts`

**Interfaces:**
- Produces:
  - `export const RELAY_PATH = "/api/core"`
  - `relayArgv(o: { bin: string; session: string | null }): string[]` → `[bin, "connect"]` or `[bin, "connect", "--session", s]`
  - `findCoreBinary(o?: { which?: (b: string) => string | null; home?: string; exists?: (p: string) => boolean }): string | null` — `herdr-core` on PATH, else `~/.local/bin/herdr-core`
  - `interface RelayConn { child: ChildLike; closed: boolean }` and `relaySocket(o: { spawn: (argv: string[]) => ChildLike; argv: () => string[] | null; log: (m: string) => void }): { open(ws), message(ws, data), close(ws, code, reason) }` where `ChildLike = { stdin: { write(b: Uint8Array): void; flush(): void; end(): void }; stdout: AsyncIterable<Uint8Array>; exited: Promise<number>; kill(): void }`
  - `TailnetListenerOpts.relay?: { enabled: boolean; socket: ReturnType<typeof relaySocket> }`
  - `WsData.relay?: RelayConn`

- [ ] **Step 1: Write failing tests** (`tests/core-relay.test.ts`, fake child)
  - `relayArgv({bin:"/x/herdr-core", session:null})` equals `["/x/herdr-core","connect"]`; with `session:"work"` appends `--session work`.
  - `findCoreBinary` prefers PATH, falls back to `<home>/.local/bin/herdr-core` when it exists, else `null`.
  - open → spawn called once with `argv()`; a client message `"rm -rf /"` (text) is written to child stdin as bytes and spawn is NOT called again (nothing is interpreted).
  - child stdout chunk `Uint8Array([0,255,10])` → `ws.sendBinary` with the same bytes.
  - socket close → `child.kill()` called once; log contains `relay: closed`.
  - child exit code 3 → `ws.close` called; log contains `relay: herdr-core connect exited with 3`.
  - `argv()` returning `null` (no binary) → `ws.close(1011, "herdr-core is not installed here")`, no spawn.
- [ ] **Step 2: Write failing listener tests** (`tests/tailscale-listener.test.ts`, real `Bun.serve` on port 0, login header set)
  - `GET /api/core` upgrade with `relay.enabled:false` → `403` JSON detail contains `paddock tailscale --allow-remote-terminals`.
  - without the identity header → `403` from the gate (relay never consulted).
  - enabled → `101` and the fake child receives a binary frame of 64 KiB intact.
  - a hub `/ws` client on the same listener sending a 2 KB text frame stays connected and the frame is ignored (parse returns null).
  - a plain `GET /api/core` (no upgrade): `403` with the same detail when off, `426` `{detail:"upgrade required"}` when on.
  - the MAIN listener's app answers `/api/core` with `404`.
- [ ] **Step 3: Run** `bun test tests/core-relay.test.ts tests/tailscale-listener.test.ts` — FAIL.
- [ ] **Step 4: Implement** `relay.ts`; in `startTailnetListener` handle `RELAY_PATH` after the gate and before `tryUpgradeWs` (`srv.upgrade(req, { data: { relay: … } })`); websocket handler dispatches on `ws.data.relay` to the relay socket, else the hub handler; set `maxPayloadLength: 1 << 20` on the tailnet listener only. In `index.ts` build `relaySocket` with `Bun.spawn(argv, {stdin:"pipe", stdout:"pipe", stderr:"pipe"})` (stderr lines logged at INFO) and `enabled: cfg.remoteTerminals`.
- [ ] **Step 5: Run** tests + `make check` — PASS.
- [ ] **Step 6: Commit** `feat(server): relay herdr-core over the tailnet listener, opt-in`

### Task 3: Health fields and a cheap `/api/agents`

**Files:**
- Modify: `src/server/index.ts` (health), `src/server/routes.ts`, `src/shared/types.ts` (health shape, if typed there)
- Test: `tests/routes.test.ts` (or the file where `/api/agents` is tested — `grep -l "/api/agents\"" tests`)

**Interfaces:**
- Produces: health gains `remoteTerminals: boolean` (true only when the tailnet listener runs with the relay enabled). `core.version` already exists and is what Task 6 compares. `/api/agents` sends `ETag: "<digest>"` (weak-free, quoted, sha1 hex of the JSON body) and answers `304` with no body when `If-None-Match` equals it.

- [ ] **Step 1: Failing tests** — `GET /api/agents` has an `ETag`; repeating with `If-None-Match` set to it → `304`, empty body; after a store change → `200` and a different `ETag`; health JSON has `remoteTerminals: false` by default.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** with `Bun.CryptoHasher("sha1")` over the serialised body.
- [ ] **Step 4: Run** tests + `make check` — PASS.
- [ ] **Step 5: Commit** `feat(api): ETag on /api/agents; health says whether remote terminals are on`

### Task 4: Hide relay machines from this machine's paddock

**Files:**
- Modify: `src/server/herdr-core/adapter.ts`, `supervisor.ts`, `tree.ts`, `actions.ts`
- Test: `tests/core-machines.test.ts`, `tests/core-supervisor.test.ts`

**Interfaces:**
- Produces: `relayMachines(machines: CoreMachineView[]): ReadonlySet<string>` — names where `temporary === true && via === true && /\bpaddock\b.*\bpipe\b/.test(target)`. `inScope(scope, address, machine?, hidden?: ReadonlySet<string>)` returns `false` for any address whose machine is in `hidden`, even with scope `"all"`.

- [ ] **Step 1: Failing tests** — `relayMachines` picks `{name:"mac",temporary:true,via:true,target:"/usr/local/bin/paddock pipe https://mac.example-team.ts.net"}`, not an ssh machine nor a temp machine with another `via`; `inScope("all","mac/t7",null,new Set(["mac"]))` is `false`, `inScope("all","vps/t7",null,new Set(["mac"]))` `true`; supervisor with scope `"all"` and a list containing a relay machine's terminals publishes none of them; an event for `mac/t7` is ignored.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** — the supervisor keeps `hidden` from the latest `terminal.list` `machines` and passes it at all `inScope` calls; `tree.ts` and `actions.ts` take it from the same list they already read.
- [ ] **Step 4: Run** tests + `make check` — PASS.
- [ ] **Step 5: Commit** `fix(core): a machine reached through paddock pipe is never listed by this paddock`

### Task 5: `paddock pipe <url>`

**Files:**
- Create: `src/server/remote/pipe.ts`
- Modify: `src/server/cli.ts` (verb `pipe`, usage line `paddock pipe <url>   (for hc machine --via) bytes between stdin/stdout and a remote paddock's herdr-core`)
- Test: `tests/remote-pipe.test.ts`

**Interfaces:**
- Produces: `coreSocketUrl(url: string): string` (`https://h[/…]` → `wss://h/api/core`, `http://` → `ws://`; anything else throws `Error("paddock pipe: <url> is not an http(s) URL")`); `runPipe(o: { url: string; stdin: ReadableStream<Uint8Array>; stdout: (b: Uint8Array) => void; stderr: (s: string) => void; WebSocketImpl?: typeof WebSocket }): Promise<number>`. Extra positional args after the URL (hc's remote line) are ignored.

- [ ] **Step 1: Failing tests** against a local `Bun.serve` echo WebSocket:
  - `coreSocketUrl("https://mac.example-team.ts.net")` → `wss://mac.example-team.ts.net/api/core`; trailing path/slash dropped.
  - 1 MiB of random bytes on stdin come back on stdout byte-identical; exit `0` after stdin ends and the server closes.
  - server refuses the upgrade → `runPipe` makes one plain `GET` of the same `/api/core` URL over http(s) and prints ONE stderr line `paddock pipe: <status> <detail>`; exit `1`. (Bun's WebSocket client does not expose the refused upgrade's body, so this second request is the method.)
  - unreachable host → exit `1`, one line naming the URL.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**; binary frames only; back-pressure by awaiting `ws.bufferedAmount` below 4 MiB before writing more.
- [ ] **Step 4: Run** tests + `make check` — PASS.
- [ ] **Step 5: Commit** `feat(cli): paddock pipe, the byte pipe hc machine --via runs`

### Task 6: `paddock remote add|rm`

**Files:**
- Create: `src/server/remote/command.ts`
- Modify: `src/server/cli.ts` (verb `remote`; usage `paddock remote add <url> [--name <n>]` / `paddock remote rm`)
- Test: `tests/remote-command.test.ts`

**Interfaces:**
- Consumes: health `remoteTerminals`, `core.version` (Task 3); `paddock pipe` (Task 5).
- Produces: `<configDir>/remote.json` = `{ "url": string, "machine": string }` (written with `writeRecord`); `remoteConfigFile(dir)`; `readRemoteConfig(dir): Promise<{url,machine} | null>`; `defaultMachineName(url): string` (first DNS label, lowercased, `[^a-z0-9-]` → `-`); `runRemoteAdd(o: { url; name?; run: Run; fetch; configDir; paddockPath: string; log; warn }): Promise<number>`; `runRemoteRm(o)`.

- [ ] **Step 1: Failing tests** (fake `run`, fake `fetch`):
  - health unreachable → exit 1, `cannot reach <url>`; nothing written, `hc` not run.
  - `remoteTerminals:false` → exit 1, message contains `paddock tailscale --allow-remote-terminals` (to run on the remote).
  - success → `run` called with `["hc","machine","add","--temp","--name","mac","--via","<paddockPath> pipe https://mac.example-team.ts.net","--json"]`; `remote.json` written; exit 0.
  - machine already exists → `hc machine rm mac` first, then add (idempotent re-add).
  - `core.version` differs from local `hc --version` → one warning line naming both versions and `hc update` on the older side; still adds.
  - `runRemoteRm` → `hc machine rm <machine>`, `remote.json` removed; absent file → exit 0 with `nothing to remove`.
  - `paddockPath`: `Bun.which("paddock")` when it resolves, else `process.execPath` — tested via `resolvePaddockPath(which, execPath)`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** tests + `make check` — PASS.
- [ ] **Step 5: Commit** `feat(cli): paddock remote add/rm registers a remote paddock as an hc machine`

### Task 7: Remote-terminals row in the paddock panel

**Files:**
- Modify: `herdr/paddock/mods/paddock/main.js`, `src/server/...` where `paddock status --json` is built (add `tailscale.remoteTerminals`)
- Test: the existing status-json test (`grep -l "status --json\|statusJson" tests`), `herdr-app check herdr/paddock/mods/paddock`

**Interfaces:**
- Consumes: `tailscale.json` `remoteTerminals` (Task 1).
- Produces: `status --json` → `tailscale.remoteTerminals: boolean`.

- [ ] **Step 1: Failing test** — status JSON includes `tailscale.remoteTerminals`.
- [ ] **Step 2: Implement** the field, then a row under Tailscale in the panel: title "Remote terminals", state word on/off, muted line "Lets another computer open this one's agents in Herdr", switch running `paddock tailscale --allow-remote-terminals` / `--no-remote-terminals` via `exec` from the click handler. Row shown only when Tailscale is on.
- [ ] **Step 3: Verify** — tests PASS; `herdr-app check herdr/paddock/mods/paddock` passes.
- [ ] **Step 4: Commit** `feat(mod): remote terminals switch in the paddock panel`

### Task 8: The `paddock-remote` mod — model

**Files:**
- Create: `herdr/paddock-remote/mods/paddock-remote/model.js` (pure ES module, no `herdr`/`gpui-kit` imports)
- Test: `tests/paddock-remote-model.test.ts`

**Interfaces:**
- Produces:
  - `GROUPS = ["blocked","done","working","idle"]`, labels `Needs you`, `Done`, `Working`, `Idle`
  - `groupAgents(agents: Agent[]): { state: string; label: string; agents: Agent[] }[]` — empty groups dropped, within a group most recent `stateSince` first
  - `attachAddress(agentId: string, machine: string): string | null` — `"hc.t7"` → `"mac/t7"`; `"hc.vps/t7"` → `null` (nested); non-`hc.` → `null`
  - `notOpenableReason(agentId): string | null` — `"on a machine the remote reaches"` / `"not a herdr-core agent"`
  - `findAttachTerminal(terminals: {address: string; argv?: string[]}[], address: string): string | null` — the local terminal whose argv is exactly `["hc","attach",address]`
  - `planOpen(o: { address; spaceName; spaces: {id,name}[]; terminals }): { kind: "focus"; terminal } | { kind: "tab"; space; argv } | { kind: "space"; name; argv }`
  - `headerState(o: { config: object|null; health: object|null; error: string|null; machinePresent: boolean; lastOkAt: number|null; now: number }): { kind: "unconfigured" | "unreachable" | "relay-off" | "not-connected" | "ok"; line: string }`

- [ ] **Step 1: Failing tests** — one per function, including: `planOpen` returns `focus` when an attach terminal exists (used screen), `tab` into the existing space named `mac`, `space` when none; `headerState` `unconfigured` line contains `paddock remote add`, `relay-off` contains `--allow-remote-terminals`, `unreachable` contains `last seen 2m ago` when `lastOkAt` is 120 s old, `not-connected` when `machinePresent` false.
- [ ] **Step 2: Run** `bun test tests/paddock-remote-model.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS; `make check-clean`.
- [ ] **Step 5: Commit** `feat(mod): paddock-remote model, grouping and open planning`

### Task 9: The `paddock-remote` mod — view

**Files:**
- Create: `herdr/paddock-remote/mods/paddock-remote/{mod.json,main.js}`, `herdr/paddock-remote/RECIPE.md`
- Test: `herdr-app check herdr/paddock-remote/mods/paddock-remote`

**Interfaces:**
- Consumes: Task 8's model; `remote.json` at `${home()}/.config/paddock/remote.json` (macOS: same path; paddock's `defaultConfigDir`); `/api/agents` with `If-None-Match`; `hc machine ls --json` via `exec`.

- [ ] **Step 1: Implement** `mod.json` (`place` for a sidebar block like `agent-cards`'s), and `main.js`:
  - init: read `remote.json`; none → render nothing (zero height). Start a `cx.spawn` loop: every 3000 ms while the window is focused, 15000 ms otherwise, `fetch` `/api/agents` with the last `ETag`; every 30 s `exec("hc", ["machine","ls","--json"])` for `machinePresent`; `fetch` `/api/health` on start and after an error.
  - render: header (`<machine>` + count, a dot coloured by `headerState`, one muted line when not `ok`, a Reconnect button for `not-connected` that runs `paddock remote add <url>` via `exec` in the click handler); groups from `groupAgents`, rows styled after `agent-cards` (name, task one line, time in state), muted and not clickable with `notOpenableReason`.
  - click: `planOpen` → `pane.focus {terminal}` | `tab.new {space, name: agent.name, argv}` | `space.new {name: machine, tab: agent.name, argv}`.
- [ ] **Step 2: Verify** `herdr-app check herdr/paddock-remote/mods/paddock-remote` passes; `make check-clean`.
- [ ] **Step 3: Write** `RECIPE.md` (what it shows, needs: a remote paddock with remote terminals on, `paddock remote add <url>` here; screenshot left for the release, from invented data).
- [ ] **Step 4: Commit** `feat(mod): paddock-remote, the other machine's agents beside yours`

### Task 10: Docs and the end-to-end check on this machine

**Files:**
- Modify: `docs/architecture.md` (Actions transport table: `/api/core`, `ETag`; module table: `herdr-core/relay.ts`, `remote/*`), `docs/decisions.md` (new decision: reuse herdr-core via a temp machine; why not own protocol; why opt-in in `tailscale.json`), `README.md` (one section)

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Local end to end** — in the session scratchpad (not the repo), a script hosts `relaySocket` from `src/server/herdr-core/relay.ts` on `127.0.0.1:<port>` at `/api/core` for an isolated session (`HC_SESSION=e2e hc server start`, one `hc run --bg` TUI in it). Then: `paddock remote add http://127.0.0.1:<port> --name e2e` (health served by the same script with `remoteTerminals:true`), point the mod's `remote.json` at it, open the agent from the mod, type, switch tabs, open it again (must focus the same tab), close the space and open again (must recreate), resize a split. Clean up: `paddock remote rm`, `HC_SESSION=e2e hc server stop`, stop the script.
- [ ] **Step 3: `make build`** — PASS (check, check-clean, test, binary).
- [ ] **Step 4: Commit** `docs: remote agents in the Herdr app`

### After the plan (operator steps, not code — confirm each with the operator first)

1. Release (version bump, tag, Homebrew tap by hand per memory).
2. On the remote: `paddock update`, then `paddock tailscale --allow-remote-terminals`.
3. Here: `paddock remote add https://<remote>.ts.net`; install `paddock-remote` into the operator's layout under `agent-cards`; keep it in their dotfiles.
4. Live check against the real remote from a used screen; recheck the double first line seen in the spike.
