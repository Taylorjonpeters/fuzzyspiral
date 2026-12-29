# FuzzySpiral spec

## 1. What it is

A post-processor for sliced G-code. It never re-slices. It finds outer-wall extrusion, then
moves points sideways (slicer-style fuzzy skin) scaled by a 0..1 mask that comes from a stack
of parametric pattern layers. Everything else in the file passes through untouched.

The other route, generating fuzzy-skin modifier volumes in a project 3MF for the slicer to
handle natively, was deliberately left for later. It keeps the file editable in Bambu Studio,
but the slicer splits wall regions coarsely, so sharp spirals and stripes come out blurred.

## 2. Inputs

| Slicer | Outer wall | Layer change | Object labels |
|---|---|---|---|
| Bambu Studio | `; FEATURE: Outer wall` | `; CHANGE_LAYER` | `; start printing object, unique label id: N` / `M624`–`M625` |
| OrcaSlicer | `; FEATURE: Outer wall` or `;TYPE:Outer wall` | `;LAYER_CHANGE` | `EXCLUDE_OBJECT_START NAME=` or `M486` |
| PrusaSlicer | `;TYPE:External perimeter` | `;LAYER_CHANGE` | `M486 S<n>` |
| Cura | `;TYPE:WALL-OUTER` | `;LAYER:<n>` | `;MESH:<name>` |

A layer is counted once per run of back-to-back layer markers, so a slicer that writes two
markers doesn't double the count. Layers are 1-based to match Bambu Studio's slider.

A **run** is a maximal stretch of consecutive outer-wall extrusion moves (`G1`/`G2`/`G3` with
positive E and XY motion). Feed-only `G1 F…` lines inside a wall stay in the run. Any comment,
wipe section (`; WIPE_START`…`; WIPE_END`), retraction, travel or mode change ends it. Runs
under `G91` relative XY are never created.

`.gcode.3mf`: a zip holding `Metadata/plate_N.gcode` plus `plate_N.gcode.md5`. Bambu Studio
writes the md5 as uppercase hex. On load the stored md5 is checked, and a mismatch shows a
warning. On export the md5 is rewritten in the stored file's case, every other entry is kept
byte-identical and in its original order, and PNGs are stored uncompressed.

## 3. Fuzz

There are three kinds of noise: `classic`, `perlin` and `smooth`. The rules below hold for all of
them unless they say classic and Perlin; smooth's own rules follow in "Smooth waves".

- Classic and Perlin: the spacing is `max(pointDist, 1/maxPtsPerMm)`, with each step jittered
  ×0.75–1.25. The first sample starts at a random distance, as PrusaSlicer's does.
- Offset = `thickness × mask × r` along the air-side normal. `r` is in [-1, 1] (or [0, 1] for
  outward-only), drawn from classic per-run seeded random, from 3D Perlin noise at `noiseScale`
  mm, or from the smooth wave.
- **Air side.** Closed loops in the same layer and object are nested by containment. Odd depth
  means a hole. Air is outside a contour and inside a hole. Open runs use the side facing away
  from the object's center.
- Classic and Perlin: corners are offset along the average of the two edge normals.
- **Vertical fuzz** (`zJitter`, mm, default 0 = off): each moved point also gets a Z offset of
  `zJitter · mask · r`, `r` in [-1, 1]. It is meant to stay a fraction of the layer height
  (0.02 to 0.1 mm). It draws from its own seeded stream, once per point whether or not it is on,
  so enabling it never changes the sideways fuzz and 0 gives byte-identical output. A run's seam
  keeps its original Z, and layer 1 is only ever lifted, never lowered. E per mm still uses the XY
  length, which undercounts the 3D length by a negligible amount at these heights.
  Not yet printed: a printer may react to the extra Z moves, and Bambu's first-layer and
  z-offset behaviour are untested.
- Classic and Perlin: unmoved interior samples are dropped as collinear. A segment whose start,
  end and samples all have mask 0 is copied as-is. A run with no moved point is emitted as its
  original lines.
- `skipFirstLayer` (default on) leaves layer 1 smooth for bed adhesion.
- `walls: 'outermost'` is geometric, not topological: a wall point is fuzzed only when nothing
  else in its layer and object lies further out along the ray from the pattern center (within
  1.5 line widths). `outerProfiles` bins the furthest radius per direction. Hole counting can't
  do this job: the KDI lamp's base has a cable slot running from the rim to the socket tube, so
  rim, slot walls and tube are all one outline. The limit is parts that fold back around the
  center, where a face hidden behind another at the same angle counts as inside.
- Classification stitches runs that continue exactly where the previous one stopped, in the same
  layer and object, into one loop. Bambu interrupts walls with `M73` progress and `M106` fan
  lines, and the parser ends a run at every command so those lines stay in place.
- `walls: 'contour'` leaves the outer walls of holes smooth, like Bambu's "Contour" fuzzy skin
  option. It uses the same hole test as the air side, so open runs always count as outside.

### Smooth waves

`noise: 'smooth'` (`src/core/smooth.js`) makes the wall wander in gentle waves instead of
zigzagging. Classic fuzz offsets every point on its own, original vertices included, so the path
turns sharply at each one. Smooth fuzz offsets by one continuous wave along the wall's length.

