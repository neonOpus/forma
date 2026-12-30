import type { TessellatedPart } from '../kernel/types';

export interface ZipEntry {
  /** Forward-slash separated archive path (no leading slash), e.g. "3D/3dmodel.model" */
  name: string;
  data: Uint8Array;
}

export interface Export3MFOptions {
  /** Use RFC 1951 DEFLATE compression (Method 8). Defaults to false on sync `exportPartsTo3MF` for backward compatibility, true on `exportPartsTo3MFAsync`. */
  compress?: boolean;
}

export interface Export3MFResult {
  filename: string;
  data: Uint8Array;
}

const TEXT_ENCODER = new TextEncoder();

/** Deterministic DOS date/time (2025-01-01 00:00:00) for reproducible ZIP archives */
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = ((2025 - 1980) << 9) | (1 << 5) | 1; // 0x5A21

/** Standard IEEE 802.3 CRC-32 lookup table (reflected polynomial 0xEDB88320) */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Compute unsigned IEEE 802.3 CRC-32 checksum for a byte buffer.
 */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface PreparedZipEntry {
  nameBytes: Uint8Array;
  payload: Uint8Array;
  uncompressedSize: number;
  compressionMethod: 0 | 8;
  crc: number;
  localHeaderOffset: number;
}

function assembleZipArchive(prepared: PreparedZipEntry[]): Uint8Array {
  let localSectionSize = 0;
  let centralDirSize = 0;

  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    item.localHeaderOffset = localSectionSize;
    localSectionSize += 30 + item.nameBytes.byteLength + item.payload.byteLength;
    centralDirSize += 46 + item.nameBytes.byteLength;
  }

  const eocdSize = 22;
  const totalSize = localSectionSize + centralDirSize + eocdSize;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  let offset = 0;

  // 1. Write Local File Headers + File Data
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const compSize = item.payload.byteLength;
    const uncompSize = item.uncompressedSize;
    const nameLen = item.nameBytes.byteLength;

    view.setUint32(offset + 0, 0x04034b50, true); // Local file header signature PK\x03\x04
    view.setUint16(offset + 4, 20, true); // Version needed to extract (2.0)
    view.setUint16(offset + 6, 0x0800, true); // General purpose bit flag (UTF-8 filename)
    view.setUint16(offset + 8, item.compressionMethod, true); // 0 = Stored, 8 = Deflate
    view.setUint16(offset + 10, FIXED_DOS_TIME, true);
    view.setUint16(offset + 12, FIXED_DOS_DATE, true);
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, compSize, true);
    view.setUint32(offset + 22, uncompSize, true);
    view.setUint16(offset + 26, nameLen, true);
    view.setUint16(offset + 28, 0, true); // Extra field length

    offset += 30;
    out.set(item.nameBytes, offset);
    offset += nameLen;
    out.set(item.payload, offset);
    offset += compSize;
  }

  const centralDirOffset = offset;

  // 2. Write Central Directory File Headers
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const compSize = item.payload.byteLength;
    const uncompSize = item.uncompressedSize;
    const nameLen = item.nameBytes.byteLength;

    view.setUint32(offset + 0, 0x02014b50, true); // Central file header signature PK\x01\x02
    view.setUint16(offset + 4, 20, true); // Version made by (2.0, MS-DOS)
    view.setUint16(offset + 6, 20, true); // Version needed to extract (2.0)
    view.setUint16(offset + 8, 0x0800, true); // General purpose bit flag (UTF-8 filename)
    view.setUint16(offset + 10, item.compressionMethod, true);
    view.setUint16(offset + 12, FIXED_DOS_TIME, true);
    view.setUint16(offset + 14, FIXED_DOS_DATE, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, compSize, true);
    view.setUint32(offset + 24, uncompSize, true);
    view.setUint16(offset + 28, nameLen, true);
    view.setUint16(offset + 30, 0, true); // Extra field length
    view.setUint16(offset + 32, 0, true); // File comment length
    view.setUint16(offset + 34, 0, true); // Disk number start
    view.setUint16(offset + 36, 0, true); // Internal file attributes
    view.setUint32(offset + 38, 0, true); // External file attributes
    view.setUint32(offset + 42, item.localHeaderOffset, true);

    offset += 46;
    out.set(item.nameBytes, offset);
    offset += nameLen;
  }

  // 3. Write End of Central Directory Record (EOCD)
  view.setUint32(offset + 0, 0x06054b50, true); // EOCD signature PK\x05\x06
  view.setUint16(offset + 4, 0, true); // Number of this disk
  view.setUint16(offset + 6, 0, true); // Disk where central directory starts
  view.setUint16(offset + 8, prepared.length, true); // Entries on this disk
  view.setUint16(offset + 10, prepared.length, true); // Total entries
  view.setUint32(offset + 12, centralDirSize, true);
  view.setUint32(offset + 16, centralDirOffset, true);
  view.setUint16(offset + 20, 0, true); // Comment length

  return out;
}

