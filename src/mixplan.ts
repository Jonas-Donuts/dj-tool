// Transition planner: given the playing track and the next track, finds where to leave one and enter the other,
// scores the options (section fit, key, tempo, energy) and explains each choice.

import { localBpm, type Analysis, type Groove } from "./analysis";
import { camelot, transposeKey, type KeyInfo } from "./key";
import type { Section, SectionLabel, Structure } from "./sections";

export type Style = "bass-swap" | "instrumental-layer" | "filter-echo" | "quick-cut" | "tempo-bridge";
export type Genre = "club" | "pop" | "open";
export type GenreChoice = Genre | "auto";
export type TempoMode = "match" | "reset" | "ramp";

export const STYLE_INFO: Record<Style, { label: string; blurb: string }> = {
  "bass-swap": { label: "Bass swap", blurb: "Blend over 16-32 beats; the bass hands over on one downbeat while mids and highs fade across." },
  "instrumental-layer": { label: "Instrumental layer", blurb: "Bring the next song's instrumental in under the current chorus (its vocal held back), then release it when the chorus ends." },
  "filter-echo": { label: "Filter + echo out", blurb: "Sweep a high-pass filter and echo tail over the outgoing track while the new one fades in. Forgiving when keys clash." },
  "quick-cut": { label: "Quick cut", blurb: "Hard swap on a phrase boundary with a short echo tail. For jumping into a drop or chorus." },
  "tempo-bridge": { label: "Tempo bridge", blurb: "For tracks at different tempos: inside a drum-free breakdown the old track's tempo glides to the new one's, then the new track enters on beat 1." },
};

export const GENRE_INFO: Record<GenreChoice, { label: string; blurb: string }> = {
  auto: { label: "Auto genre", blurb: "Guess the feel from tempo, kick pattern and vocal share of the two tracks." },
  club: { label: "House / techno (long blends)", blurb: "Four-on-the-floor dance music: long 8-16 bar blends, bass swaps, little cutting." },
  pop: { label: "Pop / hip-hop (short)", blurb: "Vocal-led or syncopated music: short 2-4 bar transitions, quick cuts and echo outs on a phrase boundary." },
  open: { label: "Open format (mixed)", blurb: "Medium blends; works for sets that hop between styles." },
};

export interface TrackProfile {
  name: string;
  analysis: Analysis;
  structure: Structure | null;
  key: KeyInfo | null;
  duration: number;
  /** stems available (so the vocal can be held back on this track) */
  hasStems: boolean;
}

export interface Plan {
  style: Style;
  label: string;
  /** out-track time where the blend starts / ends (seconds), both on a bar line */
  outStart: number;
  outEnd: number;
  /** incoming intro is shorter than the blend: loop its last `bars` bars (stems preferred) until `releaseBar`, then play on from `resumeAt` (verse start) */
  introLoop?: { bars: number; releaseBar: number; resumeAt: number; loopStart: number } | null;
  /** semitone shift applied to the incoming deck (key lock stays on) */
  keyShift?: number;
  /** in-track time that plays at outStart + inDelay */
  inStart: number;
  /** seconds after outStart when the incoming track starts (0 for most styles) */
  inDelay: number;
  /** same moment as a fraction (0..1) of the blend */
  span01: number;
  beats: number;
  outLabel: SectionLabel | "?";
  inLabel: SectionLabel | "?";
  /** incoming playback rate (relative to its own tempo) that matches the outgoing track */
  rate: number;
  tempoDiffPct: number;
  /** vocal stem of the incoming track is muted until `handoffBar` */
  mutesIncomingVocal: boolean;
  /** blend-relative bar (0..bars) where the incoming vocal is released and the outgoing voice must be done; null = no hand-off needed */
  handoffBar: number | null;
  /** blend-relative bar from which the OUTGOING vocal stem is muted (used when only the playing track has stems); null = never */
  outVocalMuteBar: number | null;
  /** keys clash and stems exist: the incoming track enters as drums only, melody and vocal join once the old track is nearly gone */
  keyBridge: boolean;
  /** incoming level relative to the outgoing one, to keep perceived loudness steady (dB) */
  trimDb: number;
  /** vocal bars of both tracks that would sound together and cannot be muted */
  vocalClashBars: number;
  /** 0..1 how well the two drum grooves (swing, kick pattern) fit */
  grooveScore: number;
  /** drums of the new track are held back (and the old drums dropped) at the swap point, so two different grooves never run together */
  drumHandoff: boolean;
  /** match: new track follows the old tempo; reset: new track enters at its own tempo after a clean break; ramp: old track's tempo glides to the new one inside a breakdown */
  tempoMode: TempoMode;
  /** absolute playback rate the OUTGOING deck glides to (tempoMode "ramp") */
  outRateTarget: number | null;
  /** blend-relative bar where the outgoing tempo glide is finished */
  rampEndBar: number | null;
  /** tempos meet in the middle: the playing deck glides to `outRate` over the `preBeats` beats before the blend, so each song is stretched only about half the gap */
  meet?: { outRate: number; preBeats: number; bpm: number } | null;
  genre: Genre;
  score: number;
  parts: { section: number; key: number; tempo: number; energy: number };
  reasons: string[];
  warnings: string[];
}

