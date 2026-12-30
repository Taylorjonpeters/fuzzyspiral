// What's new, newest first. The `id` is the release date and decides what a returning visitor has
// already seen, so give every new entry a later id than the one before it. `version` is semver:
// the newest entry must match package.json (a test checks), so bump both together. New features
// bump the middle number, fixes the last. Write for people who
// print, not for people who read diffs: say what they can now do.

/** @typedef {{id: string, version: string, title: string, items: string[]}} ChangelogEntry */

/** @type {ChangelogEntry[]} */
export const CHANGELOG = [
  {
    id: "2026-12-30",
    version: "0.4.1",
    title: "Smoother slider changes",
    items: [
      "The fuzzy skin close-up now stays visible while the preview updates, so you can keep adjusting until you like it.",
      "The preview waits until you let go of a slider, and skips straight to your newest settings when you make several quick changes.",
    ],
  },
  {
    id: "2026-11-27",
    version: "0.4.0",
    title: "Vertical fuzz",
    items: [
      "A new Vertical slider under Thickness also wobbles the nozzle up and down, for a faint ripple between layers. It starts at 0 (off). Try 0.02 to 0.08 mm and print a small test first.",
    ],
  },
  {
    id: "2026-11-19",
    version: "0.3.0",
    title: "A new look",
    items: [
      "FuzzySpiral now shares its look with PlyWooder: same fonts and colours, with light and dark themes that follow your system.",
      "The spiral logo is animated, and it shows while a file loads. There is a new icon in your browser tab.",
    ],
  },
  {
    id: "2026-10-29",
    version: "0.2.1",
    title: "Loading feedback",
    items: ["Slow work, like reading a big file or rebuilding the preview, now shows a loading indicator."],
  },
  {
    id: "2026-10-20",
    version: "0.2.0",
    title: "Draw your pattern, and a solid view",
    items: [
      "Draw on model: drag across the part to draw a spiral, or a gradient that fades fuzz in or out with height. Scroll while dragging to fine-tune it.",
      "Solid view shows the walls as printed beads, so you can judge how the surface will look.",
      "Outermost skin only fuzzes just the surface you see from outside, and leaves inside faces smooth.",
    ],
  },
];
