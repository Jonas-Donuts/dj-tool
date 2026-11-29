/// <reference lib="webworker" />
// Runs Meta's HTDemucs model (ONNX) in a worker so the DJ interface never freezes.
// Everything happens on the user's machine: the only network request is the one-time model download,
// which is then kept in the browser's Cache Storage.

import * as ort from "onnxruntime-web";
import { DemucsProcessor } from "demucs-web";
import type { WorkerIn, WorkerOut, StemPhase } from "./protocol";

const post = (m: WorkerOut, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

ort.env.wasm.wasmPaths = `${self.location.origin}${import.meta.env.BASE_URL}ort/`;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(navigator.hardwareConcurrency || 4, 8) : 1;

let processor: DemucsProcessor | null = null;
let loadedUrl = "";
let backend = "wasm";
let currentId = 0;
let segmentStart = 0;

async function hasWebGpu(): Promise<boolean> {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    return !!gpu && !!(await gpu.requestAdapter());
  } catch {
    return false;
  }
}

async function getModelBytes(url: string, id: number): Promise<ArrayBuffer> {
  const status = (phase: StemPhase, progress: number, detail?: string) => post({ type: "status", id, phase, progress, detail });
  let cache: Cache | null = null;
  try {
    cache = await caches.open("dj-tool-models");
    const hit = await cache.match(url);
    if (hit) { status("model-download", 1, "cached"); return await hit.arrayBuffer(); }
  } catch { /* Cache Storage unavailable: just download */ }

  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Model download failed (HTTP ${res.status}). Check your connection, or host the model yourself.`);
  const total = Number(res.headers.get("Content-Length")) || 0;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    status("model-download", total ? got / total : 0, `${(got / 1048576).toFixed(0)}${total ? ` / ${(total / 1048576).toFixed(0)}` : ""} MB`);
  }
  const bytes = new Uint8Array(got);
  let off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.length; }
  try { await cache?.put(url, new Response(bytes, { headers: { "Content-Type": "application/octet-stream" } })); } catch { /* quota: fine */ }
  return bytes.buffer;
}

async function ensureProcessor(url: string, id: number): Promise<DemucsProcessor> {
  if (processor && loadedUrl === url) return processor;
  const bytes = await getModelBytes(url, id);
  post({ type: "status", id, phase: "model-load", progress: 0, detail: "starting the model" });

  const proc = new DemucsProcessor({
    ort,
    onProgress: ({ progress, currentSegment, totalSegments }) => {
      const elapsed = (performance.now() - segmentStart) / 1000;
      const remaining = currentSegment > 0 ? (elapsed / currentSegment) * (totalSegments - currentSegment) : 0;
      post({ type: "status", id: currentId, phase: "separating", progress, detail: `${currentSegment}/${totalSegments} · about ${Math.max(1, Math.round(remaining / 60))} min left` });
    },
  });
  const gpu = await hasWebGpu();
  const attempts: { name: string; eps: string[] }[] = gpu
    ? [{ name: "webgpu", eps: ["webgpu", "wasm"] }, { name: "wasm", eps: ["wasm"] }]
    : [{ name: "wasm", eps: ["wasm"] }];
  let lastErr: unknown = null;
  for (const a of attempts) {
    try {
      // loadModel accepts the raw bytes; sessionOptions is read at call time.
      (proc as unknown as { sessionOptions: unknown }).sessionOptions = { executionProviders: a.eps, enableCpuMemArena: false, enableMemPattern: false };
      await proc.loadModel(bytes);
      backend = a.name;
      processor = proc;
      loadedUrl = url;
      return proc;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function separate(m: Extract<WorkerIn, { type: "separate" }>) {
  currentId = m.id;
  const proc = await ensureProcessor(m.modelUrl, m.id);
  post({ type: "status", id: m.id, phase: "separating", progress: 0, detail: backend === "webgpu" ? "using your GPU" : "using the CPU (slow: WebGPU not available)" });
  segmentStart = performance.now();
  const r = await proc.separate(m.left, m.right);
  const stems = { drums: r.drums, bass: r.bass, other: r.other, vocals: r.vocals };
  post(
    { type: "done", id: m.id, stems, backend },
    Object.values(stems).flatMap((s) => [s.left.buffer, s.right.buffer] as ArrayBuffer[]),
  );
}

/** Used by automated tests: proves the runtime (WASM, threads, isolation) works in this environment. */
async function selftest(m: Extract<WorkerIn, { type: "selftest" }>) {
  const session = await ort.InferenceSession.create(m.model, { executionProviders: ["wasm"] });
  const x = new ort.Tensor("float32", Float32Array.from([1, 2, 3, 4]), [1, 4]);
  const out = await session.run({ [session.inputNames[0]]: x });
  const y = out[session.outputNames[0]].data as Float32Array;
  post({
    type: "selftest", id: m.id,
    info: {
      output: Array.from(y), crossOriginIsolated: self.crossOriginIsolated, threads: ort.env.wasm.numThreads,
      sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined", webgpuAdapter: await hasWebGpu(), ortVersion: ort.env.versions?.common,
    },
  });
}

self.onmessage = async (e: MessageEvent<WorkerIn>) => {
  const m = e.data;
  try {
    if (m.type === "separate") await separate(m);
    else if (m.type === "selftest") await selftest(m);
  } catch (err) {
    post({ type: "error", id: m.id, message: err instanceof Error ? err.message : String(err) });
  }
};
