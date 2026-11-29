// Song structure: finds phrase-aligned sections (intro, verse, chorus, drop, breakdown, outro) from bar-level audio features.
// With a vocal stem the verse/chorus vs instrumental decision is reliable; without it, vocals are estimated from the mid band.

import type { Analysis } from "./analysis";
import { fft } from "./key";

export type SectionLabel = "intro" | "verse" | "chorus" | "drop" | "breakdown" | "outro";

export interface Section {
  label: SectionLabel;
  start: number; // seconds
  end: number;
  startBar: number;
  endBar: number; // exclusive
  /** 0..~1, loudness relative to the track's loud parts */
  energy: number;
  /** how much of the section is vocal: stems give 0..1 share, otherwise a relative guess */
  vocal: number;
  hasVocal: boolean;
}

export interface Structure {
  sections: Section[];
  /** Start time of each bar (bar 0 = first downbeat), with a final entry for the end of the last bar. */
  barTimes: number[];
  phraseBars: number;
  vocalSource: "stems" | "guess";
  /** Track-wide loudness 0..1 (for ordering a set from calm to intense). */
  energy: number;
  /** Per bar: is a voice singing/rapping (vocal stem when available, otherwise a mid-band guess). */
  vocalBars: boolean[];
  /** Per bar: absolute RMS of the full mix, to match loudness between tracks. */
  barLoud: number[];
  /** per-bar normalised energy / vocal share / novelty, kept so labels can be re-fitted (pasted headings) */
  bar?: { e: number[]; v: number[]; nov: number[] };
  /** labels were set by hand or from pasted headings */
  manual?: boolean;
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0;
};

function barRms(buf: AudioBuffer, t0: number, t1: number): number {
  const sr = buf.sampleRate;
  const i0 = Math.max(0, Math.floor(t0 * sr)), i1 = Math.min(buf.length, Math.floor(t1 * sr));
  if (i1 <= i0) return 0;
  const d = buf.getChannelData(0);
  const step = 4;
  let s = 0, n = 0;
  for (let i = i0; i < i1; i += step) { s += d[i] * d[i]; n++; }
  return Math.sqrt(s / Math.max(1, n));
}


/** Per-bar pitch-class profile (centred and unit length), from a few frames inside each bar. Used to tell which sections repeat. */
function barChroma(buf: AudioBuffer, barTimes: number[], n: number): Float32Array[] {
  const sr = buf.sampleRate;
  const factor = Math.max(1, Math.round(sr / 11025));
  const rate = sr / factor;
  const ch0 = buf.getChannelData(0), ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch0;
  const N = 4096;
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const binPc = new Int16Array(N / 2).fill(-1);
  for (let b = 1; b < N / 2; b++) {
    const f = (b * rate) / N;
    if (f < 80 || f > 2000) continue;
    binPc[b] = ((Math.round(12 * Math.log2(f / 440)) + 9) % 12 + 12) % 12;
  }
  const re = new Float64Array(N), im = new Float64Array(N);
  const out: Float32Array[] = [];
  for (let i = 0; i < n; i++) {
    const v = new Float32Array(12);
    for (const q of [0.2, 0.5, 0.8]) {
      const c = Math.floor((barTimes[i] + q * (barTimes[i + 1] - barTimes[i])) * sr) - (N / 2) * factor;
      if (c < 0 || c + N * factor > buf.length) continue;
      for (let k = 0; k < N; k++) { let sum = 0; for (let f = 0; f < factor; f++) sum += ch0[c + k * factor + f] + ch1[c + k * factor + f]; re[k] = (sum / (2 * factor)) * win[k]; im[k] = 0; }
      fft(re, im);
      const frame = new Float32Array(12);
      let tot = 0;
      for (let b = 1; b < N / 2; b++) { const pc = binPc[b]; if (pc >= 0) { const m = Math.sqrt(re[b] * re[b] + im[b] * im[b]); frame[pc] += m; tot += m; } }
      if (tot > 0) for (let k = 0; k < 12; k++) v[k] += frame[k] / tot;
    }
    out.push(v);
  }
  const mean = new Float32Array(12);
  for (const v of out) for (let k = 0; k < 12; k++) mean[k] += v[k] / n;
  for (const v of out) {
    let nn = 0;
    for (let k = 0; k < 12; k++) { v[k] -= mean[k]; nn += v[k] * v[k]; }
    nn = Math.sqrt(nn) || 1;
    for (let k = 0; k < 12; k++) v[k] /= nn;
  }
  return out;
}

