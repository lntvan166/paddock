# Remote agents in the Herdr app — design

Status: draft, 2026-12-15. Builds on the tailnet listener
(`2026-10-26-tailscale-design.md`) and the Herdr-app mod in `herdr/paddock/`.

## 1. Intent

The operator works at a Linux desktop in the Herdr app and also runs agents on a
laptop (call it `mac`) that already serves paddock on its tailnet
(`paddock tailscale`, `https://mac.example-team.ts.net`). Today the only way to
reach those agents from the desktop is the browser dashboard: fine for glancing
and answering a prompt, poor for sitting down and working with an agent at the
keyboard.

Goal: from inside the Herdr app on the desktop, see the laptop's agents in their
own list, and open any of them as a **real terminal** — full keyboard, colours,
scrollback, resize — exactly as a local agent feels. No SSH, no Herdr
"machines" visible in the sidebar.

### Goals

- A separate "remote agents" list, under the local agents list in the sidebar,
  grouped like paddock (needs you / working / idle).
- Clicking an agent opens it as a live, interactive terminal in a dedicated local
  space named after the remote (one tab per agent; clicking again focuses the
  existing tab).
- Reuse herdr-core's own protocol end to end; paddock only carries bytes.
- The phone UI and every existing route keep working unchanged.

### Non-goals (v1)

- Remote agents in Herdr's own agents list, `agent.next`, or the local
  `better-alerts` notifications. (Possible later: the list mod could raise its
  own alerts; out of scope now.)
- More than one remote. The setting is one URL; a list is a later change.
- Starting, renaming or closing remote agents/spaces from the desktop.
- Reaching the remote over the public quick tunnel or a named Cloudflare tunnel.

### Anti-goals

- A relay that runs whatever command the client asks for.
- Anything reachable without the tailnet identity gate.
- Remote spaces appearing mixed into the local Spaces sidebar.

## 2. What the spike proved (2026-12-15)

A throwaway relay was run locally against an isolated hc session:

- `hc machine add --via '<cmd>'` reaches a machine through any command that
  passes bytes both ways. The line hc hands that command to run "there" is only
  `exec herdr-core connect` (resolving the binary from `PATH` or
  `~/.local/bin`). So the far end never needs to run a client-supplied command.
- `--temp` keeps the machine out of the Herdr app entirely: no spaces, not in
  `machines()`. `hc` itself treats it as any machine: `hc ls`, `hc send`,
  `hc read`, `hc attach <machine>/<t>` all work.
- Carrying that byte stream over a WebSocket (Bun server spawning
  `herdr-core connect`, Bun client piping stdin/stdout) works: `hc attach` of a
  vim inside a Herdr tab rendered at full size with colour, keys landed, the
  remote session never appeared as a space.
- One cosmetic glitch seen: the first line painted twice right after attach.
  Recheck against the real remote; it may be the pre-resize first paint.

