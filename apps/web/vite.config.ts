import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:5101",
        changeOrigin: true,
      },
      "/hubs": {
        target: "http://localhost:5101",
        ws: true,
      },
      "/uploads": {
        target: "http://localhost:5101",
        changeOrigin: true,
      },
    },
  },
});