/**
 * Build a standards-compliant, deterministic Stored (Method 0) ZIP archive
 * directly in memory with zero external dependencies.
 */
export function createStoredZip(entries: ZipEntry[]): Uint8Array {
  const prepared: PreparedZipEntry[] = entries.map((entry) => {
    const cleanName = entry.name.replace(/^\/+/, '');
    return {
      nameBytes: TEXT_ENCODER.encode(cleanName),
      payload: entry.data,
      uncompressedSize: entry.data.byteLength,
      compressionMethod: 0,
      crc: crc32(entry.data),
      localHeaderOffset: 0,
    };
  });
  return assembleZipArchive(prepared);
}

// ============================================================================
// Pure-TypeScript RFC 1951 Raw DEFLATE (LZ77 + Fixed Huffman, Zero Dependencies)
// ============================================================================

const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
]);

const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
]);

function reverseBits(code: number, bits: number): number {
  let out = 0;
  for (let i = 0; i < bits; i++) {
    out = (out << 1) | ((code >>> i) & 1);
  }
  return out;
}

// Precomputed reversed RFC 1951 fixed Huffman codes for literals/lengths 0..287
const FIXED_LIT_CODE = new Uint16Array(288);
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i <= 143; i++) {
  FIXED_LIT_CODE[i] = reverseBits(0x30 + i, 8);
  FIXED_LIT_LEN[i] = 8;
}
for (let i = 144; i <= 255; i++) {
  FIXED_LIT_CODE[i] = reverseBits(0x190 + (i - 144), 9);
  FIXED_LIT_LEN[i] = 9;
}
for (let i = 256; i <= 279; i++) {
  FIXED_LIT_CODE[i] = reverseBits(i - 256, 7);
  FIXED_LIT_LEN[i] = 7;
}
for (let i = 280; i <= 287; i++) {
  FIXED_LIT_CODE[i] = reverseBits(0xc0 + (i - 280), 8);
  FIXED_LIT_LEN[i] = 8;
}

// Precomputed 5-bit reversed fixed distance codes 0..29
const FIXED_DIST_CODE = new Uint8Array(30);
for (let i = 0; i < 30; i++) {
  FIXED_DIST_CODE[i] = reverseBits(i, 5);
}

// Direct lookup tables for length (3..258) -> symbol index (0..28)
const LEN_TO_IDX = new Uint8Array(259);
for (let idx = 0; idx < 29; idx++) {
  const start = LEN_BASE[idx];
  const end = idx < 28 ? LEN_BASE[idx + 1] - 1 : 258;
  for (let l = start; l <= end; l++) {
    LEN_TO_IDX[l] = idx;
  }
}

