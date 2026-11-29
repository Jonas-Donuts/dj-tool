// Practice tracks synthesized in code: original, copyright-free, and with a known beat map
// so lessons and tests can rely on them.

export interface PracticeSpec {
  name: string;
  bpm: number;
  bars: number;
  rootHz: number;
  /** Tempo wobble amplitude (0.03 = ±3%), to imitate a live-played band that drifts. */
  drift?: number;
}

export const PRACTICE_TRACKS: PracticeSpec[] = [
  { name: "Practice 1 - House 120", bpm: 120, bars: 32, rootHz: 55 },
  { name: "Practice 2 - House 126", bpm: 126, bars: 32, rootHz: 61.74 },
  { name: "Practice 3 - Breaks 132", bpm: 132, bars: 32, rootHz: 49 },
  { name: "Practice 4 - Live drift ~124", bpm: 124, bars: 32, rootHz: 58.27, drift: 0.035 },
];

/** True beat times (seconds) of a practice track; length = bars*4 + 1. */
export function practiceBeatTimes(spec: PracticeSpec): number[] {
  const beat = 60 / spec.bpm;
  const total = spec.bars * 4 + 1;
  const out: number[] = [];
  let t = 0;
  for (let k = 0; k < total; k++) {
    out.push(t);
    t += beat * (1 + (spec.drift ?? 0) * Math.sin((2 * Math.PI * k) / 48));
  }
  return out;
}

export async function renderPractice(spec: PracticeSpec, sampleRate = 44100): Promise<AudioBuffer> {
  const bt = practiceBeatTimes(spec);
  const dur = bt[bt.length - 1] + 1;
  const ctx = new OfflineAudioContext(2, Math.ceil(dur * sampleRate), sampleRate);
  const master = ctx.createGain();
  master.gain.value = 0.8;
  master.connect(ctx.destination);

  const noise = ctx.createBuffer(1, sampleRate, sampleRate);
  const nd = noise.getChannelData(0);
  let seed = 12345;
  for (let i = 0; i < nd.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    nd[i] = (seed / 0xffffffff) * 2 - 1;
  }

  const kick = (t: number) => {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.setValueAtTime(150, t);
    o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
    g.gain.setValueAtTime(1, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
    o.connect(g).connect(master);
    o.start(t);
    o.stop(t + 0.4);
  };
  const hat = (t: number, open: boolean) => {
    const s = ctx.createBufferSource();
    s.buffer = noise;
    const f = ctx.createBiquadFilter();
    f.type = "highpass";
    f.frequency.value = 7000;
    const g = ctx.createGain();
    const len = open ? 0.18 : 0.04;
    g.gain.setValueAtTime(open ? 0.22 : 0.14, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + len);
    s.connect(f).connect(g).connect(master);
    s.start(t);
    s.stop(t + len + 0.02);
  };
  const clap = (t: number) => {
    const s = ctx.createBufferSource();
    s.buffer = noise;
    const f = ctx.createBiquadFilter();
    f.type = "bandpass";
    f.frequency.value = 1800;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.35, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
    s.connect(f).connect(g).connect(master);
    s.start(t);
    s.stop(t + 0.2);
  };
  const bass = (t: number, hz: number, len: number) => {
    const o = ctx.createOscillator();
    o.type = "sawtooth";
    o.frequency.value = hz;
    const f = ctx.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = 400;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.28, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.001, t + len);
    o.connect(f).connect(g).connect(master);
    o.start(t);
    o.stop(t + len + 0.02);
  };
  const stab = (t: number, hz: number) => {
    for (const mult of [1, 1.2, 1.5]) {
      const o = ctx.createOscillator();
      o.type = "square";
      o.frequency.value = hz * 4 * mult;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.05, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
      o.connect(g).connect(master);
      o.start(t);
      o.stop(t + 0.3);
    }
  };

  const bassLine = [1, 1, 1.5, 1, 1.2, 1, 1.5, 1.33];
  const beats = spec.bars * 4;
  for (let k = 0; k < beats; k++) {
    const bar = Math.floor(k / 4), b = k % 4;
    const t = bt[k];
    const beat = bt[k + 1] - bt[k];
    kick(t);
    hat(t + beat / 2, true);
    if (bar >= 4) {
      hat(t + beat / 4, false);
      hat(t + (3 * beat) / 4, false);
    }
    if ((b === 1 || b === 3) && bar >= 2) clap(t);
    if (bar >= 8) {
      bass(t + beat / 2, spec.rootHz * bassLine[k % bassLine.length], beat * 0.4);
      if (bar % 4 === 3 && b === 2) stab(t, spec.rootHz);
    }
  }
  return ctx.startRendering();
}

// ---------------------------------------------------------------------------------------------
// Structured songs: intro / verse / chorus / breakdown / drop / outro, with a synthetic "vocal".
// Each layer is rendered on its own, so the stems are exact (used for tests and as demo songs).
// ---------------------------------------------------------------------------------------------

