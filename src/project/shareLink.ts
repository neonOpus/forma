/**
 * Forma v0.5 — Zero-Backend Shareable CAD Links (`#code=...` / `#forma=...`)
 *
 * Encodes `.forma` source code directly into the browser URL hash using native
 * Web Streams `deflate-raw` compression + base64url (with clean UTF-8 base64url
 * fallback), allowing instant 1-click sharing of parametric 3D CAD models with
 * zero servers or accounts.
 */

const PREFIX_DEFLATE = 'z1.';
const PREFIX_RAW = 'u1.';
const HASH_PARAM = 'code=';

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  const b64 = btoa(binary);
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const padded =
    b64url.replace(/-/g, '+').replace(/_/g, '/') +
    '='.repeat((4 - (b64url.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function compressDeflateRaw(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream !== 'function' || typeof Response !== 'function') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    const stream = new Blob([copy.buffer]).stream().pipeThrough(cs);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

async function decompressDeflateRaw(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== 'function' || typeof Response !== 'function') return null;
  try {
    const ds = new DecompressionStream('deflate-raw');
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    const stream = new Blob([copy.buffer]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

/**
 * Encodes `.forma` source code into a compact URL-safe token (`z1.<deflate-b64url>` or `u1.<utf8-b64url>`).
 */
export async function encodeFormaCodeToToken(source: string): Promise<string> {
  const utf8 = new TextEncoder().encode(source);
  const compressed = await compressDeflateRaw(utf8);
  if (compressed && compressed.byteLength < utf8.byteLength) {
    return `${PREFIX_DEFLATE}${bytesToBase64Url(compressed)}`;
  }
  return `${PREFIX_RAW}${bytesToBase64Url(utf8)}`;
}

/**
 * Decodes a URL-safe Forma token back to exact `.forma` source code.
 * Returns `null` if the token is malformed or corrupted.
 */
export async function decodeFormaTokenToCode(token: string): Promise<string | null> {
  const trimmed = token.trim();
  if (!trimmed) return null;

  try {
    if (trimmed.startsWith(PREFIX_DEFLATE)) {
      const bytes = base64UrlToBytes(trimmed.slice(PREFIX_DEFLATE.length));
      const inflated = await decompressDeflateRaw(bytes);
      if (!inflated) return null;
      return new TextDecoder().decode(inflated);
    }
    if (trimmed.startsWith(PREFIX_RAW)) {
      const bytes = base64UrlToBytes(trimmed.slice(PREFIX_RAW.length));
      return new TextDecoder().decode(bytes);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Builds a complete shareable URL (`https://.../forma/#code=z1....`) from current page origin + path.
 */
export async function buildShareUrl(source: string, baseUrl?: string): Promise<string> {
  const token = await encodeFormaCodeToToken(source);
  const rawBase =
    baseUrl ??
    (typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}${window.location.search}`
      : 'https://forma-cad.dev/');
  const stripped = rawBase.split('#')[0];
  return `${stripped}#${HASH_PARAM}${token}`;
}

/**
 * Extracts and decodes `.forma` source code from a URL hash string (e.g. `window.location.hash`).
 * Returns `null` when no `#code=...` hash is present or if decoding fails.
 */
export async function parseShareHash(hash: string): Promise<string | null> {
  if (!hash) return null;
  const cleaned = hash.startsWith('#') ? hash.slice(1) : hash;
  const idx = cleaned.indexOf(HASH_PARAM);
  if (idx === -1) return null;
  const after = cleaned.slice(idx + HASH_PARAM.length);
  const ampIdx = after.indexOf('&');
  const token = ampIdx === -1 ? after : after.slice(0, ampIdx);
  if (!token) return null;
  return decodeFormaTokenToCode(decodeURIComponent(token));
}
