import type { Server, WebSocketHandler } from "bun";
import { RELAY_PATH, type RelaySocket } from "@server/herdr-core/relay";
import { allowUpgrade, hostOf } from "@server/origin";
import { errorCode } from "@server/startup-errors";
import { tailnetRefusal } from "@server/tailscale/gate";
import { tryUpgradeWs, type WsData } from "@server/ws/serve";

/**
 * Loopback, always, and never read from `PADDOCK_HOST`. The identity header is
 * trustworthy only because the one peer that can reach this socket is
 * `tailscale serve` on this machine, which overwrites it. Bound anywhere wider,
 * any host on that network could send the header itself.
 */
export const TAILNET_HOSTNAME = "127.0.0.1";

export interface TailnetListenerOpts {
  app: { fetch(req: Request): Response | Promise<Response> };
  websocket: WebSocketHandler<WsData>;
  port: number;
  /** The one Tailscale login let in. */
  login: string;
  /** This listener's own allowlist: the shared list plus the ts.net host. */
  publicHosts: () => readonly string[];
  /**
   * The herdr-core relay at `/api/core`. Absent or `enabled:false` answers 403
   * naming the CLI switch; only `tailscale.json` (written by the CLI) turns it on.
   */
  relay?: {
    enabled: boolean;
    socket: RelaySocket;
    /** Set when this environment cannot run the relay: answered as the 403's detail, whatever `enabled` says. */
    blockedBy?: string | null;
  };
}

/** The sentence a refused `/api/core` carries: what is off and the one way to turn it on. */
export const RELAY_OFF_DETAIL =
  "remote terminals are off on this machine; run `paddock tailscale --allow-remote-terminals` here to turn them on";

/**
 * A relay frame can be a whole hc protocol message (a screen, a scrollback),
 * so the tailnet listener's cap is 1 MiB rather than the hub's 1 KB. The hub
 * path still drops anything over `MAX_CLIENT_FRAME` in its own `message()`.
 */
export const TAILNET_MAX_FRAME = 1 << 20;

export type TailnetListener =
  | { ok: true; port: number; hostname: string; stop(): void }
  | { ok: false; error: string };

/**
 * The shared same-origin list plus this machine's tailnet host.
 *
 * Only the tailnet listener uses this. Adding the host to the SHARED list would
 * switch the origin check on for an operator who had none (an empty list means
 * "check off"), turning their Cloudflare hostname read-only.
 */
export function tailnetHosts(shared: readonly string[], host: string): readonly string[] {
  return shared.includes(host) ? shared : [...shared, host];
}

/**
 * The second, identity-gated listener `tailscale serve` forwards to.
 *
 * The gate runs HERE, at the socket, before anything else — the same reason
 * `serveGated` in `tunnel/run.ts` does it there: `/ws` is upgraded before
 * `app.fetch` is ever called, so app middleware could never gate it, and the
 * socket carries every agent's live output. Static files (`/sw.js`, the shell)
 * are gated too; the spec says every request.
 *
 * EADDRINUSE comes back as `{ok:false}` so the caller can warn and keep the
 * dashboard on its own port. Anything else rethrows with its stack intact.
 */
export function startTailnetListener(o: TailnetListenerOpts): TailnetListener {
  let server: ReturnType<typeof Bun.serve<WsData>>;
  try {
    server = Bun.serve<WsData>({
      port: o.port,
      hostname: TAILNET_HOSTNAME,
      fetch(req, srv) {
        const refused = tailnetRefusal(req, o.login);
        if (refused !== null) return refused;
        if (new URL(req.url).pathname === RELAY_PATH) return relayUpgrade(req, srv, o);
        const ws = tryUpgradeWs(req, srv, o.publicHosts());
        if (ws !== null) return ws;
        return o.app.fetch(req);
      },
      websocket: dispatchSocket(o.websocket, o.relay?.socket),
    });
  } catch (err) {
    if (errorCode(err) !== "EADDRINUSE") throw err;
    return { ok: false, error: `port ${o.port} on ${TAILNET_HOSTNAME} is already in use` };
  }
  const port = server.port;
  if (port === undefined) {
    server.stop(true);
    throw new Error("paddock: the tailnet listener bound no port");
  }
  return {
    ok: true,
    port,
    // Bun's own answer for what it bound, not the constant echoed back, so a
    // test of this value tests the socket.
    hostname: server.hostname ?? "",
    stop: () => server.stop(true),
  };
}

/**
 * `/api/core`, reached only after the identity gate. Off → 403 with the CLI
 * switch; not an upgrade → 426. An `Origin` is refused unless same-origin: the
 * `paddock pipe` client sends none, and a browser always does, so this stops a
 * page open in the operator's browser on the tailnet (where `tailscale serve`
 * would add their identity) from opening the socket.
 */
function relayUpgrade(req: Request, srv: Server<WsData>, o: TailnetListenerOpts): Response | undefined {
  if (o.relay?.blockedBy) {
    return Response.json({ ok: false, detail: o.relay.blockedBy }, { status: 403 });
  }
  if (o.relay === undefined || !o.relay.enabled) {
    return Response.json({ ok: false, detail: RELAY_OFF_DETAIL }, { status: 403 });
  }
  if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
    return Response.json({ ok: false, detail: "upgrade required" }, { status: 426 });
  }
  const origin = req.headers.get("origin");
  if (origin !== null && !allowUpgrade(origin, hostOf(req), o.publicHosts())) {
    return Response.json({ ok: false, detail: "cross-origin rejected" }, { status: 403 });
  }
  const upgraded = srv.upgrade(req, { data: { relay: { child: null, closed: false } } });
  return upgraded ? undefined : Response.json({ ok: false, detail: "upgrade failed" }, { status: 400 });
}

/**
 * One handler for both kinds of socket on this listener: a relay socket (marked
 * at upgrade) goes to the relay, everything else to the hub's handlers
 * unchanged. Only the frame cap differs from the main listener's: `...hub`
 * carries every other option the hub sets, so one added there later reaches
 * this listener too. The hub's own `message()` still drops frames over 1 KB.
 */
function dispatchSocket(hub: WebSocketHandler<WsData>, relay: RelaySocket | undefined): WebSocketHandler<WsData> {
  return {
    ...hub,
    maxPayloadLength: TAILNET_MAX_FRAME,
    open(ws) {
      if (ws.data.relay !== undefined) {
        if (relay === undefined) ws.close(1011, "relay is off");
        else relay.open(ws);
        return;
      }
      return hub.open?.(ws);
    },
    message(ws, data) {
      if (ws.data.relay !== undefined) {
        relay?.message(ws, data);
        return;
      }
      return hub.message(ws, data);
    },
    close(ws, code, reason) {
      if (ws.data.relay !== undefined) {
        relay?.close(ws, code, reason);
        return;
      }
      return hub.close?.(ws, code, reason);
    },
  };
}