export interface PlanOptions {
  /** current position in the outgoing track */
  now: number;
  /** earliest blend start, seconds after `now` */
  minLead?: number;
  /** playback rate of the outgoing deck (tempo slider) */
  outRate?: number;
  /** force an overlap length in beats */
  beats?: 16 | 32;
  styles?: Style[];
  /** feel of the music, decides blend length and favoured styles; auto = guess from the two tracks */
  genre?: GenreChoice;
}

// ---------- scoring helpers ----------

function camelotParts(k: KeyInfo): { n: number; minor: boolean } {
  const c = camelot(k);
  return { n: parseInt(c, 10), minor: c.endsWith("A") };
}

export function keyCompat(a: KeyInfo | null, b: KeyInfo | null): { score: number; text: string } {
  if (!a || !b) return { score: 0.6, text: "Key unknown" };
  const x = camelotParts(a), y = camelotParts(b);
  const d = Math.min((x.n - y.n + 12) % 12, (y.n - x.n + 12) % 12);
  const same = x.minor === y.minor;
  const names = `${camelot(a)} → ${camelot(b)}`;
  if (d === 0 && same) return { score: 1, text: `${names}: same key` };
  if (d === 0) return { score: 0.95, text: `${names}: relative major/minor, blends cleanly` };
  if (d === 1 && same) return { score: 0.9, text: `${names}: neighbouring keys, blends cleanly` };
  if (d === 1) return { score: 0.55, text: `${names}: workable` };
  if (d === 2 && same) return { score: 0.6, text: `${names}: two steps apart, keep the overlap short` };
  return { score: 0.15, text: `${names}: keys clash` };
}

function tempoScore(rate: number): number {
  const d = Math.abs(rate - 1);
  if (d <= 0.02) return 1;
  if (d <= 0.06) return 1 - ((d - 0.02) / 0.04) * 0.4;
  if (d <= 0.1) return 0.6 - ((d - 0.06) / 0.04) * 0.5;
  return 0;
}

const OUT_FIT: Record<Style, Partial<Record<SectionLabel, number>>> = {
  "bass-swap": { outro: 1, breakdown: 0.8, drop: 0.6, chorus: 0.5, verse: 0.2, intro: 0.1 },
  "instrumental-layer": { chorus: 1, drop: 0.5, verse: 0.15 },
  "filter-echo": { outro: 0.9, breakdown: 0.8, verse: 0.6, chorus: 0.7, drop: 0.7, intro: 0.3 },
  "quick-cut": { chorus: 0.9, drop: 0.9, verse: 0.7, breakdown: 0.5, outro: 0.6, intro: 0.2 },
  "tempo-bridge": { breakdown: 1 },
};
const IN_FIT: Record<Style, Partial<Record<SectionLabel, number>>> = {
  "bass-swap": { intro: 1, drop: 0.55, breakdown: 0.55, verse: 0.35, chorus: 0.3, outro: 0.05 },
  "instrumental-layer": { intro: 0.85, drop: 1, breakdown: 0.7, verse: 0.5, chorus: 0.4, outro: 0.05 },
  "filter-echo": { intro: 1, drop: 0.5, breakdown: 0.5, verse: 0.4, chorus: 0.3, outro: 0.05 },
  "quick-cut": { drop: 1, chorus: 0.9, verse: 0.4, intro: 0.3, breakdown: 0.2, outro: 0 },
  "tempo-bridge": { intro: 1, drop: 0.8, verse: 0.4, breakdown: 0.4 },
};

const bps = (a: Analysis, t: number) => localBpm(a, t) / 60;

function endOfBars(st: Structure, bar: number, bars: number): number | null {
  const i = bar + bars;
  return i < st.barTimes.length ? st.barTimes[i] : null;
}

/** Sections the incoming track plays through between inStart and inEnd. */
function overlapped(st: Structure, t0: number, t1: number): Section[] {
  return st.sections.filter((s) => s.end > t0 + 0.01 && s.start < t1 - 0.01);
}


// ---------- groove and genre ----------

