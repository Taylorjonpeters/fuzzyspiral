// "What's new" dialog. Returning visitors see the entries they haven't seen yet, once. First-time
// visitors don't see it (everything is new to them); the help dialog has a link to reopen it.

import { CHANGELOG } from "../changelog.js";

const SEEN = "fuzzyspiral.changelogSeen";
// Visitors from before this feature have settings saved but no "seen" marker: show them what
// has changed since this date, not the whole history.
const BASELINE = "2026-10-15";
const LATEST = CHANGELOG[0]?.id ?? BASELINE;

const read = () => { try { return localStorage.getItem(SEEN); } catch { return null; } };
const write = (v) => { try { localStorage.setItem(SEEN, v); } catch {} };

/**
 * @param {HTMLDialogElement} dialog
 * @param {{returning: boolean}} opts  returning: this browser already had saved settings
 */
export function mountWhatsNew(dialog, { returning }) {
  /** @param {typeof CHANGELOG} entries */
  const render = (entries) => {
    const h = (tag, attrs, ...kids) => {
      const el = Object.assign(document.createElement(tag), attrs);
      el.append(...kids);
      return el;
    };
    dialog.replaceChildren(
      h("form", { method: "dialog" }, h("button", { className: "icon close", title: "Close", textContent: "×" })),
      h("h2", { textContent: "What's new" }),
      ...entries.flatMap((e) => [
        h("h3", { textContent: `v${e.version} · ${e.title}` }),
        h("ul", {}, ...e.items.map((t) => h("li", { textContent: t }))),
      ]),
      h("form", { method: "dialog", className: "actions" }, h("button", { className: "primary", textContent: "Got it", autofocus: true })),
    );
  };

  const open = (entries) => {
    render(entries);
    if (!dialog.open) dialog.showModal();
  };
  dialog.addEventListener("close", () => write(LATEST));

  const seen = read();
  if (seen === null && !returning) {
    write(LATEST); // first visit: nothing to announce
  } else {
    const since = seen ?? BASELINE;
    const unseen = CHANGELOG.filter((e) => e.id > since);
    if (unseen.length) setTimeout(() => open(unseen), 600);
  }

  return { openAll: () => open(CHANGELOG) };
}
