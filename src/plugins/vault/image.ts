import { open, readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { type ExtraTool, type RegisteredTool, result } from '../../shared/tools.js';
import { MAX_EDGE, extensionOf, isImagePath, parseDimensions, prepareImage, probeDimensions, type Dimensions } from './media.js';
import { insideVault, resolveTarget, walkVault } from './paths.js';
import { scanReferences } from './image-references.js';
import { type Gate } from './approval.js';
import { writeImageTool, deleteImageTool } from './image-write.js';

/** How much of a file is read to identify it and measure it. */
const HEADER_BYTES = 65_536;

/** An SVG is returned as its source, so a huge one is truncated rather than dumped. */
const MAX_SVG_CHARS = 200_000;

export interface ImageToolOptions {
  gate?: Gate;
  /** A pending replacement must never fall back to creating a new file. */
  replay?: boolean;
  vaultPath: string;
  /**
   * Directories outside the vault that `write_image` may copy from.
   *
   * Empty by default: the mount otherwise touches nothing but the vault, and
   * a tool that reads arbitrary local paths would quietly widen that.
   */
  importRoots?: readonly string[];
  /** Expose the reading tools only. */
  readOnly?: boolean;
}

async function readHead(path: string, bytes = HEADER_BYTES): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function measure(full: string, head: Buffer): Promise<Dimensions | undefined> {
  return parseDimensions(head) ?? (await probeDimensions(full));
}

/** First read when only the dimensions are wanted, before falling back to more. */
const QUICK_HEADER_BYTES = 1024;

/**
 * Dimensions for a listing, reading as little as will answer.
 *
 * PNG, GIF and WebP put their size in the first few dozen bytes. A JPEG puts
 * it after every metadata segment, and a photo carrying an EXIF thumbnail
 * pushes that well past a kilobyte — those were being listed with no
 * dimensions at all. The longer read only happens when the short one came
 * back with nothing and there is actually more file to read.
 */
async function listingDimensions(full: string): Promise<Dimensions | undefined> {
  const brief = await readHead(full, QUICK_HEADER_BYTES);
  const answered = parseDimensions(brief);
  if (answered !== undefined || brief.byteLength < QUICK_HEADER_BYTES) return answered;
  return parseDimensions(await readHead(full));
}

/** Find the one image an embed target names, or explain why there is not one. */
async function locate(vaultPath: string, target: string): Promise<string> {
  const files = await walkVault(vaultPath);
  const matches = resolveTarget(target, files).filter(isImagePath);

  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) {
    const named = files.filter(isImagePath).length;
    throw new Error(
      named === 0
        ? `No image matches "${target}" — the vault holds no image files yet.`
        : `No image matches "${target}". Use find_images to see the ${named} images in the vault.`,
    );
  }
  throw new Error(`"${target}" matches ${matches.length} images; pass a full path: ${matches.join(', ')}`);
}

const readSchema = z.object({
  path: z.string().min(1).describe('Vault-relative path to the image, or the filename as an embed writes it.'),
  maxEdge: z
    .number()
    .int()
    .min(64)
    .max(4096)
    .optional()
    .describe(`Longest edge in pixels before downscaling. Defaults to ${MAX_EDGE}.`),
});

function readImageTool(options: ImageToolOptions): ExtraTool<z.infer<typeof readSchema>> {
  return {
    name: 'read_image',
    title: 'Read image',
    description:
      'Return an image attachment from the vault so it can actually be looked at — a screenshot, a diagram, a photo. Takes a vault-relative path or the bare filename an embed uses (`![[diagram.png]]` → `diagram.png`). Large images are downscaled and formats like HEIC are converted to PNG on the way out; the original file is never modified. SVG comes back as its source text.',
    schema: readSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async ({ path, maxEdge = MAX_EDGE }) => {
      const found = await locate(options.vaultPath, path);
      const full = insideVault(options.vaultPath, found);
      const { size } = await stat(full);

      if (extensionOf(found) === 'svg') {
        const source = await readFile(full, 'utf8');
        const clipped = source.length > MAX_SVG_CHARS;
        return {
          content: [
            {
              type: 'text',
              text: `${found} (SVG, ${size} bytes)${clipped ? ', truncated' : ''}\n\n${source.slice(0, MAX_SVG_CHARS)}`,
            },
          ],
        };
      }

      const head = await readHead(full);
      const original = await measure(full, head);
      const prepared = await prepareImage(full, original, maxEdge, size);

      const described = original === undefined ? 'unknown size' : `${original.width}×${original.height}`;
      const notes = prepared.note === undefined ? '' : ` — ${prepared.note}`;
      return {
        content: [
          { type: 'image', data: prepared.data.toString('base64'), mimeType: prepared.mimeType },
          { type: 'text', text: `${found} (${described}, ${size} bytes on disk)${notes}` },
        ],
      };
    },
  };
}

