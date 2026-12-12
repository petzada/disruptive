import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vite";

// UI do disruptive (ADR 0001). O mesmo build serve o desktop (Tauri) e, a partir do M2, o PWA.
export default defineConfig({
  plugins: [solid()],
  server: { port: 5173, strictPort: true },
  build: { target: "es2022" },
});