export function grooveCompat(a: Groove | undefined, b: Groove | undefined): { score: number; text: string } {
  if (!a || !b) return { score: 0.7, text: "Groove unknown" };
  const ds = a.confidence > 0.3 && b.confidence > 0.3 ? Math.abs(a.swing - b.swing) : 0;
  const sw = 1 - Math.max(0, Math.min(1, (ds - 0.03) / 0.1));
  const dp = Math.abs(a.fourFloor - b.fourFloor) * 0.7 + Math.abs(a.offKick - b.offKick) * 0.6;
  const pat = 1 - Math.max(0, Math.min(1, (dp - 0.15) / 0.5));
  const score = 0.5 * sw + 0.5 * pat;
  const feel = (g: Groove) => (g.fourFloor > 0.7 ? "four-on-the-floor" : g.offKick > 0.25 || g.fourFloor < 0.35 ? "syncopated" : "backbeat") + (g.confidence > 0.3 && g.swing > 0.56 ? ", swung" : "");
  return { score, text: score > 0.75 ? `Grooves match (${feel(a)})` : `Grooves differ: ${feel(a)} vs ${feel(b)}` };
}

/** Rough genre feel of one track from tempo, kick pattern and how much of it is sung. */
export function genreOf(t: { analysis: Analysis; structure: Structure | null }): Genre {
  const g = t.analysis.groove;
  if (!g) return "open";
  const bpm = t.analysis.bpm;
  const vocalShare = t.structure?.vocalBars?.length ? t.structure.vocalBars.filter(Boolean).length / t.structure.vocalBars.length : 0.5;
  const tempoClub = bpm >= 118 && bpm <= 150 ? 1 : bpm > 150 && bpm <= 180 ? 0.6 : 0.2;
  const club = 0.5 * g.fourFloor + 0.25 * tempoClub + 0.15 * (1 - Math.min(1, vocalShare / 0.7)) + 0.1 * (1 - Math.min(1, g.offKick / 0.3));
  if (club >= 0.62) return "club";
  if (club <= 0.5) return "pop";
  return "open";
}

export function resolveGenre(out: TrackProfile, inn: TrackProfile, choice: GenreChoice | undefined): Genre {
  if (choice && choice !== "auto") return choice;
  const a = genreOf(out), b = genreOf(inn);
  if (a === b) return a;
  if (a === "open") return b;
  if (b === "open") return a;
  return "open"; // one of each: stay in the middle
}

/** how well a blend of `bars` bars suits the genre (0..1) */
const lenPref = (g: Genre, bars: number): number => {
  const table: Record<Genre, Record<number, number>> = {
    club: { 2: 0.3, 4: 0.55, 8: 0.9, 16: 1 },
    pop: { 2: 1, 4: 0.9, 8: 0.5, 16: 0.25 },
    open: { 2: 0.7, 4: 1, 8: 0.85, 16: 0.55 },
  };
  return table[g][bars] ?? 0.6;
};

const GENRE_PRIOR: Record<Genre, Record<Style, number>> = {
  club: { "bass-swap": 1.05, "instrumental-layer": 1, "filter-echo": 1, "quick-cut": 0.85, "tempo-bridge": 1 },
  pop: { "bass-swap": 0.9, "instrumental-layer": 1.04, "filter-echo": 1.06, "quick-cut": 1.1, "tempo-bridge": 0.95 },
  open: { "bass-swap": 1, "instrumental-layer": 1, "filter-echo": 1, "quick-cut": 1, "tempo-bridge": 1 },
};

function barIndexAt(st: Structure, t: number): number {
  const b = st.barTimes;
  let best = 0, bd = Infinity;
  for (let i = 0; i < b.length - 1; i++) { const d = Math.abs(b[i] - t); if (d < bd) { bd = d; best = i; } }
  return best;
}

function voiceAt(st: Structure, bar: number): boolean {
  if (st.vocalBars && bar >= 0 && bar < st.vocalBars.length) return st.vocalBars[bar];
  const sec = st.sections.find((x) => bar >= x.startBar && bar < x.endBar);
  return !!sec?.hasVocal;
}

const meanLoud = (st: Structure, from: number, n: number): number => {
  const xs = (st.barLoud ?? []).slice(from, from + n).filter((x) => x > 1e-6);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
};

/**
 * Who sings when? Walks the overlap bar by bar. One voice at a time: a bar where both tracks sing is a conflict. With the incoming
 * stems we mute the new vocal until the old voice is done (call and response); with only the outgoing stems we let the new voice
 * take over and mute the old; with no stems a conflict is a clash.
 */
function vocalHandoff(so: Structure, si: Structure, outBar: number, inBar: number, bars: number, inDelayBars: number, inStems: boolean, outStems: boolean, preferNewVoice = false) {
  const conflicts: number[] = [];
  let inSings = false;
  for (let b = Math.ceil(inDelayBars); b < bars; b++) {
    const o = voiceAt(so, outBar + b), i = voiceAt(si, inBar + (b - inDelayBars));
    if (i) inSings = true;
    if (o && i) conflicts.push(b);
  }
  if (!conflicts.length) return { handoffBar: null as number | null, mutesIn: false, outMuteBar: null as number | null, clash: 0, inSings, conflicts: 0 };
  if (preferNewVoice && outStems) return { handoffBar: null, mutesIn: false, outMuteBar: conflicts[0], clash: 0, inSings, conflicts: conflicts.length };
  if (inStems) return { handoffBar: Math.min(bars, conflicts[conflicts.length - 1] + 1), mutesIn: true, outMuteBar: null, clash: 0, inSings, conflicts: conflicts.length };
  if (outStems) return { handoffBar: null, mutesIn: false, outMuteBar: conflicts[0], clash: 0, inSings, conflicts: conflicts.length };
  return { handoffBar: null, mutesIn: false, outMuteBar: null, clash: conflicts.length, inSings, conflicts: conflicts.length };
}

