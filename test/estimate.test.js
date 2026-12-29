import { describe, it, expect } from "vitest";
import { parseGcode } from "../src/core/parse.js";
import { applyFuzz } from "../src/core/fuzz.js";
import { addedSeconds, runTimes, estimateParts, formatDuration, formatEstimate } from "../src/core/estimate.js";
import { makeLayer } from "../src/core/patterns.js";
import { bambuGcode } from "./synth.js";

const everywhere = { fuzz: { seed: 7 }, center: { mode: "auto" }, stack: [makeLayer("constant")] };
const nowhere = { ...everywhere, stack: [] };

/** A path through [x, y, z?] points at `f` mm/min, timed as one run. */
const MOTION = { accel: 1000, jx: 10, jy: 10, jz: 1, ax: Infinity, ay: Infinity, az: Infinity, vx: Infinity, vy: Infinity, vz: Infinity };
function timeOf(points, { f = 6000, motion = {} } = {}) {
  const [from, ...to] = points.map(([x, y, z = 0]) => ({ x, y, z }));
  return runTimes([{ from, segs: to.map((p) => ({ to: p, e: 1, f })), motion: { ...MOTION, ...motion }, joined: false }])[0];
}
const zigzag = (amp, n = 100, step = 0.8) => Array.from({ length: n + 1 }, (_, k) => [k * step, k % 2 ? amp : 0]);

describe("planner", () => {
  it("times a long straight as a trapezoid", () => {
    // 100 mm at 100 mm/s, 1000 mm/s²: 0.1 s and 5 mm at each end, 90 mm of cruise.
    expect(timeOf([[0, 0], [100, 0]])).toBeCloseTo(0.1 + 0.9 + 0.1, 9);
  });

  it("times a short move that never reaches its feedrate as a triangle", () => {
    expect(timeOf([[0, 0], [1, 0]])).toBeCloseTo(2 * Math.sqrt(1 / 1000), 9);
  });

  it("gives a straight line the same time however it is split", () => {
    const whole = timeOf([[0, 0], [30, 40]]);
    const split = timeOf(Array.from({ length: 501 }, (_, k) => [(30 * k) / 500, (40 * k) / 500]));
    expect(split).toBeCloseTo(whole, 6);
  });

  it("takes a right-angle corner at the jerk speed", () => {
    // Each half: speed up from 0 to 100, cruise, brake to 10.
    const half = 0.1 + 0.09 + (50 - 5 - (100 ** 2 - 10 ** 2) / 2000) / 100;
    expect(timeOf([[0, 0], [50, 0], [50, 50]])).toBeCloseTo(2 * half, 9);
  });

  it("is slower on sharp zigzags than gentle ones, beyond the extra length", () => {
    const perMm = (amp) => timeOf(zigzag(amp)) / (100 * Math.hypot(0.8, amp));
    expect(perMm(0.3)).toBeGreaterThan(perMm(0.05) * 1.2);
    expect(perMm(0.15)).toBeGreaterThan(perMm(0.05) * 1.05);
    // Corners gentle enough to take at full speed cost nothing but length.
    expect(perMm(0.05)).toBeCloseTo(perMm(0), 5);
  });

  it("counts Z ripple, through Z jerk and the Z axis limits", () => {
    const ripple = Array.from({ length: 101 }, (_, k) => [k * 0.8, 0, k % 2 ? 0.05 : 0]);
    const flat = timeOf(zigzag(0));
    expect(timeOf(ripple)).toBeGreaterThan(flat * 1.2);
    expect(timeOf(ripple, { motion: { jz: 100 } })).toBeCloseTo(flat, 1);
    expect(timeOf(ripple, { motion: { jz: 100, vz: 1 } })).toBeGreaterThan(flat * 1.5);
  });

  it("ignores repeated points and survives a missing feedrate", () => {
    expect(timeOf([[0, 0], [10, 0], [10, 0], [20, 0]])).toBeCloseTo(timeOf([[0, 0], [20, 0]]), 9);
    expect(Number.isFinite(timeOf([[0, 0], [10, 0]], { f: 0 }))).toBe(true);
  });
});

