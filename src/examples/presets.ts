export interface CadPreset {
  id: string;
  name: string;
  subtitle: string;
  code: string;
}

export const CAD_PRESETS: CadPreset[] = [
  {
    id: 'motor-mount',
    name: 'NEMA-17 Motor Mount',
    subtitle: 'Parametric CNC bracket with fillets & bolt circle',
    code: `// Forma — Parametric NEMA-17 Stepper Motor Mount
// Edit values here, switch Variants above, drag sliders, or click faces/edges in 3D!
// @config NEMA-17: plate_w=54mm, plate_t=8mm, corner_r=5mm, pilot_d=23mm, bolt_span=31mm, bolt_d=3.4mm, edge_f=1.4mm
// @config Compact: plate_w=44mm, plate_t=6mm, corner_r=4mm, pilot_d=20mm, bolt_span=26mm, bolt_d=3mm, edge_f=1mm
// @config HeavyDuty: plate_w=68mm, plate_t=14mm, corner_r=7mm, pilot_d=26mm, bolt_span=38mm, bolt_d=4.5mm, edge_f=1.6mm
// @assert fits_build_plate == true
// @assert mass < 120g

param plate_w   = 54mm   [42mm..80mm]
param plate_t   = 8mm    [4mm..18mm]
param corner_r  = 5mm    [1mm..12mm]
param pilot_d   = 23mm   [16mm..32mm]
param bolt_span = 31mm   [24mm..42mm]
param bolt_d    = 3.4mm  [2.5mm..6mm]
param edge_f    = 1.4mm  [0.4mm..3mm]

let half = bolt_span / 2

// Base mounting plate with rounded corners
let plate = box(plate_w, plate_w, plate_t)
  |> fillet(edges: vertical, r: corner_r)

// Raised centering collar on top face
let collar = cylinder(d: pilot_d + 8mm, h: plate_t + 4mm)

// Center pilot bore
let pilot_bore = cylinder(d: pilot_d, h: plate_t + 10mm)
  |> translate(z: -2mm)

// 4 corner M3 mounting holes
let bolts = cylinder(d: bolt_d, h: plate_t + 6mm)
  |> translate(x: half, y: half, z: -2mm)
  |> union(cylinder(d: bolt_d, h: plate_t + 6mm) |> translate(x: -half, y: half, z: -2mm))
  |> union(cylinder(d: bolt_d, h: plate_t + 6mm) |> translate(x: half, y: -half, z: -2mm))
  |> union(cylinder(d: bolt_d, h: plate_t + 6mm) |> translate(x: -half, y: -half, z: -2mm))

part motor_mount = plate
  |> union(collar)
  |> cut(pilot_bore)
  |> cut(bolts)
  |> fillet(edges: top, r: edge_f)
  |> color("#5b8def")
`,
  },
  {
    id: 'electronics-enclosure',
    name: 'IoT Electronics Case',
    subtitle: 'Shelled enclosure with standoffs & USB cutout',
    code: `// Parametric Shelled Electronics Enclosure
param length    = 90mm  [50mm..160mm]
param width     = 60mm  [40mm..120mm]
param height    = 28mm  [16mm..60mm]
param wall      = 2.5mm [1.5mm..5mm]
param corner_r  = 7mm   [2mm..16mm]
param usb_w     = 12mm  [8mm..20mm]
param usb_h     = 7mm   [4mm..12mm]

// Outer body shelled from the top face
let body = box(length, width, height)
  |> fillet(edges: vertical, r: corner_r)
  |> fillet(edges: bottom, r: 2.5mm)
  |> shell(thickness: wall, open: top)

// USB-C port cutout on the right wall
let usb_cut = box(wall * 4, usb_w, usb_h)
  |> translate(x: length / 2, z: wall + 5mm)

// Internal PCB mounting standoffs
let sx = length / 2 - 12mm
let sy = width / 2 - 10mm
fn standoff(px, py) {
  cylinder(d: 7mm, h: 8mm)
    |> cut(cylinder(d: 2.8mm, h: 9mm))
    |> translate(x: px, y: py, z: wall)
}

let standoffs = standoff(sx, sy)
  |> union(standoff(-sx, sy))
  |> union(standoff(sx, -sy))
  |> union(standoff(-sx, -sy))

part enclosure = body
  |> cut(usb_cut)
  |> union(standoffs)
  |> color("#38bdf8")
`,
  },
  {
    id: 'pipe-flange',
    name: 'Bolted Pipe Flange',
    subtitle: 'Industrial flange with polar bolt pattern',
    code: `// Parametric Bolted Pipe Flange
param flange_d  = 96mm  [60mm..150mm]
param flange_t  = 12mm  [6mm..24mm]
param pipe_od   = 44mm  [26mm..70mm]
param pipe_id   = 34mm  [18mm..60mm]
param neck_h    = 36mm  [15mm..70mm]
param bolt_n    = 6     [4..12, step: 1]
param bolt_d    = 8.5mm [4mm..14mm]

let disk = cylinder(d: flange_d, h: flange_t)
let neck = cylinder(d: pipe_od, h: neck_h)
let bore = cylinder(d: pipe_id, h: neck_h + 6mm)
  |> translate(z: -3mm)

let bolt_ring_r = (flange_d + pipe_od) / 4

let bolt_holes = cylinder(d: bolt_d, h: flange_t + 6mm)
  |> translate(z: -3mm)
  |> polar_pattern(count: bolt_n, radius: bolt_ring_r)

part flange = disk
  |> union(neck)
  |> cut(bore)
  |> cut(bolt_holes)
  |> chamfer(edges: top, d: 1.5mm)
  |> color("#f59e0b")
`,
  },
  {
    id: 'heatsink',
    name: 'Extruded Heat Sink',
    subtitle: 'Linear fin array with thermal base plate',
    code: `// Parametric Aluminum Heat Sink
param width     = 76mm  [40mm..120mm]
param depth     = 60mm  [30mm..100mm]
param base_h    = 8mm   [4mm..16mm]
param fin_h     = 26mm  [10mm..50mm]
param fin_t     = 2.6mm [1.5mm..5mm]
param fin_count = 9     [4..15, step: 1]

let pitch = (width - fin_t - 4mm) / (fin_count - 1)
let start_x = -(width - fin_t - 4mm) / 2

let base = box(width, depth, base_h)
  |> chamfer(edges: bottom, d: 1.5mm)

let fins = box(fin_t, depth, fin_h)
  |> translate(x: start_x, z: base_h)
  |> linear_pattern(count: fin_count, dx: pitch)

part heatsink = base
  |> union(fins)
  |> color("#94a3b8")
`,
  },
  {
    id: 'hex-assembly',
    name: 'Multi-Part Hex Bolt & Washer',
    subtitle: '2-part assembly with distinct colors & materials',
    code: `// Multi-Part Assembly: Hex Bolt + Chamfered Washer
param head_r   = 13mm  [8mm..22mm]
param head_h   = 9mm   [5mm..16mm]
param shaft_d  = 12mm  [6mm..20mm]
param shaft_l  = 34mm  [16mm..60mm]
param washer_d = 28mm  [18mm..42mm]

part hex_bolt = polygon(sides: 6, r: head_r)
  |> extrude(head_h)
  |> chamfer(edges: top, d: 1.2mm)
  |> union(
       cylinder(d: shaft_d, h: shaft_l)
         |> translate(z: -shaft_l)
         |> chamfer(edges: bottom, d: 1.2mm)
     )
  |> translate(z: 10mm)
  |> color("#60a5fa")

part washer = cylinder(d: washer_d, h: 3.5mm)
  |> cut(cylinder(d: shaft_d + 1.5mm, h: 6mm) |> translate(z: -1mm))
  |> chamfer(edges: top, d: 0.7mm)
  |> translate(z: 2mm)
  |> color("#fbbf24")
`,
  },
  {
    id: 'lofted-duct',
    name: 'Lofted Fan Nozzle',
    subtitle: 'Smooth square-to-round B-Rep loft with flange & counterbores',
    code: `// Parametric Lofted 40mm Cooling Fan Duct
param base_w    = 44mm  [32mm..80mm]
param flange_t  = 5mm   [3mm..12mm]
param nozzle_d  = 24mm  [14mm..46mm]
param duct_h    = 36mm  [18mm..70mm]
param wall      = 2.2mm [1.4mm..4mm]
param bolt_span = 32mm  [24mm..64mm]

let half = bolt_span / 2

// Mounting flange with rounded corners
let flange = rect(w: base_w, h: base_w, r: 4mm)
  |> extrude(h: flange_t)

// Smooth analytical square-to-circle B-Rep loft
let outer_loft = rect(w: base_w - 6mm, h: base_w - 6mm, r: 4mm)
  |> loft(circle(d: nozzle_d), h: duct_h)
  |> translate(z: flange_t)

let inner_loft = rect(w: base_w - 6mm - wall * 2, h: base_w - 6mm - wall * 2, r: 3mm)
  |> loft(circle(d: nozzle_d - wall * 2), h: duct_h + flange_t + 2mm)
  |> translate(z: -1mm)

part fan_duct = flange
  |> union(outer_loft)
  |> cut(inner_loft)
  |> hole(d: 3.4mm, at: [half, half, flange_t], face: top, through: true, counterbore_d: 6.2mm, counterbore_depth: 2.2mm)
  |> hole(d: 3.4mm, at: [-half, half, flange_t], face: top, through: true, counterbore_d: 6.2mm, counterbore_depth: 2.2mm)
  |> hole(d: 3.4mm, at: [half, -half, flange_t], face: top, through: true, counterbore_d: 6.2mm, counterbore_depth: 2.2mm)
  |> hole(d: 3.4mm, at: [-half, -half, flange_t], face: top, through: true, counterbore_d: 6.2mm, counterbore_depth: 2.2mm)
  |> color("#38bdf8")
`,
  },
  {
    id: 'gusset-bracket',
    name: 'Custom L-Gusset Bracket',
    subtitle: 'Custom 2D polyline profile + counterbored mounting holes',
    code: `// Custom Structural L-Gusset Bracket (2D Polyline on XZ + Counterbores)
param length   = 64mm  [40mm..120mm]
param height   = 52mm  [32mm..100mm]
param width    = 32mm  [18mm..64mm]
param wall     = 8mm   [5mm..16mm]
param corner_r = 4mm   [1mm..8mm]

// Custom L-profile sketched on XZ plane and extruded symmetrically
let profile = polyline([
  [0mm, 0mm],
  [length, 0mm],
  [length, wall],
  [wall + 14mm, wall],
  [wall, wall + 14mm],
  [wall, height],
  [0mm, height]
], corner_r: corner_r)

part gusset = profile
  |> extrude(h: width, plane: XZ, center: true)
  |> hole(d: 5.5mm, at: [length - 14mm, 0mm, wall], face: top, through: true, counterbore_d: 10mm, counterbore_depth: 3.5mm)
  |> hole(d: 5.5mm, at: [0mm, 0mm, height - 14mm], face: left, through: true)
  |> fillet(edges: edges(parallel: Y), r: 1.5mm)
  |> color("#10b981")
`,
  },
  {
    id: 'spur-gearbox',
    name: 'Meshing Spur Gearbox',
    subtitle: 'True involute spur gears + 608 bearings + baseplate assembly',
    code: `// Multi-Part Involute Spur Gearbox Assembly
// Try DFM -> Exploded View & Assembly Clearance Checker!
param module_mm = 2mm   [1.5mm..3mm, step: 0.25mm]
param z_drive   = 16    [12..24, step: 1]
param z_driven  = 24    [16..36, step: 1]
param gear_t    = 8mm   [5mm..16mm]

let center_dist = module_mm * (z_drive + z_driven) / 2
let phase_deg   = 180deg / z_driven

part baseplate = rect(w: center_dist + 44mm, h: 48mm, r: 8mm)
  |> extrude(h: 6mm)
  |> translate(x: center_dist / 2)
  |> cut(cylinder(d: 22.2mm, h: 10mm) |> translate(z: -2mm))
  |> cut(cylinder(d: 22.2mm, h: 10mm) |> translate(x: center_dist, z: -2mm))
  |> color("#475569")

part bearing_drive = bearing("608")
  |> translate(z: 0mm)
  |> color("#94a3b8")

part bearing_driven = bearing("608")
  |> translate(x: center_dist, z: 0mm)
  |> color("#94a3b8")

part drive_gear = spur_gear(teeth: z_drive, module: module_mm, thickness: gear_t, bore_d: 8mm)
  |> translate(z: 8mm)
  |> color("#4f8ef7")

part driven_gear = spur_gear(teeth: z_driven, module: module_mm, thickness: gear_t, bore_d: 8mm)
  |> rotate(z: phase_deg)
  |> translate(x: center_dist, z: 8mm)
  |> color("#f59e0b")
`,
  },
  {
    id: 'swept-handle',
    name: '3D Swept Grab Handle',
    subtitle: 'Tubular 3D path sweep with mounting flanges & ribs',
    code: `// Parametric 3D Swept Tubular Grab Handle
param span    = 110mm [70mm..180mm]
param height  = 38mm  [24mm..70mm]
param tube_d  = 12mm  [8mm..20mm]
param bend_r  = 12mm  [6mm..20mm]

let half = span / 2

let bar = circle(d: tube_d)
  |> sweep(
       path: [
         [-half, 0mm, 4mm],
         [-half, 0mm, height],
         [half, 0mm, height],
         [half, 0mm, 4mm]
       ],
       bend_r: bend_r
     )

let foot_l = cylinder(d: 28mm, h: 6mm)
  |> translate(x: -half)
  |> hole(d: 5.5mm, at: [-half - 8mm, 0mm, 6mm], face: top, through: true)

let foot_r = cylinder(d: 28mm, h: 6mm)
  |> translate(x: half)
  |> hole(d: 5.5mm, at: [half + 8mm, 0mm, 6mm], face: top, through: true)

part handle = bar
  |> union(foot_l)
  |> union(foot_r)
  |> color("#ec4899")
`,
  },
  {
    id: 'sheet-metal-bracket',
    name: 'Sheet-Metal U-Bracket',
    subtitle: 'Bent sheet metal with 3D embossed text & rectangular vent grid',
    code: `// Parametric Sheet-Metal U-Channel with 3D Embossed Text & Vent Grid
// @config Standard: base_w=68mm, base_d=44mm, flange_h=22mm, thickness=2mm
// @config TallTray: base_w=80mm, base_d=52mm, flange_h=34mm, thickness=2.5mm
param base_w    = 68mm  [48mm..110mm]
param base_d    = 44mm  [30mm..80mm]
param flange_h  = 18mm  [12mm..48mm]
param thickness = 2mm   [1.2mm..4mm]

let chassis = sheet_metal(
  thickness: thickness,
  base_w: base_w,
  base_d: base_d,
  flange_h: flange_h,
  sides: "U"
)

let vents = box(6mm, 4mm, thickness + 4mm)
  |> translate(z: -1mm)
  |> grid_pattern(cols: 4, rows: 2, dx: 11mm, dy: 10mm, center: true)
  |> translate(y: -6mm)

let label = text_3d("FORMA", size: 6mm, depth: 1.4mm)
  |> translate(x: -1mm, y: 11mm, z: thickness - 0.2mm)

part bracket = chassis
  |> cut(vents)
  |> union(label)
  |> color("#38bdf8")
`,
  },
  {
    id: 'threaded-spring',
    name: 'ISO Thread & Spring',
    subtitle: 'Continuous helical M10 ISO thread + 3D compression spring assembly',
    code: `// Continuous 3D Helical ISO 68-1 Screw Thread + Helical Coil Spring
param bolt_d   = 10mm  [8mm..16mm]
param pitch    = 1.5mm [1mm..2.5mm]
param thread_l = 16mm  [10mm..28mm]
param spring_r = 9mm   [7mm..16mm]

part threaded_stud = thread(d: bolt_d, pitch: pitch, length: thread_l)
  |> union(polygon(sides: 6, r: bolt_d * 0.9) |> extrude(h: 6mm) |> translate(z: -6mm))
  |> color("#60a5fa")

part coil_spring = helix(radius: spring_r, pitch: 4mm, turns: 3, wire_d: 1.8mm)
  |> translate(z: 2mm)
  |> color("#f59e0b")
`,
  },
  {
    id: 'pbr-optical-housing',
    name: 'PBR Optical Sensor Pod',
    subtitle: 'Al 6061 + Brass + 304 SS + Clear Acrylic with persistent mates & hardware asserts',
    code: `// Multi-Material PBR Assembly with Persistent Mates & Hardware Unit Tests
// Drag base_h and watch the brass bushing, lens ring, and acrylic dome stay locked flush!
// @assert fits_build_plate == true
// @assert part_count == 4
// @assert collisions == 0
param pod_w   = 56mm [44mm..80mm]
param base_h  = 16mm [10mm..32mm]
param lens_d  = 24mm [16mm..34mm]
param lid_t   = 3mm  [2mm..6mm]

part housing_base = box(pod_w, pod_w, base_h)
  |> fillet(edges: vertical, r: 6mm)
  |> shell(thickness: 3mm, open: top)
  |> hole(d: lens_d + 4mm, at: [0mm, 0mm, 0mm], face: bottom, through: true)
  |> material("al6061")

part brass_bushing = tube(od: lens_d + 4mm, id: lens_d - 2mm, h: 6mm)
  |> align_xy(housing_base)
  |> translate(z: 3mm)
  |> material("brass")

part retention_ring = tube(od: lens_d + 10mm, id: lens_d, h: 4mm)
  |> align_xy(housing_base)
  |> sit_on(housing_base, offset: 0.2mm)
  |> material("steel304")

part optical_window = box(pod_w - 6mm, pod_w - 6mm, lid_t)
  |> fillet(edges: vertical, r: 4mm)
  |> align_xy(housing_base)
  |> sit_on(retention_ring, offset: 0.2mm)
  |> material("acrylic")
`,
  },
  {
    id: 'molded-snap-case',
    name: 'Drafted Snap-Fit Case',
    subtitle: 'Injection-molded 3° drafted ABS housing with interlocking lip & snap hooks',
    code: `// Injection-Molded Drafted Electronics Housing with Interlocking Lip & Snap-Fit Hooks
// @assert fits_build_plate == true
// @assert part_count == 2
param case_w = 72mm [54mm..100mm]
param case_d = 48mm [36mm..76mm]
param case_h = 22mm [14mm..36mm]
param wall_t = 2.4mm [1.8mm..4mm]
param draft_a = 3deg [1deg..8deg]

let lip = enclosure_lip(w: case_w - 3mm, d: case_d - 3mm, wall: wall_t, lip_h: 2.8mm, corner_r: 5mm, clearance: 0.2mm)
  |> translate(z: case_h - 0.1mm)

let hook_l = snap_hook(width: 8mm, length: 12mm, thickness: 2mm, hook_depth: 1.6mm, hook_height: 3mm, base_h: 2mm)
  |> translate(x: -case_w / 2 + 4mm, z: case_h - 3mm)

let hook_r = snap_hook(width: 8mm, length: 12mm, thickness: 2mm, hook_depth: 1.6mm, hook_height: 3mm, base_h: 2mm)
  |> rotate(z: 180deg)
  |> translate(x: case_w / 2 - 4mm, z: case_h - 3mm)

part lower_shell = box(case_w, case_d, case_h)
  |> fillet(edges: vertical, r: 6mm)
  |> draft(angle: draft_a, pull: Z)
  |> shell(thickness: wall_t, open: top)
  |> union(lip)
  |> union(hook_l)
  |> union(hook_r)
  |> material("abs")

part upper_lid = box(case_w - 2.6mm, case_d - 2.6mm, 4mm)
  |> fillet(edges: vertical, r: 5mm)
  |> align_xy(lower_shell)
  |> sit_on(lower_shell, offset: 3mm)
  |> material("petg")
`,
  },
];