/** Hard rules from the user: a song plays at least a minute (intro + verse 1 + chorus) before a transition starts, never past 3:00, and pairs stay within 15 BPM. */
export const MIN_PLAY = 60, MAX_PLAY = 180, MAX_BPM_GAP = 15;
/** From this tempo gap (fraction) the two songs meet in the middle; the playing song glides this many beats before the blend. */
export const MEET_FROM = 0.025;
export const MEET_PRE_BEATS = 16;
/** A playing song with this much vocal in the stretch is left at its own tempo: stretching shows most on a lead vocal. */
export const MEET_MAX_VOCAL = 0.3;

export function planTransitions(out: TrackProfile, inn: TrackProfile, opts: PlanOptions): Plan[] {
  const so = out.structure, si = inn.structure;
  if (!so || !si) return [];
  const minLead = opts.minLead ?? 6;
  const styles: Style[] = opts.styles ?? ["bass-swap", "instrumental-layer", "filter-echo", "quick-cut", "tempo-bridge"];
  const outRate = opts.outRate ?? 1;
  const plans: Plan[] = [];

  // the new deck runs with key lock on, optionally shifted up to 2 semitones (SoundTouch) when that makes the keys compatible
  let key = keyCompat(out.key, inn.key), keyShift = 0;
  if (out.key && inn.key) {
    let bestV = key.score;
    for (const sh of [1, -1, 2, -2]) {
      const k2 = keyCompat(out.key, transposeKey(inn.key, sh));
      const v = k2.score - 0.05 * Math.abs(sh);
      if (v > bestV + 0.05) { bestV = v; key = { score: k2.score, text: `${k2.text} (new track shifted ${sh > 0 ? "+" : ""}${sh} semitone${Math.abs(sh) > 1 ? "s" : ""} with key lock)` }; keyShift = sh; }
    }
  }
  const genre = resolveGenre(out, inn, opts.genre);
  const groove = grooveCompat(out.analysis.groove, inn.analysis.groove);
  const maxOutE = Math.max(...so.sections.map((s) => s.energy), 1e-6);
  const maxInE = Math.max(...si.sections.map((s) => s.energy), 1e-6);

  // the outgoing track has to be heard first: at least MIN_PLAY seconds, and through its intro, verse 1 and the first chorus start
  const firstChorus = so.sections.find((x) => x.label === "chorus");
  const earliest = Math.max(MIN_PLAY, firstChorus ? firstChorus.start : 0);
  const latest = Math.min(MAX_PLAY, out.duration - 1);

  const add = (style: Style, outSec: Section, outBar: number, bars: number, inSec: Section, inStart: number, inDelayBars: number, mode: TempoMode = "match") => {
    const outStart = so.barTimes[outBar];
    const outEnd = endOfBars(so, outBar, bars);
    if (outEnd === null || outStart < opts.now + minLead) return;
    if (outStart < earliest || outEnd > latest) return;
    const beats = bars * 4;
    const inEnd = inStart + (outEnd - outStart + 0.0) / (outRate || 1);
    if (inEnd > inn.duration - 1) return;

    const targetBpm = bps(out.analysis, outStart) * 60 * outRate;
    const inBpm = localBpm(inn.analysis, inStart);
    if (Math.abs(targetBpm - inBpm) > MAX_BPM_GAP) return;
    const matchRate = targetBpm / inBpm;
    const gap = Math.abs(matchRate - 1);
    let rate = matchRate;
    let ts = tempoScore(matchRate);
    // Meet in the middle: stretching one song by the whole gap smears its hats and snares, so the playing song glides half of the way before the blend starts
    let meet: Plan["meet"] = null;
    let vocalHeld = false;
    if (mode === "match" && gap > MEET_FROM) {
      const mid = Math.sqrt(targetBpm * inBpm);
      const nativeBps = bps(out.analysis, outStart);
      const preSec = MEET_PRE_BEATS / nativeBps;
      const outTo = (outRate || 1) * (mid / targetBpm);
      const outVocal = Math.max(0, ...so.sections.filter((x) => x.end > outStart - preSec && x.start < outEnd).map((x) => x.vocal));
      vocalHeld = outVocal > MEET_MAX_VOCAL;
      if (!vocalHeld && outStart - preSec >= opts.now + minLead && outTo >= 0.7 && outTo <= 1.4) {
        meet = { outRate: outTo, preBeats: MEET_PRE_BEATS, bpm: mid };
        rate = mid / inBpm;
        ts = tempoScore(rate) * 0.97;
      }
    }
    let outRateTarget: number | null = null;
    let rampEndBar: number | null = null;
    if (mode === "reset") {
      if (gap <= 0.06 || gap > 0.5) return;
      rate = 1; ts = 0.85; // the new track keeps its own tempo; a clean break hides the jump
    } else if (mode === "ramp") {
      const target = inBpm / localBpm(out.analysis, outStart);
      if (gap < 0.04 || Math.abs(target - 1) > 0.25) return;
      rate = 1; ts = 0.9; outRateTarget = target; rampEndBar = inDelayBars;
    } else if (ts === 0) return;

    // one voice at a time
    const outBarIdx = outBar;
    const inBarIdx = barIndexAt(si, inStart);
    const inIntroBars = inSec.label === "intro" ? inSec.endBar - inSec.startBar : 0;
    // intro shorter than the blend: loop its last bars (drums/bass/music from the stems) until the chorus ends, then the verse lands
    const introLoop = style !== "quick-cut" && inSec.label === "intro" && inIntroBars >= 1 && inIntroBars < bars - inDelayBars
      ? { bars: inIntroBars >= 4 ? 4 : inIntroBars >= 2 ? 2 : 1, releaseBar: bars, resumeAt: inSec.end, loopStart: 0 } : null;
    if (introLoop) introLoop.loopStart = si.barTimes[inSec.endBar - introLoop.bars] ?? inSec.start;
    const vh = vocalHandoff(so, si, outBarIdx, inBarIdx, introLoop ? Math.min(bars, Math.ceil(inIntroBars + inDelayBars)) : bars, inDelayBars, inn.hasStems, out.hasStems, style === "quick-cut");
    const warnings: string[] = [];
    const mutes = vh.mutesIn;
    let clash = vh.clash === 0 ? 1 : Math.max(0.12, 1 - 0.32 * vh.clash);
    if (vh.clash) warnings.push(`Both tracks have vocals for ${vh.clash} bar${vh.clash > 1 ? "s" : ""} of the overlap and the stems are not ready. Wait for the split or pick another option.`);
    const cleanVoices = vh.conflicts === 0; // no overlap of voices at all: the cleanest case (instrumental intro over instrumental outro)

    const sec = (OUT_FIT[style][outSec.label] ?? 0.2) * 0.5 + (IN_FIT[style][inSec.label] ?? 0.2) * 0.5;
    const eOut = outSec.energy / maxOutE, eIn = inSec.energy / maxInE;
    let en = 1 - Math.min(1, Math.abs(eOut - eIn) / 0.6);
    if (style === "quick-cut" && eIn >= eOut) en = Math.min(1, en + 0.2);
    const timeBias = outStart / out.duration;
    // house style: bass swap and instrumental layering are the default choices; filter + echo is the safety net when keys clash
    const prior = (style === "filter-echo" ? (key.score < 0.5 ? 1.04 : 0.9) : style === "quick-cut" ? 0.93 : style === "instrumental-layer" ? 1.02 : style === "tempo-bridge" ? (gap > 0.06 ? 1.04 : 0.6) : 1) * GENRE_PRIOR[genre][style];
    let score = (0.32 * sec + 0.24 * key.score + 0.2 * ts + 0.14 * en + 0.1 * timeBias) * clash * prior;
    // entering through the incoming intro over the outgoing chorus, with the verse landing as the chorus ends, is the preferred shape
    const introOverChorus = inSec.label === "intro" && outSec.label === "chorus";
    if (introOverChorus) score *= inIntroBars === bars ? 1.3 : introLoop ? 1.2 : 1.1;
    if (introLoop && !inn.hasStems) score *= 0.94;
    if (introLoop && bars - inIntroBars > 8) score *= 0.85; // a short loop stretched over a long blend gets repetitive
    if (cleanVoices) score += 0.04; // instrumental over instrumental needs no stem tricks
    else if (mutes || vh.outMuteBar !== null) score *= 0.97;
    if (bars < 2 || (bars < 4 && genre !== "pop" && style !== "quick-cut")) score *= 0.8;
    if (style !== "quick-cut" && style !== "tempo-bridge") score *= 0.85 + 0.15 * lenPref(genre, bars);

    // groove: two different drum feels must not run together. With stems the drums swap on the downbeat at the midpoint.
    const rel = outSec.label === "breakdown" ? 0.4 : 1;
    const gw = style === "bass-swap" || style === "instrumental-layer" ? 0.28 : style === "filter-echo" ? 0.16 : style === "tempo-bridge" ? 0.1 : 0.08;
    const grooveClash = groove.score < 0.6 && rel > 0.5 && style !== "quick-cut" && style !== "tempo-bridge";
    const drumHandoff = grooveClash && inn.hasStems;
    score *= 1 - gw * rel * (1 - groove.score) * (drumHandoff ? 0.35 : 1);

    if (mode === "match" && Math.abs(rate - 1) > 0.06 && (style === "bass-swap" || style === "instrumental-layer")) {
      score *= 0.85;
      warnings.push("Big tempo gap for a long blend: a tempo bridge, echo out or quick cut hides the shift better.");
    }
    const keyBridge = key.score < 0.5 && inn.hasStems && style !== "quick-cut";
    if (keyBridge) score *= 1.04; // drums-only bridge makes a clashing key workable
    else if (key.score < 0.4 && style !== "quick-cut") score *= 0.7; // no shift fixes it and no stems to bridge it
    const outL = meanLoud(so, outBarIdx, bars), inL = meanLoud(si, inBarIdx, bars);
    const trimDb = outL > 0 && inL > 0 ? Math.max(-4, Math.min(4, 20 * Math.log10(outL / inL))) : 0;

    const reasons: string[] = [
      `Leave ${out.name} at bar ${outBar + 1} (${outSec.label}), enter the next track at its ${inSec.label}`,
      key.text,
      mode === "match" && meet ? `Tempo ${targetBpm.toFixed(1)} → ${inBpm.toFixed(1)} BPM: they meet at ${meet.bpm.toFixed(1)} BPM. The playing song glides ${(((meet.outRate / (outRate || 1)) - 1) * 100).toFixed(1)}% over the ${meet.preBeats} beats before the blend and the new song is stretched ${((rate - 1) * 100).toFixed(1)}%, so neither is stretched far`
        : mode === "match" ? `Tempo ${targetBpm.toFixed(1)} → ${inBpm.toFixed(1)} BPM (${rate >= 1 ? "+" : ""}${((rate - 1) * 100).toFixed(1)}% on the new track${vocalHeld ? `; ${out.name} has a lead vocal here, so it stays at its own tempo and only the new track is stretched` : ""})`
        : mode === "reset" ? `Tempo reset: ${targetBpm.toFixed(1)} → ${inBpm.toFixed(1)} BPM. The old track clears out first, the new one lands on beat 1 at its own tempo`
        : `Tempo bridge: the old track glides ${targetBpm.toFixed(1)} → ${inBpm.toFixed(1)} BPM inside the breakdown, where there are no drums to reveal it`,
      groove.text,
    ];
    reasons.push(`Feel: ${genre === "club" ? "house/techno" : genre === "pop" ? "pop/hip-hop" : "mixed"} → ${bars} bar blend`);
    if (drumHandoff) reasons.push("Drum grooves differ: the new drums stay out until the midpoint, then swap with the old drums on the downbeat");
    else if (grooveClash) warnings.push("Drum grooves differ and stems are not ready: expect the two drum patterns to rub. Wait for the split or use a quick cut.");
    if (cleanVoices) reasons.push(vh.inSings || outSec.hasVocal ? "Only one voice at a time: the vocals do not overlap" : "No vocals on either side of the overlap: instrumental over instrumental");
    else if (mutes) reasons.push(`Incoming vocal is held back with the vocal stem and released on bar ${(vh.handoffBar ?? bars) + 1 > bars ? "after the blend" : (vh.handoffBar ?? 0) + 1} so only one voice is heard`);
    else if (vh.outMuteBar !== null) reasons.push(`The outgoing vocal is muted from bar ${vh.outMuteBar + 1} so the new voice can take over`);
    if (keyBridge) reasons.push("Keys clash: the new track enters as drums only (melody and vocal join once the old track is nearly gone)");
    if (introOverChorus) reasons.push(introLoop ? `The new intro is only ${inIntroBars} bar${inIntroBars > 1 ? "s" : ""}: its last ${introLoop.bars} bar${introLoop.bars > 1 ? "s" : ""} loop under the chorus, then the verse lands on the downbeat as the chorus ends` : "The new intro plays under the old chorus and the new verse lands as the chorus ends");
    if (Math.abs(trimDb) >= 1) reasons.push(`Level match: new track ${trimDb > 0 ? "+" : ""}${trimDb.toFixed(1)} dB`);
    if (style === "bass-swap") reasons.push(`Bass swaps at beat ${beats / 2} of ${beats}, on a downbeat`);
    if (mode === "match" && Math.abs(rate - 1) > 0.03) reasons.push("Key lock keeps the new track in tune through the tempo change");
    if (key.score < 0.5) warnings.push("Keys clash: use a short blend or the filter + echo style.");

    plans.push({
      style, label: STYLE_INFO[style].label, outStart, outEnd, inStart, inDelay: inDelayBars * (outEnd - outStart) / bars, span01: inDelayBars / bars, beats,
      introLoop, keyShift, outLabel: outSec.label, inLabel: inSec.label, rate, tempoDiffPct: mode === "match" ? (rate - 1) * 100 : 0, mutesIncomingVocal: mutes,
      handoffBar: vh.handoffBar, outVocalMuteBar: vh.outMuteBar, keyBridge, trimDb, vocalClashBars: vh.clash,
      grooveScore: groove.score, drumHandoff, tempoMode: mode, outRateTarget, rampEndBar, meet, genre,
      score, parts: { section: sec, key: key.score, tempo: ts, energy: en }, reasons, warnings,
    });
  };

  const lens = (maxBars: number): number[] => {
    const want = opts.beats ? [opts.beats / 4] : genre === "club" ? [16, 8, 4] : genre === "pop" ? [8, 4, 16] : [8, 4, 16];
    return want.filter((b) => b <= maxBars);
  };
  const echoLens = (): number[] => (opts.beats ? [opts.beats / 4] : genre === "pop" ? [2, 4] : [4]);

  const firstIntro = si.sections.find((s) => s.label === "intro") ?? si.sections[0];
  const introLen = firstIntro.endBar - firstIntro.startBar;

  for (const sec of so.sections) {
    const bars = sec.endBar - sec.startBar;
    // instrumental layer / bass swap: the incoming INTRO rides over the outgoing CHORUS (or a drop/breakdown/outro); every 4-bar slot of the section is a candidate start
    const slots = (L: number): number[] => { const r: number[] = []; for (let b = sec.startBar; b + L <= sec.endBar; b += 4) r.push(b); return r; };
    if (styles.includes("instrumental-layer") && sec.label === "chorus") {
      const Ls = new Set(lens(Math.min(16, bars)));
      if ([4, 8, 16].includes(introLen) && introLen <= bars) Ls.add(introLen);
      for (const L of Ls) for (const b of slots(L)) {
        // best when the blend ends where the chorus ends
        add("instrumental-layer", sec, b, L, firstIntro, firstIntro.start, 0);
      }
    }
    if (styles.includes("bass-swap") && ["outro", "breakdown", "drop", "chorus"].includes(sec.label)) {
      for (const L of lens(Math.min(16, bars))) for (const b of slots(L)) add("bass-swap", sec, b, L, firstIntro, firstIntro.start, 0);
    }
    // filter + echo: over the last bars of a section of at least 8 bars; the old track leaves through the filter and echo while the new intro is already playing
    if (styles.includes("filter-echo") && bars >= 8) {
      for (const L of echoLens()) add("filter-echo", sec, sec.endBar - L, L, firstIntro, firstIntro.start, 0);
    }
    // quick cut: last 2 bars of a section, new track hits at the boundary and the old one rings out through its echo
    if (styles.includes("quick-cut") && bars >= 4 && sec.label !== "intro") {
      add("quick-cut", sec, sec.endBar - 2, 2, firstIntro, firstIntro.start, 1);
    }
    // tempo bridge: inside a drum-free breakdown the old tempo glides to the new one, then the new track enters on a bar line
    if (styles.includes("tempo-bridge") && sec.label === "breakdown" && bars >= 8) {
      add("tempo-bridge", sec, sec.startBar, 8, firstIntro, firstIntro.start, 5, "ramp");
    }
  }

  // best option per (style, out bar); then best few overall
  plans.sort((a, b) => b.score - a.score);
  return plans;
}

