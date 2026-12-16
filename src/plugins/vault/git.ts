import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { type ExtraTool, type RegisteredTool, result } from '../../shared/tools.js';
import { isImagePath } from './media.js';
import { isVaultContent } from './paths.js';
import { hunks, parseRaw, parseNumstat, parseTouchTimes } from './git-parse.js';
import { git, tryGit, short, headCommit, emptyTree, resolveRev, locate, aliases } from './git-history.js';

/** Patch lines `note_diff` returns before it says it clipped. */
const MAX_PATCH_LINES = 400;

/** Characters of a note `note_at` returns. */
const MAX_NOTE_CHARS = 100_000;

export interface HistoryToolOptions {
  /** Absolute path to the vault, which is also the git work tree. */
  vaultPath: string;
}

const historyPoint = z.string().min(1).describe(
  'A revision, timestamp, relative date (3 days ago), or YYYY-MM-DD at local midnight on the server.',
);

const changesSchema = z.object({
  since: historyPoint,
  until: historyPoint.optional().describe('End in the same forms as since. Defaults to now.'),
  limit: z.number().int().min(1).max(500).optional().describe('Maximum rows per section. Defaults to 50.'),
});

/**
 * What changed in the vault over a window, as one figure per note.
 *
 * Deliberately not a list of commits. Snapshots are taken on a timer, so a
 * commit boundary is where the clock fell rather than where a thought ended:
 * one sitting is scattered over several commits, each of them titled
 * `snapshot <time>`. Listing them would show the same note four times and say
 * nothing. The window's two ends are compared instead, and `note_history` is
 * the tool that answers at commit resolution.
 */
function vaultChangesTool(options: HistoryToolOptions): ExtraTool<z.infer<typeof changesSchema>> {
  return {
    name: 'vault_changes',
    title: 'What changed in the vault',
    description:
      'Summarise what changed in the vault between two moments: one row per note with how much was added and removed, newest first. Takes dates (`2026-09-14`, `3 days ago`) or revisions. Use this for "what did I work on last week"; use note_history for one note.',
    schema: changesSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async ({ since, until, limit = 50 }) => {
      const { vaultPath } = options;
      const head = await headCommit(vaultPath);
      const from = await resolveRev(vaultPath, since);
      const to = until === undefined ? { commit: head, label: 'now' } : await resolveRev(vaultPath, until);

      const window = {
        since: from.label,
        ...(from.resolved === undefined ? {} : { sinceResolved: from.resolved }),
        until: to.label,
        ...(to.resolved === undefined ? {} : { untilResolved: to.resolved }),
        from: from.commit === undefined ? null : short(from.commit),
        to: to.commit === undefined ? null : short(to.commit),
      };
      if (to.commit === undefined) {
        return result(`The vault had no snapshots yet at ${to.label}.`, { window, noteCount: 0, notes: [], attachments: [] });
      }

      const base = from.commit ?? (await emptyTree(vaultPath));
      const diff = await git(vaultPath, ['diff', '-M', '--raw', '--numstat', base, to.commit, '--']);
      const counts = parseNumstat(diff);
      const touched = parseTouchTimes(
        await git(vaultPath, [
          'log',
          '--no-renames',
          '--format=%x00%cI',
          '--name-only',
          ...(from.commit === undefined ? [to.commit] : [`${from.commit}..${to.commit}`]),
          '--',
        ]),
      );

      const notes: Record<string, unknown>[] = [];
      const attachments: Record<string, unknown>[] = [];
      const config: Record<string, unknown>[] = [];
      for (const change of parseRaw(diff)) {
        const at = touched.get(change.path) ?? (change.from === undefined ? undefined : touched.get(change.from));
        const row: Record<string, unknown> = {
          path: change.path,
          status: change.status,
          ...(change.from === undefined ? {} : { from: change.from }),
          ...(at === undefined ? {} : { lastChanged: at }),
        };
        if (!isVaultContent(change.path)) {
          // Obsidian's own settings, its recycle bin, a dotfile at the root.
          // Changed, and worth saying so — someone who toggled a plugin should
          // not be told nothing happened — but not what "what did I write this
          // week" is asking about.
          config.push(row);
        } else if (isImagePath(change.path)) {
          // An attachment has no lines to count, and a screenshot sitting in
          // the middle of a list of notes is what makes the list unreadable.
          attachments.push(row);
        } else {
          const count = counts.get(change.path);
          notes.push({ ...row, ...(count?.binary === false ? { added: count.added, removed: count.removed } : {}) });
        }
      }

      const byTime = (a: Record<string, unknown>, b: Record<string, unknown>): number =>
        String(b['lastChanged'] ?? '').localeCompare(String(a['lastChanged'] ?? ''));
      notes.sort(byTime);
      attachments.sort(byTime);
      config.sort(byTime);

      const counted = `${notes.length} note${notes.length === 1 ? '' : 's'}`;
      const withFiles = attachments.length === 0 ? '' : ` and ${attachments.length} attachment${attachments.length === 1 ? '' : 's'}`;
      const withConfig = config.length === 0 ? '' : `, plus ${config.length} setting file${config.length === 1 ? '' : 's'}`;
      return result(`${counted}${withFiles} changed between ${from.label} and ${to.label}${withConfig}.`, {
        window,
        noteCount: notes.length,
        attachmentCount: attachments.length,
        configCount: config.length,
        notes: notes.slice(0, limit),
        attachments: attachments.slice(0, limit),
        config: config.slice(0, limit),
        ...(notes.length > limit || attachments.length > limit || config.length > limit ? { truncated: true } : {}),
      });
    },
  };
}

