import { lookup } from 'node:dns/promises';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

/** Ceiling on one file written into the vault. */
export const MAX_WRITE_BYTES = 25_000_000;

/**
 * Addresses that must not be reachable through this tool.
 *
 * Exported so the ranges can be asserted directly: the tool itself refuses
 * every address a test could stand a server on, so there is no way to reach
 * this through `write_image`.
 *
 * The daemon is exposed to the internet through a tunnel, so a URL import is
 * a way to ask it to make a request from inside the home network. Every hop
 * is checked, not just the first, because otherwise a public host could
 * redirect to a private one. `fetch` resolves again after the check, so this
 * narrows the hole rather than closing it — good enough for a personal
 * service, and the reason the check exists at all.
 */
export function isPrivateAddress(address: string): boolean {
  const normalised = address.trim().toLowerCase();

  if (normalised.includes(':')) {
    // An IPv4-mapped address is an IPv4 destination in IPv6 notation, in
    // either spelling. A host that answers AAAA with `::ffff:127.0.0.1`
    // would otherwise skip every IPv4 rule below.
    const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(normalised);
    if (dotted !== null) return isPrivateAddress(dotted[1]!);

    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalised);
    if (hex !== null) {
      const high = Number.parseInt(hex[1]!, 16);
      const low = Number.parseInt(hex[2]!, 16);
      return isPrivateAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }

    if (normalised === '::1' || normalised === '::') return true;
    if (/^fe[89ab]/.test(normalised)) return true; // link-local, fe80::/10
    if (/^f[cd]/.test(normalised)) return true; // unique local, fc00::/7
    return false;
  }

  const parts = normalised.split('.');
  const octets = parts.map(Number);
  // Anything that is not a plain dotted quad is something this cannot reason
  // about, and guessing in the permissive direction is the wrong way to be
  // wrong here.
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;

  const [a = 0, b = 0, c = 0] = octets;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // link-local, and cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT, where Tailscale lives
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Redirects are followed by hand so each hop can be checked; four is plenty. */
const MAX_REDIRECTS = 4;

export async function download(rawUrl: string): Promise<Buffer> {
  let url = new URL(rawUrl);
  let response: Response;

  for (let hop = 0; ; hop += 1) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`Only http and https URLs can be imported: ${url.protocol}`);
    }
    for (const { address } of await lookup(url.hostname, { all: true })) {
      if (isPrivateAddress(address)) throw new Error(`Refusing to fetch a private address: ${url.hostname}`);
    }

    response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(response.status)) break;

    const location = response.headers.get('location');
    if (location === null) throw new Error(`${url.href} redirected without saying where.`);
    if (hop >= MAX_REDIRECTS) throw new Error(`${rawUrl} redirected more than ${MAX_REDIRECTS} times.`);
    url = new URL(location, url);
  }

  if (!response.ok) throw new Error(`Download failed: ${response.status} ${response.statusText}`);

  // Header values are not required to be lower case.
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.startsWith('image/')) throw new Error(`That URL is not an image: ${contentType || 'no content-type'}`);

  return await drain(response);
}

/**
 * Read a response body, stopping the moment it goes over the limit.
 *
 * Buffering first and measuring afterwards makes the limit advisory: the
 * bytes are already in memory by the time it is checked, so a server that
 * answers with gigabytes takes the daemon with it. `content-length` is
 * consulted first because it is free, and then ignored — it is absent on a
 * chunked response and can simply be wrong.
 */
export async function drain(response: Response): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_WRITE_BYTES) {
    throw new Error(`That image declares ${declared} bytes, over the ${MAX_WRITE_BYTES} byte limit.`);
  }
  if (response.body === null) throw new Error('That URL returned no body.');

  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    received += chunk.byteLength;
    if (received > MAX_WRITE_BYTES) {
      // Leaving the loop cancels the stream, so the rest is never pulled.
      throw new Error(`That image is larger than ${MAX_WRITE_BYTES} bytes.`);
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function importLocal(sourcePath: string, importRoots: readonly string[]): Promise<Buffer> {
  if (importRoots.length === 0) {
    throw new Error('Importing from a local path is off. Set PORTCALL_VAULT_IMPORT_DIRS to the folders it may read.');
  }
  if (!isAbsolute(sourcePath)) throw new Error(`sourcePath must be absolute: ${sourcePath}`);

  const full = resolve(sourcePath);
  const permitted = importRoots.some((root) => {
    const rel = relative(resolve(root), full);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  });
  if (!permitted) throw new Error(`${full} is not inside an allowed import folder.`);

  const { size } = await stat(full);
  if (size > MAX_WRITE_BYTES) throw new Error(`Image is larger than ${MAX_WRITE_BYTES} bytes.`);
  return await readFile(full);
}
