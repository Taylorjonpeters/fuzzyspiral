import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { parseGcode } from "../src/core/parse.js";
import { applyFuzz, DEFAULT_FUZZ } from "../src/core/fuzz.js";
import { emitGcode } from "../src/core/emit.js";
import { makeLayer } from "../src/core/patterns.js";
import { bambuGcode, prusaGcode, lampGcode, slottedBaseGcode } from "./synth.js";

const all = [makeLayer("constant")];
const stripes = [makeLayer("stripes", { feather: 0, params: { count: 5, duty: 0.5, phase: 0 } })];
const settings = (fuzz = {}, stack = all) => ({ fuzz: { seed: 7, noise: "smooth", ...fuzz }, center: { mode: "auto" }, stack });

/** One hand-made wall through `pts` ([x, y] pairs), centered well below it unless it is a loop. */
function wallOf(pts, { f = () => 3000, runs = 1 } = {}) {
  const P = pts.map(([x, y]) => ({ x, y, z: 0.4 }));
  const run = {
    start: 0, end: 0, layer: 2, obj: "", from: P[0], fIn: 3000, fOut: 3000, absE: false, eIn: 0, width: 0.42, height: 0.2,
    segs: P.slice(1).map((to, k) => ({ to, e: Math.hypot(to.x - P[k].x, to.y - P[k].y) * 0.03, f: f(k) })),
  };
  const xs = P.map((p) => p.x), ys = P.map((p) => p.y);
  const box = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys) - 1, maxY: Math.max(...ys) + 1, minZ: 0, maxZ: 1 };
  return { runs: Array.from({ length: runs }, () => run), objects: { "": box } };
}
const straight = (opts) => wallOf([[0, 0], [200, 0]], opts);
const circle = (r, seg, opts) => {
  const n = Math.round((2 * Math.PI * r) / seg);
  return wallOf(Array.from({ length: n + 1 }, (_, k) => [r * Math.cos((2 * Math.PI * k) / n), r * Math.sin((2 * Math.PI * k) / n)]), opts);
};

const pathOf = (run, segs) => [run.from, ...segs.map((s) => s.to)];
/** Direction change at every interior point, degrees. */
function turns(pts) {
  const out = [];
  for (let k = 1; k < pts.length - 1; k++) {
    const ux = pts[k].x - pts[k - 1].x, uy = pts[k].y - pts[k - 1].y;
    const vx = pts[k + 1].x - pts[k].x, vy = pts[k + 1].y - pts[k].y;
    out.push(Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)) * 180 / Math.PI);
  }
  return out;
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const max = (a) => a.reduce((x, y) => Math.max(x, y), -Infinity);
const lengths = (pts) => pts.slice(1).map((p, k) => Math.hypot(p.x - pts[k].x, p.y - pts[k].y));
/** Turns over all runs of a wall repeated with different noise. */
const allTurns = (wall, s) => applyFuzz(wall, s).out.flatMap((o, k) => turns(pathOf(wall.runs[k], o)));
function distToWall(p, wall) {
  let d = Infinity;
  for (let k = 1; k < wall.length; k++) {
    const a = wall[k - 1], b = wall[k];
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
    d = Math.min(d, Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy));
  }
  return d;
}

const sources = { bambu: bambuGcode({ layers: 4 }), prusa: prusaGcode({ layers: 4 }), slotted: slottedBaseGcode({ layers: 3 }) };

describe("classic and perlin are unchanged by the smooth option", () => {
  // md5 of the exported G-code, taken from main before smooth fuzz was added.
  const PINS = {
    "classic plain bambu": "43e1d0d3705c504a04d34cf1e807d0dd",
    "classic plain prusa": "69fe6a08b0803eac4470ddd2f0f6ad1b",
    "classic plain slotted": "39800b378fc4194f46fe414480d6967c",
    "classic outwardZ bambu": "f2cc577288e3e71f41f7cf4d0e64b8bf",
    "classic outwardZ prusa": "a34d687d01c71beb3c7ebb3e67503cd6",
    "classic outwardZ slotted": "0a4fff25419ea99d07b430c018c655f6",
    "perlin plain bambu": "b4b476e56723bb34e7ab72409f0f4e84",
    "perlin plain prusa": "66218dbb597d160f4039dc6b0ab7b97b",
    "perlin plain slotted": "85a514b847c337dd67eb4f398cfd2416",
    "perlin outwardZ bambu": "32a3b769f36d230f8c2b1620d4229dd0",
    "perlin outwardZ prusa": "3fbd207f7398bd00db47f494d95eae72",
    "perlin outwardZ slotted": "7d62daaba4d8d237ad96d410424af55b",
  };
  const fuzz = {
    plain: { seed: 7 },
    outwardZ: { seed: 3, mode: "outward", zJitter: 0.05, walls: "outermost", pointDist: 0.4 },
  };
  it.each(Object.entries(PINS))("%s", (name, md5) => {
    const [noise, f, src] = name.split(" ");
    const p = parseGcode(sources[src]);
    const stack = f === "plain" ? all : [makeLayer("stripes", { params: { count: 5, duty: 0.5, phase: 0 } })];
    const text = emitGcode(p, applyFuzz(p, settings({ ...fuzz[f], noise }, stack)).out);
    expect(createHash("md5").update(text).digest("hex")).toBe(md5);
  });
});

