import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vite";

// O modo pwa usa a mesma UI sem empacotar a entrada nativa do Tauri.
export default defineConfig(({ mode }) => ({
  base: mode === "pwa" ? "/bots/" : "/",
  publicDir: mode === "pwa" ? "pwa" : "public",
  plugins: [solid()],
  server: { port: 5173, strictPort: true },
  build: { target: "es2022", outDir: mode === "pwa" ? "build/pwa" : "dist" },
}));
