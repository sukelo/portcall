import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { insideVault, resolveTarget } from './paths.js';
import { lines, parseRaw } from './git-parse.js';

const run = promisify(execFile);

/** How long one git invocation may run before it is given up on. */
const GIT_TIMEOUT_MS = 10_000;

/** Ceiling on what one git invocation may print. */
const GIT_MAX_BUFFER = 8_000_000;

/**
 * Run one git command against the vault.
 *
 * `core.quotePath=false` is not optional here: by default git escapes any
 * path outside ASCII into octal, and the notes in this vault are Korean, so
 * every path would come back as `"\355\225\234..."` and match nothing.
 *
 * `GIT_OPTIONAL_LOCKS=0` keeps a read from taking the index lock. The vault
 * is snapshotted by a job on a timer, and a model asking what changed should
 * never be the reason that commit fails.
 */
export async function git(vaultPath: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await run('git', ['-C', vaultPath, '-c', 'core.quotePath=false', ...args], {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    const detail = stderr.split('\n').find((line) => line.trim() !== '') ?? (error as Error).message;
    throw new Error(`git ${args[0] ?? ''} failed: ${detail}`);
  }
}

/** The same, for a command whose failure is an answer rather than a fault. */
export async function tryGit(vaultPath: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return await git(vaultPath, args);
  } catch {
    return undefined;
  }
}

export function short(rev: string): string {
  return rev.slice(0, 9);
}

/** The newest snapshot, or a plain answer that there are none yet. */
export async function headCommit(vaultPath: string): Promise<string> {
  const head = await tryGit(vaultPath, ['rev-parse', 'HEAD']);
  if (head === undefined || head.trim() === '') {
    throw new Error('The vault is a git repository but has no snapshots yet, so there is no history to read.');
  }
  return head.trim();
}

/** The hash of the empty tree, for comparing against "before anything existed". */
export async function emptyTree(vaultPath: string): Promise<string> {
  return (await git(vaultPath, ['hash-object', '-t', 'tree', '/dev/null'])).trim();
}

/** A point in the history: a commit, or a moment before the first one. */
interface Point {
  /** Undefined when the vault had no snapshot yet at this moment. */
  commit?: string;
  /** What the caller asked for, echoed back so the window is legible. */
  label: string;
  /** What git made of that, when it was read as a date rather than a revision. */
  resolved?: string;
}

/**
 * Resolve a revision, or the date of one.
 *
 * A value git knows as a commit is used as-is; anything else is read as a
 * date and answered with the newest snapshot at or before it.
 */
export async function resolveRev(vaultPath: string, value: string): Promise<Point> {
  if (value.startsWith('-')) {
    throw new Error(`\`${value}\` cannot be a revision or a date: git would read it as an option.`);
  }

  const exact = await tryGit(vaultPath, ['rev-parse', '--verify', '--quiet', `${value}^{commit}`]);
  if (exact !== undefined && exact.trim() !== '') return { commit: exact.trim(), label: value };

  // Resolve once so relative dates cannot drift between reporting and lookup.
  const seconds = await resolveDate(vaultPath, value);
  const resolved = new Date(seconds * 1000).toISOString();
  // Git treats a negative --min-age as an unsigned timestamp.
  if (seconds < 0) return { label: value, resolved };
  const at = (await git(vaultPath, ['rev-list', '-1', `--min-age=${seconds}`, 'HEAD'])).trim();
  return at === '' ? { label: value, resolved } : { commit: at, label: value, resolved };
}

/**
 * Refuse a date git cannot read.
 *
 * `--before=<value>` does not fail on a value git cannot parse — it falls
 * back to the current time. A typo would therefore be answered with "nothing
 * changed" rather than with the typo, which is the worst shape an error can
 * take. `rev-parse --since` prints what git actually made of the value, and
 * one it could not read comes back as now — which is how `지난주` and
 * `yesterdya` are caught here.
 *
 * What cannot be caught is a near miss git half-understands: `last tuseday`
 * becomes a real date, quietly. So the moment is returned and reported in the
 * answer, where a wrong reading is at least visible.
 */
async function resolveDate(vaultPath: string, value: string): Promise<number> {
  // Git fills in the current time for a bare date. Use local midnight
  // explicitly, validating first because Date rolls impossible days forward.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    if (!z.iso.date().safeParse(value).success) throw new Error(`Invalid calendar date: ${value}`);
    return new Date(`${value}T00:00:00`).getTime() / 1000;
  }

  const asked = Math.floor(Date.now() / 1000);
  const parsed = /--max-age=(\d+)/.exec(await git(vaultPath, ['rev-parse', `--since=${value}`]));
  if (parsed === null || Number(parsed[1]) >= asked - 2) {
    throw new Error(`Not a revision, and not a date git can read: \`${value}\`. Try \`2026-09-14\`, \`3 days ago\`, or a revision.`);
  }
  return Number(parsed[1]);
}

/** A note, as it is now or as it was. */
interface Located {
  path: string;
  /** False when the note is only in the history — renamed away or deleted. */
  tracked: boolean;
}

/**
 * Find the note a caller means.
 *
 * Exact vault-relative paths win. A bare name is resolved the way Obsidian
 * resolves a link, and a wiki link carries no extension, so `Daily/2026-09-20`
 * is also tried as `.md`. A name that matches nothing in the working tree is
 * looked for in the history too: a deleted note is exactly what someone asks
 * these tools about.
 */
export async function locate(vaultPath: string, input: string): Promise<Located> {
  if (input.startsWith('-')) throw new Error(`\`${input}\` cannot be a path: git would read it as an option.`);
  insideVault(vaultPath, input);

  const candidate = input.replace(/^\.\//, '');
  const tracked = lines(await git(vaultPath, ['ls-files']));
  const here = pick(candidate, tracked);
  if (here !== undefined) return { path: here, tracked: true };

  // `--no-renames` on purpose: with rename detection only the new name is
  // printed, and the name being asked about is often the one that went away.
  const ever = lines(await git(vaultPath, ['log', '--pretty=format:', '--no-renames', '--name-only']));
  const gone = pick(candidate, [...new Set(ever)]);
  if (gone !== undefined) return { path: gone, tracked: false };

  throw new Error(`No note called \`${input}\` in the vault or anywhere in its history.`);
}

function pick(candidate: string, files: readonly string[]): string | undefined {
  for (const name of withMarkdown(candidate)) {
    const matches = resolveTarget(name, files);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`\`${candidate}\` matches ${matches.length} files: ${matches.join(', ')}. Give the vault-relative path.`);
    }
  }
  return undefined;
}

function withMarkdown(candidate: string): string[] {
  const base = candidate.slice(candidate.lastIndexOf('/') + 1);
  return base.includes('.') ? [candidate] : [candidate, `${candidate}.md`];
}

/**
 * Every name a note has had.
 *
 * A window that closes before a rename contains only the old name, so asking
 * for the note by the name it has today would answer "no change" for its
 * entire earlier life. `note_history` already follows renames; a diff that
 * did not would disagree with it.
 */
export async function aliases(vaultPath: string, path: string): Promise<string[]> {
  const names = new Set([path]);
  for (const change of parseRaw(await git(vaultPath, ['log', '--follow', '-M', '--format=', '--raw', '--', path]))) {
    names.add(change.path);
    if (change.from !== undefined) names.add(change.from);
  }
  return [...names];
}
