import { Deck } from "./engine";
import { Analysis } from "./analysis";

export interface Mark { t: number; label: string; color: string }

export const SECTION_COLORS: Record<string, string> = { intro: "#6b7390", verse: "#5a86c9", chorus: "#d9a441", drop: "#d9565c", breakdown: "#9b7bd6", outro: "#6b7390" };

export const HOT_COLORS = ["#e5645f", "#e8a24a", "#e3cf5c", "#5cc98a", "#4fb6d6", "#7088e6", "#a98be0", "#e07fb8"];

/** Visible time span of the scrolling waveform, close-up to far away (seconds). */
export const ZOOM_STEPS = [2, 4, 8, 16, 32, 64, 128, 256];
export const DEFAULT_ZOOM = 2;

// Soft, low-glare palette. Layers use normal blending (not additive), so nothing washes out to white.
const C_LOW = "rgba(214,86,98,0.95)";
const C_MID = "rgba(96,186,138,0.90)";
const C_HIGH = "rgba(112,168,236,0.90)";
const BG = "#0d1016";

const normCache = new WeakMap<Analysis, number>();

/** One shared loudness reference (98th percentile of the overall peaks), so bands keep their true balance. */
function norm(a: Analysis): number {
  let n = normCache.get(a);
  if (n !== undefined) return n;
  const step = Math.max(1, Math.floor(a.peaks.length / 4000));
  const s: number[] = [];
  for (let i = 0; i < a.peaks.length; i += step) s.push(a.peaks[i]);
  s.sort((x, y) => x - y);
  n = Math.max(s[Math.floor(s.length * 0.98)] ?? 0, 1e-4);
  normCache.set(a, n);
  return n;
}

const GAIN_L = 0.95, GAIN_M = 1.5, GAIN_H = 2.2;
const shape = (v: number) => Math.min(1, Math.pow(Math.max(0, v), 0.72));

interface Pts { xs: Float32Array; l: Float32Array; m: Float32Array; h: Float32Array; n: number }

/**
 * Sample the analysis into groups of `g` bins aligned to absolute bin indices. Because the groups never move
 * relative to the music, the shape does not shimmer while scrolling: it only translates, by fractions of a pixel.
 */
function sample(a: Analysis, t0: number, t1: number, g: number, scratch: Pts | null): Pts {
  const R = a.binRate;
  const total = a.peaks.length;
  const first = Math.max(0, Math.floor((t0 * R) / g) - 1) * g;
  const last = Math.min(total - 1, Math.ceil((t1 * R) / g) + 1) * g;
  const count = Math.max(0, Math.floor((last - first) / g) + 1);
  const p = scratch && scratch.xs.length >= count ? scratch : {
    xs: new Float32Array(count + 16), l: new Float32Array(count + 16), m: new Float32Array(count + 16), h: new Float32Array(count + 16), n: 0,
  };
  const nrm = norm(a);
  let n = 0;
  for (let b = first; b <= last && b < total; b += g) {
    let l = 0, m = 0, h = 0;
    const end = Math.min(total, b + g);
    for (let i = b; i < end; i++) {
      if (a.low[i] > l) l = a.low[i];
      if (a.mid[i] > m) m = a.mid[i];
      if (a.high[i] > h) h = a.high[i];
    }
    p.xs[n] = (b + g / 2) / R; // centre time of the group
    p.l[n] = shape((l / nrm) * GAIN_L);
    p.m[n] = shape((m / nrm) * GAIN_M);
    p.h[n] = shape((h / nrm) * GAIN_H);
    n++;
  }
  p.n = n;
  return p;
}

function band(g: CanvasRenderingContext2D, p: Pts, key: "l" | "m" | "h", t0: number, pps: number, mid: number, amp: number, color: string) {
  if (p.n < 2) return;
  const v = p[key];
  g.beginPath();
  g.moveTo((p.xs[0] - t0) * pps, mid - v[0] * amp);
  for (let i = 1; i < p.n; i++) g.lineTo((p.xs[i] - t0) * pps, mid - v[i] * amp);
  for (let i = p.n - 1; i >= 0; i--) g.lineTo((p.xs[i] - t0) * pps, mid + v[i] * amp);
  g.closePath();
  g.fillStyle = color;
  g.fill();
}