describe("added time", () => {
  it("is exactly zero for an empty mask", () => {
    const p = parseGcode(bambuGcode({ layers: 4 }));
    expect(addedSeconds(p, applyFuzz(p, nowhere).out)).toBe(0);
  });

  it("is zero when the changed runs keep their path", () => {
    const p = parseGcode(bambuGcode({ layers: 2 }));
    expect(addedSeconds(p, p.runs.map((r) => r.segs))).toBe(0);
  });

  it("sums only the changed runs", () => {
    const p = parseGcode(bambuGcode({ layers: 4 }));
    const { out } = applyFuzz(p, everywhere);
    const total = addedSeconds(p, out);
    expect(total).toBeGreaterThan(0);
    const each = out.map((o, k) => addedSeconds(p, out.map((_, j) => (j === k ? o : null))));
    expect(each.reduce((a, b) => a + b, 0)).toBeCloseTo(total, 6);
    expect(each[0]).toBe(0); // first layer
  });

  // One straight wall, cut in the middle by `cut`.
  const wall = (...cut) => ["; BambuStudio", "G90", "M83", "G1 X0 Y0 Z0.2 F6000", "; FEATURE: Outer wall",
    "G1 X50 Y0 E1", ...cut, "G1 X100 Y0 E1", "G1 E-1"].join("\n");
  const total = (text) => runTimes(parseGcode(text).runs).reduce((a, b) => a + b, 0);

  it("doesn't stop the nozzle at an M73, a fan change or a comment", () => {
    const text = wall("M73 P10 R5", "M106 S120", "; note", "G1 F6000");
    expect(parseGcode(text).runs.length).toBe(2);
    expect(total(text)).toBeCloseTo(total(wall()), 9);
  });

  it("does stop at a dwell, a retraction or a trip elsewhere", () => {
    for (const cut of [["G4 P10"], ["M400"], ["G1 E-1", "G1 E1"], ["G0 X9 Y9", "G0 X50 Y0"]]) {
      expect(total(wall(...cut))).toBeGreaterThan(total(wall()) + 0.01);
    }
  });

  it("gives a fuzzed loop about the same added time when M73 splits it", () => {
    const whole = bambuGcode({ layers: 6 });
    let k = 0;
    const cut = whole.replace(/^G1 X\S+ Y\S+ E\S+$/gm, (l) => (++k % 40 ? l : `${l}\nM73 P1 R1`));
    const added = (t) => { const p = parseGcode(t); return addedSeconds(p, applyFuzz(p, everywhere).out); };
    expect(parseGcode(cut).runs.length).toBeGreaterThan(parseGcode(whole).runs.length + 10);
    // Not equal: each run draws its own noise.
    expect(Math.abs(added(cut) / added(whole) - 1)).toBeLessThan(0.1);
  });
});

