// The small print-time box in the preview's top right corner: total time, and what the fuzz adds.
// Styled here rather than in styles.css because nothing else shares its look.

import { estimateParts, formatEstimate } from "../core/estimate.js";

const NOTE = "This is an estimate: how the printer's firmware plans motion isn't public.";

/** @param {HTMLElement} stage */
export function createTimeBox(stage) {
  const box = document.createElement("dl");
  box.hidden = true;
  Object.assign(box.style, {
    position: "absolute", top: "var(--sp-3)", right: "var(--sp-3)", margin: "0", padding: "var(--sp-2) var(--sp-3)",
    gridTemplateColumns: "auto auto", columnGap: "var(--sp-4)", rowGap: "2px",
    background: "var(--panel)", border: "1px solid var(--line)", borderRadius: "var(--r-card)",
    fontSize: "var(--fs-sm)", fontVariantNumeric: "tabular-nums",
  });
  stage.append(box);

  const row = (label, value) => {
    const dt = Object.assign(document.createElement("dt"), { textContent: label });
    dt.style.color = "var(--muted)";
    const dd = Object.assign(document.createElement("dd"), { textContent: value });
    Object.assign(dd.style, { margin: "0", textAlign: "right", fontWeight: "600" });
    return [dt, dd];
  };

  return {
    /** @param {{baseline: number | null, added: number}} time  seconds */
    update({ baseline, added }) {
      const { total, diff } = estimateParts(baseline, added);
      box.replaceChildren(...(total ? row("Total time", total) : []), ...row("Added", diff));
      box.title = `${formatEstimate(baseline, added)}\n${NOTE}`;
      box.hidden = false;
      box.style.display = "grid";
    },
  };
}