let scratchZoom: Pts | null = null;

function setup(canvas: HTMLCanvasElement): { g: CanvasRenderingContext2D; w: number; h: number } {
  const g = canvas.getContext("2d")!;
  const dpr = canvas.clientWidth ? canvas.width / canvas.clientWidth : 1;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { g, w: canvas.width / dpr, h: canvas.height / dpr };
}

/** Scrolling RGB waveform with beat grid, cues and loop. The playhead sits at the centre. */
export function drawZoom(canvas: HTMLCanvasElement, deck: Deck, windowSec: number, marks: Mark[] = []) {
  const { g, w, h } = setup(canvas);
  g.fillStyle = BG;
  g.fillRect(0, 0, w, h);
  const a = deck.analysis;
  if (!a) return;

  const pps = w / windowSec;
  const pos = deck.position;
  const t0 = pos - windowSec / 2;
  const t1 = pos + windowSec / 2;
  const mid = h / 2;

  if (deck.loop) {
    const x1 = (deck.loop.start - t0) * pps, x2 = (deck.loop.end - t0) * pps;
    g.fillStyle = "rgba(92,201,138,0.16)";
    g.fillRect(x1, 0, x2 - x1, h);
  }

  // Keep roughly one drawn point per pixel; fewer when zoomed far out.
  const binsPerPx = a.binRate / pps;
  const grp = Math.max(1, Math.floor(binsPerPx));
  scratchZoom = sample(a, t0, t1, grp, scratchZoom);
  const amp = mid - 3;
  band(g, scratchZoom, "l", t0, pps, mid, amp, C_LOW);
  band(g, scratchZoom, "m", t0, pps, mid, amp * 0.82, C_MID);
  band(g, scratchZoom, "h", t0, pps, mid, amp * 0.6, C_HIGH);

  // Beat grid: thins out as you zoom away so it never turns into a wall of lines.
  const b = a.beats;
  const beatPx = b.length > 1 ? ((b[b.length - 1] - b[0]) / (b.length - 1)) * pps : 0;
  if (beatPx > 3) {
    let lo = 0, hi = b.length - 1;
    while (hi - lo > 1) { const m2 = (lo + hi) >> 1; if (b[m2] < t0) lo = m2; else hi = m2; }
    const barsOnly = beatPx < 9;
    for (let k = Math.max(0, lo - 1); k < b.length && b[k] <= t1; k++) {
      const down = (((k - a.barOffset) % 4) + 4) % 4 === 0;
      if (barsOnly && !down) continue;
      const x = (b[k] - t0) * pps;
      g.fillStyle = down ? "rgba(235,240,250,0.65)" : "rgba(235,240,250,0.22)";
      g.fillRect(x - (down ? 1 : 0.5), 0, down ? 2 : 1, h);
    }
  }

  deck.hotCues.forEach((c, i) => {
    if (c === null) return;
    const x = (c - t0) * pps;
    if (x < -20 || x > w + 20) return;
    g.fillStyle = HOT_COLORS[i];
    g.fillRect(x - 1, 0, 3, h);
    g.fillRect(x - 1, 0, 18, 18);
    g.fillStyle = "#10131a";
    g.font = "bold 12px system-ui";
    g.fillText(String(i + 1), x + 5, 13);
  });

  // suggested mix points
  for (const m of marks) {
    const x = (m.t - t0) * pps;
    if (x < -2 || x > w + 2) continue;
    g.fillStyle = m.color;
    g.fillRect(x - 1.5, 0, 3, h);
    g.font = "bold 12px system-ui";
    const tw = g.measureText(m.label).width + 12;
    const lx = Math.min(x + 3, w - tw - 2);
    g.fillRect(lx, h - 20, tw, 18);
    g.fillStyle = "#10131a";
    g.fillText(m.label, lx + 6, h - 7);
  }

  // playhead
  g.fillStyle = "rgba(255,255,255,0.92)";
  g.fillRect(w / 2 - 1, 0, 2, h);
  g.fillStyle = "rgba(255,255,255,0.92)";
  g.beginPath(); g.moveTo(w / 2 - 6, 0); g.lineTo(w / 2 + 6, 0); g.lineTo(w / 2, 8); g.closePath(); g.fill();
}

