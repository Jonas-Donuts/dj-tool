import type { KeyInfo } from "./key";
import type { Structure } from "./sections";
import { SoundTouchNode } from "@soundtouchjs/audio-worklet";
import soundtouchUrl from "@soundtouchjs/audio-worklet/processor?url";
import { RubberBandNode } from "./stretch/rb-node";
import { analyze, Analysis, beatPos, timeAtBeat, localBpm } from "./analysis";
import { FxSlot } from "./fx";
import type { StemSet } from "./stems/client";
import { STEM_ORDER, StemName } from "./stems/protocol";
import { BeatTap, registerBeatTap } from "./beatlock";

export const HOT_CUE_COUNT = 8;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export class Mixer {
  ctx: AudioContext;
  master: GainNode;
  decks: Deck[];
  crossfader = 0.5; // 0 = full A, 1 = full B

  constructor() {
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    try { const e = localStorage.getItem("djtool.stretch"); if (e && e in Mixer.ENGINES) { this.engine = e as keyof typeof Mixer.ENGINES; this.keyLatency = Mixer.ENGINES[this.engine].latency; } } catch { /* ignore */ }
    this.master = this.ctx.createGain();
    this.master.connect(this.ctx.destination);
    this.decks = [new Deck(this, "A"), new Deck(this, "B")];
    this.setCrossfader(0.5);
  }

  /** Seconds of delay SoundTouch adds. While any deck uses key lock, unlocked decks get the same delay so beats stay aligned. */
  static readonly KEY_LATENCY = 0.032;
  /** Which engine keeps the pitch while the tempo moves. SoundTouch is the tuned default; Rubber Band is measured a little smoother on sustained vocals and notes. */
  static readonly ENGINES = {
    soundtouch: { label: "SoundTouch (tuned, lowest delay)", latency: 0.032 },
    "rb-fast": { label: "Rubber Band fast", latency: 0.049 },
    "rb-fine": { label: "Rubber Band fine (best quality, most delay)", latency: 0.1 },
  } as const;
  engine: keyof typeof Mixer.ENGINES = "soundtouch";
  /** Delay every deck gets while another deck is key-locked, so locked and unlocked decks stay aligned. */
  keyLatency = Mixer.KEY_LATENCY;
  /** Pick the stretch engine. Decks that are key-locked rebuild their pitch corrector with the new engine. */
  async setEngine(e: keyof typeof Mixer.ENGINES) {
    if (e === this.engine) return;
    this.engine = e; this.keyLatency = Mixer.ENGINES[e].latency;
    for (const d of this.decks) await d.rebuildStretch();
    try { localStorage.setItem("djtool.stretch", e); } catch { /* ignore */ }
  }
  /** WSOLA windows for the key lock. SoundTouch's automatic windows are long (about 110 ms) and move sharp hits (hats, snares) by up to ~8 ms; these keep them within ~2-4 ms and cut the latency to about 30 ms (measured on real tracks at 0.92x to 1.08x). */
  static readonly STRETCH = { sequenceMs: 30, seekWindowMs: 6, overlapMs: 8 } as const;
  get anyKeyLock(): boolean { return this.decks.some((d) => d.keyLock); }
  rerouteKey() { this.decks.forEach((d) => d.rerouteKey()); }

  private stReady: Promise<void> | null = null;
  /** Load the SoundTouch pitch-correction worklet once (only needed when key lock is first used). */
  ensureSoundTouch(): Promise<void> {
    if (!this.stReady) this.stReady = SoundTouchNode.register(this.ctx, soundtouchUrl).catch((e) => { this.stReady = null; throw e; });
    return this.stReady;
  }

  private tapsReady: Promise<void> | null = null;
  /** Register the onset-tap worklet and attach a tap to every deck (idempotent). The beat lock only works once this resolves. */
  ensureTaps(): Promise<void> {
    if (!this.tapsReady) this.tapsReady = registerBeatTap(this.ctx).then(() => { this.decks.forEach((d) => d.attachTap()); }).catch(() => { this.tapsReady = null; });
    return this.tapsReady;
  }

  setCrossfader(v: number) {
    this.crossfader = v;
    // Equal-power curve.
    this.decks[0].xfade.gain.value = Math.cos(v * 0.5 * Math.PI);
    this.decks[1].xfade.gain.value = Math.cos((1 - v) * 0.5 * Math.PI);
  }

  async resume() {
    if (this.ctx.state !== "running") await this.ctx.resume();
  }

  private lastCt = -1;
  private lastPerf = 0;
  private lastOut = 0;

  /**
   * A smooth, monotonic audio clock. AudioContext.currentTime only advances in coarse steps, which makes
   * anything driven by it (waveform scroll, phase meters) stutter. We interpolate between the steps using
   * the performance clock, so positions advance evenly on every display frame.
   */
  clock(): number {
    const ct = this.ctx.currentTime;
    const p = performance.now();
    if (ct !== this.lastCt) { this.lastCt = ct; this.lastPerf = p; }
    const est = ct + Math.min((p - this.lastPerf) / 1000, 0.05);
    if (est > this.lastOut) this.lastOut = est;
    return this.lastOut;
  }

  /** Call every animation frame: runs sync lock and keeps effects in time. */
  tick() {
    this.decks.forEach((d) => d.tick());
  }
}

