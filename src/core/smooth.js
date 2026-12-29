// Smooth fuzz: the wall wanders in gentle waves instead of zigzagging from point to point.
//
// Classic fuzz offsets every point independently, original vertices included, so the path turns
// sharply at each one. Here the offset is a continuous wave along the wall's path length, and the
// wall is resampled at a spacing chosen from that wave. Original vertices are dropped wherever the
// new path stays on the wall without them, so a curve made of tiny segments ends up as smooth as
// one long straight side.

/** Direction change aimed for between moves at a wave's crest, radians. Sets the point spacing. */
const TURN = 0.2;
/** How far the resampled wall may cut inside the original before a vertex is kept, mm. */
const SAG = 0.01;
/** Corners sharper than this (cosine of the turn) get a point exactly on them. */
const CORNER_COS = Math.cos(Math.PI / 6);
const EPS = 1e-7;

const smoothstep = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/**
 * Point spacing for a wave: fine enough that crests turn gently, never finer than the density
 * cap, and never so coarse that the wave loses its shape.
 * @param {import('./fuzz.js').FuzzSettings} F
 */
export function smoothSpacing(F) {
  const amp = F.mode === "outward" ? F.thickness / 2 : F.thickness;
  const curvature = amp * ((2 * Math.PI) / F.waveLength) ** 2;
  return Math.max(Math.min(TURN / curvature, F.waveLength / 8), 1 / Math.max(F.maxPtsPerMm, 0.01));
}

/**
 * A random wave in [-1, 1]: crests and troughs alternate, with varying height and spacing, joined
 * by half cosines so the slope never jumps. Call it with increasing `s` only.
 * @param {() => number} rand
 * @param {number} waveLength  mean distance from crest to crest, mm
 * @returns {(s: number) => number}
 */
export function wave(rand, waveLength) {
  let sign = rand() < 0.5 ? -1 : 1;
  const crest = () => { sign = -sign; return sign * (0.4 + 0.6 * rand()); };
  const gap = () => (waveLength / 2) * (0.75 + 0.5 * rand());
  let x0 = -rand() * waveLength * 0.375, y0 = crest();
  let x1 = x0 + gap(), y1 = crest();
  return (s) => {
    while (s > x1) { x0 = x1; y0 = y1; x1 = x0 + gap(); y1 = crest(); }
    return y0 + ((y1 - y0) * (1 - Math.cos((Math.PI * (s - x0)) / (x1 - x0)))) / 2;
  };
}

/** Distance from p to the segment a-b, in XY. */
function offChord(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t);
}

/**
 * Points along the wall about `ds` apart, both ends included. Sharp corners and feedrate changes
 * land exactly on a point; other vertices only when skipping them would cut the wall by over SAG.
 * @param {import('./parse.js').Pt[]} pts
 * @param {import('./parse.js').Seg[]} segs
 * @param {number[]} S  path length at each vertex
 * @param {number} ds
 * @returns {{x:number, y:number, z:number, s:number}[]}
 */
