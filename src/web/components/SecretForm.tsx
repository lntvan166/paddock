import { useRef, useState } from "react";
import { saveSecret } from "@web/api";
import { KeyIcon } from "@web/components/ui/icons";

/**
 * The toggle beside Keys and Quick. Named, glyph beside the word, for the
 * reason `QuickToggle` records (WCAG 2.5.3).
 */
export function SecretToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="term-secret-toggle" aria-expanded={open} onClick={onToggle}>
      <KeyIcon className="term-secret-toggle-glyph" />
      Secret
    </button>
  );
}

/**
 * Paste a secret for the agent without it passing through the conversation:
 * it is written into the project's git-ignored `.env`, and the agent is told
 * only its name and where it is (`POST /api/agents/:id/secret`).
 *
 * The value lives in this form's state only until it is sent, then is
 * cleared whatever the answer. The field is a password field with every
 * autofill hint off, so a password manager neither fills nor offers to keep
 * it.
 */
export function SecretForm({ agentId, onDone }: {
  agentId: string;
  /**
   * What happened, in a sentence without the value. `saved`: the file has
   * it; `ok`: saved AND the agent told, so nothing is left for the operator.
   */
  onDone: (result: { ok: boolean; saved: boolean; detail: string }) => void;
}) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const valid = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) && value !== "" && !/[\r\n]/.test(value);

  return (
    <form
      className="term-secret"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || busy) return;
        setBusy(true);
        const sent = value;
        // Out of the page's state now, whatever the answer.
        setValue("");
        void saveSecret(agentId, name, sent)
          .then((r) => onDone(!r.ok
            ? { ok: false, saved: false, detail: r.detail ?? `${name} was not saved.` }
            : r.told
              ? { ok: true, saved: true, detail: `Saved ${name} to ${r.file}; the agent was told where it is.` }
              // Saved, but the operator has to tell the agent: a warning.
              : { ok: false, saved: true, detail: `Saved ${name} to ${r.file}, ${r.detail ?? "but the agent was not told"}` }))
          .catch((err: unknown) => onDone({ ok: false, saved: false, detail: `${name} was not saved: ${err instanceof Error ? err.message : String(err)}` }))
          .finally(() => setBusy(false));
      }}
    >
      <p className="term-secret-note">
        Saved to this project's <code>.env</code> (only if git ignores it). The agent gets the name and the path, never the value.
      </p>
      <input
        ref={nameRef}
        className="term-secret-name"
        aria-label="Secret name"
        placeholder="NAME, e.g. RESEND_API_KEY"
        value={name}
        onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"))}
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        autoComplete="off"
      />
      <input
        className="term-secret-value"
        aria-label="Secret value"
        placeholder="Paste the value"
        type="password"
        value={value}
        onChange={(e) => setValue(e.target.value.trim())}
        autoComplete="new-password"
        autoCorrect="off"
        spellCheck={false}
        data-1p-ignore=""
        data-lpignore="true"
        data-bwignore=""
      />
      {/* Keeps the field focused on pointerdown, or the keyboard folds, the
          button slides out from under the finger and the tap is lost
          (tests/submit-keeps-focus.test.ts). */}
      <button type="submit" className="term-secret-save" disabled={!valid || busy} onPointerDown={(e) => e.preventDefault()}>
        {busy ? "Saving…" : "Save to .env"}
      </button>
    </form>
  );
}