export interface Loop { start: number; end: number }

export class Deck {
  readonly label: string;
  private mixer: Mixer;
  private srcs: AudioBufferSourceNode[] = []; // one source for the full mix, or four when playing stems

  buffer: AudioBuffer | null = null;
  analysis: Analysis | null = null;
  key: KeyInfo | null = null;
  structure: Structure | null = null;
  title = "";

  // Signal chain: src -> low -> mid -> high -> lp -> hp -> fx1 -> fx2 -> fx3 -> fader -> xfade -> master
  low: BiquadFilterNode;
  mid: BiquadFilterNode;
  high: BiquadFilterNode;
  lp: BiquadFilterNode;
  hp: BiquadFilterNode;
  fx: FxSlot[];
  fader: GainNode;
  xfade: GainNode;
  analyser: AnalyserNode;

  playing = false;
  rate = 1; // playback rate (1 = original tempo)
  bend = 1; // temporary jog / pitch-bend multiplier
  /** PLAY waits for the other deck's beat, so a late or early click still lands on the grid. */
  quantize = (() => { try { return localStorage.getItem("djtool.quant") !== "0"; } catch { return true; } })();
  cuePoint = 0;
  hotCues: (number | null)[] = new Array(HOT_CUE_COUNT).fill(null);

  loop: Loop | null = null;
  loopBeats: number | null = null; // length in beats if the loop came from an auto-loop pad
  lastLoop: Loop | null = null;
  loopIn: number | null = null; // pending manual loop-in point

  // Stems: when a split is available and enabled, the four stems play in parallel instead of the full mix.
  stems: StemSet | null = null;
  stemsOn = true;
  stemMuted: Record<StemName, boolean> = { vocals: false, other: false, bass: false, drums: false };
  private stemGains: Record<StemName, GainNode>;

  // Key lock: sources -> keyIn -> (SoundTouch pitch correction when on) -> low
  private keyIn: GainNode;
  private st: SoundTouchNode | RubberBandNode | null = null;
  keyDelay: DelayNode;
  /** pre-EQ point: what the deck outputs after key lock; the beat tap listens here */
  private preEq: GainNode;
  tap: BeatTap | null = null;
  keyLock = false;
  /** Current mixer settings (kept so automation and the on-screen controls can follow each other). */
  eqDb = { low: 0, mid: 0, high: 0 };
  volume = 0.9;
  filterV = 0;
  /** Active tempo return (rate glides back to 1 over `dur` seconds). */
  ramp: { from: number; t0: number; dur: number } | null = null;

  /** Deck this one is locked to (continuous tempo + phase follow), or null. */
  syncTo: Deck | null = null;
  /** Audio-measured beat offset (in beats) added to the grid phase when syncing; set by alignToAudio. */
  syncBias = 0;
  /** semitones the pitch corrector shifts the key (only with key lock on) */
  pitchSemis = 0;
  lastAlign: { ratio: number; hitsL: number; hitsM: number; lagMs: number } | null = null;

  private offset = 0; // track position at startedAt
  private startedAt = 0; // ctx time when playback (or last re-anchor) happened

  constructor(mixer: Mixer, label: string) {
    this.mixer = mixer;
    this.label = label;
    const ctx = mixer.ctx;
    this.low = new BiquadFilterNode(ctx, { type: "lowshelf", frequency: 250 });
    this.mid = new BiquadFilterNode(ctx, { type: "peaking", frequency: 1000, Q: 0.7 });
    this.high = new BiquadFilterNode(ctx, { type: "highshelf", frequency: 4000 });
    this.lp = new BiquadFilterNode(ctx, { type: "lowpass", frequency: 22000, Q: 0.7 });
    this.hp = new BiquadFilterNode(ctx, { type: "highpass", frequency: 10, Q: 0.7 });
    this.fx = [new FxSlot(ctx), new FxSlot(ctx), new FxSlot(ctx)];
    this.keyIn = new GainNode(ctx, { gain: 1 });
    this.keyDelay = new DelayNode(ctx, { maxDelayTime: 0.5, delayTime: mixer.keyLatency });
    this.preEq = new GainNode(ctx, { gain: 1 });
    this.preEq.connect(this.low);
    this.keyDelay.connect(this.preEq);
    this.keyIn.connect(this.preEq);
    this.stemGains = {} as Record<StemName, GainNode>;
    for (const n of STEM_ORDER) {
      this.stemGains[n] = new GainNode(ctx, { gain: 1 });
      this.stemGains[n].connect(this.keyIn);
    }
    this.fader = new GainNode(ctx, { gain: 0.9 });
    this.xfade = new GainNode(ctx, { gain: 1 });
    this.analyser = new AnalyserNode(ctx, { fftSize: 256 });
    this.low.connect(this.mid).connect(this.high).connect(this.lp).connect(this.hp).connect(this.fx[0].input);
    this.fx[0].output.connect(this.fx[1].input);
    this.fx[1].output.connect(this.fx[2].input);
    this.fx[2].output.connect(this.fader);
    this.fader.connect(this.analyser);
    this.fader.connect(this.xfade).connect(mixer.master);
  }

