import { defineConfig } from "vitest/config";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";

// Tauri expects a fixed dev port and must see Rust errors in the terminal.
export default defineConfig(({ mode }) => ({
  plugins: [solid(), tailwindcss()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  // WebKit on both targets (WKWebView, WebKitGTK); Tailwind 4 needs Safari 16.4+.
  build: { target: "safari16.4" },
  // Tests run in Node, where `solid-js` resolves to its server build (no reactivity).
  // Point it at the browser build so signals and stores behave as in the app.
  resolve:
    mode === "test"
      ? { alias: [{ find: /^solid-js$/, replacement: decodeURIComponent(new URL("node_modules/solid-js/dist/solid.dev.js", import.meta.url).pathname) }] }
      : undefined,
  test: { include: ["src/**/*.test.ts"], environment: "node" },
}));
