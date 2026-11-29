// Development fallback: an instant, low-quality "stem" split using frequency bands and stereo position.
// It is NOT machine learning and sounds far worse than the real model. It exists so the stem controls
// and playback engine can be exercised without downloading the model (add ?stems=rough to the URL).
// The four parts always add back up to the original signal exactly.

import type { StemSet } from "./client";
import type { StemName } from "./protocol";

export function roughSplit(buf: AudioBuffer): StemSet {
  const n = buf.length, sr = buf.sampleRate;
  const L = buf.getChannelData(0);
  const R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  const a1 = 1 - Math.exp((-2 * Math.PI * 200) / sr);  // bass below 200 Hz
  const a2 = 1 - Math.exp((-2 * Math.PI * 5000) / sr); // treble (hats, cymbals) above 5 kHz

  const out: Record<StemName, [Float32Array, Float32Array]> = {
    bass: [new Float32Array(n), new Float32Array(n)],
    drums: [new Float32Array(n), new Float32Array(n)],
    vocals: [new Float32Array(n), new Float32Array(n)],
    other: [new Float32Array(n), new Float32Array(n)],
  };
  const lp1 = [0, 0], lp2 = [0, 0];
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 2; c++) {
      const x = c === 0 ? L[i] : R[i];
      lp1[c] += a1 * (x - lp1[c]);
      lp2[c] += a2 * (x - lp2[c]);
      out.bass[c][i] = lp1[c];
      out.drums[c][i] = x - lp2[c];
      out.other[c][i] = lp2[c] - lp1[c]; // mids for now; split by stereo position below
    }
    // mids: centre-panned content ~ vocals, the rest (sides) ~ melody
    const mid = (out.other[0][i] + out.other[1][i]) / 2;
    out.vocals[0][i] = mid;
    out.vocals[1][i] = mid;
    out.other[0][i] -= mid;
    out.other[1][i] -= mid;
  }
  const set = {} as StemSet;
  (Object.keys(out) as StemName[]).forEach((name) => {
    const b = new AudioBuffer({ numberOfChannels: 2, length: n, sampleRate: sr });
    b.copyToChannel(out[name][0] as Float32Array<ArrayBuffer>, 0);
    b.copyToChannel(out[name][1] as Float32Array<ArrayBuffer>, 1);
    set[name] = b;
  });
  return set;
}