describe("motion settings", () => {
  const motion = (head, ...cmds) => parseGcode([head, "G90", "M83", ...cmds, ";TYPE:Outer wall", "G1 X10 Y0 E1 F1200"].join("\n")).runs[0].motion;

  it("reads Bambu and Marlin commands in file order", () => {
    const m = motion("; BambuStudio", "M201 X20000 Y20000 Z500 E5000", "M203 X500 Y500 Z20 E30", "M204 P20000 R5000 T20000", "M205 X9.00 Y8.00 Z3.00 E2.50", "M204 S5000");
    expect(m).toEqual({ accel: 5000, jx: 9, jy: 8, jz: 3, ax: 20000, ay: 20000, az: 500, vx: 500, vy: 500, vz: 20 });
  });

  it("uses P, not travel or retract acceleration", () => {
    expect(motion("; PrusaSlicer", "M204 P800 T3000").accel).toBe(800);
    expect(motion("; PrusaSlicer", "M204 P800", "M204 T3000").accel).toBe(800);
  });

  it("reads Klipper limits, and Klipper's corner speed when none is given", () => {
    const m = motion("; OrcaSlicer", "SET_VELOCITY_LIMIT ACCEL=4000 ACCEL_TO_DECEL=2000 SQUARE_CORNER_VELOCITY=8");
    expect([m.accel, m.jx, m.jy, m.jz]).toEqual([4000, 8, 8, 8]);
    expect(motion("; OrcaSlicer", "SET_VELOCITY_LIMIT ACCEL_TO_DECEL=2000").accel).toBe(1500);
    expect(motion("; OrcaSlicer", "EXCLUDE_OBJECT_START NAME=a", "M204 S3000")).toMatchObject({ accel: 3000, jx: 5, jz: 5 });
  });

  it("falls back to defaults, and applies each change only from there on", () => {
    expect(motion("; PrusaSlicer")).toMatchObject({ accel: 1500, jx: 10, jz: 0.4 });
    const p = parseGcode("G90\nM83\nM204 S700\n;TYPE:Outer wall\nG1 X10 E1 F1200\nM204 S900\nG1 X20 E1");
    expect(p.runs.map((r) => r.motion.accel)).toEqual([700, 900]);
  });
});

describe("slicer's print time", () => {
  const read = (text) => parseGcode(text).slicerSeconds;
  const filler = "G1 X1\n".repeat(5000);
  it("reads each slicer's comment", () => {
    expect(read(`; BambuStudio\r\n; model printing time: 4h 20m 3s; total estimated time: 4h 26m 19s\r\n${filler}`)).toBe(15979);
    expect(read(`${filler}; estimated printing time (normal mode) = 1d 2h 3m 4s\n; estimated printing time (silent mode) = 2d 0h 0m 1s\n; cfg = 1`)).toBe(93784);
    expect(read(`;FLAVOR:Marlin\n;TIME:6666\n${filler};TIME_ELAPSED:12.5`)).toBe(6666);
  });
  it("is null when there is none", () => {
    expect(read("G1 X1\n;TIME_ELAPSED:12.5")).toBeNull();
    expect(read("; estimated printing time (silent mode) = 1h 0m 0s")).toBeNull();
  });
});

describe("display", () => {
  it("formats durations", () => {
    expect([15979, 3600, 59.4, 59.6, 90000, 0].map(formatDuration)).toEqual(["4h 26m", "1h", "59s", "1m", "1d 1h", "0s"]);
  });
  it("shows before, after and the difference, and they add up", () => {
    expect(formatEstimate(15979, 1440)).toBe("4h 26m → 4h 50m (+24m)");
    expect(formatEstimate(15989, 1465)).toBe("4h 26m → 4h 50m (+24m)");
    expect(formatEstimate(15979, -300)).toBe("4h 26m → 4h 21m (−5m)");
    expect(formatEstimate(40, 30)).toBe("40s → 1m (+30s)");
  });
  it("gives the corner box a total and a difference", () => {
    expect(estimateParts(15979, 1440)).toEqual({ before: "4h 26m", total: "4h 50m", diff: "+24m" });
    expect(estimateParts(15979, 0)).toMatchObject({ total: "4h 26m", diff: "no change" });
    expect(estimateParts(null, 1440)).toMatchObject({ total: null, diff: "+24m" });
  });
  it("handles no change, under a minute and no baseline", () => {
    expect(formatEstimate(15979, 0)).toBe("4h 26m (no change)");
    expect(formatEstimate(15979, 0.2)).toBe("4h 26m (no change)");
    expect(formatEstimate(15979, 35)).toBe("4h 26m (+35s)");
    expect(formatEstimate(15979, -35)).toBe("4h 26m (−35s)");
    expect(formatEstimate(null, 1440)).toBe("+24m print time");
    expect(formatEstimate(null, 0)).toBe("no added time");
  });
});