describe("smooth fuzz: file rules", () => {
  it.each(Object.keys(sources))("%s: an empty mask is byte-identical", (k) => {
    const p = parseGcode(sources[k]);
    expect(emitGcode(p, applyFuzz(p, settings({}, [])).out)).toBe(sources[k]);
  });

  it("gives the same bytes for the same seed and different ones for another", () => {
    const p = parseGcode(sources.bambu);
    const text = (seed) => emitGcode(p, applyFuzz(p, settings({ seed })).out);
    expect(text(7)).toBe(text(7));
    expect(text(7)).not.toBe(text(8));
  });

  it("varies between layers", () => {
    const { out } = applyFuzz(straight({ runs: 2 }), settings());
    expect(out[0].map((s) => s.to.y)).not.toEqual(out[1].map((s) => s.to.y));
  });

  it.each([{}, { mode: "outward" }, { walls: "outermost" }, { walls: "contour" }, { zJitter: 0.06 }])(
    "ends every run exactly on its last point with %o", (extra) => {
      for (const src of [...Object.values(sources), lampGcode()]) {
        const p = parseGcode(src);
        const { out } = applyFuzz(p, settings(extra, stripes));
        expect(out.some(Boolean)).toBe(true);
        out.forEach((segs, k) => { if (segs) expect(segs.at(-1).to).toEqual(p.runs[k].segs.at(-1).to); });
      }
    });

  it("resyncs absolute E and matches the original extrusion per mm", () => {
    const p = parseGcode(sources.prusa);
    const { out } = applyFuzz(p, settings({}, stripes));
    out.forEach((segs, k) => {
      if (!segs) return;
      const pts = pathOf(p.runs[k], segs);
      lengths(pts).forEach((l, i) => expect(segs[i].e / l).toBeCloseTo(0.03, 5));
    });
    expect(emitGcode(p, out)).toMatch(/G92 E/);
  });

  it("follows the original wall where its extrusion rate or feedrate changes", () => {
    const wall = wallOf([[0, 0], [30.1, 0], [60, 0]], { f: (k) => (k ? 1200 : 3000) });
    wall.runs[0].segs[1].e *= 2;
    const segs = applyFuzz(wall, settings()).out[0];
    const pts = pathOf(wall.runs[0], segs);
    lengths(pts).forEach((l, i) => {
      const second = pts[i].x + pts[i + 1].x > 60.2;
      expect(segs[i].f).toBe(second ? 1200 : 3000);
      expect(segs[i].e / l).toBeCloseTo(second ? 0.06 : 0.03, 9);
    });
  });
});

describe("smooth fuzz: mask", () => {
  const wall = circle(20, 0.2);
  const full = applyFuzz(wall, settings()).out[0];
  const part = applyFuzz(wall, settings({}, stripes)).out[0];
  const key = (s) => `${s.to.x},${s.to.y}`;

  it("editing the mask does not reshuffle the noise", () => {
    const known = new Set(full.map(key));
    const atFull = part.filter((s) => s.amp === 1);
    expect(atFull.length).toBeGreaterThan(20);
    for (const s of atFull) expect(known.has(key(s))).toBe(true);
  });

  it("copies original moves unchanged where the mask is zero", () => {
    const orig = new Set(wall.runs[0].segs.map((s) => `${key(s)},${s.e}`));
    const kept = part.filter((s) => orig.has(`${key(s)},${s.e}`));
    // Stripes cover half of the circle; the other half is copied, bar the odd join.
    expect(kept.length).toBeGreaterThan(wall.runs[0].segs.length * 0.45);
  });

  it("leaves and rejoins the wall without a kick at hard mask edges", () => {
    expect(max(turns(pathOf(wall.runs[0], part)))).toBeLessThan(25);
  });

  it("never adds tiny moves where fuzz starts and stops", () => {
    expect(Math.min(...lengths(pathOf(wall.runs[0], part)))).toBeGreaterThan(0.05);
  });

  it("still fuzzes stripes narrower than the easing distance", () => {
    const thin = [makeLayer("stripes", { feather: 0, params: { count: 40, duty: 0.5, phase: 0 } })];
    const segs = applyFuzz(wall, settings({}, thin)).out[0];
    expect(max(segs.map((s) => Math.abs(Math.hypot(s.to.x, s.to.y) - 20)))).toBeGreaterThan(0.03);
  });
});

