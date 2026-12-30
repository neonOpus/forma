import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TessellatedPart } from '../../kernel/types';
import type { SelectionTarget } from '../../types/selection';
import {
  FORMA_LANGUAGE_SPEC,
  OLLAMA_RECOMMENDED_MODELS,
  buildCadPrompt,
  buildRepairPrompt,
  callAiCoDesigner,
  extractFormaCodeFromResponse,
  runCompileVerifyRepairLoop,
  summarizeParts,
} from '../promptBuilder';

const SAMPLE_CODE = `param plate_w = 54mm [42mm..80mm]
param plate_t = 8mm [4mm..18mm]

part motor_mount = box(plate_w, plate_w, plate_t)
  |> fillet(edges: vertical, r: 5mm)
`;

describe('FORMA_LANGUAGE_SPEC & Ollama Defaults', () => {
  it('documents core Forma DSL units, primitives, pipe ops, and selectors', () => {
    const requiredTokens = [
      'mm',
      'cm',
      'in',
      'deg',
      'param',
      'let',
      'part',
      'fn',
      'for',
      'box',
      'cylinder',
      'sphere',
      'cone',
      'rect',
      'circle',
      'polygon',
      'slot',
      'extrude',
      'revolve',
      'fillet',
      'chamfer',
      'shell',
      'hole',
      'union',
      'cut',
      'intersect',
      'translate',
      'rotate',
      'mirror',
      'scale',
      'linear_pattern',
      'polar_pattern',
      'color',
      'vertical',
      'horizontal',
      '@face(n)',
      '@edge(n)',
    ];

    for (const token of requiredTokens) {
      expect(FORMA_LANGUAGE_SPEC).toContain(token);
    }
  });

  it('documents v0.2 precision features, resilient geometric selectors, custom 2D profiles, and engineering ops', () => {
    const v02Tokens = [
      'edge(near:',
      'face(near:',
      'edges(parallel: Z)',
      'edges(at_z: 10mm)',
      'polyline',
      'corner_r:',
      'rect(w, h, r?, x?, y?)',
      'circle(d, x?, y?)',
      'slot(length, width, x?, y?)',
      'plane: XY|XZ|YZ',
      'origin:',
      'normal:',
      'u_axis:',
      'counterbore_d',
      'counterbore_depth',
      'at: [x, y, z]',
      'extrude_face',
      'loft',
      'import_step',
    ];

    for (const token of v02Tokens) {
      expect(FORMA_LANGUAGE_SPEC).toContain(token);
    }
  });

  it('includes recommended local open-weights Ollama models', () => {
    expect(OLLAMA_RECOMMENDED_MODELS).toContain('qwen3-coder:30b');
    expect(OLLAMA_RECOMMENDED_MODELS).toContain('qwen2.5-coder:7b');
    expect(OLLAMA_RECOMMENDED_MODELS).toContain('gpt-oss:20b');
    expect(OLLAMA_RECOMMENDED_MODELS).toContain('devstral-small-2');
  });
});

