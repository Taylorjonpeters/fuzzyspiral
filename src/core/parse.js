// G-code parsing: find the outer-wall runs and leave everything else alone.
//
// The output of this module is an index over the original text, not a rewrite of it. A run
// records the line range it came from; emit.js copies every other line verbatim. That is
// what makes "a mask of zero gives byte-identical output" true by construction.

import { linearizeArc } from "./geometry.js";

/**
 * @typedef {object} Pt
 * @property {number} x
 * @property {number} y
 * @property {number} z
 */

/**
 * One extruding move inside a run, from the previous point to `to`.
 * @typedef {object} Seg
 * @property {Pt} to
 * @property {number} e      filament for this move (relative, whatever the file's E mode)
 * @property {number} f      feedrate in effect for this move
 */

/**
 * A maximal stretch of consecutive outer-wall extrusion moves.
 * @typedef {object} Run
 * @property {number} start     first line index (inclusive)
 * @property {number} end       last line index (inclusive)
 * @property {number} layer     1-based
 * @property {string} obj       object key ("" when the file has no object labels)
 * @property {Pt} from          where the nozzle was before the first move
 * @property {Seg[]} segs
 * @property {number} fIn       feedrate in effect before the run
 * @property {number} fOut      feedrate in effect after the run
 * @property {number} width     extrusion width from the slicer's comments, mm (preview only)
 * @property {number} height    layer height from the slicer's comments, mm (preview only)
 * @property {boolean} absE     file was in M82 absolute-E mode during this run
 * @property {number} eIn       absolute E before the run (absE only)
 * @property {Motion} motion    printer limits in effect (time estimate only)
 * @property {boolean} joined   the nozzle never stopped or moved between the previous run and this one
 */

/**
 * Motion limits set by the file so far. Replaced, never mutated, so runs can share one.
 * @typedef {object} Motion
 * @property {number} accel     printing acceleration, mm/s²
 * @property {number} jx        jerk per axis: the instant speed change allowed at a corner, mm/s
 * @property {number} jy
 * @property {number} jz
 * @property {number} ax        acceleration limit per axis, mm/s² (Infinity when the file sets none)
 * @property {number} ay
 * @property {number} az
 * @property {number} vx        speed limit per axis, mm/s (Infinity when the file sets none)
 * @property {number} vy
 * @property {number} vz
 */

/**
 * @typedef {object} Parsed
 * @property {string[]} lines       original lines, without the newline
 * @property {string} eol           "\n" or "\r\n"
 * @property {Run[]} runs
 * @property {'bambu'|'prusa'|'orca'|'cura'|'unknown'} dialect
 * @property {number} layerCount
 * @property {Record<string, {minX:number,maxX:number,minY:number,maxY:number,minZ:number,maxZ:number}>} objects
 * @property {number | null} slicerSeconds  the slicer's own print-time estimate
 * @property {string[]} warnings
 */

const OUTER = [
  /^;\s*FEATURE:\s*Outer wall/i,      // Bambu Studio, OrcaSlicer
  /^;TYPE:\s*External perimeter/i,    // PrusaSlicer, SuperSlicer
  /^;TYPE:\s*Outer wall/i,            // OrcaSlicer (Prusa-style labels)
  /^;TYPE:\s*WALL-OUTER/i,            // Cura
];
const FEATURE = /^;\s*(FEATURE|TYPE):/i;
const LAYER = /^;\s*(CHANGE_LAYER|LAYER_CHANGE)\b|^;LAYER:-?\d+/;
const WIDTH = /^;\s*(?:LINE_)?WIDTH:\s*([\d.]+)/;          // Bambu/Orca "; LINE_WIDTH:", Prusa ";WIDTH:"
const HEIGHT = /^;\s*(?:LAYER_)?HEIGHT:\s*([\d.]+)/;        // Bambu/Orca "; LAYER_HEIGHT:", Prusa ";HEIGHT:"
const WIPE_START = /^;\s*WIPE_START/;
const WIPE_END = /^;\s*WIPE_END/;
const OBJ_START = [
  /^;\s*start printing object, unique label id:\s*(\S+)/,   // Bambu
  /^EXCLUDE_OBJECT_START\s+NAME=(\S+)/i,                     // Klipper
  /^M486\s+S(\d+)/,                                           // Prusa / Marlin labels
  /^;MESH:(.+)/,                                              // Cura
];
const OBJ_END = [
  /^;\s*stop printing object/,
  /^EXCLUDE_OBJECT_END/i,
  /^M486\s+S-1/,
];

