import { defineConfig } from "@lovable.dev/vite-tanstack-config";

// Default target is the Lovable/Cloudflare worker build.
// For self-hosting on a VPS run `bun run build:vps` (NITRO_PRESET=node-server),
// which emits `.output/server/index.mjs` for `node .output/server/index.mjs`.
const preset = process.env.NITRO_PRESET;

export default defineConfig({
  tanstackStart: {
    server: { entry: "server" },
  },
  ...(preset ? { nitro: { preset } } : {}),
  vite: {
    server: {
      allowedHosts: [".trycloudflare.com"],
    },
  },
});
