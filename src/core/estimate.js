// How much print time the fuzz adds.
//
// Times each changed wall twice, original and fuzzed, with the same motion planner, and sums the
// differences. Fuzz moves are too short to reach the wall's feedrate, so acceleration and
// cornering decide the time; length / speed alone would be far too low.
//
// The planner is Marlin's classic one, which Prusa-family slicers also use for their estimates:
// trapezoidal speed profiles, look-ahead, and a corner speed limited by each axis's jerk.
// Everything outside the changed walls cancels out, so it is never timed.

/** @typedef {import('./parse.js').Motion} Motion */

// Speed for a wall whose file never set a feedrate, mm/min.
const FALLBACK_F = 1800;

/** Per-run times of the original walls. They don't depend on settings, so once per file is enough. */
const originalTimes = new WeakMap();

/**
 * Extra print time in seconds; negative if the fuzzed walls would print faster.
 * @param {import('./parse.js').Parsed} parsed
 * @param {({to: import('./parse.js').Pt, f: number}[] | null)[]} out  from applyFuzz; null = unchanged run
 * @returns {number}
 */
export function addedSeconds(parsed, out) {
  const { runs } = parsed;
  if (!out.some(Boolean)) return 0;
  let before = originalTimes.get(parsed);
  if (!before) originalTimes.set(parsed, (before = runTimes(runs)));
  const after = runTimes(runs, out);
  let sum = 0;
  for (let k = 0; k < runs.length; k++) if (out[k]) sum += after[k] - before[k];
  return sum;
}

/**
 * Seconds spent in each run. Runs that carry on from the one before (`run.joined`) are planned as
 * one path, so a wall interrupted by an M73 line isn't given a stop there. Every path starts and
 * ends at rest, before and after fuzzing alike.
 *
 * With `out`, fuzzed runs use their new segments, and paths with no fuzzed run are left at 0.
 * @param {import('./parse.js').Run[]} runs
 * @param {({to: import('./parse.js').Pt, f: number}[] | null)[]} [out]
 */
export function runTimes(runs, out) {
  const times = new Float64Array(runs.length);
  const plan = createPlan();
  for (let a = 0, b; a < runs.length; a = b) {
    b = a + 1;
    while (b < runs.length && runs[b].joined) b++;
    if (out) {
      let any = false;
      for (let k = a; k < b && !any; k++) any = !!out[k];
      if (!any) continue;
    }
    plan.reset();
    const ends = [];
    for (let k = a; k < b; k++) ends.push(plan.add(runs[k].from, out?.[k] ?? runs[k].segs, runs[k].motion));
    plan.solve();
    let from = 0;
    for (let k = a; k < b; k++) {
      times[k] = plan.time(from, ends[k - a]);
      from = ends[k - a];
    }
  }
  return times;
}

