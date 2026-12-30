/**
 * Forma v0.8 — Unified Engineering & Photoreal PBR Material Registry
 *
 * Single source of truth powering:
 *  1. Photoreal Three.js MeshPhysicalMaterial rendering in Viewport3D
 *  2. Exact per-part & mixed-material DFM mass, COM, and raw cost analysis
 *  3. Exact FEA yield strength, Young's modulus, and safety-factor calculations
 */

export type MaterialId =
  | 'pla'
  | 'petg'
  | 'abs'
  | 'al6061'
  | 'steel304'
  | 'ti64'
  | 'brass'
  | 'copper'
  | 'carbon'
  | 'acrylic';

export interface MaterialSpec {
  id: MaterialId;
  name: string;
  shortName: string;
  category: 'polymer' | 'metal' | 'composite' | 'glass';
  /** Material density in g/cm³ */
  densityGCm3: number;
  /** Approximate raw material cost in USD per gram */
  costUsdPerGram: number;
  /** Primary manufacturing process hint */
  processHint: string;
  /** Mechanical properties for FEA & structural checks */
  yieldStrengthMPa: number;
  youngsModulusGPa: number;
  poissonRatio: number;
  /** KeyShot-grade Three.js MeshPhysicalMaterial PBR parameters */
  pbr: {
    colorHex: string;
    metalness: number;
    roughness: number;
    clearcoat: number;
    clearcoatRoughness: number;
    opacity: number;
    envMapIntensity: number;
  };
}

export const MATERIALS: Record<MaterialId, MaterialSpec> = {
  pla: {
    id: 'pla',
    name: 'PLA Plastic',
    shortName: 'PLA',
    category: 'polymer',
    densityGCm3: 1.24,
    costUsdPerGram: 0.025,
    processHint: 'FDM 3D Printing',
    yieldStrengthMPa: 50,
    youngsModulusGPa: 3.5,
    poissonRatio: 0.36,
    pbr: {
      colorHex: '#5b8def',
      metalness: 0.04,
      roughness: 0.44,
      clearcoat: 0.14,
      clearcoatRoughness: 0.38,
      opacity: 1,
      envMapIntensity: 0.85,
    },
  },
  petg: {
    id: 'petg',
    name: 'PETG Plastic',
    shortName: 'PETG',
    category: 'polymer',
    densityGCm3: 1.27,
    costUsdPerGram: 0.028,
    processHint: 'FDM 3D Printing',
    yieldStrengthMPa: 50,
    youngsModulusGPa: 2.1,
    poissonRatio: 0.38,
    pbr: {
      colorHex: '#38bdf8',
      metalness: 0.05,
      roughness: 0.32,
      clearcoat: 0.38,
      clearcoatRoughness: 0.2,
      opacity: 1,
      envMapIntensity: 1.0,
    },
  },
  abs: {
    id: 'abs',
    name: 'ABS Plastic',
    shortName: 'ABS',
    category: 'polymer',
    densityGCm3: 1.04,
    costUsdPerGram: 0.03,
    processHint: 'FDM / Injection Molding',
    yieldStrengthMPa: 40,
    youngsModulusGPa: 2.3,
    poissonRatio: 0.35,
    pbr: {
      colorHex: '#64748b',
      metalness: 0.02,
      roughness: 0.48,
      clearcoat: 0.08,
      clearcoatRoughness: 0.45,
      opacity: 1,
      envMapIntensity: 0.8,
    },
  },
  al6061: {
    id: 'al6061',
    name: '6061-T6 Aluminum',
    shortName: 'Al 6061',
    category: 'metal',
    densityGCm3: 2.7,
    costUsdPerGram: 0.08,
    processHint: 'CNC Machining',
    yieldStrengthMPa: 276,
    youngsModulusGPa: 68.9,
    poissonRatio: 0.33,
    pbr: {
      colorHex: '#d2dae6',
      metalness: 0.86,
      roughness: 0.26,
      clearcoat: 0.12,
      clearcoatRoughness: 0.22,
      opacity: 1,
      envMapIntensity: 1.25,
    },
  },
  steel304: {
    id: 'steel304',
    name: '304 Stainless Steel',
    shortName: '304 SS',
    category: 'metal',
    densityGCm3: 8.0,
    costUsdPerGram: 0.12,
    processHint: 'CNC / Sheet Metal',
    yieldStrengthMPa: 215,
    youngsModulusGPa: 193.0,
    poissonRatio: 0.29,
    pbr: {
      colorHex: '#aeb8c6',
      metalness: 0.92,
      roughness: 0.22,
      clearcoat: 0.15,
      clearcoatRoughness: 0.18,
      opacity: 1,
      envMapIntensity: 1.35,
    },
  },
  ti64: {
    id: 'ti64',
    name: 'Ti-6Al-4V Titanium',
    shortName: 'Ti-6Al-4V',
    category: 'metal',
    densityGCm3: 4.43,
    costUsdPerGram: 0.45,
    processHint: '5-Axis CNC / DMLS',
    yieldStrengthMPa: 880,
    youngsModulusGPa: 114.0,
    poissonRatio: 0.34,
    pbr: {
      colorHex: '#9da3ae',
      metalness: 0.82,
      roughness: 0.34,
      clearcoat: 0.06,
      clearcoatRoughness: 0.3,
      opacity: 1,
      envMapIntensity: 1.15,
    },
  },
  brass: {
    id: 'brass',
    name: 'C360 Free-Machining Brass',
    shortName: 'Brass',
    category: 'metal',
    densityGCm3: 8.49,
    costUsdPerGram: 0.16,
    processHint: 'CNC Turning / Bushings',
    yieldStrengthMPa: 310,
    youngsModulusGPa: 97.0,
    poissonRatio: 0.31,
    pbr: {
      colorHex: '#d8b45c',
      metalness: 0.9,
      roughness: 0.24,
      clearcoat: 0.14,
      clearcoatRoughness: 0.2,
      opacity: 1,
      envMapIntensity: 1.35,
    },
  },
  copper: {
    id: 'copper',
    name: 'C110 Electrolytic Copper',
    shortName: 'Copper',
    category: 'metal',
    densityGCm3: 8.96,
    costUsdPerGram: 0.18,
    processHint: 'Thermal / Busbars',
    yieldStrengthMPa: 210,
    youngsModulusGPa: 117.0,
    poissonRatio: 0.34,
    pbr: {
      colorHex: '#d47c57',
      metalness: 0.92,
      roughness: 0.25,
      clearcoat: 0.12,
      clearcoatRoughness: 0.22,
      opacity: 1,
      envMapIntensity: 1.3,
    },
  },
  carbon: {
    id: 'carbon',
    name: 'Carbon Fiber Composite',
    shortName: 'Carbon',
    category: 'composite',
    densityGCm3: 1.55,
    costUsdPerGram: 0.32,
    processHint: 'CNC Plate / Layup',
    yieldStrengthMPa: 600,
    youngsModulusGPa: 70.0,
    poissonRatio: 0.1,
    pbr: {
      colorHex: '#252c38',
      metalness: 0.24,
      roughness: 0.36,
      clearcoat: 0.65,
      clearcoatRoughness: 0.14,
      opacity: 1,
      envMapIntensity: 1.15,
    },
  },
  acrylic: {
    id: 'acrylic',
    name: 'Clear Cast Acrylic (PMMA)',
    shortName: 'Acrylic',
    category: 'glass',
    densityGCm3: 1.18,
    costUsdPerGram: 0.05,
    processHint: 'Laser Cut / Optical Cover',
    yieldStrengthMPa: 65,
    youngsModulusGPa: 3.1,
    poissonRatio: 0.37,
    pbr: {
      colorHex: '#cbeafe',
      metalness: 0.04,
      roughness: 0.06,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      opacity: 0.34,
      envMapIntensity: 1.45,
    },
  },
};

