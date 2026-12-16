import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { type ExtraTool, result } from '../../shared/tools.js';
import { canonicalExtension, extensionMatchesFormat, extensionOf, isImagePath, parseDimensions, sniffFormat } from './media.js';
import { insideVault, resolveTarget, walkVault } from './paths.js';
import { scanReferences } from './image-references.js';
import { download, importLocal, MAX_WRITE_BYTES } from './image-source.js';
import { type ImageToolOptions } from './image.js';

const writeSchema = z
  .object({
    path: z.string().min(1).describe('Destination inside the vault, e.g. `attachments/diagram.png`.'),
    data: z.string().optional().describe('The image itself, base64-encoded.'),
    sourcePath: z.string().optional().describe('Absolute path of a local file to copy in, if importing is enabled.'),
    url: z.string().url().optional().describe('http(s) URL to download the image from.'),
    overwrite: z.boolean().optional().describe('Replace the file if it already exists. Defaults to false.'),
    embedIn: z.string().optional().describe('Note to append an Obsidian embed to once the file is written.'),
    alt: z.string().optional().describe('Alt text for the embed.'),
  })
  .refine(
    (value) => [value.data, value.sourcePath, value.url].filter((source) => source !== undefined).length === 1,
    { message: 'Give exactly one of data, sourcePath or url.' },
  );

export function writeImageTool(options: ImageToolOptions): ExtraTool<z.infer<typeof writeSchema>> {
  const importRoots = options.importRoots ?? [];

  return {
    name: 'write_image',
    title: 'Write image',
    description:
      'Save an image into the vault — from base64 data, a URL, or a local file when importing is enabled — and optionally append an Obsidian embed to a note. The bytes are checked against the destination extension, so a file that is not an image is refused. Replacements require Telegram approval on the gateway.',
    schema: writeSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: async ({ path, data, sourcePath, url, overwrite = false, embedIn, alt }) => {
      if (!isImagePath(path)) throw new Error(`Not an image extension: ${path}`);
      const destination = insideVault(options.vaultPath, path);

      const existing = await stat(destination).catch(() => undefined);
      if (existing !== undefined && !overwrite) {
        throw new Error(`${path} already exists. Pass overwrite: true to replace it.`);
      }

      // Opened before a single byte is written. Discovering the note is
      // missing afterwards left the image in the vault while telling the
      // caller only that the embed failed — and the corrected retry then hit
      // the overwrite guard for a file it did not know it had created.
      const note = embedIn === undefined ? undefined : await openNote(options.vaultPath, embedIn);

      const bytes =
        data !== undefined
          ? Buffer.from(data, 'base64')
          : sourcePath !== undefined
            ? await importLocal(sourcePath, importRoots)
            : await download(url!);

      if (bytes.byteLength === 0) throw new Error('The image is empty.');
      if (bytes.byteLength > MAX_WRITE_BYTES) throw new Error(`Image is larger than ${MAX_WRITE_BYTES} bytes.`);

      const format = sniffFormat(bytes);
      if (format === undefined) throw new Error('Those bytes are not a recognised image format.');
      const extension = extensionOf(path);
      if (!extensionMatchesFormat(extension, format)) {
        throw new Error(
          `The data is ${format.toUpperCase()} but the path ends in .${extension}. Use .${canonicalExtension(format)}.`,
        );
      }

      const commit = async () => {
        await mkdir(dirname(destination), { recursive: true });
        await place(destination, bytes, existing !== undefined);

        const dimensions = parseDimensions(bytes);
        const embedded = note === undefined ? undefined : await appendEmbed(options.vaultPath, note, path, alt);

        return result(
          `Wrote ${path} (${bytes.byteLength} bytes${dimensions === undefined ? '' : `, ${dimensions.width}×${dimensions.height}`})${embedded === undefined ? '' : ` and embedded it in ${embedIn}`}.`,
          {
            path,
            bytes: bytes.byteLength,
            format,
            ...(dimensions === undefined ? {} : { width: dimensions.width, height: dimensions.height }),
            replaced: existing !== undefined,
            ...(embedded === undefined ? {} : { embed: embedded }),
          },
        );
      };
      if (options.replay && !existing) throw new Error('Replacement target no longer exists');
      if (existing && overwrite && options.gate) {
        // Freeze the validated bytes. Never re-fetch a URL or local source after approval.
        const hash = createHash('sha256').update(bytes).digest('hex');
        const embed = embedIn ? `\n삽입 문서 ${JSON.stringify(embedIn)} · ${JSON.stringify(alt ?? '')}` : '';
        return options.gate('write_image', { path, data: bytes.toString('base64'), overwrite, embedIn, alt },
          `이미지 교체 · ${bytes.length} bytes · SHA256 ${hash}${embed}`, commit);
      }
      return commit();
    },
  };
}

