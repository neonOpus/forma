import type { SemanticDirection, TessellatedPart } from '../kernel/types';
import type { SelectionTarget } from '../types/selection';

export const FORMA_LANGUAGE_SPEC = `# Forma CAD DSL Reference (v1.0)

Forma is a deterministic, parametric B-Rep CAD language with a Z-up right-handed coordinate system:
- +Z = top, -Z = bottom, +X = right, -X = left, -Y = front, +Y = back.
- 3D primitives box(w, d, h) and cylinder(d, h) are centered at X=0, Y=0 and span Z=0..h.

## Units
Numeric literals support inline physical units (normalized to mm for length, deg for angle):
- Length: mm, cm, m, in, ft  (e.g. 40mm, 2.5cm, 0.5in)
- Angle:  deg, rad           (e.g. 45deg, 180deg)

## Declarations & Control Flow
- param name = 40mm [10mm..80mm]               // Parametric slider binding
- param count = 6 [4..12, step: 1]             // Parametric integer with step
- let name = expr                              // Immutable number or shape variable
- part name = expr                             // Emits a named 3D solid part (multiple parts = assembly)
- fn helper(x, y, d = 6mm) { ... }             // Reusable function (last expression is returned)
- for i in 0..n { ... }                        // Loop over i = 0 .. n-1
- if cond { ... } else { ... }                 // Conditional expression
- Comments: // line comment, /* block comment */
- Math: +, -, *, /, %, ^, ==, !=, <, <=, >, >=, &&, ||, !, sin, cos, tan, sqrt, abs, min, max, PI, pi, TAU

## 3D Primitives & Imports
- box(w, d, h)                                 // Centered in XY, Z from 0 to h
- cylinder(d: 20mm, h: 30mm)                   // Also accepts r: radius
- sphere(r: 15mm)                              // Also accepts d: diameter
- cone(r1: 15mm, r2: 5mm, h: 25mm)             // Also accepts d1:, d2:
- import_step("part.step")                     // Import external B-Rep STEP file as a Forma solid

## Custom 2D Profiles & Planar Sweeps
- rect(w, h, r?, x?, y?)                       // Rectangle with optional corner radius r: and XY center offset
- circle(d, x?, y?) | circle(d: 20mm) | circle(r: 10mm) // Circle with optional XY center offset
- slot(length, width, x?, y?)                  // Rounded stadium slot with optional XY center offset
- polygon(sides: 6, r: 15mm)                   // Regular polygon
- polyline([[0mm, 0mm], [40mm, 0mm], [40mm, 20mm], [0mm, 20mm]], corner_r: 3mm) // Custom closed 2D polygon with optional corner_r:
- profile |> extrude(h: 10mm, plane: XY|XZ|YZ) // Extrude 2D profile on cardinal plane (shorthand: |> extrude(12mm) on XY)
- profile |> extrude(h: -6mm, origin: [0mm, 0mm, 12mm], normal: [0, 0, 1], u_axis: [1, 0, 0]) // Arbitrary 3D plane extrude (use negative h for pocket cuts!)
- profile |> loft(circle(d: 20mm), h: 35mm)    // Loft smooth B-Rep transition between two 2D profiles over height h
- profile |> revolve(angle: 360deg)            // Revolve 2D profile into 3D solid

## Pipe Operations & Engineering Features (|> fluent chain, multiline supported)
- |> fillet(edges: <selector>, r: 2mm)         // Round edges (keep r safely below adjacent wall/edge size)
- |> fillet(edges: <selector>, r_start: 1mm, r_end: 4mm) // Variable-radius fillet tapering smoothly from r_start to r_end along edge(s)
- |> chamfer(edges: <selector>, d: 1.5mm)      // Bevel edges
- |> shell(thickness: 2.5mm, open: <face>)     // Hollow solid, opening the selected face(s)
- |> hole(d: 3.4mm, face: top, at: [x, y, z], through: true, counterbore_d: 6.5mm, counterbore_depth: 3.2mm) // Precision positioned through/blind/counterbored hole (use depth: 10mm for blind; counterbore_* optional)
- |> extrude_face(face: top, distance: 8mm)    // Push/pull an existing planar face (+distance to extend boss, -distance to recess)
- |> union(other)                              // Boolean union
- |> cut(tool)                                 // Boolean subtract (extend tool past boundary to avoid coplanar artifacts)
- |> intersect(other)                          // Boolean intersection
- |> translate(x: 0mm, y: 0mm, z: 0mm)         // Move solid
- |> rotate(x: 0deg, y: 0deg, z: 0deg)         // Rotate solid around axes
- |> mirror(plane: "YZ")                       // Mirror across "XY" | "XZ" | "YZ"
- |> scale(factor)                             // Uniform scale by positive factor (e.g. |> scale(1.5))
- |> linear_pattern(count: 5, dx: 12mm, dy: 0mm, dz: 0mm)
- |> polar_pattern(count: 6, radius: 24mm)     // Radial array around Z axis
- |> color("#5b8def")                          // Hex surface color
- |> material("al6061"|"steel304"|"ti64"|"brass"|"copper"|"carbon"|"acrylic"|"pla"|"petg"|"abs") // Unified PBR + DFM + FEA material
- |> sit_on(anchor, offset: 0mm)               // Persistent mate: snap bottom flush on anchor top
- |> align_xy(anchor)                          // Persistent mate: concentric XY alignment
- |> mate_flush(anchor, face: top|bottom|left|right|front|back, offset: 0mm)
- // @assert mass < 100g | collisions == 0 | fits_build_plate == true | safety_factor >= 2.0
- |> opacity(0.85)                             // Surface opacity (0..1)
- profile |> sweep(path: [[0mm, 0mm, 0mm], [0mm, 0mm, 25mm], [30mm, 0mm, 25mm]], bend_r: 6mm)  // 3D path sweep

## Standard Mechanical Hardware Library (1-line precision parts!)
- spur_gear(teeth: 20, module: 2mm, thickness: 8mm, bore_d: 8mm)  // True involute spur gear
- hex_bolt(size: "M5", length: 20mm)                              // ISO 4017 metric hex bolt ("M2".."M12")
- hex_nut(size: "M5")                                             // ISO 4032 metric hex nut ("M2".."M12")
- bearing("608")                                                  // Standard bearing ("608","625","624","6001","MR105") or bearing(od:, id:, width:)
- nema_mount_holes("NEMA17", depth: 10mm)                         // Ready-to-cut 4-bolt + pilot pattern ("NEMA14","NEMA17","NEMA23")
- tube(od: 20mm, id: 14mm, h: 30mm)                               // Hollow tube (alias: washer)
- rib(length: 25mm, height: 20mm, thickness: 4mm)                 // Structural gusset rib
- |> grid_pattern(cols: 4, rows: 3, dx: 12mm, dy: 10mm, center: true) // 2D rectangular array
- text_3d("FORMA", size: 8mm, depth: 1.5mm)                       // 3D vector text for emboss (union) or engrave (cut)
- helix(radius: 10mm, pitch: 4mm, turns: 3, wire_d: 2mm)          // 3D helical spring coil
- thread(d: 10mm, pitch: 1.5mm, length: 14mm, internal: false)    // Continuous 60° ISO metric screw thread
- |> split_body(plane: XY, at: 10mm, keep: "below" | "above")     // Split solid cleanly along datum plane
- sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 18mm, sides: "L" | "U" | "tray")
- |> draft(angle: 3deg, pull: Z, neutral: 0mm)                    // Injection-molding draft angle along pull axis (X|Y|Z); tapers side walls inward above neutral plane
- snap_hook(width: 8mm, length: 18mm, thickness: 2.2mm, hook_depth: 2mm, hook_height: 4mm, base_h: 2mm) // Cantilevered snap-fit latch with tapered beam, 90° undercut & 45° lead-in ramp
- enclosure_lip(w: 80mm, d: 50mm, wall: 2.5mm, lip_h: 3mm, corner_r: 5mm, clearance: 0.2mm, groove: false) // Interlocking 2-part housing lip (groove: false = male inner step, true = female outer rim)

## Resilient Geometric & Semantic Selectors
- **Resilient geometric selectors (PREFERRED over raw @edge(n)/@face(n) — survive B-Rep rebuilds!)**:
  - \`edge(near: [x, y, z])\`                  // Selects the edge closest to world point [x, y, z] (mm)
  - \`chain(near: [x, y, z])\`                 // Tangent-propagates from the sharp edge closest to [x, y, z] across all G1-continuous edges (e.g. full rounded perimeter loop)
  - \`face(near: [x, y, z])\`                  // Selects the face closest to world point [x, y, z] (mm)
  - \`edges(parallel: Z)\`                     // Selects all edges parallel to X, Y, or Z
  - \`edges(at_z: 10mm)\`                      // Selects all edges lying at height Z = 10mm
- **Semantic** (great for cardinal faces/edges): all, top, bottom, front, back, left, right, vertical, horizontal
- **Raw B-Rep index** (legacy fallback only — avoid when a geometric or semantic selector is available): @face(n), @edge(n)

## Strict Syntax Guardrails (DO NOT use OpenSCAD / CadQuery syntax)
- Use \`|>\` pipes and named args with colons (e.g. \`|> translate(x: 10mm, z: -2mm)\`).
- NEVER write \`cube()\`, \`difference() { ... }\`, \`translate([x, y, z])\`, or \`.faces(">Z")\`.
- Canonical example:
\`\`\`forma
param w = 50mm [30mm..100mm]
let base = polyline([[0mm, 0mm], [w, 0mm], [w, 40mm], [0mm, 40mm]], corner_r: 4mm)
  |> extrude(h: 8mm, plane: XY)
  |> translate(x: -w / 2, y: -20mm)
part bracket = base
  |> hole(d: 3.4mm, face: top, at: [15mm, 10mm, 8mm], through: true, counterbore_d: 6.5mm, counterbore_depth: 3.2mm)
  |> fillet(edges: edges(at_z: 8mm), r: 1mm)
  |> color("#5b8def")
\`\`\`

## Engineering Best Practices
1. Keep key dimensions as top-level \`param\` declarations with realistic \`[min..max]\` bounds.
2. Prefer resilient geometric selectors (\`edge(near: [x, y, z])\`, \`chain(near: [x, y, z])\`, \`face(near: [x, y, z])\`, \`edges(parallel: Z)\`, \`edges(at_z: 10mm)\`) and semantic selectors over fragile \`@edge(n)\` / \`@face(n)\` indices.
3. Extend boolean cutting tools by +2mm..+6mm past boundaries (e.g. \`translate(z: -2mm)\`) or use negative \`h\` in arbitrary-plane \`extrude()\` to guarantee clean B-Rep cuts.
4. Apply \`fillet\` and \`chamfer\` after primary booleans, keeping radii strictly smaller than wall thicknesses and edge lengths.
5. Always copy-paste exact coordinates from the Pinned Selection Context and Spatial Grounding Sheet rather than guessing 3D positions.
6. Always emit at least one \`part <name> = ...\` declaration.`;

