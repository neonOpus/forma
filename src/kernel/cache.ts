import type { Shape3D } from 'replicad';
import type { Expr, Span, Statement } from '../dsl/ast';
import type { TessellatedPart } from './types';

// ---------------------------------------------------------------------------
// Fast Deterministic Hashing (64-bit dual FNV-1a, synchronous, zero deps)
// ---------------------------------------------------------------------------

export function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${p1}${p2}_${input.length}`;
}

export function hashImportedAssets(assets?: Record<string, string>): string {
  if (!assets) return 'no_assets';
  const keys = Object.keys(assets).sort();
  if (keys.length === 0) return 'no_assets';
  const parts: string[] = [];
  for (const k of keys) {
    parts.push(`${k}:${hashString(assets[k] ?? '')}`);
  }
  return hashString(parts.join('|'));
}

// ---------------------------------------------------------------------------
// Canonical Span-Stripped AST Serialization & Dependency Extraction
// ---------------------------------------------------------------------------

const SPAN_KEYS = new Set(['span', 'nameSpan', 'calleeSpan']);

/**
 * Serializes an AST node (Statement or Expr) into a canonical string,
 * stripping all source span metadata so whitespace/comment/line-shift edits
 * never invalidate unchanged geometry caches.
 */
export function serializeAstCanonical(node: unknown): string {
  return JSON.stringify(node, (key, value) => {
    if (SPAN_KEYS.has(key)) return undefined;
    return value;
  });
}

export function hashAstNode(node: unknown): string {
  return hashString(serializeAstCanonical(node));
}

/**
 * Collects all identifiers referenced (as variables or callees) inside an AST node,
 * along with whether `import_step` is called directly inside the subtree.
 */
export function collectAstDependencies(node: Expr | Statement): {
  identifiers: Set<string>;
  usesImportStep: boolean;
} {
  const identifiers = new Set<string>();
  let usesImportStep = false;

  const visitExpr = (expr: Expr, locals: Set<string>): void => {
    switch (expr.type) {
      case 'NumberLiteral':
      case 'StringLiteral':
      case 'BoolLiteral':
      case 'SelectorExpr':
        return;
      case 'IdentExpr':
        if (!locals.has(expr.name)) {
          identifiers.add(expr.name);
        }
        return;
      case 'ArrayExpr':
        for (const el of expr.elements) visitExpr(el, locals);
        return;
      case 'UnaryExpr':
        visitExpr(expr.operand, locals);
        return;
      case 'BinaryExpr':
        visitExpr(expr.left, locals);
        visitExpr(expr.right, locals);
        return;
      case 'PipeExpr':
        visitExpr(expr.left, locals);
        visitExpr(expr.right, locals);
        return;
      case 'CallExpr':
        if (expr.callee === 'import_step') {
          usesImportStep = true;
        }
        if (!locals.has(expr.callee)) {
          identifiers.add(expr.callee);
        }
        for (const arg of expr.args) {
          visitExpr(arg.value, locals);
        }
        return;
      case 'MemberExpr':
        visitExpr(expr.object, locals);
        return;
      case 'IfExpr':
        visitExpr(expr.condition, locals);
        visitStmts(expr.consequent, new Set(locals));
        if (expr.alternate) {
          visitStmts(expr.alternate, new Set(locals));
        }
        return;
      case 'ForExpr': {
        visitExpr(expr.start, locals);
        visitExpr(expr.end, locals);
        const loopLocals = new Set(locals);
        loopLocals.add(expr.variable);
        visitStmts(expr.body, loopLocals);
        return;
      }
      case 'BlockExpr':
        visitStmts(expr.statements, new Set(locals));
        return;
    }
  };

  const visitStmt = (stmt: Statement, locals: Set<string>): void => {
    switch (stmt.type) {
      case 'ParamDecl':
      case 'LetDecl':
      case 'PartDecl':
        visitExpr(stmt.value, locals);
        locals.add(stmt.name);
        return;
      case 'FnDecl': {
        locals.add(stmt.name);
        const fnLocals = new Set(locals);
        for (const p of stmt.params) {
          if (p.defaultValue) visitExpr(p.defaultValue, fnLocals);
          fnLocals.add(p.name);
        }
        visitStmts(stmt.body, fnLocals);
        return;
      }
      case 'ExprStmt':
        visitExpr(stmt.expr, locals);
        return;
    }
  };

  const visitStmts = (stmts: Statement[], locals: Set<string>): void => {
    for (const s of stmts) visitStmt(s, locals);
  };

  const initialLocals = new Set<string>();
  if ('expr' in node || node.type === 'ParamDecl' || node.type === 'LetDecl' || node.type === 'PartDecl' || node.type === 'FnDecl') {
    visitStmt(node as Statement, initialLocals);
  } else {
    visitExpr(node as Expr, initialLocals);
  }

  return { identifiers, usesImportStep };
}

// ---------------------------------------------------------------------------
// Bounded LRU Cache for OpenCASCADE B-Rep Solids & Tessellated Meshes
// ---------------------------------------------------------------------------

export interface CachedSolidEntry {
  shape: Shape3D;
  color: string;
  opacity: number;
}

interface CachedMeshEntry {
  part: TessellatedPart;
}

function cloneTessellatedPart(
  cached: TessellatedPart,
  meta: {
    id: string;
    name: string;
    color: string;
    opacity: number;
    material?: string;
    contentHash?: string;
    span?: Span;
  }
): TessellatedPart {
  const material = meta.material !== undefined ? meta.material : cached.material;
  const contentHash = meta.contentHash !== undefined ? meta.contentHash : cached.contentHash;
  return {
    id: meta.id,
    name: meta.name,
    color: meta.color,
    opacity: meta.opacity,
    ...(material !== undefined ? { material } : {}),
    ...(contentHash !== undefined ? { contentHash } : {}),
    positions: new Float32Array(cached.positions),
    normals: new Float32Array(cached.normals),
    indices: new Uint32Array(cached.indices),
    triangleFaceIds: new Int32Array(cached.triangleFaceIds),
    faces: cached.faces.map((f) => ({
      ...f,
      normal: [f.normal[0], f.normal[1], f.normal[2]],
      centroid: [f.centroid[0], f.centroid[1], f.centroid[2]],
    })),
    edges: cached.edges.map((e) => ({
      ...e,
      points: e.points.slice(),
      midpoint: [e.midpoint[0], e.midpoint[1], e.midpoint[2]],
    })),
    bbox: {
      min: [cached.bbox.min[0], cached.bbox.min[1], cached.bbox.min[2]],
      max: [cached.bbox.max[0], cached.bbox.max[1], cached.bbox.max[2]],
      size: [cached.bbox.size[0], cached.bbox.size[1], cached.bbox.size[2]],
    },
    volumeMm3: cached.volumeMm3,
    surfaceAreaMm2: cached.surfaceAreaMm2,
    span: meta.span,
  };
}

export class FormaBuildCache {
  private solids = new Map<string, CachedSolidEntry>();
  private meshes = new Map<string, CachedMeshEntry>();
  private readonly maxSolids: number;
  private readonly maxMeshes: number;

  constructor(options?: { maxSolids?: number; maxMeshes?: number }) {
    this.maxSolids = Math.max(8, options?.maxSolids ?? 1024);
    this.maxMeshes = Math.max(8, options?.maxMeshes ?? 512);
  }

  get solidCount(): number {
    return this.solids.size;
  }

  get meshCount(): number {
    return this.meshes.size;
  }

  hasSolid(key: string): boolean {
    return this.solids.has(key);
  }

  hasMesh(key: string): boolean {
    return this.meshes.has(key);
  }

  /**
   * Look up a cached B-Rep solid. Returns a fresh `.clone()` owned by the caller
   * so the cached OpenCASCADE handle remains valid even when the caller frees its shape.
   */
  getSolid(key: string): CachedSolidEntry | undefined {
    const entry = this.solids.get(key);
    if (!entry) return undefined;

    // Promote to most-recently-used
    this.solids.delete(key);
    this.solids.set(key, entry);

    try {
      const cloned = entry.shape.clone();
      return {
        shape: cloned,
        color: entry.color,
        opacity: entry.opacity,
      };
    } catch {
      // Handle became invalid (e.g. OCCT re-initialized); evict cleanly
      this.solids.delete(key);
      return undefined;
    }
  }

  /**
   * Store an independent `.clone()` of a B-Rep solid in the LRU cache.
   * Evicts and deletes the least-recently-used OpenCASCADE shape when full.
   */
  setSolid(key: string, value: CachedSolidEntry): void {
    const existing = this.solids.get(key);
    if (existing) {
      this.solids.delete(key);
      try {
        existing.shape.delete();
      } catch {
        // ignore
      }
    }

    let ownedClone: Shape3D;
    try {
      ownedClone = value.shape.clone();
    } catch {
      return;
    }

    this.solids.set(key, {
      shape: ownedClone,
      color: value.color,
      opacity: value.opacity,
    });

    while (this.solids.size > this.maxSolids) {
      const oldestKey = this.solids.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.solids.get(oldestKey);
      this.solids.delete(oldestKey);
      if (oldest) {
        try {
          oldest.shape.delete();
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Peek a cached tessellated mesh by read-only reference without cloning buffers.
   * Used by pure-JS rigid-transform fast paths that immediately produce freshly allocated output arrays.
   */
  peekMesh(key: string): TessellatedPart | undefined {
    const entry = this.meshes.get(key);
    if (!entry) return undefined;
    this.meshes.delete(key);
    this.meshes.set(key, entry);
    return entry.part;
  }

  /**
   * Retrieve a cached tessellated mesh with fresh ArrayBuffer copies
   * (safe to transfer across Web Worker postMessage boundaries).
   */
  getMesh(
    key: string,
    meta: {
      id: string;
      name: string;
      color: string;
      opacity: number;
      material?: string;
      contentHash?: string;
      span?: Span;
    }
  ): TessellatedPart | undefined {
    const entry = this.meshes.get(key);
    if (!entry) return undefined;

    this.meshes.delete(key);
    this.meshes.set(key, entry);

    return cloneTessellatedPart(entry.part, meta);
  }

  /**
   * Store a deep-copied snapshot of a tessellated part in the LRU cache.
   */
  setMesh(key: string, part: TessellatedPart): void {
    if (this.meshes.has(key)) {
      this.meshes.delete(key);
    }

    const stored = cloneTessellatedPart(part, {
      id: part.id,
      name: part.name,
      color: part.color,
      opacity: part.opacity,
      material: part.material,
      contentHash: part.contentHash,
    });
    this.meshes.set(key, { part: stored });

    while (this.meshes.size > this.maxMeshes) {
      const oldestKey = this.meshes.keys().next().value;
      if (oldestKey === undefined) break;
      this.meshes.delete(oldestKey);
    }
  }

  /** Clear all cached shapes and meshes, freeing all owned OpenCASCADE WASM memory. */
  clear(): void {
    for (const entry of this.solids.values()) {
      try {
        entry.shape.delete();
      } catch {
        // ignore
      }
    }
    this.solids.clear();
    this.meshes.clear();
  }
}

export const globalBuildCache = new FormaBuildCache();

export function clearBuildCache(): void {
  globalBuildCache.clear();
}
