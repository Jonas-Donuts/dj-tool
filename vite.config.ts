import { defineConfig } from "vite";

// SharedArrayBuffer (multi-threaded WASM inference) needs cross-origin isolation.
// Whatever hosts the built app must send these two headers too.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  // 127.0.0.1 (not "localhost") because Spotify only accepts loopback IP redirect addresses
  server: { host: "127.0.0.1", port: 5173, headers: isolation },
  preview: { host: "127.0.0.1", port: 4173, headers: isolation },
  optimizeDeps: { exclude: ["onnxruntime-web"] },
  worker: { format: "es" },
  build: { target: "es2022" },
});