function findDistIndex(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Synchronous pure-TypeScript RFC 1951 raw DEFLATE compressor (LZ77 + Fixed Huffman).
 * Zero external dependencies; typically achieves 5x-9x compression on 3MF mesh XML.
 */
export function deflateRawSync(input: Uint8Array): Uint8Array {
  const n = input.byteLength;
  let outBuf = new Uint8Array(Math.max(64, n + 32));
  let outLen = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const ensureCap = (extra: number) => {
    if (outLen + extra <= outBuf.byteLength) return;
    const next = new Uint8Array(Math.max(outBuf.byteLength * 2, outLen + extra + 64));
    next.set(outBuf.subarray(0, outLen));
    outBuf = next;
  };

  const writeBits = (val: number, bits: number) => {
    bitBuf |= val << bitCount;
    bitCount += bits;
    if (bitCount >= 16) {
      ensureCap(4);
      while (bitCount >= 8) {
        outBuf[outLen++] = bitBuf & 0xff;
        bitBuf >>>= 8;
        bitCount -= 8;
      }
    }
  };

  // BFINAL = 1 (bit 0), BTYPE = 01 fixed Huffman (bits 1..2) -> 0b011 = 3
  writeBits(3, 3);

  if (n > 0) {
    const WIN_SIZE = 32768;
    const WIN_MASK = WIN_SIZE - 1;
    const HASH_BITS = 15;
    const HASH_SIZE = 1 << HASH_BITS;
    const HASH_MASK = HASH_SIZE - 1;
    const MAX_CHAIN = 16;

    const head = new Int32Array(HASH_SIZE).fill(-1);
    const prev = new Int32Array(WIN_SIZE).fill(-1);

    const hash3 = (p: number): number =>
      (((input[p] << 10) ^ (input[p + 1] << 5) ^ input[p + 2]) & HASH_MASK);

    const insertHash = (p: number): number => {
      const h = hash3(p);
      const match = head[h];
      prev[p & WIN_MASK] = match;
      head[h] = p;
      return match;
    };

    let pos = 0;
    while (pos < n) {
      let bestLen = 0;
      let bestDist = 0;

      if (pos + 2 < n) {
        let cur = insertHash(pos);
        const maxLen = Math.min(258, n - pos);
        let chain = 0;

        while (cur >= 0 && chain < MAX_CHAIN) {
          const dist = pos - cur;
          if (dist <= 0 || dist > WIN_SIZE) break;

          // Quick reject on first & current-best end byte
          if (
            input[cur + bestLen] === input[pos + bestLen] &&
            input[cur] === input[pos] &&
            input[cur + 1] === input[pos + 1] &&
            input[cur + 2] === input[pos + 2]
          ) {
            let len = 3;
            while (len < maxLen && input[cur + len] === input[pos + len]) {
              len++;
            }
            if (len > bestLen) {
              bestLen = len;
              bestDist = dist;
              if (bestLen >= 64 || bestLen === maxLen) break;
            }
          }

          const nextCur = prev[cur & WIN_MASK];
          if (nextCur >= cur) break;
          cur = nextCur;
          chain++;
        }
      }

      if (bestLen >= 3) {
        const lIdx = LEN_TO_IDX[bestLen];
        const lSym = 257 + lIdx;
        writeBits(FIXED_LIT_CODE[lSym], FIXED_LIT_LEN[lSym]);
        const lExtra = LEN_EXTRA[lIdx];
        if (lExtra > 0) {
          writeBits(bestLen - LEN_BASE[lIdx], lExtra);
        }

        const dIdx = findDistIndex(bestDist);
        writeBits(FIXED_DIST_CODE[dIdx], 5);
        const dExtra = DIST_EXTRA[dIdx];
        if (dExtra > 0) {
          writeBits(bestDist - DIST_BASE[dIdx], dExtra);
        }

        const endMatch = Math.min(pos + bestLen, n - 2);
        for (let k = pos + 1; k < endMatch; k++) {
          insertHash(k);
        }
        pos += bestLen;
      } else {
        const lit = input[pos++];
        writeBits(FIXED_LIT_CODE[lit], FIXED_LIT_LEN[lit]);
      }
    }
  }

  // End-of-block symbol (256)
  writeBits(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);

  // Flush remaining bits
  ensureCap(4);
  while (bitCount > 0) {
    outBuf[outLen++] = bitBuf & 0xff;
    bitBuf >>>= 8;
    bitCount -= 8;
  }

  return outBuf.subarray(0, outLen);
}

/**
 * Build a synchronous DEFLATE-compressed (Method 8) ZIP archive, automatically
 * falling back to Stored (Method 0) for any tiny entry where compression does not shrink size.
 */
export function createCompressedZip(entries: ZipEntry[]): Uint8Array {
  const prepared: PreparedZipEntry[] = entries.map((entry) => {
    const cleanName = entry.name.replace(/^\/+/, '');
    const crc = crc32(entry.data);
    const deflated = entry.data.byteLength > 32 ? deflateRawSync(entry.data) : entry.data;
    const useDeflate = deflated.byteLength < entry.data.byteLength;
    return {
      nameBytes: TEXT_ENCODER.encode(cleanName),
      payload: useDeflate ? deflated : entry.data,
      uncompressedSize: entry.data.byteLength,
      compressionMethod: useDeflate ? 8 : 0,
      crc,
      localHeaderOffset: 0,
    };
  });
  return assembleZipArchive(prepared);
}

async function deflateRawAsync(input: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream !== 'undefined') {
    try {
      const cs = new CompressionStream('deflate-raw');
      const writer = cs.writable.getWriter();
      const copy = new Uint8Array(input.byteLength);
      copy.set(input);
      void writer.write(copy);
      void writer.close();
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = cs.readable.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const chunk of chunks) {
        out.set(chunk, off);
        off += chunk.byteLength;
      }
      return out;
    } catch {
      // Fall back cleanly to pure-TS deflateRawSync
    }
  }
  return deflateRawSync(input);
}