  /** Load a track. `saved` is a stored analysis from the library, which skips beat and tempo detection. */
  async load(buffer: AudioBuffer, title: string, saved?: Analysis | null) {
    this.stopSource();
    this.playing = false;
    this.loop = null;
    this.loopBeats = null;
    this.lastLoop = null;
    this.loopIn = null;
    this.syncTo = null;
    this.stems = null;
    this.stemsOn = true;
    this.stemMuted = { vocals: false, other: false, bass: false, drums: false };
    for (const n of STEM_ORDER) this.stemGains[n].gain.value = 1;
    this.buffer = buffer;
    this.title = title;
    this.analysis = saved ?? analyze(buffer);
    this.key = null;
    this.structure = null;
    this.cuePoint = this.analysis.firstBeat;
    this.offset = this.analysis.firstBeat;
    this.rate = 1;
    this.bend = 1;
    this.pitchSemis = 0;
    this.ramp = null;
    this.applyKeyParams();
    this.hotCues = new Array(HOT_CUE_COUNT).fill(null);
  }

  /** Real (heard) tempo in BPM at the playhead. */
  get bpm(): number {
    return this.analysis ? localBpm(this.analysis, this.position) * this.rate : 0;
  }

  get position(): number {
    if (!this.buffer) return 0;
    if (!this.playing) return this.offset;
    let t = this.offset + Math.max(0, this.mixer.clock() - this.startedAt) * this.rate * this.bend;
    if (this.loop) {
      const { start, end } = this.loop;
      if (t >= end) t = start + ((t - start) % (end - start));
      return t;
    }
    return Math.min(t, this.buffer.duration);
  }

  private anchor(pos: number) {
    this.offset = pos;
    this.startedAt = this.mixer.clock();
  }

  /** True while the four stems (not the full mix) are what you hear. */
  get usingStems(): boolean {
    return this.stems !== null && this.stemsOn;
  }

  private startSource(at: number, delay = 0) {
    at = Math.max(0, at);
    if (!this.buffer) return;
    this.stopSource();
    if (this.st instanceof RubberBandNode) this.st.flush();
    const ctx = this.mixer.ctx;
    const make = (buffer: AudioBuffer, dest: AudioNode) => {
      const s = new AudioBufferSourceNode(ctx, {
        buffer,
        playbackRate: this.rate * this.bend,
        loop: this.loop !== null,
        loopStart: this.loop?.start ?? 0,
        loopEnd: this.loop?.end ?? 0,
      });
      s.connect(dest);
      return s;
    };
    const list = this.usingStems
      ? STEM_ORDER.map((n) => make(this.stems![n], this.stemGains[n]))
      : [make(this.buffer, this.keyIn)];
    const first = list[0];
    first.onended = () => {
      if (this.srcs[0] === first && this.playing && !this.loop && this.position >= this.buffer!.duration - 0.05) {
        this.playing = false;
        this.offset = this.buffer!.duration;
      }
    };
    // Start every source on the same instant so the stems stay phase-locked.
    const when = ctx.currentTime + delay;
    list.forEach((s) => s.start(when, at));
    this.srcs = list;
    this.anchor(at);
    this.startedAt += delay;
  }

  private stopSource() {
    for (const s of this.srcs) {
      s.onended = null;
      try { s.stop(); } catch { /* already stopped */ }
      s.disconnect();
    }
    this.srcs = [];
  }

  /** Apply a function to every running source (rate, loop points). */
  private eachSrc(fn: (s: AudioBufferSourceNode) => void) {
    this.srcs.forEach(fn);
  }

  play() {
    if (!this.buffer || this.playing) return;
    const from = this.offset >= this.buffer.duration - 0.05 ? 0 : this.offset;
    this.startSource(from);
    this.playing = true;
  }

  pause() {
    if (!this.playing) return;
    const pos = this.position;
    this.stopSource();
    this.playing = false;
    this.offset = pos;
  }

  toggle() {
    if (this.playing) { this.pause(); return; }
    const other = this.mixer.decks.find((d) => d !== this);
    if (this.quantize && other) this.playOnBeat(other); else this.play();
  }

  /** True between pressing PLAY and the moment the deck actually starts (waiting for the other deck's beat). */
  get armed(): boolean {
    return this.playing && this.mixer.clock() < this.startedAt;
  }