describe('buildCadPrompt & Spatial Grounding Sheet', () => {
  it('embeds current code, pinned @face selection, exact min/max/size spatial bounds, semantic faces, and DFM warnings', () => {
    const faceSelection: SelectionTarget = {
      kind: 'face',
      partId: 'part-0',
      partName: 'motor_mount',
      suggestedSelector: 'top',
      exactSelector: '@face(5)',
      semanticSelector: 'top',
      face: {
        index: 5,
        triStart: 0,
        triCount: 12,
        normal: [0, 0, 1],
        centroid: [0, 0, 12],
        geomType: 'PLANE',
        semantic: 'top',
      },
    };

    const result = buildCadPrompt({
      userInstruction: 'Add 4 M3 mounting holes around this face',
      currentCode: SAMPLE_CODE,
      selection: faceSelection,
      partsSummary: [
        {
          name: 'motor_mount',
          min: [-27, -27, 0],
          max: [27, 27, 12],
          size: [54, 54, 12],
          volumeMm3: 22950.5,
          faceCount: 10,
          edgeCount: 24,
          semanticFaces: [
            {
              semantic: 'top',
              faceIndex: 5,
              normal: [0, 0, 1],
              centroid: [0, 0, 12],
              geomType: 'PLANE',
            },
            {
              semantic: 'bottom',
              faceIndex: 0,
              normal: [0, 0, -1],
              centroid: [0, 0, 0],
              geomType: 'PLANE',
            },
          ],
        },
      ],
      dfmWarnings: [
        'Thin wall detected (0.9mm) near boss collar — recommend >= 1.5mm for FDM',
        'Sharp 90deg internal pocket corners may require relief fillets for CNC',
      ],
    });

    // System prompt embeds language spec
    expect(result.systemPrompt).toContain('Forma CAD DSL Reference');
    expect(result.systemPrompt).toContain('@face(n)');

    // User prompt embeds instruction, current code, pinned face details, exact spatial grounding & DFM warnings
    expect(result.userPrompt).toContain('Add 4 M3 mounting holes around this face');
    expect(result.userPrompt).toContain('param plate_w = 54mm [42mm..80mm]');
    expect(result.userPrompt).toContain('motor_mount');
    expect(result.userPrompt).toContain('@face(5)');
    expect(result.userPrompt).toContain('top');
    expect(result.userPrompt).toContain('PLANE');
    expect(result.userPrompt).toContain('[0, 0, 1]');
    expect(result.userPrompt).toContain('[0, 0, 12]');
    expect(result.userPrompt).toContain('X[-27.0..27.0], Y[-27.0..27.0], Z[0.0..12.0]');
    expect(result.userPrompt).toContain('54 × 54 × 12 mm');
    expect(result.userPrompt).toContain('22950.5 mm³');
    expect(result.userPrompt).toContain('10 faces, 24 edges');
    expect(result.userPrompt).toContain('top=@face(5)');
    expect(result.userPrompt).toContain('bottom=@face(0)');
    expect(result.userPrompt).toContain('Thin wall detected (0.9mm)');
    expect(result.userPrompt).toContain('Sharp 90deg internal pocket corners');

    // Clipboard prompt packages both language spec and user context
    expect(result.fullClipboardPrompt).toContain(FORMA_LANGUAGE_SPEC);
    expect(result.fullClipboardPrompt).toContain('X[-27.0..27.0], Y[-27.0..27.0], Z[0.0..12.0]');
    expect(result.fullClipboardPrompt).toContain('@face(5)');
    expect(result.fullClipboardPrompt).toContain('Add 4 M3 mounting holes around this face');
    expect(result.fullClipboardPrompt).toContain('Thin wall detected (0.9mm)');
  });

  it('embeds pinned @edge selection metadata including endpoints accurately', () => {
    const edgeSelection: SelectionTarget = {
      kind: 'edge',
      partId: 'part-0',
      partName: 'enclosure',
      suggestedSelector: '@edge(12)',
      exactSelector: '@edge(12)',
      semanticSelector: 'vertical',
      edge: {
        index: 12,
        points: [45, 30, 0, 45, 30, 28],
        midpoint: [45, 30, 14],
        length: 28,
        geomType: 'LINE',
        semantic: 'vertical',
      },
    };

    const result = buildCadPrompt({
      userInstruction: 'Chamfer this edge by 2mm',
      currentCode: 'part enclosure = box(90mm, 60mm, 28mm)',
      selection: edgeSelection,
      partsSummary: [
        {
          name: 'enclosure',
          size: [90, 60, 28],
          volumeMm3: 151200,
          faceCount: 6,
          edgeCount: 12,
        },
      ],
    });

    expect(result.userPrompt).toContain('enclosure');
    expect(result.userPrompt).toContain('@edge(12)');
    expect(result.userPrompt).toContain('vertical');
    expect(result.userPrompt).toContain('28 mm');
    expect(result.userPrompt).toContain('[45, 30, 14]');
    expect(result.userPrompt).toContain('[45, 30, 0] -> [45, 30, 28]');
    expect(result.userPrompt).not.toContain('Active DFM & Manufacturability Warnings');
  });

  it('injects hitPoint and resilient geometricSelector cleanly for copy-paste precision in buildCadPrompt', () => {
    const edgeSelection: SelectionTarget = {
      kind: 'edge',
      partId: 'part-0',
      partName: 'motor_mount',
      hitPoint: [27, -4.5, 8],
      suggestedSelector: 'edge(near: [27, 0, 8])',
      geometricSelector: 'edge(near: [27, 0, 8])',
      exactSelector: '@edge(14)',
      semanticSelector: 'horizontal',
      edge: {
        index: 14,
        points: [27, -27, 8, 27, 27, 8],
        midpoint: [27, 0, 8],
        length: 54,
        geomType: 'LINE',
        semantic: 'horizontal',
      },
    };

    const result = buildCadPrompt({
      userInstruction: 'Add a 2mm fillet on this edge and an M3 counterbored hole here',
      currentCode: SAMPLE_CODE,
      selection: edgeSelection,
      partsSummary: [
        {
          name: 'motor_mount',
          min: [-27, -27, 0],
          max: [27, 27, 8],
          size: [54, 54, 8],
          volumeMm3: 23328,
          faceCount: 10,
          edgeCount: 24,
        },
      ],
    });

    expect(result.userPrompt).toContain('Exact clicked point: [27, -4.5, 8] mm');
    expect(result.userPrompt).toContain('at: [27, -4.5, 8]');
    expect(result.userPrompt).toContain('Resilient selector: edge(near: [27, 0, 8])');
    expect(result.fullClipboardPrompt).toContain('Exact clicked point: [27, -4.5, 8] mm');
    expect(result.fullClipboardPrompt).toContain('Resilient selector: edge(near: [27, 0, 8])');
  });

  it('handles null selection and empty parts gracefully', () => {
    const result = buildCadPrompt({
      userInstruction: 'Create a simple spacer ring',
      currentCode: '',
      selection: null,
      partsSummary: [],
      dfmWarnings: [],
    });

    expect(result.userPrompt).toContain('None (no specific face/edge pinned');
    expect(result.userPrompt).toContain('No compiled solid parts in scene yet.');
    expect(result.userPrompt).toContain('Create a simple spacer ring');
  });

  it('summarizes TessellatedPart entries with min/max bounds and semantic faces accurately', () => {
    const fakePart: TessellatedPart = {
      id: 'p1',
      name: 'flange',
      color: '#f59e0b',
      opacity: 1,
      positions: new Float32Array(),
      normals: new Float32Array(),
      indices: new Uint32Array(),
      triangleFaceIds: new Int32Array(),
      faces: [
        {
          index: 0,
          triStart: 0,
          triCount: 4,
          normal: [0, 0, -1],
          centroid: [0, 0, 0],
          geomType: 'PLANE',
          semantic: 'bottom',
        },
        {
          index: 3,
          triStart: 4,
          triCount: 8,
          normal: [0, 0, 1],
          centroid: [0, 0, 36],
          geomType: 'PLANE',
          semantic: 'top',
        },
      ],
      edges: [
        {
          index: 0,
          points: [0, 0, 0, 10, 0, 0],
          midpoint: [5, 0, 0],
          length: 10,
          geomType: 'LINE',
        },
        {
          index: 1,
          points: [0, 0, 0, 0, 10, 0],
          midpoint: [0, 5, 0],
          length: 10,
          geomType: 'LINE',
        },
      ],
      bbox: {
        min: [-48, -48, 0],
        max: [48, 48, 36],
        size: [96, 96, 36],
      },
      volumeMm3: 84210.4,
      surfaceAreaMm2: 19200,
    };

    const summary = summarizeParts([fakePart]);
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      name: 'flange',
      size: [96, 96, 36],
      min: [-48, -48, 0],
      max: [48, 48, 36],
      volumeMm3: 84210.4,
      faceCount: 2,
      edgeCount: 2,
    });
    expect(summary[0].semanticFaces).toEqual([
      {
        semantic: 'top',
        faceIndex: 3,
        normal: [0, 0, 1],
        centroid: [0, 0, 36],
        geomType: 'PLANE',
      },
      {
        semantic: 'bottom',
        faceIndex: 0,
        normal: [0, 0, -1],
        centroid: [0, 0, 0],
        geomType: 'PLANE',
      },
    ]);
  });
});

