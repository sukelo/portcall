/** Non-empty lines, which is how git prints a list of paths. */
export function lines(output: string): string[] {
  return output.split('\n').filter((line) => line.trim() !== '');
}

/**
 * The hunks of a patch, without the file headers.
 *
 * Dropping everything from `diff --git` to that section's first `@@` keeps
 * this correct where a blanket filter would not: a removed line of Obsidian
 * frontmatter reads as `----`, and a removed `-- x` reads as `--- x`, which
 * is exactly the shape of the header line being stripped. Inside a hunk
 * every line is kept, so neither can be mistaken for one.
 */
export function hunks(patch: string): string[] {
  const kept: string[] = [];
  let inside = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inside = false;
      continue;
    }
    if (!inside && line.startsWith('@@ ')) inside = true;
    if (inside) kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
  return kept;
}

type Status = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'changed';

interface Change {
  path: string;
  status: Status;
  /** The name it had before, when this is a rename. */
  from?: string;
}

function statusOf(letter: string): Status {
  switch (letter.charAt(0)) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'M':
      return 'modified';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    default:
      return 'changed';
  }
}

/**
 * The files a `--raw` block names.
 *
 * A raw line is `:<mode> <mode> <sha> <sha> <status>\t<path>[\t<newpath>]`,
 * which is where the status letter and both sides of a rename come from. It
 * is read rather than `--name-status` so that one call can carry the line
 * counts alongside it.
 */
export function parseRaw(block: string): Change[] {
  const changes: Change[] = [];
  for (const line of block.split('\n')) {
    if (!line.startsWith(':')) continue;
    const [meta, ...paths] = line.split('\t');
    const status = statusOf(meta?.trim().split(/\s+/).pop() ?? '');
    if ((status === 'renamed' || status === 'copied') && paths.length >= 2) {
      changes.push({ path: paths[1]!, status, from: paths[0]! });
    } else if (paths.length >= 1 && paths[0] !== undefined) {
      changes.push({ path: paths[0], status });
    }
  }
  return changes;
}

interface Counts {
  added?: number;
  removed?: number;
  /** git counts no lines in a binary file, and an attachment is one. */
  binary: boolean;
}

export function parseNumstat(block: string): Map<string, Counts> {
  const counts = new Map<string, Counts>();
  for (const line of block.split('\n')) {
    if (line.startsWith(':') || line.trim() === '') continue;
    const [added, removed, ...rest] = line.split('\t');
    if (added === undefined || removed === undefined || rest.length === 0) continue;
    counts.set(
      numstatPath(rest.join('\t')),
      added === '-' ? { binary: true } : { added: Number(added), removed: Number(removed), binary: false },
    );
  }
  return counts;
}

/**
 * The path a numstat line refers to, after a rename.
 *
 * git prints `old => new`, and folds a shared prefix or suffix into braces:
 * `notes/{old.md => new.md}`. Only the new name is wanted — the old one is
 * already on the raw line beside it.
 */
function numstatPath(field: string): string {
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(field);
  const joined = braced === null ? field : `${braced[1]!}${braced[3]!}${braced[4]!}`;
  const arrow = joined.split(' => ');
  return (arrow.length === 2 ? arrow[1]! : joined).replace(/\/{2,}/g, '/').replace(/^\//, '');
}

/**
 * When each file was last touched in a range.
 *
 * git walks newest first, so the first block a path appears in is its most
 * recent change. Rename detection is off here so that a renamed note answers
 * to both of its names.
 */
export function parseTouchTimes(output: string): Map<string, string> {
  const times = new Map<string, string>();
  for (const block of output.split('\0')) {
    const rows = lines(block);
    const at = rows.shift();
    if (at === undefined) continue;
    for (const path of rows) if (!times.has(path)) times.set(path, at);
  }
  return times;
}