export interface SemanticFaceSummary {
  semantic: SemanticDirection;
  faceIndex: number;
  normal: [number, number, number];
  centroid: [number, number, number];
  geomType: string;
}

export interface PartSummary {
  name: string;
  size: [number, number, number];
  min?: [number, number, number];
  max?: [number, number, number];
  volumeMm3: number;
  faceCount: number;
  edgeCount: number;
  semanticFaces?: SemanticFaceSummary[];
}

export interface CadPromptInput {
  userInstruction: string;
  currentCode: string;
  selection: SelectionTarget | null;
  partsSummary: PartSummary[];
  dfmWarnings?: string[];
}

export interface BuiltCadPrompt {
  systemPrompt: string;
  userPrompt: string;
  fullClipboardPrompt: string;
}

export type AiProvider = 'gemini' | 'openai' | 'ollama';

export interface AiProviderConfig {
  provider: AiProvider;
  apiKey: string;
  model: string;
  baseUrl?: string;
}

export interface AiCoDesignerResponse {
  code: string;
  rawText: string;
}

export const OLLAMA_RECOMMENDED_MODELS = [
  'qwen3-coder:30b',
  'qwen2.5-coder:7b',
  'gpt-oss:20b',
  'devstral-small-2',
] as const;

export const DEFAULT_PROVIDER_MODELS: Record<AiProvider, string> = {
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4o-mini',
  ollama: 'qwen2.5-coder:7b',
};

