import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { VitePWA } from "vite-plugin-pwa";

// Dev: Vite on :5173 forwards the API and the pet set to the hub (HUB_URL, default :8700).
// Production: `pnpm --filter @afar/client build`, and the hub serves dist/ itself.
const hub = process.env.HUB_URL ?? "http://127.0.0.1:8700";

export default defineConfig({
  plugins: [
    preact(),
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      registerType: "autoUpdate",
      injectRegister: false,
      injectManifest: { globPatterns: ["**/*.{js,css,html,svg,webmanifest}"] },
      manifest: {
        name: "somewhere-afar",
        short_name: "somewhere-afar",
        description: "Your assistant, with a pet",
        start_url: "/",
        display: "standalone",
        background_color: "#fff7f8",
        theme_color: "#e0435f",
        icons: [
          { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          { src: "/icon-maskable.svg", sizes: "any", type: "image/svg+xml", purpose: "maskable" },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      "/v1": { target: hub, ws: true },
      "/health": hub,
      "/pet-set": hub,
    },
  },
});