describe("smooth fuzz: shape", () => {
  const walls = { straight: straight({ runs: 20 }), circle: circle(15, 0.2, { runs: 20 }) };

  it.each(Object.entries(walls))("%s: turns far less than classic at the same thickness", (_, wall) => {
    const s = allTurns(wall, settings()), c = allTurns(wall, settings({ noise: "classic" }));
    expect(mean(s)).toBeLessThan(mean(c) / 3);
    expect(max(s)).toBeLessThan(max(c) / 3);
    expect(max(s)).toBeLessThan(25);
  });

  it.each(Object.entries(walls))("%s: leaves the seam along the wall", (_, wall) => {
    applyFuzz(wall, settings()).out.forEach((segs, k) => {
      const pts = pathOf(wall.runs[k], segs), o = pathOf(wall.runs[k], wall.runs[k].segs);
      const dir = (a, b) => Math.atan2(b.y - a.y, b.x - a.x);
      const diff = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b))) * 180 / Math.PI;
      expect(diff(dir(pts[0], pts[1]), dir(o[0], o[1]))).toBeLessThan(6);
      expect(diff(dir(pts.at(-2), pts.at(-1)), dir(o.at(-2), o.at(-1)))).toBeLessThan(6);
    });
  });

  it.each(Object.entries(walls))("%s: stays within thickness, and uses most of it", (_, wall) => {
    const far = applyFuzz(wall, settings()).out.map((segs, k) => {
      const o = pathOf(wall.runs[k], wall.runs[k].segs);
      return max(segs.map((s) => distToWall(s.to, o)));
    });
    expect(max(far)).toBeLessThanOrEqual(DEFAULT_FUZZ.thickness + 1e-9);
    expect(max(far)).toBeGreaterThan(DEFAULT_FUZZ.thickness * 0.8);
  });

  it("outward mode never cuts into the part", () => {
    for (const segs of applyFuzz(walls.circle, settings({ mode: "outward" })).out) {
      for (const s of segs) expect(Math.hypot(s.to.x, s.to.y)).toBeGreaterThan(15 - 0.001);
    }
  });

  it("keeps square corners crisp, without doubling back", () => {
    const sq = wallOf([[10, -20], [20, -20], [20, 20], [-20, 20], [-20, -20], [10, -20]], { runs: 20 });
    applyFuzz(sq, settings()).out.forEach((segs) => {
      const pts = pathOf(sq.runs[0], segs);
      for (const [x, y] of [[20, 20], [-20, 20], [-20, -20]]) {
        expect(Math.min(...pts.map((p) => Math.hypot(p.x - x, p.y - y)))).toBeLessThan(1e-9);
      }
      expect(max(turns(pts))).toBeLessThan(100);
    });
  });

  it("still fuzzes a coarse polygon whose corners are close together", () => {
    const oct = wallOf(Array.from({ length: 9 }, (_, k) => [4 * Math.cos((k * Math.PI) / 4), 4 * Math.sin((k * Math.PI) / 4)]), { runs: 10 });
    const o = pathOf(oct.runs[0], oct.runs[0].segs);
    expect(max(applyFuzz(oct, settings()).out.flatMap((segs) => segs.map((s) => distToWall(s.to, o))))).toBeGreaterThan(0.08);
  });

  it("does not over-sample small finely segmented curves", () => {
    const { stats } = applyFuzz(circle(2, 0.05), settings());
    expect(stats.pointsAfter / (4 * Math.PI)).toBeLessThan(3.5);
  });

  it("respects the density cap, and spaces points out for gentler waves", () => {
    const count = (f) => applyFuzz(walls.straight, settings(f)).stats.pointsAfter / 20 / 200;
    expect(count({ thickness: 1, waveLength: 2 })).toBeLessThanOrEqual(5.05);
    expect(count({ thickness: 1, waveLength: 2, maxPtsPerMm: 2 })).toBeLessThanOrEqual(2.05);
    expect(count({ waveLength: 12 })).toBeLessThan(count({}));
  });

  it("vertical fuzz leaves the sideways path alone and stays within its limit", () => {
    const flat = applyFuzz(walls.circle, settings()).out[0];
    const bumpy = applyFuzz(walls.circle, settings({ zJitter: 0.06 })).out[0];
    expect(bumpy.map((s) => [s.to.x, s.to.y, s.e])).toEqual(flat.map((s) => [s.to.x, s.to.y, s.e]));
    const dz = bumpy.map((s) => Math.abs(s.to.z - 0.4));
    expect(max(dz)).toBeLessThanOrEqual(0.06 + 1e-9);
    expect(max(dz)).toBeGreaterThan(0.03);
  });

  it("stays gentle where a progress line splits the loop into two runs", () => {
    const lines = lampGcode({ layers: 2 }).split("\n");
    const outer = lines.flatMap((l, i) => (l === "; FEATURE: Outer wall" ? [i] : []));
    lines.splice(outer[4] + 50, 0, "M73 P50 R10");
    const p = parseGcode(lines.join("\n"));
    const { out } = applyFuzz(p, settings());
    expect(p.runs.length).toBe(9);
    const joined = [...pathOf(p.runs[4], out[4]), ...out[5].map((s) => s.to)];
    expect(max(turns(joined))).toBeLessThan(25);
  });
});