export const DEFAULT_PROVIDER_BASE_URLS: Record<AiProvider, string> = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  openai: 'https://api.openai.com/v1',
  ollama: 'http://localhost:11434',
};

function fmtNum(n: number, digits = 2): string {
  if (!Number.isFinite(n)) return '0';
  const factor = Math.pow(10, digits);
  return String(Math.round(n * factor) / factor);
}

function fmtFixed1(n: number): string {
  if (!Number.isFinite(n)) return '0.0';
  return n.toFixed(1);
}

function fmtVec3(v: [number, number, number], digits = 2): string {
  return `[${fmtNum(v[0], digits)}, ${fmtNum(v[1], digits)}, ${fmtNum(v[2], digits)}]`;
}

const CARDINAL_SEMANTICS: readonly SemanticDirection[] = [
  'top',
  'bottom',
  'front',
  'back',
  'left',
  'right',
];

function semanticExtremumScore(dir: SemanticDirection, centroid: [number, number, number]): number {
  switch (dir) {
    case 'top':
      return centroid[2];
    case 'bottom':
      return -centroid[2];
    case 'right':
      return centroid[0];
    case 'left':
      return -centroid[0];
    case 'back':
      return centroid[1];
    case 'front':
      return -centroid[1];
    default:
      return 0;
  }
}

