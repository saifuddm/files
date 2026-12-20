import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Relative asset paths: the desktop app serves the build from its own `tripup://app/` protocol.
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  server: { port: 5733, strictPort: true, host: "127.0.0.1" },
  build: { outDir: "dist", emptyOutDir: true, target: "chrome140" },
});
