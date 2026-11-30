// AudioWorklet that pitch-corrects a stream with Rubber Band (GPLv2, https://breakfastquay.com/rubberband/) in real time.
// The deck plays its source resampled (tempo changed, pitch moved with it); this node moves the pitch back (time ratio 1), which keeps
// the tempo change and the key. Built into public/rubberband-worklet.js with esbuild (bundles the rubberband-wasm interface):
//   npx esbuild worklets/rubberband-worklet.src.js --bundle --format=iife --minify --outfile=public/rubberband-worklet.js
// (run from a folder where `npm i rubberband-wasm` was done; public/rubberband.wasm is that package's dist/rubberband.wasm)
import { RubberBandInterface, RubberBandOption as O } from "rubberband-wasm";

const BLOCK = 128;
class RubberBandProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: "pitch", defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: "k-rate" }]; }
  constructor(options) {
    super();
    this.quality = (options.processorOptions && options.processorOptions.quality) || "finer";
    this.ch = 2;
    this.rb = null; this.st = 0; this.pitch = 1;
    this.ring = [new Float32Array(16384), new Float32Array(16384)]; this.rd = 0; this.wr = 0; this.fill = 0; this.primed = false;
    this.port.onmessage = async (e) => {
      const m = e.data;
      if (m.type === "wasm") {
        try {
          const mod = await WebAssembly.compile(m.bytes);
          this.rb = await RubberBandInterface.initialize(mod);
          this.make();
          this.port.postMessage({ type: "ready" });
        } catch (err) { this.port.postMessage({ type: "error", message: String(err) }); }
      } else if (m.type === "reset" && this.rb) { this.rb.rubberband_reset(this.st); this.rd = this.wr = this.fill = 0; this.primed = false; }
    };
  }
  make() {
    const rb = this.rb;
    // real time, channels processed together (steady stereo image); formants are NOT preserved on purpose: the resampling already moved them
    // by the tempo ratio and the pitch correction moves them back
    const opts = O.RubberBandOptionProcessRealTime | O.RubberBandOptionChannelsTogether | (this.quality === "finer" ? O.RubberBandOptionEngineFiner : O.RubberBandOptionEngineFaster | O.RubberBandOptionPitchHighConsistency);
    this.st = rb.rubberband_new(sampleRate, this.ch, opts, 1, 1);
    rb.rubberband_set_max_process_size(this.st, BLOCK);
    this.inArr = rb.malloc(this.ch * 4); this.outArr = rb.malloc(this.ch * 4);
    this.inP = []; this.outP = [];
    for (let c = 0; c < this.ch; c++) { const a = rb.malloc(BLOCK * 4), b = rb.malloc(BLOCK * 4); this.inP.push(a); this.outP.push(b); rb.memWritePtr(this.inArr + 4 * c, a); rb.memWritePtr(this.outArr + 4 * c, b); }
    // a few blocks of cushion so the variable output of the stretcher never leaves a gap
    this.prime = BLOCK * 2;
  }
  process(inputs, outputs, params) {
    const out = outputs[0], inp = inputs[0];
    if (!this.rb || !this.st) { for (const c of out) c.fill(0); return true; }
    const rb = this.rb;
    const p = params.pitch[0];
    if (Math.abs(p - this.pitch) > 1e-7) { this.pitch = p; rb.rubberband_set_pitch_scale(this.st, p); }
    const n = out[0].length; // 128
    for (let c = 0; c < this.ch; c++) {
      const src = inp && inp.length ? inp[Math.min(c, inp.length - 1)] : null;
      rb.memWrite(this.inP[c], src && src.length === BLOCK ? src : new Float32Array(BLOCK));
    }
    rb.rubberband_process(this.st, this.inArr, BLOCK, 0);
    let av = rb.rubberband_available(this.st);
    while (av > 0) {
      const take = Math.min(av, BLOCK, this.ring[0].length - this.fill);
      if (take <= 0) break;
      const got = rb.rubberband_retrieve(this.st, this.outArr, take);
      if (got <= 0) break;
      for (let c = 0; c < this.ch; c++) {
        const y = rb.memReadF32(this.outP[c], got), r = this.ring[c];
        for (let i = 0; i < got; i++) r[(this.wr + i) & 16383] = y[i];
      }
      this.wr = (this.wr + got) & 16383; this.fill += got; av -= got;
    }
    if (!this.primed && this.fill >= this.prime) this.primed = true;
    if (this.primed && this.fill >= n) {
      for (let c = 0; c < out.length; c++) { const r = this.ring[Math.min(c, this.ch - 1)], o = out[c]; for (let i = 0; i < n; i++) o[i] = r[(this.rd + i) & 16383]; }
      this.rd = (this.rd + n) & 16383; this.fill -= n;
    } else { for (const c of out) c.fill(0); if (this.primed) this.primed = false; }
    return true;
  }
}
registerProcessor("rubberband-processor", RubberBandProcessor);