/** Convert tessellated 3D parts into a rich spatial grounding summary for prompt context. */
export function summarizeParts(parts: TessellatedPart[]): PartSummary[] {
  return parts.map((p) => {
    const semanticFaces: SemanticFaceSummary[] = [];
    for (const dir of CARDINAL_SEMANTICS) {
      const matching = p.faces.filter((f) => f.semantic === dir);
      if (matching.length === 0) continue;
      // Pick the outermost face along that semantic axis (breaking ties by triangle count)
      matching.sort((a, b) => {
        const diff = semanticExtremumScore(dir, b.centroid) - semanticExtremumScore(dir, a.centroid);
        if (Math.abs(diff) > 1e-3) return diff;
        return b.triCount - a.triCount;
      });
      const best = matching[0];
      semanticFaces.push({
        semantic: dir,
        faceIndex: best.index,
        normal: best.normal,
        centroid: best.centroid,
        geomType: best.geomType,
      });
    }

    return {
      name: p.name,
      size: p.bbox.size,
      min: p.bbox.min,
      max: p.bbox.max,
      volumeMm3: p.volumeMm3,
      faceCount: p.faces.length,
      edgeCount: p.edges.length,
      semanticFaces: semanticFaces.length > 0 ? semanticFaces : undefined,
    };
  });
}

function formatSelectionBlock(selection: SelectionTarget | null): string {
  if (!selection) {
    return 'None (no specific face/edge pinned; edit whole assembly as appropriate).';
  }

  const lines: string[] = [];
  const exactToken =
    selection.exactSelector ??
    (selection.kind === 'face' && selection.face
      ? `@face(${selection.face.index})`
      : selection.kind === 'edge' && selection.edge
        ? `@edge(${selection.edge.index})`
        : undefined);

  lines.push(`- Target Part: \`${selection.partName}\``);
  lines.push(`- Selection Kind: \`${selection.kind}\``);
  lines.push(`- Preferred Selector: \`${selection.suggestedSelector}\``);
  if (selection.geometricSelector) {
    lines.push(`- Resilient selector: ${selection.geometricSelector}`);
  }
  if (exactToken) {
    lines.push(`- Exact Selector: \`${exactToken}\``);
  }
  if (selection.semanticSelector) {
    lines.push(`- Semantic Direction: \`${selection.semanticSelector}\``);
  }
  if (selection.hitPoint) {
    const hitStr = fmtVec3(selection.hitPoint, 2);
    lines.push(`- Exact clicked point: ${hitStr} mm (ready to copy-paste as \`at: ${hitStr}\`)`);
  }

  if (selection.kind === 'face' && selection.face) {
    const f = selection.face;
    lines.push(`- Face Geometry: ${f.geomType} (@face(${f.index}))`);
    lines.push(`- Face Normal: ${fmtVec3(f.normal, 3)}`);
    lines.push(`- Face Centroid (mm): ${fmtVec3(f.centroid, 2)}`);
  } else if (selection.kind === 'edge' && selection.edge) {
    const e = selection.edge;
    lines.push(`- Edge Geometry: ${e.geomType} (@edge(${e.index}))`);
    lines.push(`- Edge Length: ${fmtNum(e.length, 2)} mm`);
    lines.push(`- Edge Midpoint (mm): ${fmtVec3(e.midpoint, 2)}`);
    if (e.points.length >= 6) {
      const startPt: [number, number, number] = [e.points[0], e.points[1], e.points[2]];
      const n = e.points.length;
      const endPt: [number, number, number] = [e.points[n - 3], e.points[n - 2], e.points[n - 1]];
      lines.push(`- Edge Endpoints (mm): ${fmtVec3(startPt, 2)} -> ${fmtVec3(endPt, 2)}`);
    }
  }

  lines.push(
    '- Guidance: If the user says "this face", "this edge", "here", or "selected", target this exact pinned feature/part. Prefer the resilient selector (e.g. `edge(near: [...])` / `face(near: [...])`) or semantic direction over raw `@edge(n)`/`@face(n)`, and copy-paste the exact clicked point directly into `at: [x, y, z]`.'
  );

  return lines.join('\n');
}