- **Wave.** Crests and troughs alternate, 0.4 to 1 times full height, half a `waveLength` apart
  (default 5 mm) with ×0.75–1.25 jitter, joined by half cosines. Sideways and vertical fuzz each
  have their own wave from their own seeded stream. Layers don't line up with each other.
- **Spacing.** `pointDist` is ignored. The spacing aims for a turn of about 0.2 rad (11°) at a
  crest, is at most an eighth of a wave, and never beats `maxPtsPerMm`. The defaults give 0.42 mm.
- **Resampling.** Original vertices are dropped unless skipping one would cut the wall by more
  than 0.01 mm, so a curve sliced into tiny segments comes out as smooth as a straight side.
  Feedrate changes always keep their point, and corners over 30° do unless one is within half a
  step and can be skipped without cutting the wall.
- **Easing.** Offsets ease to zero over half a wave at mask edges and at both ends of a run, so
  the path leaves and rejoins the wall without a kick. The eased value never exceeds the mask.
- **Corners.** Offsets shrink near sharp corners: by half at 60°, to nothing at 90°. Otherwise a
  wave pushed into a corner doubles the path back on itself. Square corners stay crisp.
- E per mm comes from the original stretch of wall each new move covers. Stretches with no fuzz
  keep their original vertices.

## 4. Patterns

Each layer gives 0..1. It can be inverted, is scaled by `strength`, and blends into the running
value (union = max, intersect = multiply, subtract, add, min). The first enabled layer replaces
the value rather than blending. Periodic patterns are a phase `u` in [0, 1) with a duty cycle,
and `feather` is in fractions of a period, so edge softness behaves the same for every pattern.

`θ` is measured around the pattern center: each object's XY bounding-box center, or one custom
point picked on the bed. `t` is height as a fraction of the object's outer-wall Z range.

- spiral: `u = frac(starts · (±θ/2π − z/pitch) + phase)`
- stripes: `u = frac(count · θ/2π + phase)`
- bands: `u = frac(z/period + phase)`
- checker: XOR of a stripe band and a Z band
- zrange: inclusive range of layers, or millimetres with a soft edge
- radius: distance `r` from the pattern center between `min` and `max` mm (`max` 0 = no limit), soft edge in mm
- gradient: lerp from `startAmp` to `endAmp` between two `t` percentages

## 5. Print-time estimate

The preview shows how much time the fuzz adds, and the new total when the file states the
slicer's own time. `src/core/estimate.js` times each changed wall twice, original and fuzzed, with
the same planner, and sums the differences. Everything else cancels out and is never timed.

- **Planner.** Marlin's classic one: trapezoidal speed profiles, look-ahead, and corner speed
  limited by per-axis jerk. Length over speed alone would be far too low, because most fuzz moves
  are too short to reach the wall's feedrate.
- **Limits** are read from the file as it goes: `M204` (`P`, else `S`), `M205`, `M201`, `M203`, and
  Klipper's `SET_VELOCITY_LIMIT`. Until the file sets them:

  | File | Acceleration, mm/s² | XY jerk, mm/s | Z jerk, mm/s |
  |---|---|---|---|
  | Bambu | 5000 (Z axis 500) | 9 | 3 (Z speed 20) |
  | Klipper commands seen | 1500 | 5 | 5 |
  | Other | 1500 | 10 | 0.4 |

- **Joined runs.** `run.joined` marks a run that carries on from the one before with no stop or
  move between, such as across an `M73` or fan line. Joined runs are planned as one path. A dwell,
  retraction, travel or unknown command counts as a stop.
- **Slicer's time** (`parsed.slicerSeconds`) comes from the `total estimated time` (Bambu),
  `estimated printing time` (Prusa, Orca) or `;TIME:` (Cura) comment.
- The estimate is for display only. It never changes the exported file.

## 6. Known gaps

- Not yet checked against a real Bambu Studio export or a real print. The tests use synthetic
  files that copy Bambu's marker format. Bambu Studio's CLI segfaulted or refused its own system
  profiles here (2.05.00.66), so the fixtures could not be sliced automatically.
- The print-time and filament estimates in an exported file (`slice_info.config` and the G-code
  header) still describe the original. The added time is shown only in the app.
- The added time has not been checked against a timed print. How Bambu's firmware plans motion
  isn't public, and the planner leaves out input shaping, flow limits and minimum layer time.
- Smooth waves have not been printed. Neighbouring layers wander independently, so with a large
  thickness they can sit far enough apart to leave gaps: some showed in the solid preview at
  0.45 mm thickness and 10 mm waves.
- Smooth waves fade out at every run end, so a wall that Bambu splits with an `M73` or fan line
  has a calm spot about one wave long there, and runs shorter than a wave get weaker fuzz.
- Arc fitting: once a run is changed, its arcs become line segments. Unchanged runs keep their
  arcs.
- Multi-object plates with no object labels share one center, the plate's outer-wall bbox.
- Spiral vase mode should work, since Z is interpolated along the run and written when it
  changes, but it hasn't been tested.

## 7. Notes for the next session

- First priority: load a real Bambu `.gcode.3mf` (X1 and A1). Check that the md5 matches on
  load, the runs look right, and Bambu Studio previews the export. Then do a test print,
  including smooth waves, and compare its real time with the estimate.
- Ideas not yet built: per-object pattern overrides, a painted mask, a noise-based mask layer,
  and the modifier-volume 3MF route described in §1.