const findSchema = z.object({
  query: z.string().optional().describe('Case-insensitive substring of the path or filename.'),
  folder: z.string().optional().describe('Restrict the search to one folder, vault-relative.'),
  status: z
    .enum(['all', 'orphan', 'broken'])
    .optional()
    .describe('`orphan` lists images no note embeds; `broken` lists embeds pointing at a file that is not there.'),
  limit: z.number().int().min(1).max(500).optional().describe('Maximum rows to return. Defaults to 100.'),
});

function findImagesTool(options: ImageToolOptions): ExtraTool<z.infer<typeof findSchema>> {
  return {
    name: 'find_images',
    title: 'Find images',
    description:
      'List the image attachments in the vault with their size, dimensions and which notes embed them. Filter by filename or folder, or set `status` to find orphans (images nothing links to) and broken embeds (links with no file behind them).',
    schema: findSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async ({ query, folder, status = 'all', limit = 100 }) => {
      const files = await walkVault(options.vaultPath);
      const images = files.filter(isImagePath);
      const { referencedBy, broken, noteCount } = await scanReferences(options.vaultPath, files);

      if (status === 'broken') {
        return result(`${broken.length} broken image embeds across ${noteCount} notes.`, {
          brokenCount: broken.length,
          broken: broken.slice(0, limit),
        });
      }

      const wanted = query?.toLowerCase();
      const prefix = folder === undefined ? undefined : `${folder.replace(/\/+$/, '')}/`;
      const selected = images.filter((image) => {
        if (wanted !== undefined && !image.toLowerCase().includes(wanted)) return false;
        if (prefix !== undefined && !image.startsWith(prefix)) return false;
        if (status === 'orphan' && referencedBy.has(image)) return false;
        return true;
      });

      let selectedBytes = 0;
      const rows = [];
      for (const image of selected) {
        const full = insideVault(options.vaultPath, image);
        const { size } = await stat(full);
        selectedBytes += size;
        if (rows.length >= limit) continue;
        const dimensions = extensionOf(image) === 'svg' ? undefined : await listingDimensions(full);
        rows.push({
          path: image,
          bytes: size,
          ...(dimensions === undefined ? {} : { width: dimensions.width, height: dimensions.height }),
          referencedBy: referencedBy.get(image) ?? [],
        });
      }

      const orphans = images.filter((image) => !referencedBy.has(image)).length;
      return result(
        `${selected.length} of ${images.length} images matched${selected.length > rows.length ? `, showing ${rows.length}` : ''}, ${megabytes(selectedBytes)}. ${orphans} orphaned, ${broken.length} broken embeds.`,
        {
          matched: selected.length,
          totalImages: images.length,
          matchedBytes: selectedBytes,
          orphanCount: orphans,
          brokenCount: broken.length,
          images: rows,
        },
      );
    },
  };
}

function megabytes(bytes: number): string {
  return bytes < 1_000_000 ? `${Math.round(bytes / 1000)} kB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** The image tools, in the order they should appear in a listing. */
export function imageTools(options: ImageToolOptions): RegisteredTool[] {
  const tools: RegisteredTool[] = [readImageTool(options), findImagesTool(options)];
  if (options.readOnly !== true) tools.push(writeImageTool(options), deleteImageTool(options));
  return tools;
}