function formatSpatialGroundingSheet(partsSummary: PartSummary[]): string {
  if (!partsSummary || partsSummary.length === 0) {
    return 'No compiled solid parts in scene yet.';
  }

  const lines: string[] = [];
  for (const part of partsSummary) {
    const [sx, sy, sz] = part.size;
    const volCm3 = part.volumeMm3 / 1000;

    let boundsStr = '';
    if (part.min && part.max) {
      const [minX, minY, minZ] = part.min;
      const [maxX, maxY, maxZ] = part.max;
      boundsStr = `X[${fmtFixed1(minX)}..${fmtFixed1(maxX)}], Y[${fmtFixed1(minY)}..${fmtFixed1(maxY)}], Z[${fmtFixed1(minZ)}..${fmtFixed1(maxZ)}] | `;
    }

    lines.push(
      `- \`${part.name}\`: ${boundsStr}bbox ${fmtNum(sx, 2)} × ${fmtNum(sy, 2)} × ${fmtNum(sz, 2)} mm | volume ${fmtNum(part.volumeMm3, 1)} mm³ (${fmtNum(volCm3, 2)} cm³) | ${part.faceCount} faces, ${part.edgeCount} edges`
    );

    if (part.semanticFaces && part.semanticFaces.length > 0) {
      const faceHints = part.semanticFaces.map(
        (sf) =>
          `${sf.semantic}=@face(${sf.faceIndex}) ${sf.geomType} center=${fmtVec3(sf.centroid, 1)} normal=${fmtVec3(sf.normal, 2)}`
      );
      lines.push(`  - Semantic Faces: ${faceHints.join(' ; ')}`);
    }
  }

  return lines.join('\n');
}

function buildSystemPrompt(): string {
  return [
    'You are the Forma AI Co-Designer, an expert parametric B-Rep mechanical CAD engineer.',
    'Your job is to create or surgically edit valid `.forma` CAD code that satisfies the user request with precision, parametric cleanliness, and manufacturability.',
    '',
    FORMA_LANGUAGE_SPEC,
    '',
    '## Output Contract (STRICT)',
    '- Output ONLY the complete, directly runnable updated `.forma` file inside a single ```forma code block.',
    '- Do NOT omit unchanged parts or use placeholders like `// ... rest of code`.',
    '- Do NOT include commentary outside the code fence; put brief engineering notes as `//` comments inside the `.forma` file if helpful.',
    '- Preserve existing `param` declarations and `part` names unless the user asks to rename or restructure them.',
  ].join('\n');
}

export function buildCadPrompt(input: CadPromptInput): BuiltCadPrompt {
  const systemPrompt = buildSystemPrompt();

  const instruction =
    input.userInstruction.trim() ||
    'Review the current CAD design and suggest/apply precision parametric improvements.';

  const sections: string[] = [
    '## Design Instruction',
    instruction,
    '',
    '## Pinned 3D Selection Context',
    formatSelectionBlock(input.selection),
    '',
    '## Spatial Grounding Sheet (Exact Part Bounds & Semantic Faces)',
    formatSpatialGroundingSheet(input.partsSummary),
  ];

  const warnings = (input.dfmWarnings ?? []).map((w) => w.trim()).filter(Boolean);
  if (warnings.length > 0) {
    sections.push(
      '',
      '## Active DFM & Manufacturability Warnings',
      ...warnings.map((w, idx) => `${idx + 1}. ${w}`)
    );
  }

  sections.push(
    '',
    '## Current `.forma` Source Code',
    '```forma',
    input.currentCode.trimEnd() || '// (empty file)',
    '```',
    '',
    'Return the complete updated `.forma` source code inside a single ```forma code block.'
  );

  const userPrompt = sections.join('\n');

  const fullClipboardPrompt = [
    '# Forma CAD — AI Co-Designer Context Packet',
    '',
    'You are acting as a precision parametric B-Rep CAD engineer editing a **Forma** (`.forma`) CAD script.',
    'Follow the Forma DSL reference below and return ONLY the complete updated `.forma` source inside a single ```forma code block (no placeholders, no prose outside the fence).',
    '',
    FORMA_LANGUAGE_SPEC,
    '',
    '---',
    '',
    userPrompt,
  ].join('\n');

  return {
    systemPrompt,
    userPrompt,
    fullClipboardPrompt,
  };
}

/**
 * Builds a deterministic repair prompt when a candidate `.forma` script fails
 * DSL parsing or B-Rep kernel compilation, enabling multi-pass self-healing
 * especially for small local models (7B–20B).
 */
