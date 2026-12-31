import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Built into dist/, which the daemon serves at /ui/ next to its API. In
 * development Vite serves the UI and hands everything else to a daemon.
 */
export default defineConfig({
  base: "/ui/",
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "^/(?!ui/)": process.env.TSUZURI_ENDPOINT ?? "http://127.0.0.1:8787",
    },
  },
});
