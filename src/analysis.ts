// Offline analysis: BPM, drift-aware beat grid, and 3-band waveform data.
// No dependencies, no network.

/** Waveform detail: 300 bins per second (3x the previous 100) so close zoom stays smooth. */
export const BINS_PER_SECOND = 300;

/** Rhythmic feel, measured from the onset envelope against the beat grid. */
export interface Groove {
  /** position of the off-beat 8th inside the beat: 0.50 straight, about 0.58-0.67 swung */
  swing: number;
  /** fraction of beats carrying a strong kick (four-on-the-floor is close to 1) */
  fourFloor: number;
  /** kick strength on the 16th positions between beats, relative to on-beat kicks (syncopated patterns are high) */
  offKick: number;
  /** 0..1: how much evidence the swing figure rests on */
  confidence: number;
}

/** What the user set by hand. Survives re-analysis: `edited` keeps the whole saved grid, `downbeat` is re-applied to a fresh analysis. */
export interface ManualMarks { downbeat?: number; edited?: boolean }

export interface Analysis {
  groove: Groove;
  manual?: ManualMarks;
  bpm: number; // average BPM of the whole track
  firstBeat: number; // time of beats[0], seconds
  beats: Float64Array; // beat times in seconds (editable by the user)
  mode: "fixed" | "variable"; // fixed = constant tempo, variable = grid follows drift
  barOffset: number; // which beat index (mod 4) is the downbeat
  duration: number;
  binRate: number; // waveform bins per second (the arrays below)
  peaks: Float32Array; // overall peak per bin
  low: Float32Array; // bass (<250 Hz) per bin
  mid: Float32Array; // mids (250 Hz - 4 kHz) per bin
  high: Float32Array; // treble (>4 kHz) per bin
}

function mixToMono(buf: AudioBuffer): Float32Array {
  const n = buf.length;
  const out = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / buf.numberOfChannels;
  }
  return out;
}

function bandBins(mono: Float32Array, sr: number) {
  const step = Math.max(1, Math.floor(sr / BINS_PER_SECOND));
  const count = Math.floor(mono.length / step);
  const peaks = new Float32Array(count);
  const low = new Float32Array(count);
  const mid = new Float32Array(count);
  const high = new Float32Array(count);
  const a1 = 1 - Math.exp((-2 * Math.PI * 250) / sr);
  const a2 = 1 - Math.exp((-2 * Math.PI * 4000) / sr);
  let l = 0, m = 0;
  for (let i = 0; i < count; i++) {
    let pk = 0, lo = 0, mi = 0, hi = 0;
    for (let j = i * step; j < (i + 1) * step; j++) {
      const x = mono[j];
      l += a1 * (x - l);
      m += a2 * (x - m);
      const ax = Math.abs(x), al = Math.abs(l), am = Math.abs(m - l), ah = Math.abs(x - m);
      if (ax > pk) pk = ax;
      if (al > lo) lo = al;
      if (am > mi) mi = am;
      if (ah > hi) hi = ah;
    }
    peaks[i] = pk; low[i] = lo; mid[i] = mi; high[i] = hi;
  }
  return { peaks, low, mid, high, binRate: sr / step };
}

// ---------- beat grid helpers (used by engine, waveform and UI) ----------

/** Fractional beat index at track time t (0 = beats[0]); extrapolates outside the grid. */
export function beatPos(a: Analysis, t: number): number {
  const b = a.beats, n = b.length;
  if (n < 2) return 0;
  if (t <= b[0]) return (t - b[0]) / (b[1] - b[0]);
  if (t >= b[n - 1]) return n - 1 + (t - b[n - 1]) / (b[n - 1] - b[n - 2]);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (b[mid] <= t) lo = mid; else hi = mid;
  }
  return lo + (t - b[lo]) / (b[lo + 1] - b[lo]);
}