function resample(pts, segs, S, ds) {
  const n = segs.length;
  const anchors = [];
  for (let k = 1; k < n; k++) {
    const a = pts[k - 1], b = pts[k], c = pts[k + 1];
    const ux = b.x - a.x, uy = b.y - a.y, vx = c.x - b.x, vy = c.y - b.y;
    const feed = segs[k].f !== segs[k - 1].f;
    if (feed || ux * vx + uy * vy < CORNER_COS * Math.hypot(ux, uy) * Math.hypot(vx, vy)) anchors.push({ k, must: feed });
  }
  anchors.push({ k: n, must: true });

  const out = [{ ...pts[0], s: 0 }];
  let cur = 0; // path length reached
  let v = 1;   // first vertex beyond it
  let a = 0;   // first anchor beyond it
  while (cur < S[n] - EPS) {
    while (S[v] <= cur + EPS) v++;
    while (S[anchors[a].k] <= cur + EPS) a++;
    // Aim for the next anchor, splitting what is left evenly rather than leaving a tiny move.
    // A corner closer than half a step is only honoured if skipping it would cut the wall.
    let t = a;
    while (!anchors[t].must && S[anchors[t].k] - cur < ds / 2) t++;
    const rem = S[anchors[t].k] - cur;
    let next = rem <= ds ? S[anchors[t].k] : cur + (rem < 2 * ds ? rem / 2 : ds);
    const from = out[out.length - 1];
    for (;;) {
      let j = v;
      while (S[j] < next - EPS) j++;
      const p0 = pts[j - 1], p1 = pts[j];
      const u = S[j] - next < EPS ? 1 : (next - S[j - 1]) / (S[j] - S[j - 1]);
      const p = u === 1 ? { ...p1, s: S[j] }
        : { x: p0.x + (p1.x - p0.x) * u, y: p0.y + (p1.y - p0.y) * u, z: p0.z + (p1.z - p0.z) * u, s: next };
      let cuts = false;
      for (let q = v; q < j && !cuts; q++) cuts = offChord(pts[q], from, p) > SAG;
      if (!cuts) { out.push(p); cur = p.s; break; }
      next = S[j - 1]; // back up to the furthest vertex that still follows the wall
    }
  }
  return out;
}

/**
 * Mask values eased along the wall: next to anything lower, the value climbs from there over
 * `reach` mm with no slope at either end. It never exceeds the mask, so zero stays zero, and a
 * level stretch longer than twice the reach still gets there in full.
 */
function ease(m, base, reach) {
  return m.map((mi, i) => {
    if (mi <= 0) return 0;
    let a = mi;
    for (const dir of [-1, 1]) {
      let low = 1;
      for (let j = i + dir; j >= 0 && j < m.length; j += dir) {
        const d = Math.abs(base[j].s - base[i].s);
        if (d >= reach) break;
        if (m[j] < mi) low = Math.min(low, (m[j] + (mi - m[j]) * smoothstep(d / reach)) / mi);
      }
      a *= low;
    }
    return a;
  });
}

/**
 * How much of the offset each point may use because of nearby sharp corners. A wave pushed into a
 * corner would make the path double back on itself, so offsets shrink towards one: slightly at
 * 30 degrees, by half at 60, to nothing at 90, which leaves square corners crisp.
 */
function cornerRoom(base, reach) {
  const room = base.map((p, i) => {
    if (i === 0 || i === base.length - 1) return 1;
    const a = base[i - 1], b = base[i + 1];
    const ux = p.x - a.x, uy = p.y - a.y, vx = b.x - p.x, vy = b.y - p.y;
    const c = (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1);
    return c < CORNER_COS ? Math.max(0, c) : 1;
  });
  return room.every((c) => c === 1) ? room : ease(room, base, reach);
}

/**
 * Smooth fuzz for one run. Everything random depends only on the run and the settings, never on
 * the mask.
 * @param {import('./parse.js').Run} run
 * @param {number} side     +1/-1, turns a segment's right-hand normal towards the air
 * @param {import('./fuzz.js').FuzzSettings} F
 * @param {(p: import('./parse.js').Pt) => number} mask
 * @param {() => number} rand   sideways stream
 * @param {() => number} randZ  vertical stream
 * @param {(amp: number, r: number) => number} zOff
 * @returns {import('./fuzz.js').OutSeg[] | null}  null when no point of the run is fuzzed
 */
