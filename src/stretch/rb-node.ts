// Rubber Band (GPLv2) pitch-correction node. See worklets/rubberband-worklet.src.js for how it is built and used.
export type RbQuality = "faster" | "finer";

let wasmBytes: Promise<ArrayBuffer> | null = null;
const loaded = new WeakSet<BaseAudioContext>();

export class RubberBandNode extends AudioWorkletNode {
  /** Pitch scale to apply: semitone shift divided by the playback speed, so the tempo change keeps its key. */
  get pitch(): AudioParam { return this.parameters.get("pitch")!; }

  static async create(ctx: BaseAudioContext, quality: RbQuality): Promise<RubberBandNode> {
    const base = import.meta.env.BASE_URL;
    if (!loaded.has(ctx)) { await ctx.audioWorklet.addModule(`${base}rubberband-worklet.js`); loaded.add(ctx); }
    wasmBytes ??= fetch(`${base}rubberband.wasm`).then((r) => { if (!r.ok) throw new Error("rubberband.wasm not found"); return r.arrayBuffer(); }).catch((e) => { wasmBytes = null; throw e; });
    const bytes = await wasmBytes;
    const node = new RubberBandNode(ctx, "rubberband-processor", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit", processorOptions: { quality } });
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error("Rubber Band did not start")), 6000);
      node.port.onmessage = (e) => { clearTimeout(t); if (e.data.type === "ready") res(); else rej(new Error(String(e.data.message))); };
      node.port.postMessage({ type: "wasm", bytes: bytes.slice(0) });
    });
    return node;
  }

  /** Drop the audio still inside the stretcher (after a seek, so the old position does not leak into the new one). */
  flush() { this.port.postMessage({ type: "reset" }); }
}