/** Track time of fractional beat index idx. */
export function timeAtBeat(a: Analysis, idx: number): number {
  const b = a.beats, n = b.length;
  if (n < 2) return 0;
  if (idx <= 0) return b[0] + idx * (b[1] - b[0]);
  if (idx >= n - 1) return b[n - 1] + (idx - (n - 1)) * (b[n - 1] - b[n - 2]);
  const i = Math.floor(idx);
  return b[i] + (idx - i) * (b[i + 1] - b[i]);
}

/**
 * Tempo in BPM at track time t. A fixed-tempo track always answers with its one tempo, so readouts, sync and planning never wobble.
 * Only a track whose tempo really changes (mode "variable") is read locally, averaged over 16 beats so it stays calm.
 */
export function localBpm(a: Analysis, t: number): number {
  if (a.mode === "fixed") return a.bpm;
  const b = a.beats, n = b.length;
  if (n < 2) return a.bpm;
  const i = Math.round(Math.max(0, Math.min(n - 1, beatPos(a, t))));
  const i0 = Math.max(0, i - 8), i1 = Math.min(n - 1, i + 8);
  if (i1 <= i0) return a.bpm;
  return (60 * (i1 - i0)) / (b[i1] - b[i0]);
}

/** Songs are kept between MIN_BPM and MAX_BPM: slower readings are really half-time (the grid is doubled), faster ones double-time. */
export const MIN_BPM = 70, MAX_BPM = 180;
export function normalizeTempo(a: Analysis) {
  for (let k = 0; k < 4 && a.bpm < MIN_BPM && a.beats.length > 1; k++) scaleGrid(a, "double");
  for (let k = 0; k < 4 && a.bpm > MAX_BPM && a.beats.length > 3; k++) scaleGrid(a, "half");
}

/** The parts of an analysis worth keeping between sessions. The waveform is left out on purpose:
 *  it is large and takes a fraction of a second to rebuild from the audio. */
export interface GridData {
  bpm: number;
  firstBeat: number;
  beats: Float64Array;
  mode: "fixed" | "variable";
  barOffset: number;
  duration: number;
  groove: Groove;
  manual?: ManualMarks;
}

export function gridOf(a: Analysis): GridData {
  return { bpm: a.bpm, firstBeat: a.firstBeat, beats: a.beats.slice(), mode: a.mode, barOffset: a.barOffset, duration: a.duration, groove: { ...a.groove }, ...(a.manual ? { manual: { ...a.manual } } : {}) };
}

/** Rebuild a full analysis from a saved grid: only the waveform is computed, the beat and tempo work is skipped.
 *  Returns null when the saved grid does not belong to this audio (different length). */
export function restoreAnalysis(buf: AudioBuffer, g: GridData): Analysis | null {
  if (!g || !g.beats || g.beats.length < 2 || Math.abs(g.duration - buf.duration) > 0.1) return null;
  const bins = bandBins(mixToMono(buf), buf.sampleRate);
  const a: Analysis = {
    groove: { ...g.groove }, bpm: g.bpm, firstBeat: g.beats[0], beats: Float64Array.from(g.beats), mode: g.mode, barOffset: g.barOffset,
    duration: buf.duration, binRate: bins.binRate, peaks: bins.peaks, low: bins.low, mid: bins.mid, high: bins.high,
    ...(g.manual ? { manual: { ...g.manual } } : {}),
  };
  refresh(a);
  normalizeTempo(a); // grids saved with an odd tempo (for example 23.6 BPM after repeated half-time presses) are brought back into range
  return a;
}

function refresh(a: Analysis) {
  const n = a.beats.length;
  a.firstBeat = a.beats[0];
  if (n > 1) a.bpm = (60 * (n - 1)) / (a.beats[n - 1] - a.beats[0]);
}

export function shiftGrid(a: Analysis, dt: number) {
  for (let i = 0; i < a.beats.length; i++) a.beats[i] += dt;
  refresh(a);
}

/** Move the whole grid so the beat nearest to t lands exactly on t. */
export function anchorGrid(a: Analysis, t: number) {
  const i = Math.round(beatPos(a, t));
  shiftGrid(a, t - timeAtBeat(a, i));
}