/** Top suggestions with different styles (best of each style), highest score first. */
export function topSuggestions(plans: Plan[], n = 3): Plan[] {
  const seen = new Set<Style>();
  const out: Plan[] = [];
  for (const p of plans) {
    if (seen.has(p.style)) continue;
    seen.add(p.style);
    out.push(p);
    if (out.length >= n) break;
  }
  return out;
}

export interface TrackMeta { bpm: number; key: KeyInfo | null; energy: number; groove?: Groove }

/** Cost of playing B after A (0 = seamless). Key, tempo, energy flow and groove. */
export function pairCost(A: TrackMeta, B: TrackMeta): number {
  if (Math.abs(B.bpm - A.bpm) > MAX_BPM_GAP) return 50 + Math.abs(B.bpm - A.bpm); // blocked pair: avoided whenever any alternative exists
  const tempo = Math.min(1, Math.abs(B.bpm / A.bpm - 1) / 0.08);
  const k = 1 - keyCompat(A.key, B.key).score;
  const e = Math.min(1, Math.max(0, B.energy - A.energy - 0.1) / 0.5) * 0.6 + Math.min(1, Math.max(0, A.energy - B.energy - 0.35) / 0.5) * 0.3;
  const g = 1 - grooveCompat(A.groove, B.groove).score;
  return 1.2 * k + 1.0 * tempo + 0.5 * e + 0.6 * g;
}