const historySchema = z.object({
  path: z.string().min(1).describe('The note: a vault-relative path, or the name a link uses. A deleted note is found too.'),
  limit: z.number().int().min(1).max(200).optional().describe('Maximum snapshots to return, newest first. Defaults to 20.'),
});

/** Every snapshot that touched one note, through any renames. */
function noteHistoryTool(options: HistoryToolOptions): ExtraTool<z.infer<typeof historySchema>> {
  return {
    name: 'note_history',
    title: 'History of one note',
    description:
      'List the snapshots that changed one note, newest first, with when and how much. Follows the note through renames, and finds notes that were deleted. Pair with note_diff or note_at to see what a revision actually holds.',
    schema: historySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async ({ path: input, limit = 20 }) => {
      const { vaultPath } = options;
      await headCommit(vaultPath);
      const located = await locate(vaultPath, input);

      const output = await git(vaultPath, [
        'log',
        '--follow',
        '-M',
        `--max-count=${limit}`,
        '--format=%x00%H%x1f%cI',
        '--raw',
        '--numstat',
        '--',
        located.path,
      ]);

      const entries: Record<string, unknown>[] = [];
      for (const block of output.split('\0')) {
        if (block.trim() === '') continue;
        const cut = block.indexOf('\n');
        const header = (cut === -1 ? block : block.slice(0, cut)).split('\x1f');
        const body = cut === -1 ? '' : block.slice(cut + 1);
        const change = parseRaw(body)[0];
        const count = change === undefined ? undefined : parseNumstat(body).get(change.path);
        entries.push({
          rev: short(header[0] ?? ''),
          at: header[1] ?? '',
          status: change?.status ?? 'changed',
          ...(change?.from === undefined ? {} : { from: change.from }),
          ...(count === undefined || count.binary ? { binary: true } : { added: count.added, removed: count.removed }),
        });
      }

      const newest = entries[0]?.['at'];
      const oldest = entries[entries.length - 1]?.['at'];
      const span = entries.length === 0 ? '' : ` ${String(oldest).slice(0, 10)} → ${String(newest).slice(0, 10)}.`;
      const state = located.tracked ? '' : ' It is not in the vault now — renamed away or deleted.';
      return result(`${entries.length} snapshot${entries.length === 1 ? '' : 's'} touched \`${located.path}\`.${span}${state}`, {
        path: located.path,
        present: located.tracked,
        count: entries.length,
        entries,
      });
    },
  };
}

const diffSchema = z.object({
  path: z.string().min(1).describe('The note: a vault-relative path, or the name a link uses.'),
  from: historyPoint,
  to: historyPoint.optional().describe('End in the same forms as from. Defaults to now.'),
});