/**
 * Verse vs chorus by repetition: sections that share the same harmony bar for bar are the same part. Among the repeating vocal
 * parts the loudest one is the chorus, the others are verses. A lone vocal section is a chorus only if it is as loud as the chorus.
 * Leaves the energy-based labels untouched when nothing repeats.
 */
function repetitionLabels(sections: Section[], chroma: Float32Array[]): boolean {
  const V = sections.map((s, i) => (s.hasVocal ? i : -1)).filter((i) => i >= 0);
  if (V.length < 3) return false;
  const sim = (a: Section, b: Section) => {
    const len = Math.min(a.endBar - a.startBar, b.endBar - b.startBar);
    let sum = 0;
    for (let t = 0; t < len; t++) { const x = chroma[a.startBar + t], y = chroma[b.startBar + t]; let d = 0; for (let k = 0; k < 12; k++) d += x[k] * y[k]; sum += d; }
    return sum / Math.max(1, len);
  };
  const parent = V.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < V.length; i++) for (let j = i + 1; j < V.length; j++) { const a = sections[V[i]], b = sections[V[j]]; if (sim(a, b) >= 0.4 && Math.abs(a.energy - b.energy) <= 0.22 * Math.max(a.energy, b.energy, 1e-6)) parent[find(j)] = find(i); }
  const groups = new Map<number, number[]>();
  V.forEach((si, i) => { const r = find(i); groups.set(r, [...(groups.get(r) ?? []), si]); });
  const repeated = [...groups.values()].filter((g) => g.length >= 2);
  if (!repeated.length || groups.size < 2) return false; // everything is one part (or nothing repeats): the energy-based labels are all we have
  const meanE = (g: number[]) => g.reduce((a, i) => a + sections[i].energy, 0) / g.length;
  repeated.sort((a, b) => meanE(b) - meanE(a) || b.length - a.length);
  const chorus = repeated[0];
  const cE = meanE(chorus);
  const isChorus = new Set(chorus);
  for (const si of V) {
    const inGroup = chorus.includes(si);
    if (inGroup) continue;
    const inRepeat = repeated.some((g) => g.includes(si));
    if (!inRepeat && sections[si].energy >= 0.92 * cE && sim(sections[si], sections[chorus[0]]) >= 0.2) isChorus.add(si);
  }
  for (const si of V) sections[si].label = isChorus.has(si) ? "chorus" : "verse";
  return true;
}