/**
 * Build an async DEFLATE-compressed (Method 8) ZIP archive using native
 * `CompressionStream('deflate-raw')` with pure-TS fallback.
 */
export async function createDeflatedZipAsync(entries: ZipEntry[]): Promise<Uint8Array> {
  const prepared: PreparedZipEntry[] = await Promise.all(
    entries.map(async (entry) => {
      const cleanName = entry.name.replace(/^\/+/, '');
      const crc = crc32(entry.data);
      const deflated =
        entry.data.byteLength > 32 ? await deflateRawAsync(entry.data) : entry.data;
      const useDeflate = deflated.byteLength < entry.data.byteLength;
      return {
        nameBytes: TEXT_ENCODER.encode(cleanName),
        payload: useDeflate ? deflated : entry.data,
        uncompressedSize: entry.data.byteLength,
        compressionMethod: (useDeflate ? 8 : 0) as 0 | 8,
        crc,
        localHeaderOffset: 0,
      };
    }),
  );
  return assembleZipArchive(prepared);
}

/**
 * Strip illegal XML 1.0 control characters and escape XML attribute/text entities.
 */
function escapeXml(value: string): string {
  // Remove invalid XML 1.0 control characters (keep tab 0x09, LF 0x0A, CR 0x0D)
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatCoord(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const fixed = n.toFixed(6);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
}

const NAMED_COLORS: Record<string, string> = {
  black: '000000',
  white: 'FFFFFF',
  red: 'EF4444',
  green: '22C55E',
  blue: '3B82F6',
  yellow: 'EAB308',
  orange: 'F97316',
  purple: 'A855F7',
  cyan: '06B6D4',
  magenta: 'EC4899',
  gray: '94A3B8',
  grey: '94A3B8',
  silver: 'CBD5E1',
  gold: 'F59E0B',
};

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHexByte(n: number): string {
  return clampByte(n).toString(16).padStart(2, '0').toUpperCase();
}

/**
 * Normalize a CSS/hex color and optional opacity into 3MF `#RRGGBBAA` sRGB format.
 */
function format3mfColor(color: string | undefined, opacity: number | undefined): string {
  const defaultRgb = '94A3B8';
  const alphaFromOpacity =
    typeof opacity === 'number' && Number.isFinite(opacity)
      ? toHexByte(Math.max(0, Math.min(1, opacity)) * 255)
      : 'FF';

  if (!color || typeof color !== 'string') {
    return `#${defaultRgb}${alphaFromOpacity}`;
  }

  const trimmed = color.trim();
  const hexMatch = /^#([0-9a-fA-F]+)$/.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1].toUpperCase();
    if (hex.length === 3) {
      const rgb = `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
      return `#${rgb}${alphaFromOpacity}`;
    }
    if (hex.length === 4) {
      const rgb = `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
      const a = `${hex[3]}${hex[3]}`;
      return `#${rgb}${a}`;
    }
    if (hex.length === 6) {
      return `#${hex}${alphaFromOpacity}`;
    }
    if (hex.length === 8) {
      return `#${hex}`;
    }
  }

  const rgbMatch =
    /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(
      trimmed
    );
  if (rgbMatch) {
    const r = toHexByte(Number(rgbMatch[1]));
    const g = toHexByte(Number(rgbMatch[2]));
    const b = toHexByte(Number(rgbMatch[3]));
    const a =
      rgbMatch[4] !== undefined
        ? toHexByte(Math.max(0, Math.min(1, Number(rgbMatch[4]))) * 255)
        : alphaFromOpacity;
    return `#${r}${g}${b}${a}`;
  }

  const named = NAMED_COLORS[trimmed.toLowerCase()];
  if (named) {
    return `#${named}${alphaFromOpacity}`;
  }

  return `#${defaultRgb}${alphaFromOpacity}`;
}