/** Plain-language verdict for a neighbouring pair in the queue. */
export function pairFit(A: TrackMeta, B: TrackMeta): { cost: number; label: "smooth" | "ok" | "rough" | "blocked"; text: string } {
  const cost = pairCost(A, B);
  const kc = keyCompat(A.key, B.key);
  const d = (B.bpm / A.bpm - 1) * 100;
  const gc = grooveCompat(A.groove, B.groove);
  if (Math.abs(B.bpm - A.bpm) > MAX_BPM_GAP) return { cost, label: "blocked" as never, text: `${A.bpm.toFixed(0)} → ${B.bpm.toFixed(0)} BPM: ${Math.abs(B.bpm - A.bpm).toFixed(0)} BPM apart (max ${MAX_BPM_GAP})` };
  const bits = [A.key && B.key ? `${camelot(A.key)}→${camelot(B.key)}` : "key ?", `${d >= 0 ? "+" : ""}${d.toFixed(1)}% tempo`];
  if (kc.score < 0.5) bits.push("keys clash");
  if (Math.abs(d) > 6) bits.push("big tempo gap");
  if (gc.score < 0.6) bits.push("different groove");
  if (B.energy - A.energy > 0.35) bits.push("big energy jump");
  const label = cost < 0.35 ? "smooth" : cost < 0.85 ? "ok" : "rough";
  return { cost, label, text: bits.join(" · ") };
}