  /**
   * Start on the other deck's beat. The cue point snaps to this track's nearest beat, and the start waits for the other
   * deck's next beat (its next downbeat when the cue is itself a downbeat), so the two grids meet exactly whatever the click timing.
   */
  playOnBeat(leader: Deck) {
    const a = this.analysis, la = leader.analysis;
    if (!this.buffer || this.playing) return;
    if (!a || !la || !leader.playing) { this.play(); return; }
    let from = this.offset >= this.buffer.duration - 0.05 ? 0 : this.offset;
    const bi = Math.round(beatPos(a, from));
    from = Math.max(0, timeAtBeat(a, bi));
    const mod4 = (n: number) => ((n % 4) + 4) % 4;
    const beatSec = 60 / (localBpm(la, leader.position) * leader.rate * leader.bend);
    const lb = beatPos(la, leader.position);
    const wantBar = mod4(bi) === mod4(a.barOffset);
    let target = Math.ceil(lb + 0.02);
    if (wantBar) while (mod4(target) !== mod4(la.barOffset)) target++;
    let delay = (target - lb) * beatSec;
    if (delay < 0.05) delay += (wantBar ? 4 : 1) * beatSec; // too close to schedule cleanly: take the next one
    this.syncBias = 0;
    this.startSource(from, delay);
    this.playing = true;
  }

  /**
   * One press beat-snap of a playing deck onto the other deck's beats, without touching either tempo: first by the grids, then
   * refined by the kick drums when both tracks have enough of them. Returns how far the deck moved in ms (null if it could not run).
   */
  snapBeats(leader: Deck): number | null {
    if (!this.playing || !leader.playing || !this.analysis || !leader.analysis || this.armed) return null;
    const before = this.phaseErrorMs(leader);
    this.syncBias = 0;
    this.syncPhaseTo(leader);
    this.alignToAudio(leader);
    const after = this.phaseErrorMs(leader);
    return before === null || after === null ? 0 : Math.round(before - after);
  }

  seek(t: number) {
    if (!this.buffer) return;
    t = clamp(t, 0, this.buffer.duration);
    if (this.loop && (t < this.loop.start || t >= this.loop.end)) this.exitLoop(false);
    if (this.playing) this.startSource(t);
    else this.offset = t;
  }

  /** Standard CDJ-style cue: if playing, jump to cue and stop; if stopped, set cue here. */
  cue() {
    if (this.playing) {
      this.pause();
      this.offset = this.cuePoint;
    } else {
      this.cuePoint = this.offset;
    }
  }

  nudge(seconds: number) {
    this.seek(this.position + seconds);
  }

  // ---------- tempo ----------

  setRate(r: number) {
    const pos = this.position;
    this.rate = clamp(r, 0.5, 1.5);
    this.applyKeyParams();
    if (this.srcs.length) {
      this.eachSrc((s) => (s.playbackRate.value = this.rate * this.bend));
      this.anchor(pos);
    }
  }

  /** Tell the pitch corrector the current playback speed so the key stays put. */
  private applyKeyParams() {
    if (!this.st) return;
    if (this.st instanceof RubberBandNode) { this.st.pitch.value = Math.pow(2, this.pitchSemis / 12) / (this.rate * this.bend); return; }
    this.st.playbackRate.value = this.rate * this.bend;
    this.st.pitch.value = Math.pow(2, this.pitchSemis / 12);
  }

  /** Switch key lock on/off. The first time, this loads the SoundTouch worklet. */
  async setKeyLock(on: boolean) {
    if (on === this.keyLock) return;
    if (on) { await this.buildStretch(); this.applyKeyParams(); }
    this.keyLock = on;
    this.mixer.rerouteKey();
  }

  /** Create the pitch corrector for the chosen engine (Rubber Band falls back to SoundTouch when it cannot start). */
  private async buildStretch() {
    if (this.st) return;
    const m = this.mixer;
    if (m.engine !== "soundtouch") {
      try { this.st = await RubberBandNode.create(m.ctx, m.engine === "rb-fine" ? "finer" : "faster"); return; }
      catch (err) { console.warn("Rubber Band unavailable, using SoundTouch:", err); m.engine = "soundtouch"; m.keyLatency = Mixer.KEY_LATENCY; this.mixer.decks.forEach((d) => d.keyDelay.delayTime.value = m.keyLatency); }
    }
    await m.ensureSoundTouch();
    const st = new SoundTouchNode({ context: m.ctx }); st.setStretchParameters({ ...Mixer.STRETCH }); this.st = st;
  }

  /** The engine changed: throw the old pitch corrector away and build the new one if key lock is on. */
  async rebuildStretch() {
    this.keyDelay.delayTime.value = this.mixer.keyLatency;
    if (!this.st) return;
    this.st.disconnect(); this.st = null;
    if (this.keyLock) { await this.buildStretch(); this.applyKeyParams(); }
    this.rerouteKey();
  }

  /** Shift the key by whole semitones while the tempo stays (turns key lock on). */
  async setPitchSemis(n: number) {
    this.pitchSemis = n;
    if (n !== 0 && !this.keyLock) await this.setKeyLock(true);
    else this.applyKeyParams();
  }