export type SectionKind = "intro" | "verse" | "chorus" | "breakdown" | "drop" | "outro";

export interface SongSpec {
  name: string;
  bpm: number;
  /** Bass root in Hz (a minor key is used). */
  rootHz: number;
  layout: { kind: SectionKind; bars: number }[];
}

const SONG_LAYOUT: SongSpec["layout"] = [
  { kind: "intro", bars: 8 },
  { kind: "verse", bars: 8 },
  { kind: "chorus", bars: 8 },
  { kind: "breakdown", bars: 8 },
  { kind: "drop", bars: 8 },
  { kind: "verse", bars: 8 },
  { kind: "chorus", bars: 8 },
  { kind: "outro", bars: 16 },
];

export const SONG_TRACKS: SongSpec[] = [
  { name: "Song 1 - A minor 124 (full song)", bpm: 124, rootHz: 55, layout: SONG_LAYOUT },
  { name: "Song 2 - E minor 126 (full song)", bpm: 126, rootHz: 82.41, layout: SONG_LAYOUT },
  { name: "Song 3 - D minor 128 (full song)", bpm: 128, rootHz: 73.42, layout: SONG_LAYOUT },
];

export interface SongRender {
  mix: AudioBuffer;
  stems: { vocals: AudioBuffer; other: AudioBuffer; bass: AudioBuffer; drums: AudioBuffer };
  /** Ground truth: where each section starts (seconds) and its kind. */
  truth: { kind: SectionKind; start: number; end: number }[];
  barTimes: number[];
}

type Layer = "vocals" | "other" | "bass" | "drums";
const midiHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