export function buildRepairPrompt(
  originalInstruction: string,
  failedCode: string,
  diagnostics: string[],
  partsSummary: PartSummary[],
  selection: SelectionTarget | null = null
): BuiltCadPrompt {
  const systemPrompt = buildSystemPrompt();

  const cleanedDiags = diagnostics.map((d) => d.trim()).filter(Boolean);
  const diagLines =
    cleanedDiags.length > 0
      ? cleanedDiags.map((d, idx) => `${idx + 1}. ${d}`)
      : ['1. Build failed without specific diagnostic details (check syntax, selectors, and boolean/fillet parameters).'];

  const sections: string[] = [
    '## Repair Objective',
    'Your previous `.forma` output failed DSL parsing or B-Rep geometry compilation. Fix EVERY error listed below while still fully achieving the original design instruction.',
    '',
    '## Original Design Instruction',
    originalInstruction.trim() || 'Produce a valid parametric Forma CAD model.',
    '',
    '## Compiler & B-Rep Kernel Errors to Fix',
    ...diagLines,
    '',
    '## Deterministic B-Rep Repair Checklist',
    '- Syntax errors: verify Forma pipe syntax (`|>`), colon named args (`d: 6mm`, `r: 2mm`, `edges: vertical`), and matching brackets/quotes.',
    '- Fillet / chamfer failures: reduce `r:` or `d:` safely below half the thinnest adjacent wall or shortest edge, or target resilient selectors (`edge(near: [x, y, z])`, `edges(parallel: Z)`, `edges(at_z: 10mm)`) or `edges: vertical` / `edges: top` instead of `all` or fragile `@edge(n)`.',
    '- Shell failures: reduce `thickness:` and ensure `open:` references a valid outer planar face (`top`, `bottom`, `face(near: [x, y, z])`, or `@face(n)`).',
    '- Boolean (`cut`/`union`/`intersect`) failures: extend cutting tools +2mm..+6mm past boundaries (e.g. `translate(z: -2mm)`) to avoid coplanar tangencies.',
    '- Zero parts emitted: ensure at least one top-level `part <name> = ...` declaration exists.',
    '',
    '## Spatial Grounding Sheet (Reference Scene Coordinates)',
    formatSpatialGroundingSheet(partsSummary),
  ];

  if (selection) {
    sections.push('', '## Pinned 3D Selection Context', formatSelectionBlock(selection));
  }

  sections.push(
    '',
    '## Failed `.forma` Code',
    '```forma',
    failedCode.trimEnd() || '// (empty code)',
    '```',
    '',
    'Output ONLY the complete, fixed `.forma` file inside a single ```forma code block.'
  );

  const userPrompt = sections.join('\n');

  const fullClipboardPrompt = [
    '# Forma CAD — Deterministic Repair Context Packet',
    '',
    FORMA_LANGUAGE_SPEC,
    '',
    '---',
    '',
    userPrompt,
  ].join('\n');

  return {
    systemPrompt,
    userPrompt,
    fullClipboardPrompt,
  };
}

const FORMA_START_LINE_RE =
  /^\s*(?:\/\/|\/\*|(?:param|let|part|fn|for|if)\b|(?:box|cylinder|sphere|cone|rect|circle|polygon|slot|polyline|import_step)\s*\()/;

function scoreFormaLikelihood(code: string): number {
  let score = 0;
  if (/\bpart\s+[a-zA-Z_]\w*\s*=/.test(code)) score += 10;
  if (/\bparam\s+[a-zA-Z_]\w*\s*=/.test(code)) score += 5;
  if (/\blet\s+[a-zA-Z_]\w*\s*=/.test(code)) score += 3;
  if (/\|>/.test(code)) score += 4;
  if (/\b(?:box|cylinder|sphere|cone|rect|circle|polygon|slot|polyline|import_step)\s*\(/.test(code)) score += 3;
  return score;
}

/**
 * Reliably extracts clean executable `.forma` source code from an LLM response,
 * stripping markdown code fences (```forma, ```, etc.) and leading/trailing prose.
 */
export function extractFormaCodeFromResponse(rawText: string): string {
  if (!rawText || !rawText.trim()) return '';

  const normalized = rawText.replace(/\r\n/g, '\n').trim();

  // 1. Match all properly closed markdown code fences (```lang\n...\n```)
  const fenceRegex = /```([a-zA-Z0-9_-]*)[ \t]*\n([\s\S]*?)```/g;
  const blocks: { lang: string; content: string }[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(normalized)) !== null) {
    const lang = (match[1] ?? '').toLowerCase().trim();
    const content = (match[2] ?? '').trim();
    if (content.length > 0) {
      blocks.push({ lang, content });
    }
  }

  if (blocks.length > 0) {
    // Prefer explicitly tagged ```forma blocks; otherwise pick highest Forma likelihood / length
    const formaBlocks = blocks.filter((b) => b.lang === 'forma');
    const candidates = formaBlocks.length > 0 ? formaBlocks : blocks;
    candidates.sort((a, b) => {
      const scoreDiff = scoreFormaLikelihood(b.content) - scoreFormaLikelihood(a.content);
      if (scoreDiff !== 0) return scoreDiff;
      return b.content.length - a.content.length;
    });
    return candidates[0].content;
  }

  // 2. Handle an unclosed opening code fence (e.g. truncated output)
  const unclosedFence = normalized.match(/```[a-zA-Z0-9_-]*[ \t]*\n([\s\S]+)$/);
  if (unclosedFence && unclosedFence[1]) {
    return unclosedFence[1].replace(/```+\s*$/, '').trim();
  }

  // 3. No fences present: strip obvious conversational preamble/epilogue if clearly prose
  const lines = normalized.split('\n');
  let startIdx = 0;
  if (!FORMA_START_LINE_RE.test(lines[0])) {
    const firstCodeLine = lines.findIndex((line) => FORMA_START_LINE_RE.test(line));
    if (firstCodeLine > 0) {
      startIdx = firstCodeLine;
    }
  }

  let endIdx = lines.length;
  // Trim trailing conversational sign-off lines separated by a blank line
  while (endIdx > startIdx) {
    const tailLine = lines[endIdx - 1].trim();
    if (!tailLine) {
      endIdx--;
      continue;
    }
    const prevBlank = endIdx - 2 >= startIdx && lines[endIdx - 2].trim() === '';
    const looksLikeProse =
      prevBlank &&
      /^(?:here|note:|this\s|i\s+have|i've|let\s+me\s+know|hope\s|feel\s+free|summary:|changes:)/i.test(
        tailLine
      ) &&
      !FORMA_START_LINE_RE.test(tailLine) &&
      !/\|>/.test(tailLine);

    if (looksLikeProse) {
      endIdx--;
    } else {
      break;
    }
  }

  return lines.slice(startIdx, endIdx).join('\n').trim();
}

function stripTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `${res.status} ${res.statusText}`;
    try {
      const json = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof json.error === 'string') return json.error;
      if (json.error && typeof json.error === 'object' && json.error.message) {
        return json.error.message;
      }
      if (json.message) return json.message;
    } catch {
      // Plain text error body
    }
    return text.slice(0, 260);
  } catch {
    return `${res.status} ${res.statusText}`;
  }
}

/**
 * Calls a user-configured AI provider (Gemini, OpenAI-compatible, or Local Ollama)
 * directly from the browser using BYOK credentials.
 */
export async function callAiCoDesigner(
  config: AiProviderConfig,
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal
): Promise<AiCoDesignerResponse> {
  const model = (config.model || DEFAULT_PROVIDER_MODELS[config.provider]).trim();
  if (!model) {
    throw new Error('Model name is required.');
  }

  const apiKey = (config.apiKey || '').trim();
  const baseUrl = stripTrailingSlash(
    config.baseUrl?.trim() || DEFAULT_PROVIDER_BASE_URLS[config.provider]
  );

  let rawText = '';

  if (config.provider === 'gemini') {
    if (!apiKey) {
      throw new Error('Gemini API key is required. Paste your key in API settings or use Agent Bridge.');
    }
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal,
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userPrompt }],
          },
        ],
        generationConfig: {
          temperature: 0.2,
        },
      }),
    });

    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new Error(`Gemini API error (${response.status}): ${detail}`);
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    rawText =
      data.candidates?.[0]?.content?.parts
        ?.map((part) => part.text ?? '')
        .join('') ?? '';
  } else if (config.provider === 'openai') {
    const isDefaultOpenAi = baseUrl === DEFAULT_PROVIDER_BASE_URLS.openai;
    if (isDefaultOpenAi && !apiKey) {
      throw new Error('OpenAI API key is required (or specify a local OpenAI-compatible Base URL).');
    }
    const endpoint = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : `${baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const isReasoningModel = /^(?:openai\/)?o\d/i.test(model);
    const requestPayload: Record<string, unknown> = {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    };
    if (!isReasoningModel) {
      requestPayload.temperature = 0.2;
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify(requestPayload),
    });

    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new Error(`OpenAI-compatible API error (${response.status}): ${detail}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string | Array<{ type?: string; text?: string }> };
      }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
      rawText = content;
    } else if (Array.isArray(content)) {
      rawText = content.map((c) => c.text ?? '').join('');
    }
  } else if (config.provider === 'ollama') {
    const endpoint = baseUrl.endsWith('/api/chat') ? baseUrl : `${baseUrl}/api/chat`;
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          model,
          stream: false,
          options: { temperature: 0.2 },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      const originHint =
        typeof window !== 'undefined' && window.location?.origin
          ? `OLLAMA_ORIGINS="${window.location.origin}"`
          : 'OLLAMA_ORIGINS="*"';
      throw new Error(
        `Could not reach local Ollama at ${endpoint}. Start Ollama with CORS enabled (${originHint} ollama serve) and allow HTTPS→localhost access in your browser if hosted on HTTPS.`
      );
    }

    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new Error(`Ollama API error (${response.status}): ${detail}`);
    }

    const data = (await response.json()) as {
      message?: { content?: string };
      response?: string;
    };
    rawText = data.message?.content ?? data.response ?? '';
  } else {
    throw new Error(`Unsupported AI provider: ${String(config.provider)}`);
  }

  if (!rawText.trim()) {
    throw new Error('The AI provider returned an empty response.');
  }

  const code = extractFormaCodeFromResponse(rawText);
  if (!code.trim()) {
    throw new Error('Could not extract valid .forma code from the AI response.');
  }

  return { code, rawText };
}

