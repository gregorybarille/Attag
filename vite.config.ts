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
  // Tests run in Node; resolve Solid's browser build so signals react as in the app.
  resolve: mode === "test" ? { conditions: ["browser", "development"] } : undefined,
  test: { include: ["src/**/*.test.ts"], environment: "node" },
}));