export function smoothRun(run, side, F, mask, rand, randZ, zOff) {
  const pts = [run.from, ...run.segs.map((s) => s.to)];
  const S = [0], E = [0];
  run.segs.forEach((seg, k) => {
    S.push(S[k] + Math.hypot(pts[k + 1].x - pts[k].x, pts[k + 1].y - pts[k].y));
    E.push(E[k] + seg.e);
  });
  const ds = smoothSpacing(F);
  const base = resample(pts, run.segs, S, ds);
  const N = base.length - 1;

  // Both ends count as smooth wall: the last point is the seam and the first is where the nozzle
  // already is. Easing towards them makes the path leave and rejoin the wall without a kick, also
  // where a mid-wall command splits one loop into several runs.
  const m = base.map((p, i) => (i === 0 || i === N ? 0 : mask(p)));
  const amp = ease(m, base, F.waveLength / 2);
  if (!amp.some((a) => a > 0)) return null;

  const room = cornerRoom(base, F.waveLength / 2);
  const side_ = wave(rand, F.waveLength), up = wave(randZ, F.waveLength);
  const moved = base.map((p, i) => {
    let r = side_(p.s);
    const rz = up(p.s);
    if (amp[i] === 0) return p;
    if (F.mode === "outward") r = (r + 1) / 2;
    // The normal comes from the resampled neighbours, so it turns gradually along a curve made
    // of short segments and splits the angle at a corner.
    const a = base[i - 1], b = base[i + 1];
    const la = Math.hypot(p.x - a.x, p.y - a.y) || 1, lb = Math.hypot(b.x - p.x, b.y - p.y) || 1;
    const ax = (p.x - a.x) / la, ay = (p.y - a.y) / la;
    let tx = ax + (b.x - p.x) / lb, ty = ay + (b.y - p.y) / lb;
    let tl = Math.hypot(tx, ty);
    if (tl < 1e-6) { tx = ax; ty = ay; tl = 1; } // doubles straight back
    const off = (F.thickness * amp[i] * room[i] * r * side) / tl;
    return { x: p.x + ty * off, y: p.y - tx * off, z: p.z + zOff(amp[i], rz) };
  });

  /** @type {import('./fuzz.js').OutSeg[]} */
  const res = [];
  let prev = pts[0], prevS = 0;
  let k = 0;  // segment holding prevS
  let ke = 0; // segment holding the last extrusion lookup
  const eAt = (s) => {
    while (ke < run.segs.length - 1 && S[ke + 1] < s) ke++;
    const len = S[ke + 1] - S[ke];
    return len > 0 ? E[ke] + (run.segs[ke].e * (s - S[ke])) / len : E[ke + 1];
  };
  let prevE = 0;
  /** Extrude to q, which sits at path length s, at the original wall's rate over that stretch. */
  const push = (q, s, a) => {
    while (k < run.segs.length - 1 && S[k + 1] < s - EPS) k++;
    const e1 = eAt(s);
    const rate = s > prevS ? (e1 - prevE) / (s - prevS) : 0;
    res.push({ to: { x: q.x, y: q.y, z: q.z }, e: rate * Math.hypot(q.x - prev.x, q.y - prev.y), f: run.segs[k].f, amp: a });
    prev = q; prevS = s; prevE = e1;
  };
  let v = 1; // next original vertex to pass
  /** Copy the original vertices up to path length s. */
  const copyTo = (s) => {
    for (; v < pts.length && S[v] <= s + EPS; v++) {
      if (S[v] <= prevS + EPS) continue;
      const whole = prev === pts[v - 1];
      push(pts[v], S[v], 0);
      if (whole) res[res.length - 1].e = run.segs[v - 1].e;
    }
  };
  for (let i = 1; i <= N; i++) {
    const was = amp[i - 1] > 0, is = amp[i] > 0;
    if (is) {
      if (!was) {
        copyTo(base[i - 1].s);
        // Leave from the vertex just passed if there is one, instead of adding a tiny move.
        if (base[i - 1].s - prevS > ds / 4) push(base[i - 1], base[i - 1].s, 0);
      }
      push(moved[i], base[i].s, amp[i]);
    } else if (was) {
      // Rejoin the wall here, or at an original vertex if one is just ahead.
      while (v < pts.length && S[v] < base[i].s - EPS) v++;
      const snap = i === N || (amp[i + 1] === 0 && S[v] - base[i].s < ds / 4);
      if (snap) push(pts[i === N ? pts.length - 1 : v], i === N ? S[S.length - 1] : S[v], 0);
      else push(base[i], base[i].s, 0);
    } else {
      copyTo(base[i].s);
    }
  }
  return res;
}
