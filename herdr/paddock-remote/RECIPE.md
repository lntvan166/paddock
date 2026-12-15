# paddock-remote

Another computer's agents in your sidebar, under your own: read from that computer's
[paddock](https://github.com/lntvan166/paddock), grouped the way paddock groups them, and opened
here with one click as a tab that attaches to the agent's terminal over the tailnet.

<!-- Screenshot left for the release: from invented data (agents `api-refactor`,
     `flaky-test-fix`, `docs-cleanup`, machine `mac`), never a live session. -->

**Needs:**

- On the other computer: paddock with Tailscale serving and remote terminals on
  (`paddock tailscale --allow-remote-terminals`).
- Here: paddock and herdr-core (`hc`), and the remote registered once:

  ```sh
  paddock remote add https://mac.example-team.ts.net --name mac
  ```

  That adds `mac` as an hc machine (its line runs `paddock pipe <url>`) and writes
  `~/.config/paddock/remote.json` (`{url, machine}`), the mod's only configuration.

Without `remote.json` the block draws nothing, so a layout shared between computers shows no
empty or self-pointing list on the one that has no remote.

## What you see

A block under `agent-cards`, on the sidebar's `chrome` ground with a 1px `border` line on top,
in agent-cards' type sizes and tokens.

- **Header**, 41px: a 7px dot, the machine name and the agent count in dim 11.5px. The dot is
  the theme's green (`ansi2`) when connected, `blocked` when the remote is unreachable, `unknown`
  when its remote terminals are off or hc has forgotten the machine.
- **One muted line** under it when not connected, saying why and what to run: unreachable (with
  "last seen 2m ago"), "Remote terminals are off. Run on the remote: …", or "Remote not connected
  as a machine", the last with a **Reconnect** button.
- **Groups**: Needs you, Done, Working, Idle (empty ones left out), each headed in its state's
  colour with its count, newest change first.
- **Rows**, 44px: a status mark (spinner working, ring idle, dot otherwise), the agent's name,
  how long in this state (`12m`, `3h`; a `+` when paddock only knows a floor), and the task on
  one muted line. No avatars.

An agent that cannot be opened from here stays listed, faded, not clickable, with the reason in
place of its task: one paddock's herdr runs without herdr-core ("not a herdr-core agent"), or one
on a machine the remote itself reaches (`hc.vps/t7`: one hop only), or an id that is not a
plain terminal id ("unexpected agent id": only `t` and lowercase letters or digits, because the
address can be typed into a shell). While the remote is
unreachable the last list stays, faded.

## How it behaves

- Click a row. The tab runs `paddock attach mac/t7` (paddock 0.18.1 or later), which runs
  `hc attach` and, when hc gives up on a lost line, tries again after 2, 4, 8 … up to 30 s
  (Ctrl-C stops it). When the attach ends for real (the agent exited, or you detached), it ends
  its own terminal, so the tab closes rather than leaving a shell behind. Tabs open in your home
  folder, so a project's shell startup hooks don't run in them. The mod looks for a tab already
  showing that agent (`hc attach` tabs from older versions count too):
  - attached now (its foreground is `paddock attach mac/t7` or `hc attach mac/t7`), or still
    starting (no foreground yet): focused (`pane.focus`);
  - an older tab whose attach ended, with the wrapper's shell idle in the foreground:
    `paddock attach 'mac/t7'` is typed into it (`hc send`, each word single-quoted) and it is
    focused;
  - something else runs in that shell (vim, ssh): left alone, never typed into.

  Otherwise a tab named after the agent opens in the local space named `mac` (`tab.new`; only
  a space someone named, not one that reads `mac` after its folder), or that space is made with
  it (`space.new`). Clicking again focuses, never duplicates.
- `GET <url>/api/agents` every 3 seconds while the window is focused, every 15 otherwise, with
  `If-None-Match` when it has an `ETag` (a `304` costs no body). While the remote is
  unreachable the interval doubles, up to 60 seconds, and failures are logged only when the
  reason changes; the first success goes back to the normal interval. A round that throws is
  shown under the header and the loop goes on. `GET <url>/api/health` at start,
  after a failed read and every 30 seconds; `hc machine ls --json` and `remote.json` every 30
  seconds.
- Reconnect runs `paddock remote add <url> --name <machine>` (from PATH, then
  `~/.local/bin/paddock`); its failure stays under the header in `blocked`.
- Nothing runs from render: reading is a `cx.spawn` loop started in init, commands run from
  click handlers. During `herdr-app check` it starts nothing.

## Built from

- One mod, `mods/paddock-remote/`: `main.js` (the view), `model.js` (grouping, the attach
  address, open planning, the header state; pure, tested with `bun test`), `spinner.svg`.
- Layout: a block `{ "mod": "paddock-remote" }` under the `agent-cards` block.
- `herdr`: `exec`, `fetch`, `run`, `spaces`, `terminals`, `theme`, `readTextFile`, `home`,
  `checking`, `window`.
- Programs: `hc`, `paddock`.

## Watch out

- The host's `fetch` may not expose response headers. Then no `ETag` is kept and every poll is
  a full read of `/api/agents`; it still works.
- Match on `foreground.argv` for "attached now" and on the END of `argv` for "started as
  an attach": `argv` is the shell wrapper, never the bare `hc attach`. Tests use that real shape.
- `hc attach` needs herdr-core of a matching version on both sides; hc says so when they differ.

## Done when

- `herdr-app check mods/paddock-remote` passes.
- With a remote added, the block lists its agents; stopping the remote's paddock turns the dot
  red with "last seen …" within 15 seconds, and starting it brings the list back.
- Open an agent, type in it, switch to another tab, click the row again: the same tab is
  focused, not a second one. Detach in it (the shell stays), click the row again: the agent
  comes back in that same tab.