/** What changed in one note between two points. */
function noteDiffTool(options: HistoryToolOptions): ExtraTool<z.infer<typeof diffSchema>> {
  return {
    name: 'note_diff',
    title: 'Changes to one note',
    description:
      'Show the lines that changed in one note between two points in its history. Takes revisions from note_history or dates. Cheaper than reading the whole note twice when only the change matters.',
    schema: diffSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async ({ path: input, from: fromInput, to: toInput }) => {
      const { vaultPath } = options;
      const head = await headCommit(vaultPath);
      const located = await locate(vaultPath, input);
      const from = await resolveRev(vaultPath, fromInput);
      const to = toInput === undefined ? { commit: head, label: 'now' } : await resolveRev(vaultPath, toInput);
      if (to.commit === undefined) {
        throw new Error(`The vault had no snapshots yet at ${to.label}.`);
      }

      const base = from.commit ?? (await emptyTree(vaultPath));
      const patch = await git(vaultPath, [
        'diff',
        '-M',
        '--unified=3',
        base,
        to.commit,
        '--',
        ...(await aliases(vaultPath, located.path)),
      ]);

      const body = hunks(patch);
      const kept = body.slice(0, MAX_PATCH_LINES);
      const added = body.filter((line) => line.startsWith('+')).length;
      const removed = body.filter((line) => line.startsWith('-')).length;

      const data = {
        path: located.path,
        from: from.commit === undefined ? null : short(from.commit),
        to: short(to.commit),
        added,
        removed,
        ...(body.length > kept.length ? { truncated: true } : {}),
      };

      if (body.length === 0) {
        const binary = patch.split('\n').some((line) => line.startsWith('Binary files'));
        const why = binary
          ? 'It is a binary file, so there are no lines to compare.'
          : `No change between ${from.label} and ${to.label}.`;
        return result(`\`${located.path}\`: ${why}`, data);
      }

      return {
        content: [
          {
            type: 'text',
            text: `\`${located.path}\`, ${from.label} → ${to.label}: +${added} −${removed}${data.truncated === true ? `, clipped at ${MAX_PATCH_LINES} lines` : ''}\n\n${kept.join('\n')}`,
          },
        ],
        structuredContent: data,
      };
    },
  };
}

const atSchema = z.object({
  path: z.string().min(1).describe('The note: a vault-relative path, or the name a link uses.'),
  rev: historyPoint,
});

/** One note as it stood at a point in the history. */
function noteAtTool(options: HistoryToolOptions): ExtraTool<z.infer<typeof atSchema>> {
  return {
    name: 'note_at',
    title: 'A note as it was',
    description:
      'Return the full text of a note as it stood at a revision or date. This is also how a deleted or overwritten note is recovered: read it here, then write it back with write_note.',
    schema: atSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async ({ path: input, rev }) => {
      const { vaultPath } = options;
      await headCommit(vaultPath);
      const located = await locate(vaultPath, input);
      if (isImagePath(located.path)) {
        throw new Error(`\`${located.path}\` is an attachment, not a note. read_image returns the one in the vault now.`);
      }

      const at = await resolveRev(vaultPath, rev);
      if (at.commit === undefined) throw new Error(`The vault had no snapshots yet at ${at.label}.`);

      const text = await tryGit(vaultPath, ['show', `${at.commit}:${located.path}`]);
      if (text === undefined) {
        throw new Error(`\`${located.path}\` did not exist at ${short(at.commit)}. note_history shows when it appeared, and under which name.`);
      }

      const clipped = text.length > MAX_NOTE_CHARS;
      const data = {
        path: located.path,
        rev: short(at.commit),
        chars: text.length,
        ...(clipped ? { truncated: true } : {}),
      };
      return {
        content: [
          {
            type: 'text',
            text: `\`${located.path}\` at ${short(at.commit)}${clipped ? `, first ${MAX_NOTE_CHARS} characters` : ''}:\n\n${clipped ? text.slice(0, MAX_NOTE_CHARS) : text}`,
          },
        ],
        structuredContent: data,
      };
    },
  };
}

/**
 * Read-only history tools over the vault's own git repository.
 *
 * Nothing here writes: recovering a note is `note_at` followed by the vault's
 * existing `write_note`, which keeps the restore visible as an ordinary edit
 * rather than adding a tool that reaches into git.
 *
 * A vault that is not a repository gets no tools at all, the way the KIS
 * mount serves quotations only until an account is configured — a listed tool
 * that always fails is worse than one that was never listed.
 */
export function historyTools(options: HistoryToolOptions): RegisteredTool[] {
  if (!existsSync(join(options.vaultPath, '.git'))) return [];
  const tools: RegisteredTool[] = [
    vaultChangesTool(options),
    noteHistoryTool(options),
    noteDiffTool(options),
    noteAtTool(options),
  ];
  return tools;
}
