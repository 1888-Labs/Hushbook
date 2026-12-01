import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// The viewer decodes and verifies posts with the app's own wire format
// (app/src/wire.ts), so the browser and the CLI can never disagree. That file
// imports ./config.ts, which uses node:os; in the browser it gets web/src/config.ts.
const webConfig = fileURLToPath(new URL("./src/config.ts", import.meta.url));

export default defineConfig({
  base: process.env.HUSHBOOK_BASE ?? "/Hushbook/",
  plugins: [
    {
      name: "hushbook-browser-config",
      enforce: "pre",
      async resolveId(source, importer) {
        const from = importer?.replace(/\\/g, "/") ?? "";
        if (!from.includes("/app/src/")) return null;
        if (source === "./config.ts" && from.endsWith("app/src/wire.ts")) return webConfig;
        // Packages imported by app/src resolve from web/node_modules, so the
        // build never needs app/node_modules and the browser gets one copy.
        if (!source.startsWith(".") && !source.startsWith("/")) return this.resolve(source, webConfig, { skipSelf: true });
        return null;
      },
    },
  ],
  server: { fs: { allow: [".."] } },
  build: { target: "es2022", chunkSizeWarningLimit: 2000 },
});