describe('buildRepairPrompt', () => {
  it('constructs a deterministic repair prompt with original goal, failed code, diagnostics, and spatial grounding', () => {
    const repair = buildRepairPrompt(
      'Round top edges by 8mm and hollow the enclosure',
      'part enclosure = box(40mm, 40mm, 10mm) |> fillet(edges: top, r: 8mm)',
      [
        'B-Rep fillet failed on edges: top with radius 8mm (exceeds wall/height clearance)',
        'Unknown argument "openFace" in shell()',
      ],
      [
        {
          name: 'enclosure',
          min: [-20, -20, 0],
          max: [20, 20, 10],
          size: [40, 40, 10],
          volumeMm3: 16000,
          faceCount: 6,
          edgeCount: 12,
        },
      ]
    );

    expect(repair.systemPrompt).toContain('Forma CAD DSL Reference');
    expect(repair.userPrompt).toContain('Round top edges by 8mm and hollow the enclosure');
    expect(repair.userPrompt).toContain('fillet(edges: top, r: 8mm)');
    expect(repair.userPrompt).toContain('B-Rep fillet failed on edges: top with radius 8mm');
    expect(repair.userPrompt).toContain('Unknown argument "openFace" in shell()');
    expect(repair.userPrompt).toContain('X[-20.0..20.0], Y[-20.0..20.0], Z[0.0..10.0]');
    expect(repair.userPrompt).toContain('Deterministic B-Rep Repair Checklist');
    expect(repair.fullClipboardPrompt).toContain('B-Rep fillet failed');
  });
});

