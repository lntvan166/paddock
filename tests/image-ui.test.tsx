// FIRST: React reads `document` at import time. See terminal-render.test.tsx.
import "./support/dom";

import { afterEach, expect, test } from "bun:test";
import { digestOf } from "@shared/screen";
import { AgentTerminal } from "@web/components/AgentTerminal";
import {
  agent, click, fire, render, settle, stubFetch, textsOf, typeInto, unmount,
} from "./support/render";

const realFetch = globalThis.fetch;

afterEach(async () => {
  await unmount();
  globalThis.fetch = realFetch;
  localStorage.removeItem("paddock.term.keypad");
  localStorage.removeItem("paddock.term.keypad.auto");
});

const screenOf = (lines: string[]) => ({ lines, source: "visible", digest: digestOf(lines) });
const UPLOADED = { ok: true, path: "/srv/config/uploads/2026-08-27-a3f9c1e8.png", name: "2026-08-27-a3f9c1e8.png" };

async function mount(routes: Record<string, (init?: RequestInit) => unknown> = {}) {
  const { fn, calls } = stubFetch({
    "/output": () => screenOf(["$ ready"]),
    "/commands": () => ({ ok: true, commands: [] }),
    "/image": () => UPLOADED,
    "/text": () => ({ ok: true, lines: ["$ sent"] }),
    ...routes,
  });
  globalThis.fetch = fn as typeof fetch;
  const host = await render(<AgentTerminal agent={agent()} onBack={() => {}} />);
  await settle();
  return { host, calls };
}

/** A file input cannot be driven by typing; `files` is defined directly. */
async function choose(host: HTMLElement, ...files: File[]) {
  const input = host.querySelector<HTMLInputElement>("#term-attach-input");
  if (!input) throw new Error("no attach input");
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await fire(input, new Event("change", { bubbles: true }));
  await settle();
}

const png = (name: string) =>
  new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });

test("the attach control sits before the field, where a thumb expects it", async () => {
  // Messenger, WhatsApp and iMessage all put it left of the input. Asserted on
  // DOM ORDER rather than on a style, because that is what decides both the
  // visual position and the tab order.
  const { host } = await mount();

  const row = host.querySelector(".term-reply");
  const kids = [...(row?.children ?? [])];
  const attachAt = kids.findIndex((k) => k.classList.contains("term-attach"));
  const fieldAt = kids.findIndex((k) => k.querySelector?.("#term-reply-input") || k.id === "term-reply-input");

  expect(attachAt).toBeGreaterThanOrEqual(0);
  expect(attachAt).toBeLessThan(fieldAt);
});

test("choosing an image uploads it and shows its own name", async () => {
  const { host, calls } = await mount();

  await choose(host, png("screenshot.png"));

  expect(calls.filter((c) => c.url.includes("/image"))).toHaveLength(1);
  // Numbered as its `[Image #1]` in the field is.
  expect(textsOf(host, ".term-att-name")).toEqual(["#1 screenshot.png"]);
});

test("an unnamed capture is numbered instead", async () => {
  // A camera capture often arrives with no filename; a Photo Library pick
  // usually has one.
  const { host } = await mount();

  await choose(host, new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "", { type: "image/png" }));

  expect(textsOf(host, ".term-att-name")).toEqual(["#1 [image 1]"]);
});

test("the field holds a token where the image goes, never the path; the path travels beside it", async () => {
  // The operator reads `[Image #1]` (Claude Code's own label for a pasted
  // image); the agent receives the image there. A path in the field would be
  // a string the operator could break by editing it.
  const { host, calls } = await mount();
  await choose(host, png("shot.png"));

  const field = host.querySelector<HTMLInputElement>("#term-reply-input")!;
  expect(field.value).toBe("[Image #1] ");
  expect(field.value).not.toContain(UPLOADED.path);

  await click(host.querySelector(".term-reply button[type=submit]"));

  const sent = calls.find((c) => c.url.includes("/text"))?.body as { text: string; images: string[] };
  expect(sent).toEqual({ text: "[Image #1]", images: [UPLOADED.path] });
});

test("words typed over the token do not drop the image: it still travels, and leads", async () => {
  const { host, calls } = await mount();
  await choose(host, png("shot.png"));
  const field = host.querySelector<HTMLInputElement>("#term-reply-input")!;
  await typeInto(field, "the left one");

  await click(host.querySelector(".term-reply button[type=submit]"));

  // No token names it, so the server puts it ahead of the words.
  const sent = calls.find((c) => c.url.includes("/text"))?.body as { text: string; images: string[] };
  expect(sent).toEqual({ text: "the left one", images: [UPLOADED.path] });
});

