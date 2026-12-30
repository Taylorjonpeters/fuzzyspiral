import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

export default defineConfig({
  // The app shows its own version; package.json is the only place it is written.
  define: { __APP_VERSION__: JSON.stringify(version) },
  // Relative asset URLs, so the build works from any subpath.
  base: "./",
  server: {
    port: Number(process.env.PORT) || 5274,
    open: !process.env.PORT,
  },
  build: { target: "es2020", outDir: "dist" },
  worker: { format: "es" },
});