Not yet exercised: the real network leg (tailnet HTTPS through
`tailscale serve`, which already carries paddock's `/ws`).

## 3. Approaches considered

1. **Reuse herdr-core through paddock (chosen).** paddock on the remote relays a
   WebSocket to `herdr-core connect`; the desktop registers the remote as a
   temporary hc machine whose `--via` is `paddock pipe <url>`; opening an agent
   is `hc attach <machine>/<t>` in a local pane. Almost no new terminal code:
   framing, credit, resize and history are herdr-core's. Cost: the connection
   grants the whole hc API on the remote (it can run commands), and it leans on
   `--temp` meaning "not shown by the app".
2. **paddock's own attach protocol.** A WebSocket that attaches exactly one
   terminal, plus a hand-written client. Narrower power (typing into an agent
   only), but re-implements what `hc attach` already does, more code to keep
   right. Rejected for v1; the fallback if approach 1's breadth becomes a
   problem.
3. **Full (non-temp) Herdr machine.** Rejected: remote spaces mix into the
   sidebar, against "keep it separate".

## 4. Design

### 4.1 Remote side: the core relay route

`GET /api/core` (WebSocket upgrade), **registered on the tailnet listener only**:

- Never on the main listener (localhost / quick tunnel / named tunnel), so the
  identity gate in `tailscale/gate.ts` always runs before it.
- **Off by default.** Enabled by an explicit opt-in on the remote:
  `paddock tailscale --allow-remote-terminals` (and `--no-remote-terminals`).
  Stored in **`tailscale.json`, never `settings.json`**: settings are rewritten
  by HTTP routes reachable from the phone and the public tunnels, and nothing
  reachable over HTTP may switch on full hc access. Only the CLI writes it.
  `paddock tailscale` without either flag keeps the stored value. The Herdr
  panel shows the state and its switch runs the CLI through `exec`, which
  restarts paddock like the existing Tailscale toggle (open remote tabs drop and
  hc reconnects; acceptable for a switch flipped once). Off answers `403` with a
  sentence saying how to turn it on. *(builder-check call)*
- Every connection spawns `herdr-core connect` (same resolution as hc's own
  line; no `--session`: paddock watches herdr-core's default session, so the
  child runs with `HC_SESSION` removed from its env to reach that same one. With
  `PADDOCK_HC_SOCKET` set, paddock reads a socket `connect` cannot be pointed
  at, so the relay is disabled, logged at INFO and answered `403` with why) and
  pipes bytes both ways untouched. Nothing the client sends is interpreted as a
  command. Child killed when the socket closes; socket closed when the child
  exits; the exit reason logged at INFO (never swallowed).
- Lives outside `src/server/herdr-core/` adapter logic: it is transport, not a
  protocol mapping. It does know herdr exists (it spawns the binary), so it goes
  under `src/server/herdr-core/` as its own file (`relay.ts`) to keep rule 2
  ("only `herdr*/` knows herdr").
- **Versions:** the relay only ever runs `connect`, so `hc machine update` and
  `add --install` (which need other remote lines) do not work through it, by
  design: no allowlist of extra lines. Instead `/api/health` reports the
  remote's herdr-core version; `paddock remote add` compares it with the local
  one and, on a mismatch, says which side to update and how. The mod's list
  header does not show the mismatch (ruled deferred: `remote add` is where it is
  said). Updating stays manual on each machine. *(builder-check call)*

### 4.2 Desktop side: `paddock pipe <url>`

A CLI subcommand: open `wss://<host>/api/core`, copy stdin → socket and
socket → stdout as binary, exit 0 when either side ends, exit non-zero with one
line on stderr when the connection fails (HTTP status + paddock's `detail`).
It ignores the trailing "remote line" argument hc appends. It asks nothing, as
`--via` requires. The `--via` line names paddock by a stable path (the
`paddock` on `PATH` as resolved by the hc server's environment, falling back to
the absolute path `paddock remote add` ran from), so a package upgrade that
moves the real binary does not break it. *(builder-check call)*

### 4.3 Desktop side: registering the machine

`paddock remote add <url> [--name <name>]`:

1. `GET <url>/api/health` to check reachability and that relay is enabled
   (health gains a boolean `remoteTerminals`).
2. `hc machine add --temp --name <name> --via '<abs path to paddock> pipe <url>'`.
   Default name: the remote's short host name, sanitised. The URL is the
   paddock's address alone; one with a path, query or fragment is refused. A
   machine of that name already there is replaced only when it is a paddock
   relay; any other (an ssh machine the operator added) is refused, naming
   `--name`.
3. Writes `{url, machine}` to `remote.json` in paddock's config dir. That file
   is the mod's only configuration (Herdr mods have no settings mechanism; the
   layout is shared via the operator's dotfiles and must not carry it). It is
   **per machine**: the block in a shared layout renders nothing on a machine
   without `remote.json`, so the same layout on the laptop shows no empty or
   self-pointing list. *(builder-check call)*

Idempotent: running it again re-adds a machine hc forgot. `paddock remote rm`
undoes both. The mod's empty state shows the command.

**The machine can go missing** (hc state reset, a new install): the mod checks
`hc machine ls --json` on its poll (never from render) and, when the machine is
absent, shows "not connected" with a Reconnect button that runs
`paddock remote add <url>`. *(builder-check call)*

### 4.4 Desktop side: the `paddock-remote` mod

A sibling mod in this repo (`herdr/paddock-remote/`), installed next to
`agent-cards` in the operator's layout (see 4.6). It never runs a program from
render.

- **Configuration:** `remote.json` from paddock's config dir (4.3), read with
  `readTextFile`. Poll 3000 ms while visible, 15000 hidden.
- **Data:** polls `GET <url>/api/agents` with `fetch`. Groups: needs you
  (`blocked`), done, working, idle — the paddock order. Row: name, task, how long
  in state. Style follows `agent-cards` (heading with count, compact rows); no
  avatars required.
- **Header:** "<name>" with a dot for reachable / unreachable / relay off, and a
  one-line reason when not reachable. It does not compare hc versions: the
  version-mismatch line is shown by `paddock remote add` (4.1), a deferred ruling.
- **Open:** maps `agentId` `hc.t7` → `<machine>/t7` (agents whose id is not
  `hc.`-prefixed — terminal-herdr agents — are listed but not openable, with a
  muted reason; so are ids that are not a plain terminal id `t[0-9a-z]+`,
  because the address may be typed into a shell). Then:
  - *(since 0.18.1)* a tab runs `paddock attach <machine>/t7`, not `hc attach`:
    hc gives up on a line lost for long (seen live: "lost the core"), which left
    the tab at a bare shell where the person's shell startup ran (a project's
    `.zshrc` hook started its own tool in the tab). `paddock attach` retries a
    non-zero `hc attach` (2 s doubling to 30 s, Ctrl-C stops), and when the
    attach ends for real (exit 0) runs `hc kill $HC_TERMINAL_ID` so the tab
    closes. Tabs open in `$HOME`. Both forms below are recognised;
  - if a local terminal is attached now (`terminals()` `foreground.argv` is
    `hc attach <machine>/t7`), or was started as that attach and has no
    foreground yet (still starting), focus it;
  - else if a tab was started as that attach and it has ended (its `argv` ENDS
    with `$0 hc attach <machine>/t7`: Herdr wraps a tab's argv in the user's
    shell, `zsh -ic '"$@"; exec "$0" -i' zsh hc attach …`) and the wrapper's
    shell is idle in the foreground (exactly `[shell, "-i"]`; the wrapper
    itself in the foreground, `zsh -ic …`, is still starting and is focused),
    clear its line with `hc keys <t> ctrl+u`, then type the attach into it, each
    word single-quoted, with `hc send` and focus it. If another program runs in that
    shell (vim, ssh), it is never typed into: a new tab opens instead;
  - agents whose id carries a machine of the remote's own (`hc.vps/t7`, when the
    remote paddock is set to show all machines) are listed but not openable,
    with a muted reason: v1 attaches one hop only;
  - else ensure the local space named `<name>` exists (create it once; find it
    by a label or by name) and `terminal.open {argv: ["hc","attach",
    "<machine>/t7"], place: "tab"}` in it, naming the tab after the agent.
