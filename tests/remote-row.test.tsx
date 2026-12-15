// FIRST: React reads `document` at import time.
import "./support/dom";

import { afterEach, expect, test } from "bun:test";
import { RemoteRow } from "@web/components/RemoteRow";
import { click, render, settle, unmount } from "./support/render";

/*
 * The Sleep / Wake row on the Agents screen, for the remote `paddock remote
 * add` registered. Invented machine name (`build-box`) only.
 */

const realFetch = globalThis.fetch;
afterEach(async () => { await unmount(); globalThis.fetch = realFetch; });

type Answer = { status?: number; body: unknown };

/** A fetch whose health follows `state`, and whose POSTs answer `post`. */
function serve(o: { remote: { machine: string; state: string } | null; post?: () => Answer; hold?: Promise<void> }) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  let remote = o.remote;
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body });
    let a: Answer;
    if (url.endsWith("/api/health")) a = { body: { ok: true, remote } };
    else if (method === "POST" && url.includes("/api/remote/")) {
      if (o.hold) await o.hold;
      a = o.post?.() ?? { body: { ok: true, state: url.endsWith("sleep") ? "asleep" : "connected" } };
      if (a.status === undefined && remote) remote = { ...remote, state: url.endsWith("sleep") ? "asleep" : "connected" };
    } else a = { status: 500, body: { ok: false, detail: `no stub for ${url}` } };
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  };
  globalThis.fetch = fn as never;
  return { calls, setRemote: (r: typeof remote) => { remote = r; } };
}

const row = (el: Element) => el.querySelector("[data-field=remote-row]");
const button = (el: Element) => el.querySelector<HTMLButtonElement>("[data-field=remote-row] button");

test("absent when no remote is set", async () => {
  serve({ remote: null });
  const el = await render(<RemoteRow />);
  await settle();
  expect(row(el)).toBeNull();
});

for (const [state, label] of [
  ["connected", "Sleep"], ["connecting", "Sleep"], ["asleep", "Wake"], ["unreachable", "Wake"],
] as const) {
  test(`${state}: shows the machine, its state, and ${label}`, async () => {
    serve({ remote: { machine: "build-box", state } });
    const el = await render(<RemoteRow />);
    await settle();
    expect(row(el)?.textContent).toContain("build-box");
    expect(row(el)?.querySelector("[data-state]")?.getAttribute("data-state")).toBe(state);
    expect(button(el)?.textContent).toBe(label);
  });
}

test("Sleep posts to /api/remote/sleep with no body, then re-reads health and offers Wake", async () => {
  const s = serve({ remote: { machine: "build-box", state: "connected" } });
  const el = await render(<RemoteRow />);
  await settle();
  await click(button(el));
  await settle();
  const post = s.calls.find((c) => c.method === "POST")!;
  expect(post.url).toBe("/api/remote/sleep");
  expect(post.body).toBeUndefined();
  expect(s.calls.filter((c) => c.url.endsWith("/api/health")).length).toBe(2);
  expect(button(el)?.textContent).toBe("Wake");
  // Used screen: Wake from here posts the other route.
  await click(button(el));
  await settle();
  expect(s.calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual(["/api/remote/sleep", "/api/remote/wake"]);
  expect(button(el)?.textContent).toBe("Sleep");
});

test("while the request runs the button reads … and is disabled", async () => {
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  serve({ remote: { machine: "build-box", state: "asleep" }, hold });
  const el = await render(<RemoteRow />);
  await settle();
  await click(button(el));
  expect(button(el)?.textContent).toBe("…");
  expect(button(el)?.disabled).toBe(true);
  release();
  await settle();
  expect(button(el)?.disabled).toBe(false);
});

test("a refusal shows its detail in one line, and the next try clears it", async () => {
  let refuse = true;
  serve({
    remote: { machine: "build-box", state: "asleep" },
    post: () => refuse
      ? { status: 502, body: { ok: false, detail: "cannot reach https://build-box.example-team.ts.net (timeout)" } }
      : { body: { ok: true, state: "connected" } },
  });
  const el = await render(<RemoteRow />);
  await settle();
  await click(button(el));
  await settle();
  expect(el.querySelector("[data-field=remote-row] .remote-error")?.textContent)
    .toBe("cannot reach https://build-box.example-team.ts.net (timeout)");
  expect(button(el)?.textContent).toBe("Wake");
  refuse = false;
  await click(button(el));
  await settle();
  expect(el.querySelector("[data-field=remote-row] .remote-error")).toBeNull();
});

test("needs_login offers no button: the fix is hc machine login, which no tap can do", async () => {
  serve({ remote: { machine: "build-box", state: "needs_login" } });
  const el = await render(<RemoteRow />);
  await settle();
  expect(row(el)?.textContent).toContain("needs login");
  expect(button(el)).toBeNull();
});

test("a server that never answers cannot hold the button on … for good", async () => {
  const posts: (AbortSignal | null | undefined)[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/health")) {
      return new Response(JSON.stringify({ ok: true, remote: { machine: "build-box", state: "asleep" } }), { status: 200 });
    }
    posts.push(init?.signal);
    // Never answers; only the request's own signal ends it.
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });
  }) as never;
  const el = await render(<RemoteRow requestTimeoutMs={30} />);
  await settle();
  await click(button(el));
  expect(button(el)?.textContent).toBe("…");
  await new Promise((r) => setTimeout(r, 80));
  await settle();
  expect(posts[0]).toBeInstanceOf(AbortSignal);
  expect(button(el)?.disabled).toBe(false);
  expect(button(el)?.textContent).toBe("Wake");
  expect(el.querySelector("[data-field=remote-row] .remote-error")?.textContent).toContain("no answer");
});