describe('extractFormaCodeFromResponse', () => {
  it('extracts code from a fenced ```forma block with surrounding prose', () => {
    const raw = `Sure! Here is your updated parametric bracket with M3 holes:

\`\`\`forma
param w = 60mm [40mm..100mm]
part bracket = box(w, 40mm, 10mm)
  |> fillet(edges: vertical, r: 4mm)
\`\`\`

Let me know if you want countersinks too!`;

    expect(extractFormaCodeFromResponse(raw)).toBe(
      `param w = 60mm [40mm..100mm]\npart bracket = box(w, 40mm, 10mm)\n  |> fillet(edges: vertical, r: 4mm)`
    );
  });

  it('extracts code from an untagged ``` code block', () => {
    const raw = `Updated model:
\`\`\`
let base = cylinder(d: 40mm, h: 10mm)
part hub = base |> chamfer(edges: top, d: 1mm)
\`\`\`
Done.`;

    expect(extractFormaCodeFromResponse(raw)).toBe(
      `let base = cylinder(d: 40mm, h: 10mm)\npart hub = base |> chamfer(edges: top, d: 1mm)`
    );
  });

  it('prefers ```forma block when multiple code blocks exist in one response', () => {
    const raw = `Old snippet:
\`\`\`text
box(10, 10, 10)
\`\`\`

Complete updated file:
\`\`\`forma
param d = 30mm [15mm..60mm]
part ring = cylinder(d: d, h: 8mm)
  |> cut(cylinder(d: d - 10mm, h: 12mm) |> translate(z: -2mm))
\`\`\``;

    expect(extractFormaCodeFromResponse(raw)).toBe(
      `param d = 30mm [15mm..60mm]\npart ring = cylinder(d: d, h: 8mm)\n  |> cut(cylinder(d: d - 10mm, h: 12mm) |> translate(z: -2mm))`
    );
  });

  it('returns raw .forma code cleanly when no fences are present', () => {
    const raw = `// Parametric spacer\nparam od = 24mm [12mm..48mm]\npart spacer = cylinder(d: od, h: 6mm)\n`;
    expect(extractFormaCodeFromResponse(raw)).toBe(
      `// Parametric spacer\nparam od = 24mm [12mm..48mm]\npart spacer = cylinder(d: od, h: 6mm)`
    );
  });

  it('handles unclosed code fences gracefully', () => {
    const raw = `\`\`\`forma\nparam h = 20mm [10mm..50mm]\npart post = cylinder(d: 12mm, h: h)`;
    expect(extractFormaCodeFromResponse(raw)).toBe(
      `param h = 20mm [10mm..50mm]\npart post = cylinder(d: 12mm, h: h)`
    );
  });

  it('strips conversational preamble/epilogue around unfenced code', () => {
    const raw = `Here is the updated Forma script with a 2.5mm shell:

param wall = 2.5mm [1.5mm..5mm]
part case = box(80mm, 50mm, 25mm)
  |> shell(thickness: wall, open: top)

Let me know if you want mounting bosses added!`;

    expect(extractFormaCodeFromResponse(raw)).toBe(
      `param wall = 2.5mm [1.5mm..5mm]\npart case = box(80mm, 50mm, 25mm)\n  |> shell(thickness: wall, open: top)`
    );
  });

  it('returns empty string for empty input', () => {
    expect(extractFormaCodeFromResponse('   \n  ')).toBe('');
  });
});

