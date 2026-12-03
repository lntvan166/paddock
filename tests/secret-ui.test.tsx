// FIRST: React reads `document` at import time.
import "./support/dom";

import { afterEach, expect, test } from "bun:test";
import { SecretForm } from "@web/components/SecretForm";
import { fire, render, settle, typeInto, unmount } from "./support/render";

const realFetch = globalThis.fetch;
afterEach(async () => { await unmount(); globalThis.fetch = realFetch; });

const VALUE = "re_live_invented_7f3a9c";


test("the value goes in the POST body, is cleared from the form, and the receipt names only the name", async () => {
  const sent: { url: string; body: string }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: String(init.body) });
    return new Response(JSON.stringify({ ok: true, file: "/srv/project/.env", told: true, detail: null }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const results: { ok: boolean; saved: boolean; detail: string }[] = [];
  const el = await render(<SecretForm agentId="hc.t11" onDone={(r) => results.push(r)} />);
  const [name, value] = [...el.querySelectorAll("input")] as HTMLInputElement[];
  expect(value!.type).toBe("password");
  await typeInto(name!, "resend_api_key");
  await typeInto(value!, `${VALUE}\n`);
  expect(name!.value).toBe("RESEND_API_KEY");
  await fire(el.querySelector("form")!, new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toBe("/api/agents/hc.t11/secret");
  expect(sent[0]!.url).not.toContain(VALUE);
  expect(JSON.parse(sent[0]!.body)).toEqual({ name: "RESEND_API_KEY", value: VALUE });
  expect(value!.value).toBe("");
  expect(results).toEqual([{ ok: true, saved: true, detail: "Saved RESEND_API_KEY to /srv/project/.env; the agent was told where it is." }]);
  expect(JSON.stringify(results)).not.toContain(VALUE);
});

test("a refusal is shown as the server words it, and the value is still cleared", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, detail: ".env is not ignored by git in this project" }), {
    status: 409, headers: { "content-type": "application/json" },
  })) as unknown as typeof fetch;
  const results: { ok: boolean; saved: boolean; detail: string }[] = [];
  const el = await render(<SecretForm agentId="hc.t11" onDone={(r) => results.push(r)} />);
  const [name, value] = [...el.querySelectorAll("input")] as HTMLInputElement[];
  await typeInto(name!, "K");
  await typeInto(value!, VALUE);
  await fire(el.querySelector("form")!, new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  expect(results).toEqual([{ ok: false, saved: false, detail: ".env is not ignored by git in this project" }]);
  expect(value!.value).toBe("");
});

test("saved but the agent not told is a warning that says so, and the form can close", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({
    ok: true, file: "/srv/project/.env", told: false, detail: "but the agent was not told (waiting on a dialog); tell it yourself",
  }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const results: { ok: boolean; saved: boolean; detail: string }[] = [];
  const el = await render(<SecretForm agentId="hc.t11" onDone={(r) => results.push(r)} />);
  const [name, value] = [...el.querySelectorAll("input")] as HTMLInputElement[];
  await typeInto(name!, "K");
  await typeInto(value!, VALUE);
  await fire(el.querySelector("form")!, new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  expect(results).toEqual([{ ok: false, saved: true, detail: "Saved K to /srv/project/.env, but the agent was not told (waiting on a dialog); tell it yourself" }]);
});
