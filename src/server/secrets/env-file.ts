/**
 * A secret pasted from the phone, written into the agent's project `.env`.
 *
 * The value never goes through the agent's conversation: a reply would put it
 * in the transcript, the session journal on disk and the model's context. It
 * travels in a POST body (never a query string, which edge logs keep), is
 * written here, and the agent is told only the NAME and where it is.
 *
 * The rules, each one a way a secret leaks otherwise:
 *  - only into a `.env` git ignores (`git check-ignore`), so it is never
 *    committed; outside any repository there is nothing to commit it to;
 *  - written to a temporary file and renamed over, mode 0600;
 *  - never logged, and never inside an error message: callers say what
 *    failed with the name alone.
 */
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** An environment variable's name, the shape a `.env` line takes. */
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Enough for any key or token; a pasted file is not a secret. */
export const MAX_SECRET_LEN = 8 * 1024;

/** Refused: `.env` is not ignored by git here. */
export const ENV_NOT_IGNORED = ".env is not ignored by git in this project, so the secret was not written; add .env to .gitignore first";

/**
 * `text` (a `.env` file's contents) with `name` set to `value`: the existing
 * line replaced (`NAME=` or `export NAME=`), else one appended. Every other
 * line is kept as it was.
 */
export function upsertEnv(text: string, name: string, value: string): string {
  const line = `${name}=${quote(value)}`;
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const at = lines.findIndex((l) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(l));
  if (at === -1) lines.push(line);
  else lines[at] = line;
  return lines.join("\n") + "\n";
}

/** Bare when it is plainly safe, else double-quoted with `\` and `"` escaped. */
function quote(value: string): string {
  if (/^[A-Za-z0-9_\-.:/+=@,]*$/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Whether `git` would ignore `file` in `dir`: true, false, or null outside a repository. */
async function gitIgnores(dir: string, file: string): Promise<boolean | null> {
  const p = Bun.spawn(["git", "-C", dir, "check-ignore", "-q", file], { stdout: "ignore", stderr: "ignore" });
  const code = await p.exited;
  if (code === 0) return true;
  if (code === 1) return false;
  return null;
}

/**
 * Write `name` into `<dir>/.env`. Resolves with the file's path; throws a
 * message that names the secret, never its value.
 */
export async function writeEnvSecret(
  dir: string,
  name: string,
  value: string,
  deps: { ignores?: (dir: string, file: string) => Promise<boolean | null> } = {},
): Promise<string> {
  const file = join(dir, ".env");
  const ignored = await (deps.ignores ?? gitIgnores)(dir, ".env");
  if (ignored === false) throw new Error(ENV_NOT_IGNORED);
  let current = "";
  try {
    current = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`could not read ${file} to add ${name}`);
  }
  const tmp = join(dir, `.env.paddock-${process.pid}-${Date.now()}`);
  try {
    await writeFile(tmp, upsertEnv(current, name, value), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch {
    // Never leave a copy of the secret lying beside the file.
    await rm(tmp, { force: true }).catch(() => console.error(`secrets: could not remove ${tmp}; delete it by hand`));
    throw new Error(`could not write ${name} to ${file}`);
  }
  return file;
}