describe('callAiCoDesigner', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls Gemini REST endpoint and extracts fenced .forma code', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: '```forma\npart cube = box(20mm, 20mm, 20mm)\n```' }],
            },
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await callAiCoDesigner(
      { provider: 'gemini', apiKey: 'test-gem-key', model: 'gemini-2.5-flash' },
      'SYSTEM',
      'USER'
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(url).not.toContain('key=');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('test-gem-key');
    expect(init.method).toBe('POST');
    expect(res.code).toBe('part cube = box(20mm, 20mm, 20mm)');
  });

  it('calls OpenAI-compatible /chat/completions endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: '```forma\npart pin = cylinder(d: 6mm, h: 25mm)\n```',
            },
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await callAiCoDesigner(
      { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' },
      'SYS',
      'USR'
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    expect(JSON.parse(String(init.body)).temperature).toBe(0.2);
    expect(res.code).toBe('part pin = cylinder(d: 6mm, h: 25mm)');
  });

  it('omits temperature for OpenAI reasoning models (o1, o3-mini, o4-mini) to avoid HTTP 400', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: '```forma\npart boss = cylinder(d: 12mm, h: 10mm)\n```',
            },
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    for (const reasoningModel of ['o1', 'o3-mini', 'o4-mini']) {
      fetchMock.mockClear();
      const res = await callAiCoDesigner(
        { provider: 'openai', apiKey: 'sk-test', model: reasoningModel },
        'SYS',
        'USR'
      );
      expect(res.code).toBe('part boss = cylinder(d: 12mm, h: 10mm)');
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const parsedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(parsedBody).not.toHaveProperty('temperature');
    }
  });

  it('calls Local Ollama /api/chat endpoint without requiring an API key', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        message: {
          content: 'part orb = sphere(r: 15mm)',
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await callAiCoDesigner(
      { provider: 'ollama', apiKey: '', model: 'qwen3-coder:30b' },
      'SYS',
      'USR'
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:11434/api/chat');
    expect(JSON.parse(String(init.body)).stream).toBe(false);
    expect(JSON.parse(String(init.body)).model).toBe('qwen3-coder:30b');
    expect(res.code).toBe('part orb = sphere(r: 15mm)');
  });

  it('throws a clear error when Gemini API key is missing', async () => {
    await expect(
      callAiCoDesigner(
        { provider: 'gemini', apiKey: '', model: 'gemini-2.5-flash' },
        'SYS',
        'USR'
      )
    ).rejects.toThrow(/Gemini API key is required/i);
  });
});

