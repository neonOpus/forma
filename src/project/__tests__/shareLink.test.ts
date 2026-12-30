import { describe, expect, it } from 'vitest';
import { CAD_PRESETS } from '../../examples/presets';
import {
  buildShareUrl,
  decodeFormaTokenToCode,
  encodeFormaCodeToToken,
  parseShareHash,
} from '../shareLink';

describe('Forma Shareable URL Links (shareLink.ts)', () => {
  it('round-trips every built-in showcase preset cleanly with compression', async () => {
    for (const preset of CAD_PRESETS) {
      const token = await encodeFormaCodeToToken(preset.code);
      expect(token.length).toBeGreaterThan(8);
      // Should never contain non-URL-safe base64 chars
      expect(token).not.toMatch(/[+/=]/);
      const decoded = await decodeFormaTokenToCode(token);
      expect(decoded, `Failed round-trip on preset "${preset.id}"`).toBe(preset.code);
    }
  });

  it('compresses typical multi-line CAD programs significantly smaller than raw UTF-8', async () => {
    const gearbox = CAD_PRESETS.find((p) => p.id === 'spur-gearbox')!;
    const token = await encodeFormaCodeToToken(gearbox.code);
    expect(token.startsWith('z1.')).toBe(true);
    expect(token.length).toBeLessThan(gearbox.code.length * 0.85);
  });

  it('builds and parses full URL hashes cleanly including query params', async () => {
    const sample = 'param w = 42mm\npart p = box(w, w, 10mm) |> fillet(edges: top, r: 2mm)\n';
    const url = await buildShareUrl(sample, 'https://forma.local/studio/?theme=dark#old');
    expect(url.startsWith('https://forma.local/studio/?theme=dark#code=')).toBe(true);
    const hash = url.slice(url.indexOf('#'));
    const parsed = await parseShareHash(hash);
    expect(parsed).toBe(sample);
  });

  it('preserves unicode comments and special characters accurately', async () => {
    const unicodeCode = '// NEMA-17 Ø23mm · 45° chamfer — μm tolerance\npart x = cylinder(d: 23mm, h: 8mm)\n';
    const token = await encodeFormaCodeToToken(unicodeCode);
    expect(await decodeFormaTokenToCode(token)).toBe(unicodeCode);
  });

  it('returns null gracefully for empty, unknown, or corrupted hashes', async () => {
    expect(await parseShareHash('')).toBeNull();
    expect(await parseShareHash('#other=123')).toBeNull();
    expect(await parseShareHash('#code=')).toBeNull();
    expect(await parseShareHash('#code=badprefix.abc')).toBeNull();
    expect(await parseShareHash('#code=z1.!!!corrupt!!!')).toBeNull();
  });
});
