import type { TessellatedPart } from '../kernel/types';

export interface ZipEntry {
  /** Forward-slash separated archive path (no leading slash), e.g. "3D/3dmodel.model" */
  name: string;
  data: Uint8Array;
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

/**
 * Build a standards-compliant, deterministic Stored (Method 0) ZIP archive
 * directly in memory with zero external dependencies.
 */
export function createStoredZip(entries: ZipEntry[]): Uint8Array {
  interface PreparedEntry {
    nameBytes: Uint8Array;
    data: Uint8Array;
    crc: number;
    localHeaderOffset: number;
  }

  const prepared: PreparedEntry[] = [];
  let localSectionSize = 0;
  let centralDirSize = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, '');
    const nameBytes = TEXT_ENCODER.encode(cleanName);
    const crc = crc32(entry.data);

    prepared.push({
      nameBytes,
      data: entry.data,
      crc,
      localHeaderOffset: localSectionSize,
    });

    localSectionSize += 30 + nameBytes.byteLength + entry.data.byteLength;
    centralDirSize += 46 + nameBytes.byteLength;
  }

  const eocdSize = 22;
  const totalSize = localSectionSize + centralDirSize + eocdSize;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  let offset = 0;

  // 1. Write Local File Headers + Stored File Data
  for (const item of prepared) {
    const size = item.data.byteLength;
    const nameLen = item.nameBytes.byteLength;

    view.setUint32(offset + 0, 0x04034b50, true); // Local file header signature PK\x03\x04
    view.setUint16(offset + 4, 20, true); // Version needed to extract (2.0)
    view.setUint16(offset + 6, 0x0800, true); // General purpose bit flag (UTF-8 filename)
    view.setUint16(offset + 8, 0, true); // Compression method: 0 (Stored)
    view.setUint16(offset + 10, FIXED_DOS_TIME, true);
    view.setUint16(offset + 12, FIXED_DOS_DATE, true);
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, size, true); // Compressed size
    view.setUint32(offset + 22, size, true); // Uncompressed size
    view.setUint16(offset + 26, nameLen, true);
    view.setUint16(offset + 28, 0, true); // Extra field length

    offset += 30;
    out.set(item.nameBytes, offset);
    offset += nameLen;
    out.set(item.data, offset);
    offset += size;
  }

  const centralDirOffset = offset;

  // 2. Write Central Directory File Headers
  for (const item of prepared) {
    const size = item.data.byteLength;
    const nameLen = item.nameBytes.byteLength;

    view.setUint32(offset + 0, 0x02014b50, true); // Central file header signature PK\x01\x02
    view.setUint16(offset + 4, 20, true); // Version made by (2.0, MS-DOS)
    view.setUint16(offset + 6, 20, true); // Version needed to extract (2.0)
    view.setUint16(offset + 8, 0x0800, true); // General purpose bit flag (UTF-8 filename)
    view.setUint16(offset + 10, 0, true); // Compression method: 0 (Stored)
    view.setUint16(offset + 12, FIXED_DOS_TIME, true);
    view.setUint16(offset + 14, FIXED_DOS_DATE, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, size, true); // Compressed size
    view.setUint32(offset + 24, size, true); // Uncompressed size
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
    lines.push('    <m:basematerials id="1">');
    for (const mesh of meshes) {
      lines.push(
        `      <m:base name="${escapeXml(mesh.name)}" displaycolor="${mesh.displayColor}"/>`
      );
    }
    lines.push('    </m:basematerials>');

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

/**
 * Export one or more tessellated CAD parts into a standards-compliant multi-part
 * 3MF (3D Manufacturing Format) OPC ZIP archive in millimeters.
 */
export function exportPartsTo3MF(
  parts: TessellatedPart[],
  baseFilename?: string
): Export3MFResult {
  const sanitizedMeshes: SanitizedMesh[] = [];
  let nextObjectId = 2; // Resource id="1" is reserved for <m:basematerials id="1">

  for (let i = 0; i < parts.length; i++) {
    const mesh = sanitizePartMesh(parts[i], i, nextObjectId, sanitizedMeshes.length);
    if (mesh) {
      sanitizedMeshes.push(mesh);
      nextObjectId++;
    }
  }

  const entries: ZipEntry[] = [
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

  return {
    filename: normalize3mfFilename(baseFilename),
    data: createStoredZip(entries),
  };
}