  /** Wire keyIn to the right path: SoundTouch (locked), a matching delay (another deck is locked), or straight through. */
  rerouteKey() {
    this.keyIn.disconnect();
    this.keyDelay.disconnect();
    this.st?.disconnect();
    this.keyDelay.connect(this.preEq);
    if (this.keyLock && this.st) {
      this.keyIn.connect(this.st);
      this.st.connect(this.preEq);
    } else if (this.mixer.anyKeyLock) {
      this.keyIn.connect(this.keyDelay);
    } else {
      this.keyIn.connect(this.preEq);
    }
  }

  attachTap() { if (!this.tap) this.tap = new BeatTap(this.mixer.ctx, this.preEq); }

  /** Semitones the heard key is shifted from the original (0 when key lock is on). */
  get keyShift(): number {
    return this.keyLock ? this.pitchSemis : Math.round(12 * Math.log2(this.rate * this.bend));
  }

  /**
   * Return to the track's native tempo (0%). beats = 0 jumps at once; otherwise the tempo glides back
   * over that many beats (measured at the current tempo) so you can ease out of a mix.
   */
  returnToNative(beats: number) {
    this.syncTo = null;
    if (Math.abs(this.rate - 1) < 1e-4) { this.ramp = null; return; }
    if (beats <= 0 || !this.analysis) { this.ramp = null; this.setRate(1); return; }
    const bpm = this.bpm || 120;
    this.ramp = { from: this.rate, t0: this.mixer.clock(), dur: (beats * 60) / bpm };
  }

  /** Manual tempo change from the slider: breaks sync lock, like a real deck. */
  setTempoPercent(p: number) {
    this.syncTo = null;
    this.syncBias = 0;
    this.ramp = null;
    this.setRate(1 + p / 100);
  }

  /** Temporary pitch bend (e.g. 1.04 = 4% faster). Pass 1 to release. Click-free: only changes rate. */
  setBend(f: number) {
    const pos = this.position;
    this.bend = f;
    this.applyKeyParams();
    if (this.srcs.length) {
      this.eachSrc((s) => (s.playbackRate.value = this.rate * this.bend));
      this.anchor(pos);
    }
  }

  // ---------- sync ----------

  /** Turn on continuous sync: match tempo, snap beats together, then keep them locked as tempos drift. */
  enableSync(leader: Deck) {
    if (!this.analysis || !leader.analysis || leader === this) return;
    if (leader.syncTo === this) leader.syncTo = null; // never lock two decks to each other
    this.syncTo = leader;
    this.syncBias = 0;
    this.ramp = null;
    this.setRate(leader.bpm / localBpm(this.analysis, this.position));
    this.syncPhaseTo(leader);
  }

  disableSync() {
    this.syncTo = null;
    this.syncBias = 0;
  }

