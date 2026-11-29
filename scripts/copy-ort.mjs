// Copies the ONNX Runtime Web WASM runtime into public/ort so it is served from our own origin
// (no CDN needed, works offline, and satisfies cross-origin isolation).
import { cpSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "node_modules", "onnxruntime-web", "dist");
const dst = join(root, "public", "ort");
mkdirSync(dst, { recursive: true });
for (const f of [
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.wasm",
  "ort-wasm-simd-threaded.jsep.mjs",
  "ort-wasm-simd-threaded.jsep.wasm",
]) {
  const from = join(src, f);
  if (!existsSync(from)) { console.warn("missing in onnxruntime-web:", f); continue; }
  cpSync(from, join(dst, f));
}
console.log("ONNX Runtime WASM files copied to public/ort");