test("an image goes in at the caret, between the words around it", async () => {
  const { host, calls } = await mount();
  const field = host.querySelector<HTMLTextAreaElement>("#term-reply-input")!;
  await typeInto(field, "compare this with that");
  // The caret after "compare this", as a tap there leaves it.
  field.setSelectionRange(12, 12);
  await choose(host, png("shot.png"));

  expect(field.value).toBe("compare this [Image #1] with that");
  await click(host.querySelector(".term-reply button[type=submit]"));
  const sent = calls.find((c) => c.url.includes("/text"))?.body as { text: string };
  expect(sent.text).toBe("compare this [Image #1] with that");
});

test("removing a chip takes its token out and counts the later ones down", async () => {
  const { host } = await mount();
  await choose(host, png("a.png"));
  await choose(host, png("b.png"));
  const field = host.querySelector<HTMLTextAreaElement>("#term-reply-input")!;
  expect(field.value).toBe("[Image #1] [Image #2] ");

  await click(host.querySelector(".term-att-x"));

  expect(field.value).toBe("[Image #1] ");
  expect(textsOf(host, ".term-att-name")).toEqual(["#1 b.png"]);
});

test("an attachment can be removed before sending", async () => {
  const { host } = await mount();
  await choose(host, png("wrong.png"));

  await click(host.querySelector(".term-att-x"));

  expect(host.querySelector(".term-att")).toBeNull();
});

test("a refused upload says what the server said", async () => {
  const { host } = await mount({
    "/image": () => ({ ok: false, detail: "that is not a PNG, JPEG, GIF or WebP" }),
  });

  await choose(host, png("notes.txt"));

  expect(host.textContent).toContain("not a PNG");
  expect(host.querySelector(".term-att"), "and nothing is attached").toBeNull();
});

/** A fetch whose /image response the test resolves by hand. */
function deferredUpload() {
  let release: (() => void) | null = null;
  const gate = new Promise<void>((r) => { release = r; });
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
    if (url.includes("/image")) {
      await gate;
      return json(UPLOADED);
    }
    if (url.includes("/output")) return json(screenOf(["$ ready"]));
    if (url.includes("/commands")) return json({ ok: true, commands: [] });
    if (url.includes("/text")) return json({ ok: true, lines: ["$ sent"] });
    return json({ ok: false }, 500);
  };
  return { fn, release: () => release?.() };
}

test("an upload in flight is visible, and cannot be removed or sent", async () => {
  // Reported from a phone: nothing said anything was happening. A photo over a
  // tunnel is seconds, which is long enough to look broken.
  const { fn, release } = deferredUpload();
  globalThis.fetch = fn as typeof fetch;
  const host = await render(<AgentTerminal agent={agent()} onBack={() => {}} />);
  await settle();

  await choose(host, png("slow.png"));

  expect(textsOf(host, ".term-att-name")).toEqual(["#1 slow.png"]);
  expect(host.querySelector(".term-att-spin"), "says it is working").not.toBeNull();
  expect(host.querySelector(".term-att-x"), "cannot be cancelled mid-flight").toBeNull();
  // The correctness half: composing now would send an empty path for a file
  // that has no path yet.
  expect(
    host.querySelector<HTMLButtonElement>(".term-reply button[type=submit]")?.disabled,
    "Send waits for the upload",
  ).toBe(true);

  release();
  await settle();
  await settle();

  expect(host.querySelector(".term-att-spin"), "the spinner goes").toBeNull();
  expect(host.querySelector(".term-att-x"), "and the ✕ arrives").not.toBeNull();
  expect(
    host.querySelector<HTMLButtonElement>(".term-reply button[type=submit]")?.disabled,
  ).toBe(false);
});

test("a failed upload leaves no chip behind", async () => {
  const { host } = await mount({
    "/image": () => ({ ok: false, detail: "that is not a PNG, JPEG, GIF or WebP" }),
  });

  await choose(host, png("bad.png"));

  expect(host.querySelector(".term-att"), "the pending chip is withdrawn").toBeNull();
});

/** A paste, built by hand: happy-dom has no ClipboardEvent with files. */
function pasteEvent(files: File[], text = ""): Event {
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", {
    value: {
      files,
      items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
      getData: () => text,
    },
  });
  return ev;
}