- **Cheap polling:** `/api/agents` responds with an `ETag` (digest of the
  payload) and honours `If-None-Match` → `304`. Backward-compatible for the
  phone, which ignores it.

### 4.5 The desktop's own paddock

paddock's adapter already lists agents of added hc machines when its
`agents.machines` scope is `"all"`. A relay machine is recognised by its hc
machine record: `via` naming `paddock pipe`. *(builder-check call)*

*Amended 2026-12-15:* the desktop's paddock first hid every relay machine (the
phone would otherwise see the laptop's agents twice, once through each
paddock). That left a phone that uses only the desktop's paddock with none of
the laptop's agents, so a relay machine is now listed like any added machine
under `"all"`, each agent marked `mirrorOf` with its machine: it sits in that
machine's own section, outside every local count, and is never announced here,
exactly as the mod's attach tabs below are.

The mod's `hc attach` tabs are local terminals, so the desktop's paddock does
list them: it files each in its own section per remote machine (titled with the
machine's name), outside every local count, and does not notify for them, since
the remote's paddock already does (`Agent.mirrorOf`).

### 4.6 Failure behaviour

- Relay off / identity refused: list header says so with the fix in one line.
- Network gone: list keeps the last data greyed with "last seen 2m ago"; open
  tabs show hc's own detach/reconnect behaviour.
- Remote agent ends or the attach is detached: the attach exits and the shell
  wrapper's `exec "$0" -i` leaves an interactive shell in the tab; the pane
  does not close. Clicking the row again attaches in that same tab (4.4). Since 0.18.1 the tab runs
  `paddock attach`, which retries and then closes its own tab, so this applies to older tabs only.

### 4.7 Installing (operator's machine, not part of this repo)

The operator copies the mod to
`~/.config/herdr-app/mods/paddock-remote`, a block added under `agent-cards` in
their layout, `herdr-app check` passes, and they keep the change in their own dotfiles. The remote
needs a paddock release containing 4.1 and the opt-in turned on.

## 5. Public-repo hygiene

No real host names, tailnet names or user names in code, tests, docs or
fixtures: `mac.example-team.ts.net`, machine `mac`, invented agent names.

## 6. Testing

- Relay: unit test that the child is `herdr-core connect` regardless of what
  the client sends; that the route 404s on the main listener and 403s when the
  opt-in is off; that a closed socket kills the child.
- Pipe: bytes round-trip unchanged (binary incl. NUL, large frames); error
  exit with a readable line on 403.
- ETag: 304 on match, 200 + body otherwise.
- Mod: `herdr-app check`; then a live check from a used screen — open an agent,
  type, switch away, open it again (focuses, not duplicates), resize the split.
- End to end against the real remote after the release is installed there.

## 7. Calls made after the builder check

Marked *(builder-check call)* above: opt-in in `tailscale.json` (CLI only);
connect-only relay with a version check instead of remote update; `remote.json`
per machine as the mod's config; Reconnect when hc forgets the machine; relay
machines hidden from the desktop paddock; nested remote machines not openable.

## 8. Left to the builder

Exact row styling, the space-finding mechanism (label vs name), polling
intervals, and the pipe's reconnect policy (v1: none, hc reconnects).
