# Forma v1.0 — Local-First Bidirectional 3D B-Rep CAD Studio

**Forma** unites the speed of AI-assisted 3D building with the analytical precision, deterministic B-Rep kernel, photoreal rendering, finite-element physics, and Git-native testability of an industry-leading mechanical CAD studio. Every design is a clean, unit-aware `.forma` script compiled locally in your browser by **OpenCASCADE WASM**—while every face click, multi-edge fillet drag, constrained 2D sketch, and 3D gizmo edit surgically rewrites clean, Git-diffable code in real time.

---

## Key Capabilities (v1.0)

### 1. Precision Analytical B-Rep, Sheet-Metal & Mold Kernel (100% Local OpenCASCADE WASM)
- **True Analytical B-Rep Kernel** running inside a Web Worker with an **incremental LRU solid + mesh build cache** (**~21× hot rebuild speedup**).
- **SolidWorks / Fusion 360 / Inventor Pro Features:**
  - `fillet` (constant & **variable-radius tapered** `r_start`/`r_end`), `chamfer`, `shell`, `hole` (exact 3D `at: [x,y,z]`, through/blind, **counterbore**, **countersink**), **seam-free `extrude_face`** (coplanar domain unification), `loft`, `sweep`, `revolve`, `union`/`cut`/`intersect`, `mirror`, `linear_pattern`, `polar_pattern`, `grid_pattern`, `split_body`.
  - **Sheet Metal (`src/kernel/proOps.ts`, `src/export/flatPattern.ts`):** `sheet_metal(thickness, base_w, base_d, flange_h, bend_r, sides: "L" | "U" | "tray")` with concentric bend arcs + **1:1 mm Unfolded Flat-Pattern SVG & AutoCAD R12 DXF** (`CUT_OUTLINE` + dashed press-brake `BEND_LINES`, K-factor & bend deduction).
  - **Plastic & Injection Molding (`src/kernel/moldOps.ts`):** `|> draft(angle: 3deg, pull: Z)` analytical B-Rep draft angles, parametric cantilevered `snap_hook(...)` clips, and interlocking `enclosure_lip(...)` perimeter rims with clearance grooves.
  - **3D Text, Springs & ISO Threads:** `text_3d` / `text_emboss`, `helix` 3D swept coil springs, and continuous ISO 68-1 60° `thread`.
  - **Standard Mechanical Hardware Library (`src/kernel/stdParts.ts`):** analytical involute `spur_gear`, ISO `hex_bolt` & `hex_nut`, `bearing`, `nema_mount_holes`, `tube`, `washer`, `rib`.
- **Resilient Selectors & Tangent-Chain Loops:** `chain(near: [x, y, z])` G1 tangent-loop propagation, multi-edge arrays `[edge(near: ...), ...]`, `edge(near: ...)`, `face(near: ...)`, `edges(parallel: Z)`, `edges(at_z: ...)`, semantic selectors (`top`, `bottom`, `vertical`, `all`), sharp/smooth/seam dihedral edge classification, and drag-and-drop `import_step("part.step")`.

### 2. Plasticity / Fusion Direct Modeling & Pro 2D Constrained Sketcher
- **Multi-Select & Tangent Loop Picking:** `Shift+Click` to select multiple sharp edges or faces; **Double-Click** any sharp edge to highlight and select its entire tangent-continuous perimeter loop (`chain(near: ...)`). Hidden cylinder seams and already-filleted tangent lines never steal clicks.
- **Interactive 3D Gizmos:**
  - **3D Edge Fillet (`F`) & Chamfer (`K`) Drag Handles** with live translucent 3D ribbon preview
  - **3D Move (`G`)** RGB arrows (`0.5mm` / `Shift 0.1mm`) & **3D Rotate (`R`)** RGB rings (`5°` / `Shift 1°`)
  - **Push/Pull (`E`)** amber face normal arrow with live 3D extrusion prism preview
- **Pro 2D Constrained Sketcher (`S`):** Lines (`L`), Rectangles (`R`), Circles (`C`), Slots (`O`), Polygons (`P`), Smooth Catmull-Rom Splines (`B`), 3-Point Arcs (`A`), Construction toggle (`X`), Click-to-edit live mm dimensions, **Sketch Revolve (360° / partial)**, analytic **Levenberg-Marquardt 2D Constraint Solver** (10 constraint types + Offset/Mirror/DOF), and **Calibrated 2-Point Reference Image Underlay** for tracing photos/datasheets at exact 1:1 mm scale.
- **Zero-Clutter Studio UX:** Slim 2-stage 34px floating pill, native **Right-Click CAD Context Menu**, **Visual Feature Tree** with Duplicate (`⌘D`), Mirror & Suppress/Restore, **Design Table Configurations (`// @config`)**, **Command Palette (`⌘K`)**, **3D Tape Measure (`M`)**, **Multi-File Imports (`import "./part.forma" as alias`)**, **Local Git Folder Sync**, and **Zero-Backend Shareable URL Links (`#code=...`)**.