export async function renderSong(spec: SongSpec, sampleRate = 22050): Promise<SongRender> {
  const beat = 60 / spec.bpm, bar = beat * 4;
  const totalBars = spec.layout.reduce((n, s) => n + s.bars, 0);
  const dur = totalBars * bar + 1.5;
  const kindAt: SectionKind[] = [];
  const truth: SongRender["truth"] = [];
  let b0 = 0;
  for (const s of spec.layout) {
    truth.push({ kind: s.kind, start: b0 * bar, end: (b0 + s.bars) * bar });
    for (let i = 0; i < s.bars; i++) kindAt.push(s.kind);
    b0 += s.bars;
  }
  const rootMidi = Math.round(69 + 12 * Math.log2(spec.rootHz / 440)) + 12; // one octave up for chords
  // i - VI - III - VII (minor): chord roots in semitones above the key's root
  const prog = [0, 8, 3, 10];
  const minor = [0, 3, 7];

  const renderLayer = async (layer: Layer): Promise<AudioBuffer> => {
    const ctx = new OfflineAudioContext(2, Math.ceil(dur * sampleRate), sampleRate);
    const master = new GainNode(ctx, { gain: 0.8 });
    master.connect(ctx.destination);
    const noise = ctx.createBuffer(1, sampleRate, sampleRate);
    const nd = noise.getChannelData(0);
    let seed = 4242;
    for (let i = 0; i < nd.length; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; nd[i] = (seed / 0xffffffff) * 2 - 1; }

    const env = (g: GainNode, t: number, peak: number, len: number, attack = 0.005) => {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + attack);
      g.gain.exponentialRampToValueAtTime(0.001, t + len);
    };
    const kick = (t: number) => {
      const o = new OscillatorNode(ctx); const g = new GainNode(ctx);
      o.frequency.setValueAtTime(150, t); o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
      g.gain.setValueAtTime(1, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      o.connect(g).connect(master); o.start(t); o.stop(t + 0.4);
    };
    const hat = (t: number, open: boolean, vol = 1) => {
      const s = new AudioBufferSourceNode(ctx, { buffer: noise });
      const f = new BiquadFilterNode(ctx, { type: "highpass", frequency: 6500 });
      const g = new GainNode(ctx); const len = open ? 0.16 : 0.04;
      g.gain.setValueAtTime((open ? 0.2 : 0.13) * vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + len);
      s.connect(f).connect(g).connect(master); s.start(t); s.stop(t + len + 0.02);
    };
    const clap = (t: number) => {
      const s = new AudioBufferSourceNode(ctx, { buffer: noise });
      const f = new BiquadFilterNode(ctx, { type: "bandpass", frequency: 1800 });
      const g = new GainNode(ctx); g.gain.setValueAtTime(0.35, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
      s.connect(f).connect(g).connect(master); s.start(t); s.stop(t + 0.2);
    };
    const bassNote = (t: number, hz: number, len: number) => {
      const o = new OscillatorNode(ctx, { type: "sawtooth", frequency: hz });
      const f = new BiquadFilterNode(ctx, { type: "lowpass", frequency: 380 });
      const g = new GainNode(ctx); env(g, t, 0.3, len, 0.01);
      o.connect(f).connect(g).connect(master); o.start(t); o.stop(t + len + 0.02);
    };
    const pad = (t: number, midis: number[], len: number, vol: number) => {
      for (const m of midis) {
        const o = new OscillatorNode(ctx, { type: "triangle", frequency: midiHz(m) });
        const g = new GainNode(ctx);
        g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(vol, t + 0.25); g.gain.setValueAtTime(vol, t + len - 0.3); g.gain.linearRampToValueAtTime(0.0001, t + len);
        o.connect(g).connect(master); o.start(t); o.stop(t + len + 0.05);
      }
    };
    const lead = (t: number, m: number, len: number, vol: number) => {
      const o = new OscillatorNode(ctx, { type: "square", frequency: midiHz(m) });
      const f = new BiquadFilterNode(ctx, { type: "lowpass", frequency: 3000 });
      const g = new GainNode(ctx); env(g, t, vol, len, 0.005);
      o.connect(f).connect(g).connect(master); o.start(t); o.stop(t + len + 0.02);
    };
    /** A voice-like tone: sawtooth with vibrato through two formant filters. */
    const voice = (t: number, m: number, len: number, vol: number) => {
      const o = new OscillatorNode(ctx, { type: "sawtooth", frequency: midiHz(m) });
      const lfo = new OscillatorNode(ctx, { frequency: 5.2 }); const depth = new GainNode(ctx, { gain: midiHz(m) * 0.012 });
      lfo.connect(depth).connect(o.frequency);
      const f1 = new BiquadFilterNode(ctx, { type: "bandpass", frequency: 800, Q: 4 });
      const f2 = new BiquadFilterNode(ctx, { type: "bandpass", frequency: 2300, Q: 6 });
      const g = new GainNode(ctx);
      g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(vol, t + 0.06); g.gain.setValueAtTime(vol, t + len - 0.12); g.gain.linearRampToValueAtTime(0.0001, t + len);
      o.connect(f1).connect(g); o.connect(f2).connect(g); g.connect(master);
      o.start(t); lfo.start(t); o.stop(t + len + 0.02); lfo.stop(t + len + 0.02);
    };

    const outroStart = truth[truth.length - 1].start / bar;
    for (let bi = 0; bi < totalBars; bi++) {
      const kind = kindAt[bi];
      const tb = bi * bar;
      const chordRoot = rootMidi + prog[Math.floor(bi / 2) % 4];
      const chord = minor.map((x) => chordRoot + x);
      const full = kind === "chorus" || kind === "drop";
      const fade = kind === "outro" ? Math.max(0.25, 1 - (bi - outroStart) / 16) : 1;

      if (layer === "drums") {
        for (let b = 0; b < 4; b++) {
          const t = tb + b * beat;
          if (kind !== "breakdown") kick(t);
          if (kind !== "breakdown") hat(t + beat / 2, true, fade);
          if (full || kind === "verse") { hat(t + beat / 4, false); hat(t + (3 * beat) / 4, false); }
          if ((b === 1 || b === 3) && (kind === "verse" || full)) clap(t);
        }
      }
      if (layer === "bass" && (kind === "verse" || full)) {
        const line = [1, 1, 1.5, 1, 1.2, 1, 1.5, 1.33];
        const r = spec.rootHz * Math.pow(2, prog[Math.floor(bi / 2) % 4] / 12);
        for (let b = 0; b < 4; b++) bassNote(tb + b * beat + beat / 2, r * line[(b * 2) % 8], beat * 0.4);
      }
      if (layer === "other") {
        if (kind !== "intro") pad(tb, chord.map((m) => m + 12), bar, kind === "breakdown" ? 0.11 : kind === "outro" ? 0.05 * fade : 0.07);
        if (full) for (let q = 0; q < 8; q++) lead(tb + q * (beat / 2), chord[q % 3] + 24, beat * 0.4, 0.045);
      }
      if (layer === "vocals" && (kind === "verse" || kind === "chorus")) {
        const loud = kind === "chorus" ? 0.34 : 0.22;
        const base = chordRoot + 12;
        const notes = kind === "chorus" ? [12, 15, 19, 15] : [7, 7, 10, 7];
        for (let q = 0; q < 4; q++) voice(tb + q * beat, base + notes[q], beat * 0.9, loud);
      }
    }
    return ctx.startRendering();
  };

  const [vocals, other, bass, drums] = await Promise.all((["vocals", "other", "bass", "drums"] as Layer[]).map(renderLayer));
  const mixCtx = new AudioBuffer({ numberOfChannels: 2, length: drums.length, sampleRate });
  for (let c = 0; c < 2; c++) {
    const m = mixCtx.getChannelData(c);
    for (const s of [vocals, other, bass, drums]) { const d = s.getChannelData(c); for (let i = 0; i < m.length; i++) m[i] += d[i]; }
  }
  const barTimes = Array.from({ length: totalBars + 1 }, (_, i) => i * bar);
  return { mix: mixCtx, stems: { vocals, other, bass, drums }, truth, barTimes };
}
