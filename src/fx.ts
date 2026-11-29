// Tempo-synced effect slots. Each deck has three of them in series.

export type FxType = "off" | "echo" | "reverb" | "flanger" | "sweep" | "gate";
export const FX_TYPES: { id: FxType; label: string }[] = [
  { id: "off", label: "— off —" },
  { id: "echo", label: "Echo" },
  { id: "reverb", label: "Reverb" },
  { id: "flanger", label: "Flanger" },
  { id: "sweep", label: "Auto-filter" },
  { id: "gate", label: "Trance gate" },
];
/** Beat divisions offered in the UI (length in beats). */
export const FX_DIVISIONS = [0.25, 0.5, 1, 2, 4, 8];

function makeImpulse(ctx: BaseAudioContext, seconds: number, decay: number): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  let seed = 987654321;
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const n = (seed / 0xffffffff) * 2 - 1;
      d[i] = n * Math.pow(1 - i / len, decay);
    }
  }
  return buf;
}

export class FxSlot {
  readonly input: GainNode;
  readonly output: GainNode;
  private dry: GainNode;
  private wet: GainNode;
  private ctx: AudioContext;

  type: FxType = "off";
  amount = 0.5; // 0..1
  division = 1; // beats
  on = true;
  private tempo = 120;

  private nodes: AudioNode[] = [];
  private oscs: OscillatorNode[] = [];
  private delay: DelayNode | null = null;
  private lfo: OscillatorNode | null = null;
  private static reverbIr: AudioBuffer | null = null;

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
    this.input = new GainNode(ctx);
    this.output = new GainNode(ctx);
    this.dry = new GainNode(ctx, { gain: 1 });
    this.wet = new GainNode(ctx, { gain: 0 });
    this.input.connect(this.dry).connect(this.output);
    this.wet.connect(this.output);
  }

  private teardown() {
    this.oscs.forEach((o) => { try { o.stop(); } catch { /* already stopped */ } o.disconnect(); });
    this.nodes.forEach((n) => n.disconnect());
    this.input.disconnect();
    this.input.connect(this.dry);
    this.oscs = [];
    this.nodes = [];
    this.delay = null;
    this.lfo = null;
  }

  setType(t: FxType) {
    this.teardown();
    this.type = t;
    const ctx = this.ctx;
    const keep = <T extends AudioNode>(n: T): T => { this.nodes.push(n); return n; };

    if (t === "echo") {
      const d = keep(new DelayNode(ctx, { maxDelayTime: 8 }));
      const fb = keep(new GainNode(ctx, { gain: 0.45 }));
      this.input.connect(d);
      d.connect(this.wet);
      d.connect(fb).connect(d);
      this.delay = d;
    } else if (t === "reverb") {
      if (!FxSlot.reverbIr) FxSlot.reverbIr = makeImpulse(ctx, 2.4, 2.6);
      const c = keep(new ConvolverNode(ctx, { buffer: FxSlot.reverbIr }));
      this.input.connect(c);
      c.connect(this.wet);
    } else if (t === "flanger") {
      const d = keep(new DelayNode(ctx, { maxDelayTime: 0.05, delayTime: 0.004 }));
      const fb = keep(new GainNode(ctx, { gain: 0.55 }));
      const depth = keep(new GainNode(ctx, { gain: 0.0025 }));
      const lfo = new OscillatorNode(ctx, { type: "sine", frequency: 0.5 });
      this.oscs.push(lfo);
      lfo.connect(depth).connect(d.delayTime);
      lfo.start();
      this.input.connect(d);
      d.connect(this.wet);
      d.connect(fb).connect(d);
      this.lfo = lfo;
    } else if (t === "sweep") {
      const f = keep(new BiquadFilterNode(ctx, { type: "lowpass", frequency: 1800, Q: 6 }));
      const depth = keep(new GainNode(ctx, { gain: 1500 }));
      const lfo = new OscillatorNode(ctx, { type: "sine", frequency: 0.5 });
      this.oscs.push(lfo);
      lfo.connect(depth).connect(f.frequency);
      lfo.start();
      this.input.connect(f);
      f.connect(this.wet);
      this.lfo = lfo;
    } else if (t === "gate") {
      const g = keep(new GainNode(ctx, { gain: 0.5 }));
      const depth = keep(new GainNode(ctx, { gain: 0.5 }));
      const lfo = new OscillatorNode(ctx, { type: "square", frequency: 2 });
      this.oscs.push(lfo);
      lfo.connect(depth).connect(g.gain);
      lfo.start();
      this.input.connect(g);
      g.connect(this.wet);
      this.lfo = lfo;
    }
    this.applyMix();
    this.applyTempo(true);
  }

  setAmount(a: number) { this.amount = a; this.applyMix(); }
  setDivision(d: number) { this.division = d; this.applyTempo(true); }
  setOn(b: boolean) { this.on = b; this.applyMix(); }

  setTempo(bpm: number) {
    if (!isFinite(bpm) || bpm <= 0 || Math.abs(bpm - this.tempo) < 0.02) return;
    this.tempo = bpm;
    this.applyTempo(false);
  }

  /** Effects either add to the dry signal (echo, reverb, flanger) or cross-fade with it (sweep, gate). */
  private applyMix() {
    const t = this.ctx.currentTime;
    let dry = 1, wet = 0;
    if (this.type !== "off" && this.on) {
      const a = this.amount;
      if (this.type === "sweep" || this.type === "gate") { dry = 1 - a; wet = a; }
      else if (this.type === "reverb") { wet = a * 0.8; }
      else if (this.type === "flanger") { wet = a * 0.8; }
      else { wet = a; }
    }
    this.dry.gain.setTargetAtTime(dry, t, 0.02);
    this.wet.gain.setTargetAtTime(wet, t, 0.02);
  }

  private applyTempo(immediate: boolean) {
    const t = this.ctx.currentTime;
    const beatSec = 60 / this.tempo;
    const tc = immediate ? 0.01 : 0.05;
    if (this.type === "echo" && this.delay) {
      this.delay.delayTime.setTargetAtTime(Math.min(7.9, this.division * beatSec), t, tc);
    }
    if (this.lfo) {
      const cycleBeats = this.type === "flanger" ? this.division * 4 : this.type === "sweep" ? this.division * 2 : this.division;
      this.lfo.frequency.setTargetAtTime(1 / (cycleBeats * beatSec), t, tc);
    }
  }
}