test("pasting a screenshot attaches it, without touching the picker", async () => {
  // The common case by a wide margin: you screenshot something, copy it, and
  // want the agent to look at it. Going through Photos for an image already on
  // the clipboard is three taps for nothing.
  const { host, calls } = await mount();
  const field = host.querySelector<HTMLInputElement>("#term-reply-input")!;

  const ev = pasteEvent([png("Screenshot.png")]);
  await fire(field, ev);
  await settle();

  expect(calls.filter((c) => c.url.includes("/image"))).toHaveLength(1);
  expect(textsOf(host, ".term-att-name")).toEqual(["#1 Screenshot.png"]);
  expect(ev.defaultPrevented, "the filename must not also be typed into the field").toBe(true);
});

test("pasting text is left entirely alone", async () => {
  // The regression this guards: intercepting every paste would break pasting a
  // command or an error message into the reply, which is ordinary use.
  const { host, calls } = await mount();
  const field = host.querySelector<HTMLInputElement>("#term-reply-input")!;

  const ev = pasteEvent([], "npm run build");
  await fire(field, ev);
  await settle();

  expect(calls.filter((c) => c.url.includes("/image"))).toEqual([]);
  expect(ev.defaultPrevented, "the browser still does the pasting").toBe(false);
});

test("a chip carries a thumbnail of the actual image", async () => {
  // A filename cannot tell two screenshots apart, and picking the wrong one is
  // the likely mistake.
  const { host } = await mount();

  await choose(host, png("shot.png"));

  const img = host.querySelector<HTMLImageElement>(".term-att-thumb");
  expect(img, "there is a thumbnail").not.toBeNull();
  expect(img?.getAttribute("src")).toBeTruthy();
  expect(img?.getAttribute("alt"), "decorative — the name is beside it").toBe("");
});

test("removing an attachment releases its thumbnail", async () => {
  // An object URL pins the whole image in memory until it is revoked, and this
  // is a long-lived page on a phone.
  const revoked: string[] = [];
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:stub-1";
  URL.revokeObjectURL = (u: string) => { revoked.push(u); };
  try {
    const { host } = await mount();
    await choose(host, png("shot.png"));

    await click(host.querySelector(".term-att-x"));

    expect(revoked).toEqual(["blob:stub-1"]);
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
  }
});

test("leaving the agent releases any thumbnail still held", async () => {
  // `AgentDetail` is keyed by agent id, so switching agents unmounts this
  // component — and an object URL with nothing left to revoke it is a leak on
  // a page that stays open for days.
  const revoked: string[] = [];
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:stub-2";
  URL.revokeObjectURL = (u: string) => { revoked.push(u); };
  try {
    const { host } = await mount();
    await choose(host, png("shot.png"));
    expect(revoked, "nothing released while it is on screen").toEqual([]);

    await unmount();

    expect(revoked).toEqual(["blob:stub-2"]);
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
  }
});

// ---- PDFs ------------------------------------------------------------------
//
// Claude Code reads a PDF from an absolute path. It is not an image: pasting
// its path makes no `[Image #N]` chip in Claude Code, so a PDF gets NO token in
// the field and does not travel in `images` (where the server would wait for a
// chip that never comes). Its path goes into the words instead — AFTER them,
// never first: a prompt that starts with `/` is Claude Code's slash-command
// trigger, and an absolute path starts with `/`.

const PDF_UPLOADED = { ok: true, path: "/srv/config/uploads/2026-08-27-b4e0d2f9.pdf", name: "2026-08-27-b4e0d2f9.pdf" };
const pdf = (name: string) =>
  new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], name, { type: "application/pdf" });

/** Answers `/image` by what was posted: a PDF's path for a PDF. */
const byType = () => ({
  "/image": (init?: RequestInit) =>
    (init?.headers as Record<string, string> | undefined)?.["content-type"] === "application/pdf" ? PDF_UPLOADED : UPLOADED,
});

test("the picker offers PDFs as well as the four image types", async () => {
  const { host } = await mount();
  const accept = host.querySelector<HTMLInputElement>("#term-attach-input")?.accept.split(",") ?? [];
  expect(accept.sort()).toEqual(["application/pdf", "image/gif", "image/jpeg", "image/png", "image/webp"]);
  expect(host.querySelector(".term-attach")?.getAttribute("aria-label")).toBe("Attach a file");
});

test("a PDF chip shows a file glyph and its name, not an image preview", async () => {
  const { host } = await mount(byType());
  await choose(host, pdf("course-notes.pdf"));

  const chip = host.querySelector(".term-att");
  expect(chip?.querySelector(".term-att-file svg"), "a file glyph").not.toBeNull();
  expect(chip?.querySelector("img"), "no thumbnail").toBeNull();
  expect(textsOf(host, ".term-att-name")).toEqual(["course-notes.pdf"]);
  expect(host.querySelector<HTMLTextAreaElement>("#term-reply-input")!.value, "no image token").toBe("");
});