export interface VerifyCodeResult {
  ok: boolean;
  diagnostics: string[];
  partCount: number;
}

export interface RepairLoopProgressEvent {
  pass: number;
  maxPasses: number;
  phase: 'generating' | 'repairing' | 'compiling' | 'verified' | 'failed';
  errorCount?: number;
  partCount?: number;
  candidateCode?: string;
  diagnostics?: string[];
}

export interface CompileVerifyRepairOptions {
  config: AiProviderConfig;
  promptInput: CadPromptInput;
  verifyCode: (candidateCode: string) => Promise<VerifyCodeResult>;
  maxPasses?: number;
  signal?: AbortSignal;
  onProgress?: (event: RepairLoopProgressEvent) => void;
}

export interface CompileVerifyRepairResult {
  code: string;
  ok: boolean;
  passesUsed: number;
  partCount: number;
  diagnostics: string[];
}

/**
 * Runs up to `maxPasses` (default 3) automatic generate → compile B-Rep → repair passes
 * so small local open-weights models (7B–20B) self-heal syntax, fillet, shell, or boolean
 * errors deterministically before applying code to the editor.
 */
export async function runCompileVerifyRepairLoop(
  options: CompileVerifyRepairOptions
): Promise<CompileVerifyRepairResult> {
  const maxPasses = Math.max(1, options.maxPasses ?? 3);
  const initialPrompt = buildCadPrompt(options.promptInput);

  let activeSystem = initialPrompt.systemPrompt;
  let activeUser = initialPrompt.userPrompt;
  let candidateCode = '';
  let lastDiagnostics: string[] = [];
  let lastPartCount = 0;
  let verified = false;
  let passesUsed = 0;

  for (let pass = 1; pass <= maxPasses; pass++) {
    passesUsed = pass;
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    options.onProgress?.({
      pass,
      maxPasses,
      phase: pass === 1 ? 'generating' : 'repairing',
      errorCount: lastDiagnostics.length,
    });

    const llmRes = await callAiCoDesigner(
      options.config,
      activeSystem,
      activeUser,
      options.signal
    );
    candidateCode = llmRes.code;

    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    options.onProgress?.({
      pass,
      maxPasses,
      phase: 'compiling',
      candidateCode,
    });

    const verifyRes = await options.verifyCode(candidateCode);
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const diags = [...(verifyRes.diagnostics ?? [])];
    if (verifyRes.ok && verifyRes.partCount === 0) {
      diags.push(
        'Build compiled 0 solid parts — ensure at least one top-level `part <name> = ...` declaration is present.'
      );
    }

    lastDiagnostics = diags;
    lastPartCount = verifyRes.partCount;

    if (verifyRes.ok && verifyRes.partCount > 0) {
      verified = true;
      options.onProgress?.({
        pass,
        maxPasses,
        phase: 'verified',
        partCount: verifyRes.partCount,
        candidateCode,
        diagnostics: [],
      });
      break;
    }

    options.onProgress?.({
      pass,
      maxPasses,
      phase: 'failed',
      errorCount: Math.max(1, diags.length),
      candidateCode,
      diagnostics: diags,
    });

    if (pass < maxPasses) {
      const repair = buildRepairPrompt(
        options.promptInput.userInstruction,
        candidateCode,
        diags,
        options.promptInput.partsSummary,
        options.promptInput.selection
      );
      activeSystem = repair.systemPrompt;
      activeUser = repair.userPrompt;
    }
  }

  return {
    code: candidateCode,
    ok: verified,
    passesUsed,
    partCount: lastPartCount,
    diagnostics: lastDiagnostics,
  };
}