  /**
   * Beat-match by ear instead of by grid: compare the actual low-frequency (kick) attacks of both tracks over the next
   * few seconds and shift this deck so they coincide. Fixes grid phase errors that are different on every track.
   * Call right after enableSync(). Returns the shift applied in ms, or null if there was not enough to go on.
   */
  alignToAudio(leader: Deck, windowSec = 10): number | null {
    if (!this.buffer || !leader.buffer || !this.analysis || !leader.analysis || !this.playing || !leader.playing) return null;
    const rM = this.rate, rL = leader.rate;
    const pL = leader.position, pM = this.position; // read both at the same instant, before any heavy work
    const eL = kickEnvelope(leader.buffer, pL, rL, windowSec);
    const eM = kickEnvelope(this.buffer, pM, rM, windowSec);
    const maxLag = 120; // ms
    const n = Math.min(eL.length, eM.length);
    if (n < 2000) return null;
    const corr: number[] = [];
    let sum = 0;
    for (let s = -maxLag; s <= maxLag; s++) {
      let c = 0;
      const i0 = Math.max(0, -s), i1 = Math.min(n, n - s);
      for (let i = i0; i < i1; i++) c += eL[i] * eM[i + s];
      c *= 1 - (0.25 * Math.abs(s)) / maxLag; // gentle preference for the grid's own answer
      corr.push(c); sum += c;
    }
    let bi = 0;
    for (let i = 1; i < corr.length; i++) if (corr[i] > corr[bi]) bi = i;
    const mean = sum / corr.length;
    const hits = (e: Float32Array) => { let h = 0; for (let i = 0; i < e.length; i++) if (e[i] > 0.15) h++; return h; };
    this.lastAlign = { ratio: corr[bi] / mean, hitsL: hits(eL), hitsM: hits(eM), lagMs: bi - maxLag };
    const info = this.lastAlign;
    // Need a sharp, unambiguous peak and enough hits on both sides; sparse sections (intros, breakdowns) are left to the grid.
    if (corr[bi] < 8 * mean || info.hitsL < 8 || info.hitsM < 8 || bi === 0 || bi === corr.length - 1) return null;
    const a = corr[bi - 1], b = corr[bi], c2 = corr[bi + 1];
    const dd = a - 2 * b + c2;
    const sub = dd !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c2)) / dd)) : 0;
    const lagMs = bi - maxLag + sub; // positive = this deck's kicks arrive late
    if (Math.abs(lagMs) < 6) return 0; // inside the measurement noise: keep the grid's answer
    const period = 60 / localBpm(this.analysis, this.position);
    const shiftTrack = (lagMs / 1000) * rM; // track seconds to jump forward
    this.syncBias += shiftTrack / period;
    this.syncPhaseTo(leader);
    return lagMs;
  }

  /** One-off beat alignment to another playing deck. */
  syncPhaseTo(other: Deck) {
    if (!this.analysis || !other.analysis || !this.buffer || !other.playing) return;
    const pos = this.position;
    const mine = beatPos(this.analysis, pos);
    const theirs = beatPos(other.analysis, other.position);
    let d = (theirs % 1) + this.syncBias - (mine % 1);
    d = ((d + 1.5) % 1) - 0.5; // wrap to [-0.5, 0.5)
    const period = 60 / localBpm(this.analysis, pos);
    this.seek(pos + d * period);
  }

  /** Beat-phase error versus another deck in ms (positive = this deck is ahead). null unless both play. */
  phaseErrorMs(other: Deck): number | null {
    if (!this.analysis || !other.analysis || !this.playing || !other.playing) return null;
    const mine = beatPos(this.analysis, this.position);
    const theirs = beatPos(other.analysis, other.position);
    let d = (mine % 1) - (theirs % 1) - this.syncBias;
    d = ((d + 1.5) % 1) - 0.5;
    return (d * 60000) / this.bpm;
  }

  tick() {
    if (this.ramp) {
      const p = (this.mixer.clock() - this.ramp.t0) / this.ramp.dur;
      if (p >= 1) { this.ramp = null; this.setRate(1); }
      else this.setRate(this.ramp.from + (1 - this.ramp.from) * p);
    }
    const L = this.syncTo;
    if (L && this.analysis && L.analysis) {
      const target = L.bpm / localBpm(this.analysis, this.position);
      let corr = 0;
      const err = this.phaseErrorMs(L);
      if (err !== null && !this.loop) corr = clamp((-err / 1000) * 1.0, -0.04, 0.04);
      const r = clamp(target * (1 + corr), 0.5, 1.5);
      if (Math.abs(r - this.rate) > 1e-5) this.setRate(r);
    }
    if (this.analysis) this.fx.forEach((s) => s.setTempo(this.bpm));
  }

  // ---------- hot cues ----------

  /** Hot cue: if empty, store the current position; if set, jump to it. */
  hotCue(i: number) {
    if (!this.buffer) return;
    const cue = this.hotCues[i];
    if (cue === null) this.hotCues[i] = this.position;
    else this.seek(cue);
  }

  clearHotCue(i: number) {
    this.hotCues[i] = null;
  }

  // ---------- loops ----------

  enterLoop(start: number, end: number) {
    if (!this.buffer || end - start < 0.01) return;
    end = Math.min(end, this.buffer.duration);
    const pos = this.position;
    this.loop = { start, end };
    this.lastLoop = { start, end };
    if (pos < start || pos >= end) {
      if (this.playing) this.startSource(start);
      else this.offset = start;
    } else if (this.srcs.length) {
      this.eachSrc((s) => { s.loop = true; s.loopStart = start; s.loopEnd = end; });
      this.anchor(pos);
    }
  }

  exitLoop(keepPlaying = true) {
    if (!this.loop) return;
    const pos = this.position;
    this.loop = null;
    this.loopBeats = null;
    if (this.srcs.length) {
      this.eachSrc((s) => (s.loop = false));
      if (keepPlaying) this.anchor(pos);
    } else {
      this.offset = pos;
    }
  }

  /** Auto loop of `beats` beats. The loop starts on the beat just behind the playhead (for loops shorter
   *  than a beat, on that subdivision), so the playhead is already inside it and nothing jumps.
   *  Pressing the active length again exits. */
  autoLoop(beats: number) {
    if (!this.analysis || !this.buffer) return;
    if (this.loop && this.loopBeats === beats) { this.exitLoop(); return; }
    const step = Math.min(1, beats);
    const idx = Math.floor(beatPos(this.analysis, this.position) / step + 1e-6) * step;
    this.enterLoop(timeAtBeat(this.analysis, idx), timeAtBeat(this.analysis, idx + beats));
    this.loopBeats = beats;
  }

  /** Manual loop: first call marks the in-point, second call marks the out-point and starts the loop. */
  markLoopIn() {
    if (!this.buffer) return;
    this.loopIn = this.position;
  }

  markLoopOut() {
    if (!this.buffer) return;
    const out = this.position;
    const start = this.loopIn ?? (this.loop ? this.loop.start : null);
    if (start === null || out - start < 0.02) return;
    this.loopIn = null;
    this.enterLoop(start, out);
    this.loopBeats = null;
  }

  /** Re-enter the last loop. */
  reloop() {
    if (this.loop) { this.exitLoop(); return; }
    if (this.lastLoop) {
      this.enterLoop(this.lastLoop.start, this.lastLoop.end);
      this.loopBeats = null;
    }
  }

  scaleLoop(factor: number) {
    if (!this.loop || !this.buffer) return;
    const pos = this.position; // computed under the old loop
    const { start } = this.loop;
    const newLen = (this.loop.end - start) * factor;
    if (newLen < 0.01 || start + newLen > this.buffer.duration) return;
    const end = start + newLen;
    this.loop = { start, end };
    this.lastLoop = { start, end };
    if (this.loopBeats !== null) this.loopBeats *= factor;
    if (pos >= end) {
      this.seek(start + ((pos - start) % newLen));
    } else if (this.srcs.length) {
      this.eachSrc((s) => (s.loopEnd = end));
      this.anchor(pos);
    }
  }

  // ---------- scrubbing (drag the waveform like a record) ----------

  scrubbing = false;
  private scrubWasPlaying = false;
  private scrubLastT = 0;
  private scrubLastPerf = 0;
  private scrubVel = 0;
  private lastGrain = 0;

  /** Grab the track: playback holds still and follows your drag, with scratch sound. */
  beginScrub() {
    if (!this.buffer || this.scrubbing) return;
    this.scrubbing = true;
    this.scrubWasPlaying = this.playing;
    if (this.playing) this.pause();
    this.scrubLastT = this.offset;
    this.scrubLastPerf = performance.now();
    this.scrubVel = 0;
  }

  scrubTo(t: number) {
    if (!this.buffer || !this.scrubbing) return;
    t = clamp(t, 0, this.buffer.duration);
    if (this.loop && (t < this.loop.start || t >= this.loop.end)) this.exitLoop(false);
    const now = performance.now();
    const dt = Math.max(1, now - this.scrubLastPerf) / 1000;
    this.scrubVel = this.scrubVel * 0.6 + ((t - this.scrubLastT) / dt) * 0.4;
    this.scrubLastT = t;
    this.scrubLastPerf = now;
    this.offset = t;
    if (now - this.lastGrain > 40 && Math.abs(this.scrubVel) > 0.15) {
      this.lastGrain = now;
      this.grain(t, this.scrubVel);
    }
  }

  /** Let go: resume if it was playing (re-snapping to the leader's beat when synced). */
  endScrub() {
    if (!this.scrubbing) return;
    this.scrubbing = false;
    if (this.scrubWasPlaying) {
      this.play();
      if (this.syncTo) this.syncPhaseTo(this.syncTo);
    }
  }

  /** A short enveloped slice of the track, played forwards or backwards at the drag speed. */
  private grain(t: number, v: number) {
    const buf = this.buffer;
    if (!buf) return;
    const ctx = this.mixer.ctx;
    const rate = clamp(Math.abs(v), 0.25, 6);
    const realDur = 0.09;
    const srcDur = realDur * rate;
    const fwd = v >= 0;
    const from = fwd ? t : t - srcDur;
    const i0 = Math.max(0, Math.floor(from * buf.sampleRate));
    const i1 = Math.min(buf.length, Math.floor((from + srcDur) * buf.sampleRate));
    const n = i1 - i0;
    if (n < 64) return;
    const g = ctx.createBuffer(buf.numberOfChannels, n, buf.sampleRate);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const src = buf.getChannelData(c).subarray(i0, i1);
      const dst = g.getChannelData(c);
      if (fwd) dst.set(src);
      else for (let k = 0; k < n; k++) dst[k] = src[n - 1 - k];
    }
    const s = new AudioBufferSourceNode(ctx, { buffer: g, playbackRate: rate });
    const env = new GainNode(ctx, { gain: 0 });
    const now = ctx.currentTime;
    env.gain.setValueAtTime(0, now);
    env.gain.linearRampToValueAtTime(1, now + 0.008);
    env.gain.setValueAtTime(1, now + realDur - 0.015);
    env.gain.linearRampToValueAtTime(0, now + realDur);
    s.connect(env).connect(this.low);
    s.onended = () => { s.disconnect(); env.disconnect(); };
    s.start(now);
    s.stop(now + realDur + 0.02);
  }

  // ---------- stems ----------

  /** Hand the deck a finished split. If it is playing, switch to the stems without losing the beat. */
  setStems(set: StemSet) {
    this.stems = set;
    this.stemsOn = true;
    for (const n of STEM_ORDER) this.stemGains[n].gain.value = this.stemMuted[n] ? 0 : 1;
    if (this.playing) this.startSource(this.position);
  }

  /** Switch between the four stems and the original full mix. */
  setStemsOn(on: boolean) {
    if (this.stemsOn === on) return;
    const pos = this.position;
    this.stemsOn = on;
    if (this.playing) this.startSource(pos);
  }

  setStemMuted(name: StemName, muted: boolean) {
    this.stemMuted[name] = muted;
    this.stemGains[name].gain.setTargetAtTime(muted ? 0 : 1, this.mixer.ctx.currentTime, 0.012);
  }

  /** Solo one stem: mute the rest. Soloing the already-soloed stem un-mutes everything. */
  soloStem(name: StemName) {
    const alreadySolo = STEM_ORDER.every((n) => this.stemMuted[n] === (n !== name));
    STEM_ORDER.forEach((n) => this.setStemMuted(n, alreadySolo ? false : n !== name));
  }

  // ---------- knobs ----------

  /** EQ in dB (-26..+6). */
  setEq(band: "low" | "mid" | "high", db: number) {
    this.eqDb[band] = db;
    this[band].gain.value = db;
  }

  /** Filter -1..1 (negative = low-pass, positive = high-pass). */
  setFilter(v: number) {
    this.filterV = v;
    const t = this.mixer.ctx.currentTime;
    if (v < 0) {
      const f = 22000 * Math.pow(200 / 22000, -v); // 22k -> 200 Hz
      this.lp.frequency.setTargetAtTime(f, t, 0.01);
      this.hp.frequency.setTargetAtTime(10, t, 0.01);
    } else {
      const f = 10 * Math.pow(6000 / 10, v); // 10 Hz -> 6k
      this.hp.frequency.setTargetAtTime(f, t, 0.01);
      this.lp.frequency.setTargetAtTime(22000, t, 0.01);
    }
  }

  setVolume(v: number) {
    this.volume = v;
    this.fader.gain.value = v;
  }
}