test("a PDF's path goes to the agent in the words, not as an image", async () => {
  // A used screen: words already typed, the caret moved, then the PDF.
  const { host, calls } = await mount(byType());
  const field = host.querySelector<HTMLTextAreaElement>("#term-reply-input")!;
  await typeInto(field, "summarise chapter 2");
  field.setSelectionRange(3, 3);
  await choose(host, pdf("course-notes.pdf"));
  expect(field.value, "the words are untouched").toBe("summarise chapter 2");

  await click(host.querySelector(".term-reply button[type=submit]"));

  const sent = calls.find((c) => c.url.includes("/text"))?.body as { text: string; images?: string[] };
  expect(sent).toEqual({ text: `summarise chapter 2 ${PDF_UPLOADED.path}` });
});

test("a PDF alone is a message, and it does not start with a slash", async () => {
  const { host, calls } = await mount(byType());
  await choose(host, pdf("report.pdf"));

  await click(host.querySelector(".term-reply button[type=submit]"));

  const sent = calls.find((c) => c.url.includes("/text"))?.body as { text: string };
  expect(sent).toEqual({ text: `Attached: ${PDF_UPLOADED.path}` });
  expect(sent.text.startsWith("/")).toBe(false);
});

test("beside images, a PDF takes no number and removing it leaves their tokens alone", async () => {
  const { host, calls } = await mount(byType());
  await choose(host, png("a.png"));
  await choose(host, pdf("report.pdf"));
  await choose(host, png("b.png"));
  const field = host.querySelector<HTMLTextAreaElement>("#term-reply-input")!;
  expect(field.value).toBe("[Image #1] [Image #2] ");
  expect(textsOf(host, ".term-att-name")).toEqual(["#1 a.png", "report.pdf", "#2 b.png"]);

  await click(host.querySelector(`[aria-label="Remove report.pdf"]`));
  expect(field.value).toBe("[Image #1] [Image #2] ");
  expect(textsOf(host, ".term-att-name")).toEqual(["#1 a.png", "#2 b.png"]);

  // And with it back, removing the FIRST image counts the second down past it.
  await choose(host, pdf("report.pdf"));
  await click(host.querySelector(`[aria-label="Remove a.png"]`));
  expect(field.value).toBe("[Image #1] ");
  expect(textsOf(host, ".term-att-name")).toEqual(["#1 b.png", "report.pdf"]);

  await click(host.querySelector(".term-reply button[type=submit]"));
  const sent = calls.find((c) => c.url.includes("/text"))?.body as { text: string; images: string[] };
  expect(sent).toEqual({ text: `[Image #1] ${PDF_UPLOADED.path}`, images: [UPLOADED.path] });
});

test("a file the browser called an image but the server found to be a PDF loses its token", async () => {
  // The server sniffs; the browser guesses from the name. The path then goes
  // in the words, or the reply would wait for an image chip that never comes.
  const { host, calls } = await mount({ "/image": () => PDF_UPLOADED });
  await choose(host, png("actually-a.pdf.png"));
  const field = host.querySelector<HTMLTextAreaElement>("#term-reply-input")!;
  expect(field.value).toBe("");
  expect(host.querySelector(".term-att-file"), "shown as a file").not.toBeNull();

  await click(host.querySelector(".term-reply button[type=submit]"));
  const sent = calls.find((c) => c.url.includes("/text"))?.body as { text: string };
  expect(sent).toEqual({ text: `Attached: ${PDF_UPLOADED.path}` });
});

test("words that themselves start with a slash keep their command; the path follows", async () => {
  // The operator's own `/review` is still a command. Only the path must never
  // be the thing that starts the prompt.
  const { host, calls } = await mount(byType());
  const field = host.querySelector<HTMLTextAreaElement>("#term-reply-input")!;
  await typeInto(field, "/review this");
  await choose(host, pdf("report.pdf"));

  await click(host.querySelector(".term-reply button[type=submit]"));

  const sent = calls.find((c) => c.url.includes("/text"))?.body as { text: string };
  expect(sent).toEqual({ text: `/review this ${PDF_UPLOADED.path}` });
});

test("pasting a PDF attaches it", async () => {
  const { host, calls } = await mount(byType());
  const field = host.querySelector<HTMLInputElement>("#term-reply-input")!;
  const ev = pasteEvent([pdf("pasted.pdf")]);
  await fire(field, ev);
  await settle();
  expect(calls.filter((c) => c.url.includes("/image"))).toHaveLength(1);
  expect(textsOf(host, ".term-att-name")).toEqual(["pasted.pdf"]);
});