/**
 * Put a file in place in one step.
 *
 * Written straight to its destination, a crash mid-write leaves a truncated
 * image under a name that says it is a whole one — and this vault has no
 * backup behind it. The staging file is a dotfile so a vault walk that lands
 * in between does not list it.
 */
async function place(destination: string, bytes: Buffer, replace: boolean): Promise<void> {
  const staging = join(dirname(destination), `.portcall-${randomUUID()}.tmp`);
  try {
    await writeFile(staging, bytes, { flag: 'wx' });
    if (replace) await rename(staging, destination);
    else {
      // A concurrent create must never turn a new upload into an unapproved overwrite.
      await link(staging, destination);
      await unlink(staging);
    }
  } catch (error) {
    await rm(staging, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Find the note an embed will be appended to, before anything is written.
 *
 * Only the path is carried forward. Keeping the body read here and writing
 * that copy back afterwards would discard anything typed into the note in
 * between — and a URL import spends the whole download inside that window.
 * The read still happens, because proving the note is readable is the point.
 */
async function openNote(vaultPath: string, notePath: string): Promise<string> {
  const full = insideVault(vaultPath, notePath.toLowerCase().endsWith('.md') ? notePath : `${notePath}.md`);
  await readFile(full, 'utf8').catch(() => {
    throw new Error(`No note to embed into: ${notePath}`);
  });
  return full;
}

/** Append an embed to a note, using the short form when the name is unambiguous. */
async function appendEmbed(vaultPath: string, note: string, imagePath: string, alt: string | undefined): Promise<string> {
  const files = await walkVault(vaultPath);
  const name = imagePath.slice(imagePath.lastIndexOf('/') + 1);
  const target = resolveTarget(name, files).length === 1 ? name : imagePath;
  const embed = alt === undefined ? `![[${target}]]` : `![[${target}|${alt}]]`;

  // Read at the moment of writing, not when the call started.
  const markdown = await readFile(note, 'utf8');
  await writeFile(note, `${markdown.replace(/\s*$/, '')}\n\n${embed}\n`, 'utf8');
  return embed;
}

const deleteSchema = z.object({
  path: z.string().min(1).describe('Vault-relative path of the image to delete, exactly as find_images prints it.'),
  confirmPath: z.string().min(1).describe('Must match `path` character for character.'),
  force: z.boolean().optional().describe('Delete even though a note or canvas still uses it. Defaults to false.'),
});

export function deleteImageTool(options: ImageToolOptions): ExtraTool<z.infer<typeof deleteSchema>> {
  return {
    name: 'delete_image',
    title: 'Delete image',
    description:
      'Delete an image attachment from the vault, for clearing out the orphans find_images turns up. Needs the exact path repeated in `confirmPath`, and refuses an image that a note, its frontmatter or a canvas still uses unless `force` is set. This is not the Obsidian trash: the file is gone. The gateway requests Telegram approval first.',
    schema: deleteSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async ({ path, confirmPath, force = false }) => {
      if (path !== confirmPath) {
        throw new Error('confirmPath does not match path. Both must be identical for a delete to go ahead.');
      }
      if (!isImagePath(path)) throw new Error(`Not an image extension: ${path}`);

      const files = await walkVault(options.vaultPath);
      if (!files.includes(path)) {
        // A near miss is named rather than acted on: deleting whatever a
        // partial name happened to match is not a mistake worth allowing.
        const near = resolveTarget(path, files).filter(isImagePath);
        throw new Error(
          near.length === 0
            ? `No such image: ${path}`
            : `${path} is not a vault path. Did you mean ${near.join(' or ')}?`,
        );
      }

      const { referencedBy } = await scanReferences(options.vaultPath, files);
      const users = referencedBy.get(path) ?? [];
      if (users.length > 0 && !force) {
        throw new Error(`${path} is still used by ${users.join(', ')}. Pass force: true to delete it anyway.`);
      }

      const full = insideVault(options.vaultPath, path);
      const { size } = await stat(full);
      const commit = async () => {
        await unlink(full);
        return result(
          `Deleted ${path} (${size} bytes)${users.length === 0 ? '' : `, which was used by ${users.join(', ')}`}.`,
          { path, bytes: size, wasUsedBy: users },
        );
      };
      if (!options.gate) return commit();
      const refs = createHash('sha256').update(JSON.stringify(users.sort())).digest('hex').slice(0, 16);
      return options.gate('delete_image', { path, confirmPath, force },
        `이미지 영구 삭제 · 참조 ${users.length}건 · ${refs}${force ? ' · 강제 삭제' : ''}`, commit);
    },
  };
}