// Used until the file says otherwise. Bambu's are its P1S machine limits; the rest are typical
// Marlin values, including its low Z jerk.
const NO_LIMIT = { ax: Infinity, ay: Infinity, az: Infinity, vx: Infinity, vy: Infinity, vz: Infinity };
/** @type {Motion} */
const DEFAULT_MOTION = { ...NO_LIMIT, accel: 1500, jx: 10, jy: 10, jz: 0.4 };
/** @type {Motion} */
const BAMBU_MOTION = { ...NO_LIMIT, accel: 5000, jx: 9, jy: 9, jz: 3, az: 500, vz: 20 };
// Klipper has one corner speed for all directions, 5 mm/s unless configured.
const KLIPPER_CORNER = 5;
const KLIPPER = /^(SET_VELOCITY_LIMIT|EXCLUDE_OBJECT\w*)$/;

// Commands the printer handles without stopping the nozzle. Anything else between two runs
// (a dwell, a wait, a tool change, a macro) counts as a stop.
const NON_STOP = /^(M73|M10[467]|M140|M117|M20[1345]|M22[01]|M900|SET_VELOCITY_LIMIT|SET_PRESSURE_ADVANCE)$/;

/**
 * The motion limits after a command, or the same object if it changes none.
 * @param {Motion} m
 * @param {{cmd: string, w: Record<string, number>}} c
 * @param {string} line
 */
function updateMotion(m, { cmd, w }, line) {
  /** @type {Partial<Motion>} */
  const set = {};
  const put = (k, v) => { if (v > 0 && v !== m[k]) set[k] = v; };
  if (cmd === "M204") put("accel", w.P ?? w.S);
  else if (cmd === "M205") { put("jx", w.X); put("jy", w.Y); put("jz", w.Z); }
  else if (cmd === "M201") { put("ax", w.X); put("ay", w.Y); put("az", w.Z); }
  else if (cmd === "M203") { put("vx", w.X); put("vy", w.Y); put("vz", w.Z); }
  else if (cmd === "SET_VELOCITY_LIMIT") {
    const arg = (name) => parseFloat(line.match(new RegExp(`\\s${name}\\s*=\\s*([\\d.]+)`, "i"))?.[1]);
    put("accel", arg("ACCEL"));
    // At a right angle along the axes, Klipper's corner speed and per-axis jerk mean the same.
    const corner = arg("SQUARE_CORNER_VELOCITY");
    put("jx", corner); put("jy", corner); put("jz", corner);
  }
  return Object.keys(set).length ? { ...m, ...set } : m;
}

/** "1d 4h 26m 19s" -> seconds, or null. */
function durationSeconds(s) {
  const unit = { d: 86400, h: 3600, m: 60, s: 1 };
  let total = 0;
  for (const [, v, u] of s.matchAll(/(\d+)\s*([dhms])(?![a-z])/g)) total += +v * unit[u];
  return total || null;
}

/** The slicer's total print time. Bambu and Cura write it at the top, Prusa and Orca near the end. */
function readSlicerSeconds(lines) {
  const near = lines.length > 4000 ? [...lines.slice(0, 1000), ...lines.slice(-3000)] : lines;
  for (const l of near) {
    if (l[0] !== ";") continue;
    const m = l.match(/^;.*\btotal estimated time:\s*([^;]+)/) ??
      l.match(/^;\s*estimated printing time(?: \(normal mode\))?\s*=\s*(.+)/);
    if (m) return durationSeconds(m[1]);
    const cura = l.match(/^;TIME:\s*([\d.]+)/);
    if (cura) return parseFloat(cura[1]) || null;
  }
  return null;
}