interface SanitizedMesh {
  objectId: number;
  materialIndex: number;
  name: string;
  displayColor: string;
  vertices: number[]; // flat finite [x, y, z, ...]
  triangles: number[]; // flat valid [v1, v2, v3, ...]
}

/**
 * Filter NaN/Infinity vertices and out-of-bounds/degenerate triangles so every
 * exported 3MF mesh object is valid.
 */
function sanitizePartMesh(
  part: TessellatedPart,
  fallbackIndex: number,
  objectId: number,
  materialIndex: number
): SanitizedMesh | null {
  if (!part || !part.positions || !part.indices) return null;

  const rawVertexCount = Math.floor(part.positions.length / 3);
  const rawTriCount = Math.floor(part.indices.length / 3);
  if (rawVertexCount < 3 || rawTriCount < 1) return null;

  const indexRemap = new Int32Array(rawVertexCount);
  indexRemap.fill(-1);

  const vertices: number[] = [];
  let validVertexCount = 0;

  for (let i = 0; i < rawVertexCount; i++) {
    const x = part.positions[i * 3];
    const y = part.positions[i * 3 + 1];
    const z = part.positions[i * 3 + 2];
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      indexRemap[i] = validVertexCount++;
      vertices.push(x, y, z);
    }
  }

  if (validVertexCount < 3) return null;

  const triangles: number[] = [];
  for (let t = 0; t < rawTriCount; t++) {
    const i0 = part.indices[t * 3];
    const i1 = part.indices[t * 3 + 1];
    const i2 = part.indices[t * 3 + 2];

    if (
      i0 < 0 ||
      i0 >= rawVertexCount ||
      i1 < 0 ||
      i1 >= rawVertexCount ||
      i2 < 0 ||
      i2 >= rawVertexCount
    ) {
      continue;
    }

    const v1 = indexRemap[i0];
    const v2 = indexRemap[i1];
    const v3 = indexRemap[i2];

    // 3MF spec requires all 3 vertex indices of a triangle to be valid and distinct
    if (v1 < 0 || v2 < 0 || v3 < 0) continue;
    if (v1 === v2 || v2 === v3 || v1 === v3) continue;

    triangles.push(v1, v2, v3);
  }

  if (triangles.length === 0) return null;

  const rawName = (part.name ?? '').trim() || (part.id ?? '').trim() || `Part ${fallbackIndex + 1}`;
  const displayColor = format3mfColor(part.color, part.opacity);

  return {
    objectId,
    materialIndex,
    name: rawName,
    displayColor,
    vertices,
    triangles,
  };
}

function buildContentTypesXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>',
    '</Types>',
    '',
  ].join('\n');
}

function buildRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>',
    '</Relationships>',
    '',
  ].join('\n');
}