/** Average pair cost of an order: lower is smoother. */
export function orderCost(tracks: TrackMeta[], order: number[]): number {
  if (order.length < 2) return 0;
  let t = 0;
  for (let i = 1; i < order.length; i++) t += Math.min(2.5, pairCost(tracks[order[i - 1]], tracks[order[i]])); // blocked pairs count as the worst case here so the flow score stays readable
  return t / (order.length - 1);
}

/** Order a set so neighbouring tracks share keys, tempo and groove and energy changes gradually. Greedy + 2-opt. */
export function harmonizeOrder(tracks: TrackMeta[], first = 0): number[] {
  const n = tracks.length;
  if (n <= 2) return tracks.map((_, i) => i);
  const cost = (a: number, b: number) => pairCost(tracks[a], tracks[b]);
  const left = new Set(tracks.map((_, i) => i));
  const order = [first];
  left.delete(first);
  while (left.size) {
    const last = order[order.length - 1];
    let best = -1, bc = Infinity;
    for (const j of left) { const c = cost(last, j); if (c < bc) { bc = c; best = j; } }
    order.push(best); left.delete(best);
  }
  const total = (o: number[]) => o.slice(1).reduce((s, x, i) => s + cost(o[i], x), 0);
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < n - 1; i++) for (let j = i + 1; j < n; j++) {
      const cand = [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
      if (total(cand) < total(order) - 1e-9) { order.splice(0, n, ...cand); improved = true; }
    }
  }
  return order;
}