describe('runCompileVerifyRepairLoop', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('self-heals a failed pass 1 kernel build on pass 2 and reports progress events', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: {
            content: '```forma\npart bracket = box(40mm, 40mm, 6mm) |> fillet(edges: top, r: 9mm)\n```',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: {
            content: '```forma\npart bracket = box(40mm, 40mm, 6mm) |> fillet(edges: top, r: 1.5mm)\n```',
          },
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const verifyCode = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        diagnostics: ['Fillet radius 9mm exceeds part thickness 6mm'],
        partCount: 0,
      })
      .mockResolvedValueOnce({
        ok: true,
        diagnostics: [],
        partCount: 1,
      });

    const phases: string[] = [];
    const result = await runCompileVerifyRepairLoop({
      config: { provider: 'ollama', apiKey: '', model: 'qwen2.5-coder:7b' },
      promptInput: {
        userInstruction: 'Round the top edges of the bracket',
        currentCode: SAMPLE_CODE,
        selection: null,
        partsSummary: [
          {
            name: 'motor_mount',
            min: [-27, -27, 0],
            max: [27, 27, 8],
            size: [54, 54, 8],
            volumeMm3: 22950,
            faceCount: 10,
            edgeCount: 24,
          },
        ],
      },
      verifyCode,
      maxPasses: 3,
      onProgress: (ev) => phases.push(`${ev.pass}:${ev.phase}`),
    });

    expect(result.ok).toBe(true);
    expect(result.passesUsed).toBe(2);
    expect(result.partCount).toBe(1);
    expect(result.code).toContain('r: 1.5mm');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(verifyCode).toHaveBeenCalledTimes(2);
    expect(phases).toEqual([
      '1:generating',
      '1:compiling',
      '1:failed',
      '2:repairing',
      '2:compiling',
      '2:verified',
    ]);

    // Confirm pass 2 sent the kernel error and spatial grounding sheet in the repair prompt
    const secondBody = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    const repairUserMsg = secondBody.messages[1].content as string;
    expect(repairUserMsg).toContain('Fillet radius 9mm exceeds part thickness 6mm');
    expect(repairUserMsg).toContain('X[-27.0..27.0], Y[-27.0..27.0], Z[0.0..8.0]');
  });

  it('stops after max 3 passes and returns latest diagnostics if build never succeeds', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        message: { content: '```forma\npart broken = box(10mm, 10mm, 10mm) |> shell(thickness: 9mm, open: top)\n```' },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const verifyCode = vi.fn().mockResolvedValue({
      ok: false,
      diagnostics: ['Shell thickness 9mm collapses solid'],
      partCount: 0,
    });

    const result = await runCompileVerifyRepairLoop({
      config: { provider: 'ollama', apiKey: '', model: 'devstral-small-2' },
      promptInput: {
        userInstruction: 'Shell the box',
        currentCode: '',
        selection: null,
        partsSummary: [],
      },
      verifyCode,
      maxPasses: 3,
    });

    expect(result.ok).toBe(false);
    expect(result.passesUsed).toBe(3);
    expect(result.diagnostics).toContain('Shell thickness 9mm collapses solid');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(verifyCode).toHaveBeenCalledTimes(3);
  });

  it('treats 0 compiled parts as a repairable failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: '```forma\nlet only_helper = box(20mm, 20mm, 10mm)\n```' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: '```forma\npart fixed = box(20mm, 20mm, 10mm)\n```' },
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const verifyCode = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, diagnostics: [], partCount: 0 })
      .mockResolvedValueOnce({ ok: true, diagnostics: [], partCount: 1 });

    const result = await runCompileVerifyRepairLoop({
      config: { provider: 'ollama', apiKey: '', model: 'gpt-oss:20b' },
      promptInput: {
        userInstruction: 'Create a 20x20x10 block',
        currentCode: '',
        selection: null,
        partsSummary: [],
      },
      verifyCode,
    });

    expect(result.ok).toBe(true);
    expect(result.passesUsed).toBe(2);
    expect(result.code).toBe('part fixed = box(20mm, 20mm, 10mm)');
  });
});