function buildModelXml(meshes: SanitizedMesh[]): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">',
    '  <metadata name="Application">Forma CAD</metadata>',
    '  <resources>',
  ];

  if (meshes.length > 0) {
    // 3MF Core Specification 1.2.3 §5.1.1: <basematerials> and <base> belong to the Core namespace
    lines.push('    <basematerials id="1">');
    for (const mesh of meshes) {
      lines.push(
        `      <base name="${escapeXml(mesh.name)}" displaycolor="${mesh.displayColor}"/>`
      );
    }
    lines.push('    </basematerials>');

    for (const mesh of meshes) {
      lines.push(
        `    <object id="${mesh.objectId}" name="${escapeXml(mesh.name)}" type="model" pid="1" pindex="${mesh.materialIndex}">`
      );
      lines.push('      <mesh>');
      lines.push('        <vertices>');
      for (let i = 0; i < mesh.vertices.length; i += 3) {
        const x = formatCoord(mesh.vertices[i]);
        const y = formatCoord(mesh.vertices[i + 1]);
        const z = formatCoord(mesh.vertices[i + 2]);
        lines.push(`          <vertex x="${x}" y="${y}" z="${z}"/>`);
      }
      lines.push('        </vertices>');
      lines.push('        <triangles>');
      for (let i = 0; i < mesh.triangles.length; i += 3) {
        lines.push(
          `          <triangle v1="${mesh.triangles[i]}" v2="${mesh.triangles[i + 1]}" v3="${mesh.triangles[i + 2]}"/>`
        );
      }
      lines.push('        </triangles>');
      lines.push('      </mesh>');
      lines.push('    </object>');
    }
  }

  lines.push('  </resources>');
  lines.push('  <build>');
  for (const mesh of meshes) {
    lines.push(`    <item objectid="${mesh.objectId}"/>`);
  }
  lines.push('  </build>');
  lines.push('</model>');
  lines.push('');

  return lines.join('\n');
}

function normalize3mfFilename(baseFilename?: string): string {
  const raw = (baseFilename ?? '').trim() || 'forma-model';
  const safe = raw.replace(/[/\\:*?"<>|]/g, '_');
  return /\.3mf$/i.test(safe) ? safe : `${safe}.3mf`;
}

function build3mfZipEntries(parts: TessellatedPart[]): ZipEntry[] {
  const sanitizedMeshes: SanitizedMesh[] = [];
  let nextObjectId = 2; // Resource id="1" is reserved for <basematerials id="1">

  for (let i = 0; i < parts.length; i++) {
    const mesh = sanitizePartMesh(parts[i], i, nextObjectId, sanitizedMeshes.length);
    if (mesh) {
      sanitizedMeshes.push(mesh);
      nextObjectId++;
    }
  }

  return [
    {
      name: '[Content_Types].xml',
      data: TEXT_ENCODER.encode(buildContentTypesXml()),
    },
    {
      name: '_rels/.rels',
      data: TEXT_ENCODER.encode(buildRelsXml()),
    },
    {
      name: '3D/3dmodel.model',
      data: TEXT_ENCODER.encode(buildModelXml(sanitizedMeshes)),
    },
  ];
}

/**
 * Export one or more tessellated CAD parts into a standards-compliant multi-part
 * 3MF (3D Manufacturing Format) OPC ZIP archive in millimeters.
 * Pass `{ compress: true }` for synchronous pure-JS RFC 1951 DEFLATE compression.
 */
export function exportPartsTo3MF(
  parts: TessellatedPart[],
  baseFilename?: string,
  options?: Export3MFOptions
): Export3MFResult {
  const entries = build3mfZipEntries(parts);
  return {
    filename: normalize3mfFilename(baseFilename),
    data: options?.compress ? createCompressedZip(entries) : createStoredZip(entries),
  };
}

/**
 * Async DEFLATE-compressed 3MF export using `CompressionStream('deflate-raw')`
 * (with automatic pure-JS DEFLATE fallback) for 8x-15x smaller 3MF files.
 */
export async function exportPartsTo3MFAsync(
  parts: TessellatedPart[],
  baseFilename?: string,
  options?: Export3MFOptions
): Promise<Export3MFResult> {
  const entries = build3mfZipEntries(parts);
  const compress = options?.compress ?? true;
  return {
    filename: normalize3mfFilename(baseFilename),
    data: compress ? await createDeflatedZipAsync(entries) : createStoredZip(entries),
  };
}

/** Convenience alias returning raw 3MF archive bytes synchronously. */
export function build3mfBytes(
  parts: TessellatedPart[],
  options?: Export3MFOptions
): Uint8Array {
  return exportPartsTo3MF(parts, undefined, options).data;
}

/** Convenience alias returning DEFLATE-compressed 3MF archive bytes asynchronously. */
export async function build3mfBytesAsync(
  parts: TessellatedPart[],
  options?: Export3MFOptions
): Promise<Uint8Array> {
  return (await exportPartsTo3MFAsync(parts, undefined, options)).data;
}
