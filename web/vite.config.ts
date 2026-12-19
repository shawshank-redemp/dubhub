import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Dev: `npm run dev:web` (page on :5173) + `npm run serve` (API on :8787); API calls are proxied.
// Prod: `npm run build` writes web/dist, which the Hono server serves.
export default defineConfig({
  root: __dirname,
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: { proxy: { "/feed": "http://localhost:8787", "/answers": "http://localhost:8787", "/stats": "http://localhost:8787" } },
});