interface OverCache { a: Analysis; w: number; h: number; img: HTMLCanvasElement }
const overCache = new WeakMap<Deck, OverCache>();

function buildOverview(a: Analysis, w: number, h: number): HTMLCanvasElement {
  const img = document.createElement("canvas");
  img.width = Math.max(1, Math.round(w));
  img.height = Math.max(1, Math.round(h));
  const g = img.getContext("2d")!;
  g.fillStyle = BG;
  g.fillRect(0, 0, img.width, img.height);
  const dur = a.peaks.length / a.binRate;
  const grp = Math.max(1, Math.floor(a.peaks.length / img.width));
  const p = sample(a, 0, dur, grp, null);
  const sx = img.width / dur;
  const mid = img.height / 2;
  const amp = mid - 1;
  band(g, p, "l", 0, sx, mid, amp, C_LOW);
  band(g, p, "m", 0, sx, mid, amp * 0.82, C_MID);
  band(g, p, "h", 0, sx, mid, amp * 0.6, C_HIGH);
  return img;
}

/** Whole-track overview. The picture is cached; only playhead, loop and cues are redrawn each frame. */
export function drawOverview(canvas: HTMLCanvasElement, deck: Deck, windowSec: number, marks: Mark[] = []) {
  const { g, w, h } = setup(canvas);
  g.fillStyle = BG;
  g.fillRect(0, 0, w, h);
  const a = deck.analysis;
  if (!a || !deck.buffer) return;
  const dpr = canvas.width / w;
  let c = overCache.get(deck);
  if (!c || c.a !== a || c.w !== canvas.width || c.h !== canvas.height) {
    c = { a, w: canvas.width, h: canvas.height, img: buildOverview(a, canvas.width, canvas.height) };
    overCache.set(deck, c);
  }
  g.drawImage(c.img, 0, 0, w, h);
  const dur = deck.buffer.duration;
  const pos = deck.position;
  // the part of the track currently shown in the big waveform
  const v0 = Math.max(0, pos - windowSec / 2), v1 = Math.min(dur, pos + windowSec / 2);
  g.fillStyle = "rgba(255,255,255,0.10)";
  g.fillRect((v0 / dur) * w, 0, Math.max(2, ((v1 - v0) / dur) * w), h);
  if (deck.loop) {
    g.fillStyle = "rgba(92,201,138,0.40)";
    g.fillRect((deck.loop.start / dur) * w, 0, Math.max(2, ((deck.loop.end - deck.loop.start) / dur) * w), h);
  }
  deck.hotCues.forEach((cue, i) => {
    if (cue === null) return;
    g.fillStyle = HOT_COLORS[i];
    g.fillRect((cue / dur) * w - 1, 0, 3, h);
  });
  // song structure strip along the bottom
  const st = deck.structure;
  if (st) {
    const sh = Math.min(10, h * 0.28);
    g.font = "bold 9px system-ui";
    for (const s of st.sections) {
      const x0 = (s.start / dur) * w, x1 = (s.end / dur) * w;
      g.fillStyle = SECTION_COLORS[s.label];
      g.fillRect(x0 + 0.5, h - sh, Math.max(1, x1 - x0 - 1), sh);
      if (x1 - x0 > 46) { g.fillStyle = "#10131a"; g.fillText(s.label.toUpperCase(), x0 + 4, h - 2); }
    }
  }
  for (const m of marks) {
    const x = (m.t / dur) * w;
    g.fillStyle = m.color;
    g.fillRect(x - 1, 0, 3, h);
    g.font = "bold 10px system-ui";
    const tw = g.measureText(m.label).width + 8, lx = Math.min(x + 3, w - tw);
    g.fillRect(lx, 0, tw, 13);
    g.fillStyle = "#10131a";
    g.fillText(m.label, lx + 4, 10);
  }
  g.fillStyle = "#fff";
  g.fillRect((pos / dur) * w - 1 / dpr, 0, 2, h);
}
