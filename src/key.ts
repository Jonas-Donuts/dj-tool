// Musical key detection: chroma (pitch-class energy) from the audio, matched against Krumhansl-Kessler key profiles.

export interface KeyInfo {
  pc: number; // tonic pitch class, 0 = C
  minor: boolean;
  confidence: number; // 0..1, how clearly the best key beats the runner-up
}

const NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

export const keyName = (k: { pc: number; minor: boolean }) => `${NAMES[((k.pc % 12) + 12) % 12]} ${k.minor ? "min" : "maj"}`;
export const camelot = (k: { pc: number; minor: boolean }) => {
  const pc = ((k.pc % 12) + 12) % 12;
  return `${k.minor ? CAMELOT_MINOR[pc] : CAMELOT_MAJOR[pc]}${k.minor ? "A" : "B"}`;
};
/** The key you hear after the pitch moves by `semitones` (tempo change with key lock off). */
export const transposeKey = (k: KeyInfo, semitones: number): KeyInfo => ({ ...k, pc: (((k.pc + semitones) % 12) + 12) % 12 });

export function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = i + k + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

function corr(a: number[], b: number[]) {
  const n = a.length;
  const ma = a.reduce((x, y) => x + y, 0) / n, mb = b.reduce((x, y) => x + y, 0) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
  return num / Math.sqrt(da * db || 1);
}

/** Detect the key from up to ~100 s of audio taken around the middle of the track. */
export function detectKey(buf: AudioBuffer): KeyInfo | null {
  const sr = buf.sampleRate;
  const factor = Math.max(1, Math.round(sr / 11025));
  const rate = sr / factor;
  const ch0 = buf.getChannelData(0);
  const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch0;
  const span = Math.min(buf.length, Math.floor(sr * 100));
  const start = Math.max(0, Math.floor((buf.length - span) / 2));
  const n = Math.floor(span / factor);
  if (n < 16384) return null;
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < factor; k++) s += ch0[start + i * factor + k] + ch1[start + i * factor + k];
    mono[i] = s / (2 * factor);
  }
  const N = 8192, hop = 4096;
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  // map FFT bin -> pitch class once
  const binPc = new Int16Array(N / 2).fill(-1);
  for (let b = 1; b < N / 2; b++) {
    const f = (b * rate) / N;
    if (f < 65 || f > 2000) continue;
    binPc[b] = ((Math.round(12 * Math.log2(f / 440)) + 9) % 12 + 12) % 12;
  }
  const chroma = new Array(12).fill(0);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let p = 0; p + N <= n; p += hop) {
    for (let i = 0; i < N; i++) { re[i] = mono[p + i] * win[i]; im[i] = 0; }
    fft(re, im);
    const frame = new Array(12).fill(0);
    for (let b = 1; b < N / 2; b++) {
      const pc = binPc[b];
      if (pc >= 0) frame[pc] += Math.sqrt(re[b] * re[b] + im[b] * im[b]);
    }
    const tot = frame.reduce((x, y) => x + y, 0) || 1;
    for (let i = 0; i < 12; i++) chroma[i] += frame[i] / tot; // each frame counts equally, loud sections don't dominate
  }
  let best = -2, second = -2, bestKey: KeyInfo | null = null;
  for (let pc = 0; pc < 12; pc++) {
    for (const minor of [false, true]) {
      const prof = (minor ? MINOR : MAJOR);
      const rotated = prof.map((_, i) => prof[(i - pc + 12) % 12]);
      const c = corr(chroma, rotated);
      if (c > best) { second = best; best = c; bestKey = { pc, minor, confidence: 0 }; }
      else if (c > second) second = c;
    }
  }
  if (!bestKey) return null;
  bestKey.confidence = Math.max(0, Math.min(1, (best - second) * 6));
  return bestKey;
}