export function analyzeStructure(buf: AudioBuffer, a: Analysis, vocals: AudioBuffer | null): Structure | null {
  // bar start times from the beat grid
  const barStarts: number[] = [];
  const b = a.beats;
  const first = ((a.barOffset % 4) + 4) % 4;
  for (let k = first; k < b.length; k += 4) barStarts.push(b[k]);
  if (barStarts.length < 8) return null;
  const lastBeatT = b[b.length - 1];
  const barTimes = [...barStarts];
  barTimes.push(Math.min(buf.duration, Math.max(lastBeatT, barStarts[barStarts.length - 1] + (barStarts[barStarts.length - 1] - barStarts[barStarts.length - 2]))));
  const n = barStarts.length;

  // per-bar features
  const R = a.binRate;
  const energy: number[] = [], low: number[] = [], mid: number[] = [], high: number[] = [], vocal: number[] = [], barLoud: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = barTimes[i], t1 = barTimes[i + 1];
    const i0 = Math.max(0, Math.floor(t0 * R)), i1 = Math.min(a.peaks.length, Math.max(i0 + 1, Math.floor(t1 * R)));
    let e = 0, l = 0, m = 0, h = 0;
    for (let j = i0; j < i1; j++) { e += a.peaks[j]; l += a.low[j]; m += a.mid[j]; h += a.high[j]; }
    const c = Math.max(1, i1 - i0);
    energy.push(e / c); low.push(l / c); mid.push(m / c); high.push(h / c);
    barLoud.push(barRms(buf, t0, t1));
    if (vocals) {
      const full = barRms(buf, t0, t1);
      vocal.push(full > 1e-5 ? Math.min(1.5, barRms(vocals, t0, t1) / full) : 0);
    } else {
      vocal.push(m / c / (l / c + m / c + h / c + 1e-6)); // mid-heavy bars are more likely to carry a voice
    }
  }
  const eScale = Math.max(pct(energy, 0.9), 1e-6);
  const eN = energy.map((x) => x / eScale);
  const lN = low.map((x) => x / eScale), mN = mid.map((x) => x / eScale), hN = high.map((x) => x / eScale);
  const vN = vocals ? vocal : (() => { const lo = pct(vocal, 0.1), hi = Math.max(pct(vocal, 0.9), lo + 1e-6); return vocal.map((x) => Math.max(0, Math.min(1, (x - lo) / (hi - lo)))); })();

  // standardised feature vectors for novelty
  const dims = [eN, lN, mN, hN, vN];
  const norm = dims.map((d) => {
    const mean = d.reduce((x, y) => x + y, 0) / n;
    const sd = Math.sqrt(d.reduce((x, y) => x + (y - mean) ** 2, 0) / n) || 1;
    return d.map((x) => (x - mean) / sd);
  });
  const wts = [1.2, 1, 0.8, 0.6, vocals ? 2.2 : 0.8];
  const novelty = new Array(n + 1).fill(0);
  const W = 4;
  for (let i = 1; i < n; i++) {
    const w = Math.min(W, i, n - i);
    let dist = 0;
    for (let d = 0; d < norm.length; d++) {
      let a1 = 0, a2 = 0;
      for (let k = 1; k <= w; k++) { a1 += norm[d][i - k]; a2 += norm[d][i + k - 1]; }
      dist += wts[d] * ((a1 / w - a2 / w) ** 2);
    }
    novelty[i] = Math.sqrt(dist);
  }

  // phrase grid: 8 bars for normal-length tracks, 4 for short ones; pick the alignment where changes actually happen
  const P = n >= 48 ? 8 : 4;
  let bestO = 0, bestS = -1;
  for (let o = 0; o < P; o++) {
    let s = 0;
    for (let i = o; i < n; i += P) if (i > 0) s += novelty[i];
    if (s > bestS) { bestS = s; bestO = o; }
  }
  const cand: number[] = [];
  for (let i = bestO; i < n; i += P) if (i > 0 && i < n) cand.push(i);
  const nv = cand.map((i) => novelty[i]);
  const mean = nv.reduce((x, y) => x + y, 0) / Math.max(1, nv.length);
  const sd = Math.sqrt(nv.reduce((x, y) => x + (y - mean) ** 2, 0) / Math.max(1, nv.length));
  const thr = Math.max(0.9, 0.12 * Math.max(...nv, 0)); // changes below ~1 std of the track's own variation are noise
  void mean; void sd;
  let cuts = [0, ...cand.filter((i) => novelty[i] >= thr), n];
  // fold any boundary that would leave a section shorter than 4 bars into its neighbour
  for (let changed = true; changed;) {
    changed = false;
    for (let k = 1; k < cuts.length; k++) {
      if (cuts[k] - cuts[k - 1] < 4 && cuts.length > 2) {
        cuts.splice(k === cuts.length - 1 ? k - 1 : k, 1);
        changed = true;
        break;
      }
    }
  }

  // segment statistics
  const seg = cuts.slice(0, -1).map((s, k) => {
    const e = cuts[k + 1];
    const avg = (xs: number[]) => xs.slice(s, e).reduce((x, y) => x + y, 0) / (e - s);
    return { s, e, energy: avg(eN), vocal: avg(vN), low: avg(lN) };
  });
  const maxV = Math.max(...seg.map((x) => x.vocal), 0);
  const vThr = vocals ? Math.max(0.08, 0.45 * maxV) : Math.max(0.5, pct(seg.map((x) => x.vocal), 0.55));
  const hasV = (x: { vocal: number }) => (vocals ? maxV > 0.08 && x.vocal >= vThr : x.vocal >= vThr);
  const eSorted = seg.map((x) => x.energy);
  const eMed = pct(eSorted, 0.5);
  const eMax = Math.max(...eSorted);
  const vSegs = seg.filter(hasV);
  const maxLow = Math.max(...seg.map((x) => x.low), 1e-6);
  const vMedE = vSegs.length ? pct(vSegs.map((x) => x.energy), 0.5) : 0;

  const sections: Section[] = seg.map((x, k) => {
    const v = hasV(x);
    const high = x.energy >= Math.max(0.6, eMed * 0.98);
    const punchy = x.low >= 0.8 * maxLow || x.energy >= 0.7 * eMax; // drums + bass present
    let label: SectionLabel;
    const isFirst = k === 0, isLast = k === seg.length - 1;
    if (v) {
      const chorus = vSegs.length >= 2 ? x.energy >= vMedE && x.energy >= eMed * 0.95 : high;
      label = chorus ? "chorus" : "verse";
    } else if (isFirst && x.energy <= eMed * 1.05) label = "intro";
    else if (isLast && x.energy < eMax * 0.95) label = "outro";
    else if (k <= 1 && !seg.slice(0, k).some((y) => hasV(y)) && x.energy < eMed) label = "intro";
    else label = punchy ? "drop" : "breakdown";
    return { label, start: barTimes[x.s], end: barTimes[Math.min(x.e, n)], startBar: x.s, endBar: x.e, energy: x.energy, vocal: x.vocal, hasVocal: v };
  });
  try { repetitionLabels(sections, barChroma(buf, barTimes, n)); } catch { /* keep the energy-based labels */ }
  // a final low-energy, vocal-free stretch is an outro even if the energy test above passed it as a breakdown/drop
  const lastS = sections[sections.length - 1];
  if (lastS && !lastS.hasVocal && lastS.label !== "outro" && lastS.energy < eMed) lastS.label = "outro";

  // per-bar voice flags (finer than sections, so a hand-off can happen on the exact bar a vocal ends)
  const vTop = pct(vN, 0.95);
  const rawV = vN.map((x) => (vocals ? vTop > 0.08 && x >= Math.max(0.08, 0.35 * vTop) : x >= 0.65));
  // close one-bar gaps and drop one-bar blips so the flags follow phrases, not single notes
  const vocalBars = rawV.map((v, i) => {
    const prev = rawV[i - 1] ?? false, next = rawV[i + 1] ?? false;
    if (!v && prev && next) return true;
    if (v && !prev && !next) return false;
    return v;
  });
  return { sections, barTimes, phraseBars: P, vocalSource: vocals ? "stems" : "guess", energy: Math.min(1, pct(energy, 0.7) / Math.max(1e-6, 0.5)), vocalBars, barLoud, bar: { e: eN, v: vN, nov: novelty } };
}

