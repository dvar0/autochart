import { defineConfig, searchForWorkspaceRoot } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    {
      name: "autochart-dev-csp",
      transformIndexHtml(html) {
        if (command !== "serve") return html;
        return html.replace(
          "connect-src 'self'",
          "connect-src 'self' ws://127.0.0.1:* ws://localhost:*"
        );
      },
    },
  ],
  base: "./",
  resolve: {
    alias: {
      "@autochart/chart-writer": path.resolve("shared/chartWriter.js"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    // node_modules may be a link to another checkout; let fonts and other files from it load
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), fs.realpathSync("node_modules")] },
  },
}));