### 3. KeyShot-Grade PBR Materials, Persistent Assemblies & Hardware Unit Tests
- **Unified 10-Material Engine (`src/analysis/materials.ts`):** `|> material("al6061" | "steel304" | "ti64" | "brass" | "copper" | "carbon" | "acrylic" | "pla" | "petg" | "abs")` drives **KeyShot-grade `MeshPhysicalMaterial` PBR rendering** (metallic reflections, clearcoat, crystal-clear acrylic transparency), **mixed-material DFM mass/COM/cost**, AND **per-part FEA yield/modulus** from one line.
- **Declarative Persistent Parametric Mates:** `|> sit_on(anchor, offset: 0mm)`, `|> align_xy(anchor)`, `|> mate_center(anchor)`, and `|> mate_flush(anchor, face: ...)` keep multi-part assemblies locked flush automatically as upstream sliders change.
- **Hardware Unit Tests ("Jest for CAD" — `src/analysis/assertions.ts`):** Write `// @assert mass < 100g`, `// @assert collisions == 0`, `// @assert fits_build_plate == true`, `// @assert safety_factor >= 2.0`, or `// @assert clearance(a, b) >= 0.15mm` directly inside `.forma`—verified live in the studio AND enforced with CI exit codes in `forma check`.
- **3-Axis Cross-Section (`X | Y | Z` + Flip) & 1-Click HD Studio PNG Snapshot** right inside the 3D viewport.

### 4. Genuine 3D Volumetric Voxel-FEM, Wall-Thickness, Rigid-Body Physics & ISO Blueprints
- **3D Linear-Elastic Volumetric H8 Voxel-FEM Solver (`src/analysis/femSolver.ts`):** Pure-TypeScript `24×24` isoparametric hexahedral brick finite-element solver (`EbE 3×3 Block-Jacobi PCG`) solving `K·u = f` locally in ~12–40 ms—computing true 3D Von Mises stress tensors, Safety Factors, and **live 60fps exaggerated 3D structural bending deformation** directly in the viewport!
- **Exact Ray-Cast 3D Wall-Thickness Analyzer (`src/analysis/wallThickness.ts`):** Flat-BVH Möller–Trumbore raycasting measuring local wall thickness across complex housings/shells to highlight thin-wall failure zones (`< 1.2 mm`) in crimson red.
- **60fps Rigid-Body Drop/Tilt Physics (`src/sim/physics.ts`) & Mechanism Motion Simulator (`src/sim/motion.ts`):** Gravity drop, bounce, Coulomb friction, tilt-table tip-over torque, static COM support-polygon stability margin, and auto-detected meshing spur gear trains.
- **ISO 5457 / ISO 6433 Multi-View Engineering Blueprints (`src/export/drawingSheet.ts`):** A4 landscape third-angle projection (Top, Front, Right, Isometric) with **auto-placed non-overlapping BOM Balloon Callouts (`① ② ③`)**, material BOM table, SVG download, and Print-to-PDF.
- **6 Fabrication Export Formats:** Exact B-Rep **STEP**, colored multi-part **3MF**, binary watertight **STL**, 1:1 mm **2D SVG & AutoCAD R12 DXF**, and unfolded **Sheet-Metal Flat-Pattern SVG & DXF**.

### 5. Local Hardware CI/CD CLI, Stdio MCP Server & Small-Model AI Co-Designer
```bash
# Build standalone Node CLI + MCP binaries
npm run build:cli

# Hardware CI gate (exits 0 on valid B-Rep + all // @assert passing, 1 otherwise)
npm run cli -- check my_assembly.forma --material al6061 --json

# Batch export all fabrication formats from one build
npm run cli -- export my_assembly.forma --step out.step --3mf out.3mf --stl out.stl --dxf out.dxf
```

Connect **any** MCP-compatible AI agent to `dist-cli/forma-mcp.mjs`, or use the built-in **AI Co-Designer** with **Local Ollama** (`qwen3-coder:30b`, `qwen2.5-coder:7b`, `gpt-oss:20b`), **Google Gemini**, **OpenAI-compatible APIs**, or zero-key **Agent Bridge**—backed by Spatial Grounding + a local 3-pass OpenCASCADE Compile-Verify-Repair loop.

---

## Quick Start, Verification & Static Deployment

```bash
npm install
npm run dev                  # Local studio at http://127.0.0.1:5173/
npm test                     # Full unit, WASM B-Rep, 3D FEM, fuzz & scale stress suite
npm run build                # Strict TypeScript check + production Vite bundle
npm run build:cli            # Standalone Node CLI + Stdio MCP Server
node scripts/e2e-chaos-qa.mjs --url http://127.0.0.1:5173/  # 8-stage live Chrome E2E chaos suite
```

**1-Click Static Deploy (100% client-side, zero backend):**
- **Vercel:** `vercel.json` preconfigures `COOP`/`COEP` headers for OpenCASCADE WASM.
- **Cloudflare Pages / Netlify:** `public/_headers` preconfigures `COOP`/`COEP` headers (`npm run build` → `dist`).