export const MATERIAL_LIST: readonly MaterialSpec[] = Object.values(MATERIALS);

const MATERIAL_ALIASES: Record<string, MaterialId> = {
  pla: 'pla',
  petg: 'petg',
  abs: 'abs',
  al6061: 'al6061',
  al: 'al6061',
  aluminum: 'al6061',
  aluminium: 'al6061',
  '6061': 'al6061',
  steel304: 'steel304',
  steel: 'steel304',
  ss304: 'steel304',
  stainless: 'steel304',
  ti64: 'ti64',
  ti: 'ti64',
  titanium: 'ti64',
  brass: 'brass',
  bronze: 'brass',
  copper: 'copper',
  cu: 'copper',
  carbon: 'carbon',
  cf: 'carbon',
  carbon_fiber: 'carbon',
  acrylic: 'acrylic',
  pmma: 'acrylic',
  glass: 'acrylic',
  clear: 'acrylic',
  polycarbonate: 'acrylic',
};

/**
 * Resolves a canonical MaterialId or user-friendly alias (e.g. "aluminum", "steel", "glass")
 * into its unified MaterialSpec, returning `null` if unknown.
 */
export function resolveMaterialSpec(idOrAlias?: string | null): MaterialSpec | null {
  if (!idOrAlias || typeof idOrAlias !== 'string') return null;
  const key = idOrAlias.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const canonical = MATERIAL_ALIASES[key];
  return canonical ? MATERIALS[canonical] : null;
}

/**
 * Same as `resolveMaterialSpec`, with fallback to `MATERIALS[fallback]`.
 */
export function getMaterialSpec(
  idOrAlias?: string | null,
  fallback: MaterialId = 'pla'
): MaterialSpec {
  return resolveMaterialSpec(idOrAlias) ?? MATERIALS[fallback];
}
