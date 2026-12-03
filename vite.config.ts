import { defineConfig } from "vitest/config";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";

const local = (path: string) => decodeURIComponent(new URL(path, import.meta.url).pathname);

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
      ? {
          alias: [
            { find: /^solid-js$/, replacement: local("node_modules/solid-js/dist/solid.dev.js") },
            // Component tests render into happy-dom, so they need the DOM renderer, not the server one.
            { find: /^@solidjs\/web$/, replacement: local("node_modules/@solidjs/web/dist/web.dev.js") },
          ],
        }
      : undefined,
  // Logic tests run in Node; component tests (*.test.tsx) choose happy-dom in their first line.
  test: { include: ["src/**/*.test.ts", "src/**/*.test.tsx"], environment: "node" },
}));
