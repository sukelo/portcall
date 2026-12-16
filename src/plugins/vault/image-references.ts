import { readFile } from 'node:fs/promises';
import { isImagePath } from './media.js';
import { canvasRefs, frontmatterRefs, insideVault, parseEmbeds, resolveTarget } from './paths.js';

interface References {
  /** Image path → the notes and canvases that use it. */
  referencedBy: Map<string, string[]>;
  /** Embeds whose target is nowhere in the vault. */
  broken: { embed: string; inNote: string }[];
  noteCount: number;
}

/**
 * Work out which images are in use, and which embeds point at nothing.
 *
 * Three places count as a use: an embed in a note body, an image named in
 * frontmatter (a cover or a banner), and a file node on a canvas. Only the
 * first can report a broken link — frontmatter is read loosely, so an
 * over-eager token there would invent a missing file.
 */
export async function scanReferences(vaultPath: string, files: readonly string[]): Promise<References> {
  const notes = files.filter((file) => file.toLowerCase().endsWith('.md'));
  const canvases = files.filter((file) => file.toLowerCase().endsWith('.canvas'));

  const referencedBy = new Map<string, string[]>();
  const broken: { embed: string; inNote: string }[] = [];

  const record = (matches: readonly string[], source: string): void => {
    for (const match of matches) {
      if (!isImagePath(match)) continue;
      const seen = referencedBy.get(match);
      if (seen === undefined) referencedBy.set(match, [source]);
      else if (!seen.includes(source)) seen.push(source);
    }
  };

  for (const note of notes) {
    const markdown = await readFile(insideVault(vaultPath, note), 'utf8');

    for (const target of parseEmbeds(markdown)) {
      const matches = resolveTarget(target, files);
      if (matches.length === 0) {
        // `![[some note]]` is a note transclusion, not a missing attachment.
        if (isImagePath(target)) broken.push({ embed: target, inNote: note });
        continue;
      }
      record(matches, note);
    }

    for (const target of frontmatterRefs(markdown)) record(resolveTarget(target, files), note);
  }

  for (const canvas of canvases) {
    const board = await readFile(insideVault(vaultPath, canvas), 'utf8');
    for (const target of canvasRefs(board)) record(resolveTarget(target, files), canvas);
  }

  return { referencedBy, broken, noteCount: notes.length };
}