export function scaleGrid(a: Analysis, how: "half" | "double") {
  if (how === "half" && a.bpm / 2 < 55) return; // never drop below 55 BPM
  if (how === "double" && a.bpm * 2 > 220) return;
  const b = a.beats;
  if (how === "half") {
    const out = new Float64Array(Math.ceil(b.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = b[i * 2];
    a.beats = out;
  } else {
    const out = new Float64Array(b.length * 2 - 1);
    for (let i = 0; i < b.length; i++) {
      out[i * 2] = b[i];
      if (i + 1 < b.length) out[i * 2 + 1] = (b[i] + b[i + 1]) / 2;
    }
    a.beats = out;
  }
  a.barOffset = 0;
  refresh(a);
}

export function setDownbeat(a: Analysis, t: number) {
  const i = Math.round(beatPos(a, t));
  a.barOffset = ((i % 4) + 4) % 4;
}

/** The user marked beat 1 by hand: set it and remember the time so a later re-analysis can apply it again. */
export function markDownbeat(a: Analysis, t: number) {
  const i = Math.round(beatPos(a, t));
  setDownbeat(a, t);
  a.manual = { ...a.manual, downbeat: timeAtBeat(a, i) };
}

/** The user moved or rescaled the grid by hand: the saved grid is theirs and is never replaced by a new analysis. */
export function markEdited(a: Analysis) {
  a.manual = { ...a.manual, edited: true };
}

/** Re-apply a remembered downbeat to a fresh analysis (nearest beat to the saved time). */
export function reapplyDownbeat(a: Analysis, t: number) {
  markDownbeat(a, t);
}

/** True when the user has confirmed where bar 1 is (or edited the grid), false when the downbeat is only the detector's guess. */
export function downbeatConfirmed(a: Analysis): boolean {
  return !!a.manual && (a.manual.downbeat !== undefined || !!a.manual.edited);
}

/**
 * Which of the four beat phases is beat 1 of the bar? Three cues, all measured on the beats of the grid:
 * kick weight (beat 1, and less so 3), snare/clap weight on the backbeat (2 and 4), and the energy change that
 * happens across a bar line (new bar / new phrase). Returns the beat index (mod 4) of the downbeat.
 */
export function detectDownbeat(a: Analysis, oLow: Float32Array, oAll: Float32Array, envRate: number): number {
  const b = a.beats;
  const n = b.length;
  if (n < 16) return 0;
  let mxL = 1e-9, mxA = 1e-9;
  for (let f = 0; f < oLow.length; f++) { if (oLow[f] > mxL) mxL = oLow[f]; if (oAll[f] > mxA) mxA = oAll[f]; }
  const win = (o: Float32Array, t: number, mx: number) => {
    const c = Math.round(t * envRate);
    let m = 0;
    for (let f = Math.max(0, c - 3); f <= Math.min(o.length - 1, c + 3); f++) if (o[f] > m) m = o[f];
    return m / mx;
  };
  const K = [0, 0, 0, 0], S = [0, 0, 0, 0], N = [0, 0, 0, 0], cnt = [0, 0, 0, 0];
  const R = a.binRate;
  const energy = (t0: number, t1: number) => {
    const i0 = Math.max(0, Math.floor(t0 * R)), i1 = Math.min(a.peaks.length, Math.max(i0 + 1, Math.floor(t1 * R)));
    let e = 0;
    for (let j = i0; j < i1; j++) e += a.peaks[j] + a.low[j];
    return e / Math.max(1, i1 - i0);
  };
  for (let i = 4; i < n - 4; i++) {
    const k = i % 4, t = b[i];
    const kick = win(oLow, t, mxL);
    // snare / clap: full-band onset that is NOT low-band energy
    const snare = Math.max(0, win(oAll, t, mxA) - 0.8 * kick);
    K[k] += kick; S[k] += snare;
    const before = energy(b[i - 4], t), after = energy(t, b[i + 4]);
    N[k] += Math.abs(after - before) / (after + before + 1e-9);
    cnt[k]++;
  }
  for (let k = 0; k < 4; k++) { const c = Math.max(1, cnt[k]); K[k] /= c; S[k] /= c; N[k] /= c; }
  const norm = (v: number[]) => { const m = (v[0] + v[1] + v[2] + v[3]) / 4 || 1; return v.map((x) => x / m); };
  const Kn = norm(K), Sn = norm(S), Nn = norm(N);
  let best = 0, bestScore = -Infinity;
  for (let d = 0; d < 4; d++) {
    const d1 = (d + 1) % 4, d2 = (d + 2) % 4, d3 = (d + 3) % 4;
    const kick = Kn[d] + 0.5 * Kn[d2] - 0.5 * (Kn[d1] + Kn[d3]);
    const snare = 0.5 * (Sn[d1] + Sn[d3]) - 0.5 * (Sn[d] + Sn[d2]);
    const nov = Nn[d] - 0.25 * (Nn[d1] + Nn[d2] + Nn[d3]);
    const score = 1.0 * kick + 0.8 * snare + 1.2 * nov;
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

// ---------- groove ----------

function computeGroove(oLow: Float32Array, oAll: Float32Array, beats: Float64Array, envRate: number): Groove {
  const n = Math.min(beats.length - 1, 480);
  const peakNear = (o: Float32Array, t: number, half: number) => {
    const c = Math.round(t * envRate);
    let m = 0;
    for (let f = c - half; f <= c + half; f++) if (f >= 0 && f < o.length && o[f] > m) m = o[f];
    return m;
  };
  const on: number[] = [], off: number[] = [];
  for (let k = 0; k < n; k++) {
    const t = beats[k], per = beats[k + 1] - beats[k];
    on.push(peakNear(oLow, t, 2));
    off.push(Math.max(peakNear(oLow, t + 0.25 * per, 2), peakNear(oLow, t + 0.75 * per, 2)));
  }
  const sorted = [...on].sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.9)] || 1e-9;
  const fourFloor = on.length ? on.filter((v) => v >= 0.35 * ref).length / on.length : 0;
  const offKick = off.length ? off.reduce((a, b) => a + Math.min(1.5, b / ref), 0) / off.length : 0;
  // swing: where does the strongest broadband hit between 40% and 72% of the beat fall?
  const sw: number[] = [];
  const sAll = [...oAll].sort((a, b) => a - b);
  const aRef = sAll[Math.floor(sAll.length * 0.97)] || 1e-9;
  for (let k = 0; k < n; k++) {
    const t = beats[k], per = beats[k + 1] - beats[k];
    const f0 = Math.round((t + 0.4 * per) * envRate), f1 = Math.round((t + 0.72 * per) * envRate);
    let bi = -1, bv = 0;
    for (let f = f0; f <= f1; f++) if (f >= 0 && f < oAll.length && oAll[f] > bv) { bv = oAll[f]; bi = f; }
    if (bi >= 0 && bv >= 0.2 * aRef) sw.push((bi / envRate - t) / per);
  }
  sw.sort((a, b) => a - b);
  const swing = sw.length >= 12 ? sw[Math.floor(sw.length / 2)] : 0.5;
  return { swing, fourFloor, offKick, confidence: Math.min(1, sw.length / Math.max(1, n) * 1.5) };
}


/**
 * Whole-track comb scan: for every tempo from 70 to 180 BPM (0.1 steps) slide a comb of beats over the kick/onset envelope and score how
 * much onset energy lands on it at the best phase. A track with a constant tempo gives one sharp peak (for example 130.0 BPM), which
 * autocorrelation can miss when the rhythm is syncopated. Returns null when no tempo stands clearly above the rest.
 */
export function combScan(onset: Float32Array, envRate: number): { bpm: number; ratio: number; phaseDrift: number; phase: number } | null {
  const frames = onset.length;
  let mean = 0;
  for (let i = 0; i < frames; i++) mean += onset[i];
  mean /= Math.max(1, frames);
  if (mean <= 0) return null;
  // max over +-1 frame, so a few ms of jitter does not hide a hit
  const m3 = new Float32Array(frames);
  for (let i = 0; i < frames; i++) m3[i] = Math.max(onset[i], onset[i - 1] ?? 0, onset[i + 1] ?? 0);
  const quality = (bpm: number, step: number): number => {
    const p = (60 * envRate) / bpm;
    let best = 0;
    for (let ph = 0; ph < p; ph += step) {
      let s = 0, c = 0;
      for (let x = ph; x < frames - 1; x += p) { s += m3[Math.round(x)]; c++; }
      if (c && s / c > best) best = s / c;
    }
    return best / mean;
  };
  const qs: { bpm: number; q: number }[] = [];
  for (let b = 70; b <= 180; b += 0.1) qs.push({ bpm: b, q: quality(b, 1) });
  // prominence: how far a tempo stands above its own surroundings (1-2 BPM either side). A constant-tempo track has a very narrow peak.
  const at = (i: number) => qs[Math.max(0, Math.min(qs.length - 1, i))].q;
  const proms = qs.map((x, i) => ({ bpm: x.bpm, q: x.q, prom: x.q / Math.max((at(i - 20) + at(i - 15) + at(i + 15) + at(i + 20)) / 4, 1e-9) }));
  const ranked = [...proms].sort((x, y) => y.prom - x.prom).filter((r, i, arr) => arr.slice(0, i).every((o) => Math.abs(o.bpm - r.bpm) > 2));
  const strong = ranked.filter((r) => r.prom >= 0.7 * ranked[0].prom).slice(0, 8);
  // Syncopated kick patterns (3+3+2 and the like) make peaks at 3/4 or 5/4 of the real tempo. The real tempo is the one whose bar
  // (4 beats) repeats best: score each strong peak by its own prominence times how well a comb at a quarter of its tempo (one bar) fits.
  let top = strong[0], bestScore = 0;
  for (const c of strong) {
    const sc = c.prom * quality(c.bpm / 4, 1);
    if (sc > bestScore) { bestScore = sc; top = c; }
  }
  const topProm = top.prom;
  let rb = top.bpm, rq = top.q;
  for (let b = top.bpm - 0.3; b <= top.bpm + 0.3; b += 0.02) { const q = quality(b, 0.5); if (q > rq) { rq = q; rb = b; } }
  void mean;
  // a real constant tempo keeps one beat phase for the whole track: in every quarter, the comb at the global phase should capture
  // nearly as much onset energy as the best phase for that quarter alone (a chance peak or a drifting tempo does not)
  const p = (60 * envRate) / rb;
  const sumAt = (from: number, to: number, ph: number) => { let sum = 0, c = 0; for (let x = from + ph; x < to - 1; x += p) { sum += m3[Math.round(x)]; c++; } return c ? sum / c : 0; };
  let base = 0, bv = -1;
  for (let ph = 0; ph < p; ph += 0.25) { const v = sumAt(0, frames, ph); if (v > bv) { bv = v; base = ph; } }
  const qn = Math.floor(frames / 4);
  let minRatio = 1;
  for (let k = 0; k < 4; k++) {
    const from = k * qn, to = from + qn;
    // global phase seen from this quarter's start
    const gph = (((base - from) % p) + p) % p;
    let best = 0;
    for (let ph = 0; ph < p; ph += 0.5) { const v = sumAt(from, to, ph); if (v > best) best = v; }
    minRatio = Math.min(minRatio, best > 0 ? sumAt(from, to, gph) / best : 0);
  }
  const worst = 1 - minRatio;
  return { bpm: rb, ratio: topProm, phaseDrift: worst, phase: base / envRate };
}

// ---------- main analysis ----------

export function analyze(buf: AudioBuffer): Analysis {
  const mono = mixToMono(buf);
  const sr = buf.sampleRate;
  const duration = buf.duration;
  const bins = bandBins(mono, sr);

  // Onset envelope at 200 Hz: kick energy (<150 Hz) plus a little full-band energy for hats/snares.
  const alpha = 1 - Math.exp((-2 * Math.PI * 150) / sr);
  let y = 0;
  const hop = Math.floor(sr / 200);
  const frames = Math.floor(mono.length / hop);
  const envLow = new Float32Array(frames);
  const envAll = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let e = 0, ea = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) {
      y += alpha * (mono[i] - y);
      e += y * y;
      ea += mono[i] * mono[i];
    }
    envLow[f] = Math.sqrt(e / hop);
    envAll[f] = Math.sqrt(ea / hop);
  }
  const envRate = sr / hop;

  const oLow = new Float32Array(frames);
  const oAll = new Float32Array(frames);
  oLow[0] = envLow[0];
  oAll[0] = envAll[0];
  let maxLow = 1e-9, maxAll = 1e-9;
  for (let f = 1; f < frames; f++) {
    oLow[f] = Math.max(0, envLow[f] - envLow[f - 1]);
    oAll[f] = Math.max(0, envAll[f] - envAll[f - 1]);
  }
  for (let f = 0; f < frames; f++) {
    if (oLow[f] > maxLow) maxLow = oLow[f];
    if (oAll[f] > maxAll) maxAll = oAll[f];
  }
  const onset = new Float32Array(frames);
  let maxOnset = 1e-9;
  for (let f = 0; f < frames; f++) {
    onset[f] = oLow[f] / maxLow + 0.6 * (oAll[f] / maxAll);
    if (onset[f] > maxOnset) maxOnset = onset[f];
  }

  // 1) Tempo estimate: autocorrelation of the onset envelope over 70..180 BPM.
  const minLag = Math.floor((60 / 180) * envRate);
  const maxLag = Math.ceil((60 / 70) * envRate);
  const scores = new Float32Array(maxLag * 4 + 2);
  for (let lag = minLag; lag <= maxLag * 4 && lag < frames; lag++) {
    let s = 0;
    for (let i = lag; i < frames; i++) s += onset[i] * onset[i - lag];
    scores[lag] = s;
  }
  let bestLag = minLag, bestScore = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    // a true beat period is also supported at 2, 3 and 4 beats (patterns repeat per bar); a mild prior keeps us near 110 BPM
    const prior = Math.exp(-0.5 * (Math.log2(((60 * envRate) / lag) / 110) / 0.8) ** 2);
    const a1 = Math.max(scores[lag], 1e-9);
    const s = a1 * (1 + 0.35 * Math.min(1, scores[lag * 2] / a1) + 0.2 * Math.min(1, scores[lag * 4] / a1)) * prior;
    if (s > bestScore) { bestScore = s; bestLag = lag; }
  }
  let lagF = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const a = scores[bestLag - 1], b = scores[bestLag], c = scores[bestLag + 1];
    const d = a - 2 * b + c;
    if (d !== 0) lagF = bestLag + (0.5 * (a - c)) / d;
  }
  let bpm = (60 * envRate) / lagF;
  while (bpm < 80) bpm *= 2;
  while (bpm > 175) bpm /= 2;
  // A constant-tempo track shows one sharp peak in a fine whole-track comb scan; trust it over the autocorrelation when it is clear and steady.
  const cs = combScan(oLow, envRate);
  const combOk = !!cs && cs.ratio >= 1.2 && cs.phaseDrift < 0.17;
  if (combOk && Math.abs(cs!.bpm - bpm) > 0.8) bpm = cs!.bpm; // only when the autocorrelation clearly disagrees

  // 2) Phase: slide a comb of kicks over the first 30 s and keep the best offset (period fixed at the estimate).
  let p0 = (60 * envRate) / bpm; // frames per beat
  const comb = (start: number, per: number, limit: number) => {
    let s = 0, cnt = 0;
    for (let x = start; x < limit; x += per) {
      const f = Math.round(x);
      s += Math.max(onset[f - 1] ?? 0, onset[f], onset[f + 1] ?? 0);
      cnt++;
    }
    return cnt ? s / cnt : 0;
  };
  const phaseLimit = Math.min(frames - 2, Math.floor(30 * envRate));
  let phi = 0, bestComb = -1;
  for (let cand = 0; cand < p0; cand++) {
    const s = comb(cand, p0, phaseLimit);
    if (s > bestComb * 1.0001) { bestComb = s; phi = cand; }
  }
  const thresh = 0.2 * maxOnset;
  const snap = (expected: number, p: number, gainT: number, gainP: number): { t: number; p: number; rec: number } => {
    const w = 0.18 * p;
    let bestF = -1, bestV = -1;
    for (let f = Math.ceil(expected - w); f <= Math.floor(expected + w); f++) {
      if (f < 0 || f >= frames - 1) continue;
      const v = onset[f] * (1 - 0.5 * Math.abs(f - expected) / w);
      if (v > bestV) { bestV = v; bestF = f; }
    }
    if (bestF < 0 || onset[bestF] <= thresh) return { t: expected, p, rec: expected };
    const a = onset[bestF - 1] ?? 0, b = onset[bestF], c = onset[bestF + 1];
    const d = a - 2 * b + c;
    const sub = d !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d)) : 0;
    const err = bestF + sub - expected;
    return { t: expected + gainT * err, p: Math.max(p0 * 0.94, Math.min(p0 * 1.06, p + gainP * err)), rec: expected + 0.85 * err };
  };
  // 2b) Tempo refinement over the WHOLE track. The autocorrelation estimate is only good to ~0.2%, which drifts a grid by
  //     a beat over a few minutes. The starting phase may only move within +-15% of a beat, so the comb cannot hop onto
  //     off-beat hats or bass while it hunts for the best period.
  {
    const full = Math.min(frames - 2, Math.floor(600 * envRate));
    let bestS = -1, bestPer = p0, bestStart = phi;
    for (let r = -0.012; r <= 0.01201; r += 0.0002) {
      const per = p0 * (1 + r);
      for (let d = -Math.ceil(0.15 * p0); d <= Math.ceil(0.15 * p0); d++) {
        const st = phi + d;
        if (st < 0) continue;
        const s = comb(st, per, full);
        if (s > bestS * 1.0001) { bestS = s; bestPer = per; bestStart = st; }
      }
    }
    p0 = bestPer; phi = bestStart;
    bpm = (60 * envRate) / p0;
  }

  // 3) Beat tracking: a phase-locked loop that follows onsets, so the grid can follow tempo drift.
  //    It runs forward from the comb phase and backward to the start of the track.
  // (thresh and snap are defined above: weak onsets such as pads, off-beat bass and hats must not steer the loop; it coasts through them)
  const follow = (start: number, dir: 1 | -1): number[] => {
    const out: number[] = [];
    let t = start, p = p0;
    for (;;) {
      const expected = t + dir * p;
      // Allow the search window to hang off the start of the track so a hit right at 0:00 is still found
      // (p0 can be a few percent off on drifting tracks).
      if (expected < -0.25 * p || expected >= frames - 1) break;
      const r = snap(expected, p, 0.5, 0.12);
      t = r.t; p = r.p;
      out.push(r.rec);
    }
    return out;
  };
  const first = snap(phi, p0, 1, 0).rec; // land the starting beat exactly on its onset
  const tracked = [...follow(first, -1).reverse(), first, ...follow(first, 1)];
  const times = tracked.map((f) => f / envRate).filter((v) => v >= -0.02);

  // 4) Fixed or variable? Fit a straight line to the tracked beats. If they hug it, the track has a
  //    constant tempo and we use the (more precise) fitted grid. Otherwise keep the tracked beats.
  let beats: Float64Array;
  let mode: "fixed" | "variable" = "fixed";
  if (times.length >= 8) {
    // Robust straight-line fit: refit while ignoring beats more than 25 ms off the line, so a few loose beats (breakdowns, tracker slips) do not decide.
    const n = times.length;
    const fit = (use: boolean[]) => {
      let m = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (let i = 0; i < n; i++) if (use[i]) { m++; sx += i; sy += times[i]; sxx += i * i; sxy += i * times[i]; }
      const slope = (m * sxy - sx * sy) / (m * sxx - sx * sx);
      return { slope, icpt: (sy - slope * sx) / m };
    };
    let use = times.map(() => true);
    let { slope, icpt } = fit(use);
    for (let it = 0; it < 4; it++) {
      use = times.map((v, i) => Math.abs(v - (icpt + slope * i)) < 0.025);
      if (use.filter(Boolean).length < 8) break;
      ({ slope, icpt } = fit(use));
    }
    const inliers = use.filter(Boolean).length / n;
    // The tempo only counts as changing when a straight grid cannot follow the beats: fewer than 80% of them sit within 25 ms of the fitted line.
    let clearlyChanging = inliers < 0.8;
    if (combOk && (clearlyChanging || Math.abs(60 / slope - cs!.bpm) > 0.8)) {
      // the whole-track comb found one steady tempo: keep exactly that tempo and take the phase as the median offset of the tracked beats
      const s2 = 60 / cs!.bpm;
      const offs = times.map((v, i) => v - s2 * i).sort((x, y) => x - y);
      const i2 = offs[Math.floor(offs.length / 2)];
      slope = s2; icpt = i2; clearlyChanging = false;
    }
    if (!clearlyChanging) {
      // Like Serato's grid anchor: slide the whole fixed grid so its beats sit on the kick transients (low-band onsets).
      // Scan +-110 ms in 1 ms steps and keep the shift with the strongest summed onset under the beats.
      {
        const sc = (d: number) => {
          let tot = 0;
          const nb = Math.min(n, Math.floor((duration - icpt) / slope));
          for (let i = 0; i < nb; i++) {
            const f = (icpt + d + slope * i) * envRate;
            const f0 = Math.floor(f), fr = f - f0;
            if (f0 < 1 || f0 + 2 >= oLow.length) continue;
            // interpolated onset, widened by one frame either side so a 5 ms frame grid does not quantise the score
            tot += (1 - fr) * oLow[f0] + fr * oLow[f0 + 1] + 0.5 * (oLow[f0 - 1] + oLow[f0 + 2]) * 0.5;
          }
          return tot;
        };
        let bestD = 0, bestS = -1;
        for (let ms = -110; ms <= 110; ms++) {
          const v = sc(ms / 1000);
          if (v > bestS) { bestS = v; bestD = ms / 1000; }
        }
        icpt += bestD;
      }
      const count = Math.ceil((duration - icpt) / slope) + 1;
      beats = new Float64Array(Math.max(count, 2));
      for (let i = 0; i < beats.length; i++) beats[i] = icpt + slope * i;
    } else {
      mode = "variable";
      beats = Float64Array.from(times);
    }
  } else {
    const per = 60 / bpm;
    beats = new Float64Array(Math.max(2, Math.ceil(duration / per) + 1));
    for (let i = 0; i < beats.length; i++) beats[i] = phi / envRate + i * per;
  }

  const a: Analysis = {
    groove: { swing: 0.5, fourFloor: 0, offKick: 0, confidence: 0 },
    bpm, firstBeat: beats[0], beats, mode, barOffset: 0, duration, binRate: bins.binRate,
    peaks: bins.peaks, low: bins.low, mid: bins.mid, high: bins.high,
  };
  refresh(a);
  normalizeTempo(a);
  a.barOffset = detectDownbeat(a, oLow, oAll, envRate);
  a.groove = computeGroove(oLow, oAll, a.beats, envRate);
  return a;
}