/**
 * Kick-attack envelope at 1 kHz in real time (1 sample = 1 ms of playback), starting at track time t0 and playing at `rate`.
 * Low-passed at ~180 Hz, 4 ms RMS, rising edges only.
 */
export function kickEnvelope(buf: AudioBuffer, t0: number, rate: number, sec: number): Float32Array {
  const sr = buf.sampleRate, nch = buf.numberOfChannels;
  const n = Math.floor(sec * 1000);
  const rms = new Float32Array(n);
  const a = 1 - Math.exp((-2 * Math.PI * 180) / sr);
  const chans: Float32Array[] = [];
  for (let c = 0; c < nch; c++) chans.push(buf.getChannelData(c));
  const start = Math.max(0, Math.floor((t0 - 0.05) * sr));
  const end = Math.min(buf.length, Math.ceil((t0 + sec * rate) * sr));
  if (end - start < sr) return new Float32Array(0);
  let y = 0;
  // pre-roll so the filter has settled
  const lp = new Float32Array(end - start);
  for (let i = start; i < end; i++) {
    let x = 0;
    for (let c = 0; c < nch; c++) x += chans[c][i];
    y += a * (x / nch - y);
    lp[i - start] = y;
  }
  for (let k = 0; k < n; k++) {
    const c0 = (t0 + rate * (k - 2) / 1000) * sr - start, c1 = (t0 + rate * (k + 2) / 1000) * sr - start;
    const i0 = Math.max(0, Math.floor(c0)), i1 = Math.min(lp.length, Math.ceil(c1));
    let e = 0, m = 0;
    for (let i = i0; i < i1; i++) { e += lp[i] * lp[i]; m++; }
    rms[k] = m ? Math.sqrt(e / m) : 0;
  }
  const out = new Float32Array(n);
  let mx = 1e-9;
  for (let k = 1; k < n; k++) { const d = rms[k] - rms[k - 1]; out[k] = d > 0 ? d : 0; if (out[k] > mx) mx = out[k]; }
  for (let k = 0; k < n; k++) out[k] /= mx;
  // Align by where each hit starts, not where its rise peaks (slow, sub-heavy kicks peak tens of ms after they start):
  // replace every peak with an impulse at its leading edge (where the level first passes 10% of the hit's peak), then blur it by a few ms.
  const imp = new Float32Array(n);
  for (let k = 2; k < n - 2; k++) {
    const v = out[k];
    if (v < 0.2) continue;
    let isPeak = true;
    for (let j = Math.max(0, k - 30); j <= Math.min(n - 1, k + 30); j++) if (out[j] > v || (out[j] === v && j < k)) { isPeak = false; break; }
    if (!isPeak) continue;
    let top = 0;
    for (let j = k; j < Math.min(n, k + 40); j++) if (rms[j] > top) top = rms[j];
    let e = k;
    while (e > 0 && k - e < 60 && rms[e - 1] > 0.1 * top) e--;
    imp[e] += v;
  }
  const res = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    if (!imp[k]) continue;
    for (let j = -3; j <= 3; j++) if (k + j >= 0 && k + j < n) res[k + j] += imp[k] * (4 - Math.abs(j)) / 16;
  }
  return res;
}