/** Look-ahead planner over flat arrays, reused between paths: files run to millions of moves. */
function createPlan() {
  let cap = 4096;
  let n = 0;
  let len = new Float64Array(cap);   // mm
  let acc = new Float64Array(cap);   // mm/s²
  let vel = new Float64Array(cap);   // top speed, mm/s
  let ent = new Float64Array(cap + 1); // entry speed squared; ent[n] is the final stop
  let ux = 0, uy = 0, uz = 0;        // direction of the last move added

  const grow = () => {
    cap *= 2;
    const wider = (a, size) => { const b = new Float64Array(size); b.set(a); return b; };
    len = wider(len, cap); acc = wider(acc, cap); vel = wider(vel, cap); ent = wider(ent, cap + 1);
  };

  return {
    reset() { n = 0; },

    /** Appends moves and returns the total count so far. */
    add(from, segs, /** @type {Motion} */ m) {
      let px = from.x, py = from.y, pz = from.z;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i], q = s.to;
        const dx = q.x - px, dy = q.y - py, dz = q.z - pz;
        const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (l < 1e-9) continue;
        px = q.x; py = q.y; pz = q.z;
        if (n === cap) grow();
        const x = dx / l, y = dy / l, z = dz / l;
        const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
        // An axis limit caps the whole move in proportion to that axis's share of it.
        const v = Math.min((s.f > 0 ? s.f : FALLBACK_F) / 60, m.vx / ax, m.vy / ay, m.vz / az);
        len[n] = l;
        vel[n] = v;
        acc[n] = Math.min(m.accel, m.ax / ax, m.ay / ay, m.az / az);
        let c = 0;
        if (n > 0) {
          c = Math.min(v, vel[n - 1], m.jx / axisJump(ux, x), m.jy / axisJump(uy, y), m.jz / axisJump(uz, z));
        }
        ent[n] = c * c;
        ux = x; uy = y; uz = z;
        n++;
      }
      return n;
    },

    /** Lowers corner speeds to what the moves on either side can brake from and speed up to. */
    solve() {
      ent[n] = 0;
      for (let i = n - 1; i > 0; i--) {
        const r = ent[i + 1] + 2 * acc[i] * len[i];
        if (r < ent[i]) ent[i] = r;
      }
      for (let i = 0; i < n - 1; i++) {
        const r = ent[i] + 2 * acc[i] * len[i];
        if (r < ent[i + 1]) ent[i + 1] = r;
      }
    },

    /** Seconds for moves [from, to). */
    time(from, to) {
      let t = 0;
      for (let i = from; i < to; i++) {
        const a = acc[i], v = vel[i], e0 = ent[i], e1 = ent[i + 1];
        const top2 = a * len[i] + (e0 + e1) / 2; // peak if it never cruises
        const ends = Math.sqrt(e0) + Math.sqrt(e1);
        if (top2 <= v * v) t += (2 * Math.sqrt(top2) - ends) / a;
        else t += (2 * v - ends) / a + (top2 - v * v) / (a * v);
      }
      return t;
    },
  };
}

/**
 * Speed jump on one axis at a corner, per mm/s of path speed. An axis that reverses counts its
 * larger side rather than the sum, as Marlin does: it passes through standstill on the way.
 */
function axisJump(a, b) {
  return a * b < 0 ? Math.max(Math.abs(a), Math.abs(b)) : Math.abs(a - b);
}

/** 15980 -> "4h 26m". Under a minute it gives seconds. */
export function formatDuration(seconds) {
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  const parts = [[Math.floor(m / 1440), "d"], [Math.floor(m / 60) % 24, "h"], [m % 60, "m"]];
  return parts.filter(([v]) => v).map(([v, u]) => v + u).join(" ");
}

/**
 * The estimate as text for display.
 * @param {number | null} baseline  the slicer's total, seconds
 * @param {number} added            seconds
 * @returns {{before: string | null, total: string | null, diff: string}}  no baseline, no totals
 */
export function estimateParts(baseline, added) {
  const size = Math.round(Math.abs(added));
  const diff = size === 0 ? "no change" : `${added < 0 ? "−" : "+"}${formatDuration(size)}`;
  if (!baseline) return { before: null, total: null, diff };
  // Round both parts the way they are shown, so the sum on screen always adds up.
  const shown = (s) => (s < 59.5 ? Math.round(s) : Math.round(Math.round(s) / 60) * 60);
  const before = shown(baseline);
  // Seconds would vanish into a total shown in minutes, so leave the total as it was.
  const change = size < 60 && before >= 60 ? 0 : Math.sign(added) * shown(size);
  return { before: formatDuration(before), total: formatDuration(Math.max(0, before + change)), diff };
}

/** The estimate as one line, e.g. "4h 26m → 4h 50m (+24m)". */
export function formatEstimate(baseline, added) {
  const { before, total, diff } = estimateParts(baseline, added);
  if (!before) return diff === "no change" ? "no added time" : `${diff} print time`;
  return before === total ? `${before} (${diff})` : `${before} → ${total} (${diff})`;
}