/** Used when no structure-based plan exists (e.g. sections not detected): a plain 4-bar filter + echo blend over the last bars. */
export function fallbackPlan(out: TrackProfile, inn: TrackProfile, now: number, outRate = 1): Plan | null {
  const a = out.analysis, b = a.beats;
  const first = ((a.barOffset % 4) + 4) % 4;
  let k = -1;
  const lim = Math.min(MAX_PLAY, out.duration - 1);
  for (let i = first; i + 16 < b.length; i += 4) if (b[i + 16] <= lim && b[i] >= MIN_PLAY && b[i] > now + 4) k = i;
  if (k < 0) return null;
  const ia = inn.analysis;
  if (Math.abs(localBpm(a, b[k]) * outRate - localBpm(ia, ia.beats[((ia.barOffset % 4) + 4) % 4] ?? ia.firstBeat)) > MAX_BPM_GAP) return null;
  const inFirst = ia.beats[((ia.barOffset % 4) + 4) % 4] ?? ia.firstBeat;
  const target = localBpm(a, b[k]) * outRate;
  const rate = Math.max(0.85, Math.min(1.15, target / localBpm(ia, inFirst)));
  return {
    style: "filter-echo", label: STYLE_INFO["filter-echo"].label, outStart: b[k], outEnd: b[k + 16], inStart: inFirst, inDelay: 0, span01: 0, beats: 16,
    introLoop: null, keyShift: 0, outLabel: "?", inLabel: "?", rate, tempoDiffPct: (rate - 1) * 100, mutesIncomingVocal: false, handoffBar: null, outVocalMuteBar: null, keyBridge: false, trimDb: 0, vocalClashBars: 0, grooveScore: 1, drumHandoff: false, tempoMode: "match", outRateTarget: null, rampEndBar: null, genre: "open", score: 0.3,
    parts: { section: 0.3, key: keyCompat(out.key, inn.key).score, tempo: tempoScore(rate), energy: 0.5 },
    reasons: ["Fallback blend over the last 4 bars (song sections were not detected)"], warnings: [],
  };
}