export function sectionAt(st: Structure, t: number): Section | null {
  return st.sections.find((s) => t >= s.start && t < s.end) ?? null;
}

export const SECTION_LABELS: SectionLabel[] = ["intro", "verse", "chorus", "drop", "breakdown", "outro"];

/** Set one section's label by hand. */
export function relabelSection(st: Structure, index: number, label: SectionLabel) {
  const s = st.sections[index];
  if (!s) return;
  s.label = label;
  s.hasVocal = label === "verse" || label === "chorus";
  st.manual = true;
}

/** Map a pasted heading ("[Pre-Chorus]", "Verse 2: Artist", "Bridge") to our labels; null = not a section heading. */
export function headingLabel(line: string): SectionLabel | null {
  const t = line.trim().replace(/^[\[({\-–—#*\s]+/, "").toLowerCase();
  if (!t) return null;
  const w = t.match(/^[a-z][a-z\- ]*/)?.[0].trim() ?? "";
  if (/^(intro|introduction|opening)\b/.test(w)) return "intro";
  if (/^(outro|ending|end|coda)\b/.test(w)) return "outro";
  if (/^(pre[- ]?chorus|post[- ]?chorus|verse|rap|refrain verse)\b/.test(w)) return "verse";
  if (/^(chorus|hook|refrain|final chorus|last chorus)\b/.test(w)) return "chorus";
  if (/^(drop|build[- ]?up|buildup)\b/.test(w)) return "drop";
  if (/^(bridge|breakdown|interlude|instrumental|solo|break|middle 8)\b/.test(w)) return "breakdown";
  return null;
}

/** Typical length in bars per heading type, used as a soft prior when fitting headings to the audio. */
const TYPICAL: Record<SectionLabel, number> = { intro: 8, verse: 16, chorus: 8, drop: 16, breakdown: 8, outro: 8 };

/**
 * Fit a pasted list of section headings (only the tags, e.g. [Intro] [Verse 1] [Chorus] ...) to the song. A DP picks the bar positions
 * of the boundaries so that they sit on strong changes in the audio, segments are at least 4 bars, lengths are plausible for their type,
 * and choruses are the louder, vocal parts while intros/outros are quiet and vocal-free.
 */
export function applyHeadings(st: Structure, text: string): { ok: boolean; message: string } {
  const labels = text.split(/\r?\n|(?=\[)/).map(headingLabel).filter((x): x is SectionLabel => x !== null);
  if (!labels.length) return { ok: false, message: "No section headings found. Paste lines like [Intro], [Verse 1], [Chorus]." };
  const bar = st.bar;
  const n = st.barTimes.length - 1;
  if (!bar) return { ok: false, message: "This track has no bar analysis yet." };
  const K = labels.length;
  if (K * 4 > n) return { ok: false, message: `${K} headings do not fit in ${n} bars (4 bars minimum each). Paste fewer headings or drop repeats.` };
  const mean = (xs: number[], a: number, b: number) => { let s = 0; for (let i = a; i < b; i++) s += xs[i]; return s / Math.max(1, b - a); };
  const gE = mean(bar.e, 0, n);
  const nvMax = Math.max(...bar.nov, 1e-6);
  const segScore = (lab: SectionLabel, a: number, b: number): number => {
    const len = b - a, e = mean(bar.e, a, b) - gE, v = mean(bar.v, a, b);
    let s = -0.5 * Math.abs(Math.log(len / TYPICAL[lab]));
    if (lab === "chorus") s += 1.4 * e + 0.8 * v;
    else if (lab === "verse") s += -0.4 * e + 0.8 * v;
    else if (lab === "intro" || lab === "outro") s += -1.2 * e - 1.2 * v;
    else if (lab === "breakdown") s += -1.0 * e - 0.8 * v;
    else if (lab === "drop") s += 1.0 * e - 0.8 * v;
    return s;
  };
  const NEG = -1e9;
  const best: number[][] = Array.from({ length: K + 1 }, () => new Array(n + 1).fill(NEG));
  const from: number[][] = Array.from({ length: K + 1 }, () => new Array(n + 1).fill(-1));
  best[0][0] = 0;
  for (let k = 1; k <= K; k++) {
    for (let i = 4 * k; i <= n; i++) {
      for (let j = 4 * (k - 1); j <= i - 4; j++) {
        if (best[k - 1][j] <= NEG) continue;
        const cutBonus = j > 0 ? 4 * (bar.nov[j] / nvMax) + (j % 4 === 0 ? 0.5 : 0) + (j % 8 === 0 ? 0.3 : 0) : 0;
        const val = best[k - 1][j] + cutBonus + segScore(labels[k - 1], j, i);
        if (val > best[k][i]) { best[k][i] = val; from[k][i] = j; }
      }
    }
  }
  if (best[K][n] <= NEG) return { ok: false, message: "Could not fit the headings to this track." };
  const cuts = new Array(K + 1).fill(0);
  cuts[K] = n;
  for (let k = K, i = n; k > 0; k--) { const j = from[k][i]; cuts[k - 1] = j; i = j; }
  st.sections = labels.map((label, k) => {
    const a = cuts[k], b = cuts[k + 1];
    const v = mean(bar.v, a, b);
    return { label, start: st.barTimes[a], end: st.barTimes[b], startBar: a, endBar: b, energy: mean(bar.e, a, b), vocal: v, hasVocal: label === "verse" || label === "chorus" };
  });
  st.manual = true;
  return { ok: true, message: `Applied ${K} sections: ${labels.map((l, k) => `${l} ${cuts[k] + 1}–${cuts[k + 1]}`).join(", ")}` };
}
