// Live beat lock: listens to what each deck actually outputs (after key lock, before EQ), keeps ~12 s of
// low-band onset strength per deck at 1 ms resolution, and cross-correlates the two decks to find how far
// their kicks really are apart. This catches errors the beat grids cannot see (pitch-corrector latency,
// grid mistakes, drift), because it measures the audio itself.

const WORKLET = `
class OnsetTap extends AudioWorkletProcessor {
  constructor() { super(); this.lp = 0; this.bin = -1; this.cur = 0; this.buf = []; this.first = 0; this.n = 0; }
  process(inputs) {
    const inp = inputs[0];
    if (!inp || !inp.length) return true;
    const a = 1 - Math.exp(-2 * Math.PI * 150 / sampleRate);
    const ch = inp.length, len = inp[0].length;
    for (let i = 0; i < len; i++) {
      let x = 0;
      for (let c = 0; c < ch; c++) x += inp[c][i];
      x /= ch;
      this.lp += a * (x - this.lp);
      const v = Math.abs(this.lp);
      const b = Math.floor((currentFrame + i) * 1000 / sampleRate);
      if (b !== this.bin) {
        if (this.bin >= 0) { if (!this.buf.length) this.first = this.bin; this.buf.push(this.cur); }
        this.bin = b; this.cur = 0;
      }
      if (v > this.cur) this.cur = v;
    }
    if (this.buf.length >= 50) { this.port.postMessage({ b0: this.first, d: new Float32Array(this.buf) }); this.buf = []; }
    return true;
  }
}
registerProcessor("onset-tap", OnsetTap);
`;

const RING = 1 << 14; // ~16 s of 1 ms bins

export class BeatTap {
  private env = new Float32Array(RING);
  private head = -1; // newest bin index received
  private node: AudioWorkletNode;
  constructor(ctx: AudioContext, source: AudioNode) {
    this.node = new AudioWorkletNode(ctx, "onset-tap", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: "explicit" });
    this.node.port.onmessage = (e) => {
      const { b0, d } = e.data as { b0: number; d: Float32Array };
      for (let i = 0; i < d.length; i++) this.env[(b0 + i) & (RING - 1)] = d[i];
      this.head = b0 + d.length - 1;
    };
    source.connect(this.node);
    const mute = new GainNode(ctx, { gain: 0 }); // the worklet only runs while connected to the output
    this.node.connect(mute).connect(ctx.destination);
  }
  get newest(): number { return this.head; }
  /** Rising-edge onset strength for bins [from, to). */
  onsets(from: number, to: number): Float32Array {
    const n = Math.max(0, to - from);
    const o = new Float32Array(n);
    let mx = 1e-9;
    for (let i = 0; i < n; i++) {
      const k = from + i;
      const d = this.env[k & (RING - 1)] - this.env[(k - 4) & (RING - 1)];
      o[i] = d > 0 ? d : 0;
      if (o[i] > mx) mx = o[i];
    }
    for (let i = 0; i < n; i++) o[i] /= mx;
    return o;
  }
}

export async function registerBeatTap(ctx: AudioContext): Promise<void> {
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
  try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
}

export interface LagResult { lagMs: number; confidence: number; hits: number }

/**
 * How late the incoming deck's kicks are versus the outgoing deck's (positive = late), measured over the last `windowMs`.
 * `periodMs` is one beat; the search stays within about half of it so a beat can never be mistaken for the neighbouring one.
 */
export function measureLag(out: BeatTap, inn: BeatTap, windowMs: number, periodMs: number): LagResult | null {
  const end = Math.min(out.newest, inn.newest) - 300;
  if (end < windowMs || out.newest < 0 || inn.newest < 0) return null;
  const from = end - windowMs;
  const maxLag = Math.max(40, Math.min(250, Math.floor(periodMs * 0.45)));
  const a = out.onsets(from, end), b = inn.onsets(from - maxLag, end + maxLag);
  let hitsA = 0, hitsB = 0;
  for (let i = 0; i < a.length; i++) if (a[i] > 0.3) hitsA++;
  for (let i = 0; i < b.length; i++) if (b[i] > 0.3) hitsB++;
  if (hitsA < 5 || hitsB < 5) return null;
  const n = a.length;
  const corr = new Float32Array(2 * maxLag + 1);
  let sum = 0, best = 0;
  for (let l = -maxLag; l <= maxLag; l++) {
    let c = 0;
    for (let i = 0; i < n; i++) { const x = a[i]; if (x > 0.05) c += x * b[i + maxLag + l]; }
    c *= 1 - (0.3 * Math.abs(l)) / maxLag;
    corr[l + maxLag] = c; sum += c;
    if (c > corr[best]) best = l + maxLag;
  }
  const mean = sum / corr.length;
  if (best === 0 || best === corr.length - 1) return null;
  const y0 = corr[best - 1], y1 = corr[best], y2 = corr[best + 1];
  const dd = y0 - 2 * y1 + y2;
  const sub = dd !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / dd)) : 0;
  return { lagMs: best - maxLag + sub, confidence: y1 / Math.max(mean, 1e-9), hits: Math.min(hitsA, hitsB) };
}