/**
 * @param {string} line  already stripped of a trailing \r
 * @returns {{cmd: string, w: Record<string, number>} | null}
 */
function parseCommand(line) {
  const semi = line.indexOf(";");
  const code = (semi >= 0 ? line.slice(0, semi) : line).trim();
  if (!code) return null;
  const parts = code.split(/\s+/);
  const cmd = parts[0].toUpperCase();
  /** @type {Record<string, number>} */
  const w = {};
  for (let i = 1; i < parts.length; i++) {
    const k = parts[i][0]?.toUpperCase();
    const v = parseFloat(parts[i].slice(1));
    if (k && !Number.isNaN(v)) w[k] = v;
  }
  return { cmd, w };
}

function detectDialect(head) {
  if (/BambuStudio|BBL/i.test(head)) return "bambu";
  if (/OrcaSlicer/i.test(head)) return "orca";
  if (/PrusaSlicer|SuperSlicer/i.test(head)) return "prusa";
  if (/Cura_SteamEngine|;FLAVOR:/i.test(head)) return "cura";
  return "unknown";
}

/**
 * @param {string} text
 * @returns {Parsed}
 */
export function parseGcode(text) {
  const lines = text.split("\n");
  const eol = lines.length > 1 && lines[0].endsWith("\r") ? "\r\n" : "\n";
  const dialect = detectDialect(lines.slice(0, 400).join("\n"));
  /** @type {string[]} */
  const warnings = [];

  let x = 0, y = 0, z = 0, e = 0, f = 0;
  let absXYZ = true, absE = true;
  let outer = false, wipe = false;
  let layer = 0;
  // Some slicers write two layer markers back to back; count a layer once per move.
  let movedSinceLayer = true;
  let obj = "";
  // Cura writes neither; these are typical 0.4 mm nozzle values.
  let width = 0.42, height = 0.2;
  let arcCount = 0;
  let motion = dialect === "bambu" ? BAMBU_MOTION : DEFAULT_MOTION;
  let klipper = false;
  // Whether the nozzle has stopped or moved since the last run ended.
  let broken = true;

  /** @type {Run[]} */
  const runs = [];
  /** @type {Run | null} */
  let run = null;
  const objects = {};

  const close = () => {
    if (run && run.segs.length) { runs.push(run); broken = false; }
    run = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const t = line.trimStart();

    if (t.startsWith(";")) {
      // Any comment ends a run. Runs only ever span move lines, so the replaced range
      // never swallows a marker that some other tool (or the printer) reads.
      close();
      const wm = t.match(WIDTH); if (wm) width = parseFloat(wm[1]) || width;
      const hm = t.match(HEIGHT); if (hm) height = parseFloat(hm[1]) || height;
      if (LAYER.test(t)) { if (movedSinceLayer) layer++; movedSinceLayer = false; }
      else if (FEATURE.test(t)) outer = OUTER.some((r) => r.test(t));
      else if (WIPE_START.test(t)) wipe = true;
      else if (WIPE_END.test(t)) wipe = false;
      else {
        for (const r of OBJ_START) { const m = t.match(r); if (m && r !== OBJ_START[2]) { obj = m[1].trim(); break; } }
        if (OBJ_END[0].test(t)) obj = "";
      }
      continue;
    }

    const c = parseCommand(line);
    if (!c) { close(); continue; }
    if (!klipper && KLIPPER.test(c.cmd)) {
      klipper = true;
      if (motion.jz === DEFAULT_MOTION.jz) motion = { ...motion, jx: KLIPPER_CORNER, jy: KLIPPER_CORNER, jz: KLIPPER_CORNER };
    }

    if (OBJ_END.some((r) => r.test(t))) { close(); obj = ""; continue; }
    const m486 = t.match(OBJ_START[2]);
    if (m486) { close(); obj = m486[1]; continue; }
    const kl = t.match(OBJ_START[1]);
    if (kl) { close(); obj = kl[1]; continue; }

    switch (c.cmd) {
      case "G90": absXYZ = true; close(); continue;
      case "G91": absXYZ = false; close(); continue;
      case "M82": absE = true; close(); continue;
      case "M83": absE = false; close(); continue;
      case "G92": if ("E" in c.w) e = c.w.E; close(); continue;
      case "G0": case "G1": case "G2": case "G3": break;
      default:
        close();
        motion = updateMotion(motion, c, line);
        if (!NON_STOP.test(c.cmd)) broken = true;
        continue;
    }

    const w = c.w;
    movedSinceLayer = true;
    const nx = "X" in w ? (absXYZ ? w.X : x + w.X) : x;
    const ny = "Y" in w ? (absXYZ ? w.Y : y + w.Y) : y;
    const nz = "Z" in w ? (absXYZ ? w.Z : z + w.Z) : z;
    const de = "E" in w ? (absE ? w.E - e : w.E) : 0;
    const nf = "F" in w ? w.F : f;
    const moves = nx !== x || ny !== y;

    // A feed-only G1 inside a run is kept in the run: overhang slowdowns emit these mid-wall.
    const feedOnly = c.cmd === "G1" && !moves && nz === z && de === 0 && "F" in w;
    const extruding = c.cmd !== "G0" && moves && de > 0;

    // Relative XY (G91) runs are left alone: offsetting one point would shift every later one.
    if (outer && !wipe && absXYZ && (extruding || (feedOnly && run))) {
      if (!run) {
        run = { start: i, end: i, layer, obj, from: { x, y, z }, segs: [], fIn: f, fOut: f, absE, eIn: e, width, height, motion, joined: !broken };
      }
      run.end = i;
      run.fOut = nf;
      if (extruding) {
        if (c.cmd === "G2" || c.cmd === "G3") {
          arcCount++;
          const pts = linearizeArc({ x, y, z }, { x: nx, y: ny, z: nz }, w.I ?? 0, w.J ?? 0, c.cmd === "G2");
          let prev = { x, y, z }, total = 0;
          const lens = pts.map((p) => { const d = Math.hypot(p.x - prev.x, p.y - prev.y); prev = p; total += d; return d; });
          pts.forEach((p, k) => run.segs.push({ to: p, e: total > 0 ? (de * lens[k]) / total : de / pts.length, f: nf }));
        } else {
          run.segs.push({ to: { x: nx, y: ny, z: nz }, e: de, f: nf });
        }
        const b = (objects[obj] ??= { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity });
        for (const p of [{ x, y, z }, { x: nx, y: ny, z: nz }]) {
          if (p.x < b.minX) b.minX = p.x; if (p.x > b.maxX) b.maxX = p.x;
          if (p.y < b.minY) b.minY = p.y; if (p.y > b.maxY) b.maxY = p.y;
          if (p.z < b.minZ) b.minZ = p.z; if (p.z > b.maxZ) b.maxZ = p.z;
        }
      }
    } else {
      close();
      if (moves || nz !== z || de !== 0) broken = true;
    }

    x = nx; y = ny; z = nz; f = nf;
    if ("E" in w) e = absE ? w.E : e + w.E;
  }
  close();

  if (!runs.length) warnings.push("No outer-wall moves found. Is this sliced G-code with feature comments (; FEATURE: / ;TYPE:)?");
  if (arcCount) warnings.push(`${arcCount} arc moves in outer walls were converted to line segments where fuzz applies.`);
  if (dialect === "unknown") warnings.push("Couldn't tell which slicer made this file; using generic markers.");

  return { lines, eol, runs, dialect, layerCount: layer, objects, slicerSeconds: readSlicerSeconds(lines), warnings };
}
