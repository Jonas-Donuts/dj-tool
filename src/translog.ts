// Transition log: a record of every Automix blend (the plan, both tracks, the timing measured while it ran) plus the user's
// rating, tags, notes and "flag" moments, so feedback can be sent as one accurate JSON report.

import type { Automix } from "./automix";
import { downbeatConfirmed } from "./analysis";
import { ANALYSIS_VERSION } from "./library/types";
import { camelot } from "./key";
import type { Deck } from "./engine";
import type { Plan } from "./mixplan";
import type { Mixer } from "./engine";
import { ClipStore, ClipRecorder, Moment } from "./clip";

export const FEEDBACK_TAGS = [
  ["kicks-off", "Kicks not lined up"],
  ["kick-on-snare", "Kick landed on snare"],
  ["mid-song-entry", "New song entered mid-song"],
  ["bad-intro", "Intro did not suit the chorus"],
  ["pitch-key", "Pitch or key clash"],
  ["vocals-clash", "Vocals clashed"],
  ["too-abrupt", "Too abrupt"],
  ["too-long", "Too long or repetitive"],
  ["bad-timing", "Wrong place to leave the song"],
  ["tempo", "Tempo felt off"],
  ["sounded-good", "Sounded good"],
] as const;
export type FeedbackTag = (typeof FEEDBACK_TAGS)[number][0];

interface DeckSnap {
  deck: string;
  title: string;
  duration: number;
  bpm: number;
  rate: number;
  playbackBpm: number;
  gridMode: string;
  barOffset: number;
  downbeatConfirmed: boolean;
  manual: unknown;
  firstBeat: number;
  keyCamelot: string | null;
  keyShiftSemis: number;
  hasStems: boolean;
  position: number;
  groove: unknown;
  sections: { label: string; start: number; end: number; bars: number; energy: number; vocal: number }[];
  barLinesNearEntry: number[];
}

interface Sample { t: number; progress: number; phaseErrMs: number | null; liveLagMs: number | null; liveFixes: number; inPos: number; outPos: number }

interface DeckCtl { v: number; lo: number; mi: number; hi: number; f: number; rate: number; play: 0 | 1; keyLock: 0 | 1; semis: number; mute: string; pos: number }
export interface ControlSnap { t: number; xf: number; A: DeckCtl; B: DeckCtl }

export interface LogEntry {
  id: number;
  at: string;
  analysisVersion: number;
  plan: unknown;
  out: DeckSnap;
  inn: DeckSnap;
  bpmGap: number;
  result: { outcome: "completed" | "cancelled" | "running" | "armed"; alignMs: number | null; liveLagMs: number | null; liveFixes: number; maxPhaseErrMs: number | null; medianPhaseErrMs: number | null };
  samples: Sample[];
  flags: { atProgress: number; outPos: number; inPos: number; phaseErrMs: number | null }[];
  feedback: { rating: "good" | "ok" | "bad" | null; tags: FeedbackTag[]; notes: string };
  /** Which tempo-stretch engine was running. */
  engine?: string;
  /** "automix" for a planned blend, "manual" for a free recording of hand mixing. */
  kind?: "automix" | "manual";
  /** The recorded audio of this blend (stored in IndexedDB under the entry id). */
  clip?: { duration: number; clock0: number } | null;
  /** Every fader, EQ, filter, tempo and crossfader move of a manual recording (only changes are kept), so a demo mix can be read as data. */
  controls?: ControlSnap[];
  /** Comments pinned to moments of the recording. */
  moments?: Moment[];
}

const KEY = "djtool.translog.v1";
const CAP = 40;

function snap(d: Deck, label: string, entryStart: number): DeckSnap {
  const a = d.analysis!;
  const bars: number[] = [];
  const first = ((a.barOffset % 4) + 4) % 4;
  for (let k = first; k < a.beats.length && bars.length < 6; k += 4) if (a.beats[k] >= entryStart - 0.01) bars.push(+a.beats[k].toFixed(3));
  return {
    deck: label, title: d.title, duration: +(d.buffer?.duration ?? 0).toFixed(2), bpm: +a.bpm.toFixed(3), rate: +d.rate.toFixed(4), playbackBpm: +(a.bpm * d.rate).toFixed(2),
    gridMode: a.mode, barOffset: a.barOffset, downbeatConfirmed: downbeatConfirmed(a), manual: a.manual ?? null, firstBeat: +a.firstBeat.toFixed(3),
    keyCamelot: d.key ? camelot(d.key) : null, keyShiftSemis: d.keyShift, hasStems: d.stems !== null, position: +d.position.toFixed(2), groove: a.groove,
    sections: (d.structure?.sections ?? []).map((s) => ({ label: s.label, start: +s.start.toFixed(2), end: +s.end.toFixed(2), bars: s.endBar - s.startBar, energy: +s.energy.toFixed(2), vocal: +s.vocal.toFixed(2) })),
    barLinesNearEntry: bars,
  };
}

export class TransitionLog {
  entries: LogEntry[] = [];
  current: LogEntry | null = null;
  private outDeck: Deck | null = null;
  private innDeck: Deck | null = null;
  private lastSample = 0;
  private lastCtl = 0;
  private nextId = 1;
  onChange: (() => void) | null = null;
  /** Record every blend automatically (user setting). */
  autoRecord = true;
  readonly recorder = new ClipRecorder();
  private mixer: Mixer | null = null;
  private recEntry: LogEntry | null = null;
  private tail: ReturnType<typeof setTimeout> | null = null;
  private nextMoment = 1;
  setMixer(m: Mixer) { this.mixer = m; }
  /** Id of the entry being recorded right now (null when not recording). */
  get recording(): LogEntry | null { return this.recorder.active ? this.recEntry : null; }

  constructor() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) { this.entries = JSON.parse(raw) as LogEntry[]; this.nextId = Math.max(0, ...this.entries.map((e) => e.id)) + 1; this.nextMoment = Math.max(0, ...this.entries.flatMap((e) => (e.moments ?? []).map((m) => m.id))) + 1; }
    } catch { this.entries = []; }
  }

  private save(quiet = false) {
    // storage is about 5 MB: when it is full, the bulky timing data of the oldest entries goes first (their comments and ratings stay)
    for (let drop = 0; drop <= this.entries.length; drop++) {
      try { localStorage.setItem(KEY, JSON.stringify(this.entries.slice(-CAP))); break; } catch { /* full or blocked */ }
      const old = this.entries[drop];
      if (!old) break;
      if (old.controls) old.controls = []; old.samples = [];
    }
    if (!quiet) this.onChange?.();
  }

  /** A blend was armed: take the snapshot of the plan and both tracks. */
  begin(plan: Plan, out: Deck, inn: Deck) {
    if (!out.analysis || !inn.analysis) return;
    if (this.current?.kind === "manual") { (this.current.plan as { blends?: unknown[] }).blends?.push(JSON.parse(JSON.stringify(plan))); return; }
    this.finalise("cancelled");
    if (this.tail) void this.stopRec();
    const e: LogEntry = {
      id: this.nextId++, at: new Date().toISOString(), analysisVersion: ANALYSIS_VERSION,
      plan: JSON.parse(JSON.stringify(plan)),
      out: snap(out, out.label, plan.outStart), inn: snap(inn, inn.label, plan.inStart),
      bpmGap: +Math.abs(out.analysis.bpm * out.rate - inn.analysis.bpm).toFixed(2),
      result: { outcome: "armed", alignMs: null, liveLagMs: null, liveFixes: 0, maxPhaseErrMs: null, medianPhaseErrMs: null },
      samples: [], flags: [], feedback: { rating: null, tags: [], notes: "" },
      kind: "automix", clip: null, moments: [], engine: this.mixer?.engine,
    };
    this.entries.push(e); this.entries = this.entries.slice(-CAP);
    this.current = e; this.outDeck = out; this.innDeck = inn; this.lastSample = 0;
    this.save();
    void ClipStore.prune(this.entries.filter((x) => x.clip).map((x) => x.id));
  }

  /** Called every frame: sample the running blend about twice a second. */
  tick(am: Automix | null, now: number) {
    const e = this.current;
    if (!e) return;
    if (e.kind === "manual") { this.sampleManual(e, now); return; }
    if (!am || !am.active) { this.finalise(am && am.progress > 0.97 ? "completed" : e.samples.length && (e.samples[e.samples.length - 1].progress > 0.97) ? "completed" : "cancelled"); return; }
    if (this.autoRecord && !this.recorder.active && this.outDeck && this.outDeck.position >= (e.plan as Plan).outStart - 10) this.startRec(e);
    if (am.state === "running" && now - this.lastSample > 500 && this.outDeck && this.innDeck) {
      this.lastSample = now;
      e.result.outcome = "running";
      e.samples.push({ t: +(now / 1000).toFixed(2), progress: +am.progress.toFixed(3), phaseErrMs: round1(this.innDeck.phaseErrorMs(this.outDeck)), liveLagMs: am.liveLagMs === null ? null : round1(am.liveLagMs), liveFixes: am.liveFixes, inPos: +this.innDeck.position.toFixed(2), outPos: +this.outDeck.position.toFixed(2) });
    }
  }

  private finalise(outcome: "completed" | "cancelled") {
    const e = this.current;
    if (!e) return;
    const errs = e.samples.map((s) => s.phaseErrMs).filter((v): v is number => v !== null).map(Math.abs).sort((a, b) => a - b);
    const last = e.samples[e.samples.length - 1];
    e.result = { outcome, alignMs: null, liveLagMs: last?.liveLagMs ?? null, liveFixes: last?.liveFixes ?? 0, maxPhaseErrMs: errs.length ? round1(errs[errs.length - 1]) : null, medianPhaseErrMs: errs.length ? round1(errs[Math.floor(errs.length / 2)]) : null };
    this.current = null; this.outDeck = null; this.innDeck = null;
    if (this.recEntry === e) { if (e.kind === "manual") void this.stopRec(); else this.tail = setTimeout(() => void this.stopRec(), 6000); }
    this.save();
  }

  // ---------- recording ----------
  private startRec(e: LogEntry) {
    if (!this.mixer || this.recorder.active) return;
    if (this.recorder.start(this.mixer.ctx, this.mixer.master)) { this.recEntry = e; e.clip = { duration: 0, clock0: this.recorder.clock0 }; this.onChange?.(); }
  }

  private async stopRec() {
    if (this.tail) { clearTimeout(this.tail); this.tail = null; }
    const e = this.recEntry; this.recEntry = null;
    const r = await this.recorder.stop();
    if (e) {
      if (r) { e.clip = { duration: +r.duration.toFixed(2), clock0: e.clip?.clock0 ?? 0 }; await ClipStore.put(e.id, r.blob); } else e.clip = null;
      this.save();
    }
  }

  /** Record free mixing: both decks are sampled every half second so the beat error can be heard AND read afterwards. */
  startManual(a: Deck, b: Deck): boolean {
    if (!this.mixer || this.recorder.active) return false;
    this.finalise("cancelled");
    const stub = (d: Deck): DeckSnap => d.analysis ? snap(d, d.label, 0) : ({ deck: d.label, title: d.title, duration: +(d.buffer?.duration ?? 0).toFixed(2), bpm: 0, rate: +d.rate.toFixed(4), playbackBpm: 0, gridMode: "none", barOffset: 0, downbeatConfirmed: false, manual: null, firstBeat: 0, keyCamelot: null, keyShiftSemis: d.keyShift, hasStems: false, position: +d.position.toFixed(2), groove: null, sections: [], barLinesNearEntry: [] });
    const e: LogEntry = {
      id: this.nextId++, at: new Date().toISOString(), analysisVersion: ANALYSIS_VERSION,
      plan: { label: "Manual mix (deck A = out, deck B = in)", style: "manual", blends: [] },
      out: stub(a), inn: stub(b), bpmGap: a.analysis && b.analysis ? +Math.abs(a.analysis.bpm * a.rate - b.analysis.bpm * b.rate).toFixed(2) : 0,
      result: { outcome: "running", alignMs: null, liveLagMs: null, liveFixes: 0, maxPhaseErrMs: null, medianPhaseErrMs: null },
      samples: [], flags: [], feedback: { rating: null, tags: [], notes: "" }, kind: "manual", clip: null, moments: [], controls: [], engine: this.mixer?.engine,
    };
    this.entries.push(e); this.entries = this.entries.slice(-CAP);
    this.current = e; this.outDeck = a; this.innDeck = b; this.lastSample = 0;
    this.startRec(e);
    this.save();
    return true;
  }

  stopManual() { if (this.current?.kind === "manual") this.finalise("completed"); }

  private ctlSnap(d: Deck): DeckCtl {
    const r2 = (v: number) => Math.round(v * 100) / 100;
    return { v: r2(d.volume), lo: r2(d.eqDb.low), mi: r2(d.eqDb.mid), hi: r2(d.eqDb.high), f: r2(d.filterV), rate: Math.round(d.rate * 10000) / 10000, play: d.playing ? 1 : 0, keyLock: d.keyLock ? 1 : 0, semis: d.keyShift, mute: Object.entries(d.stemMuted).filter(([, m]) => m).map(([n]) => n[0]).join(""), pos: Math.round(d.position * 100) / 100 };
  }

  /** Remember every control move (4 times a second, only when something other than the playhead changed). */
  private sampleControls(e: LogEntry, now: number) {
    if (!this.mixer || !this.outDeck || !this.innDeck || !e.clip || now - this.lastCtl < 250) return;
    this.lastCtl = now;
    const snap: ControlSnap = { t: +(now / 1000 - e.clip.clock0).toFixed(2), xf: Math.round(this.mixer.crossfader * 100) / 100, A: this.ctlSnap(this.outDeck), B: this.ctlSnap(this.innDeck) };
    const list = (e.controls ??= []), last = list[list.length - 1];
    const same = (a: DeckCtl, b: DeckCtl) => (Object.keys(a) as (keyof DeckCtl)[]).every((k) => k === "pos" || a[k] === b[k]);
    if (last && last.xf === snap.xf && same(last.A, snap.A) && same(last.B, snap.B)) return;
    if (list.length < 2500) list.push(snap);
  }

  private sampleManual(e: LogEntry, now: number) {
    this.sampleControls(e, now);
    if (now - this.lastSample < 500 || !this.outDeck || !this.innDeck) return;
    this.lastSample = now;
    const both = this.outDeck.playing && this.innDeck.playing && this.outDeck.analysis && this.innDeck.analysis;
    e.samples.push({ t: +(now / 1000).toFixed(2), progress: 0, phaseErrMs: both ? round1(this.innDeck.phaseErrorMs(this.outDeck)) : null, liveLagMs: null, liveFixes: 0, inPos: +this.innDeck.position.toFixed(2), outPos: +this.outDeck.position.toFixed(2) });
    if (e.samples.length > 1500) e.samples.splice(0, 1);
  }

  // ---------- moments (comments pinned to the recording) ----------
  /** Mark a moment while recording (no text needed: describe it later while listening back). */
  markLive(): Moment | null {
    const e = this.recording;
    return e ? this.addMoment(e, this.recorder.elapsed, "", true) : null;
  }

  addMoment(e: LogEntry, t: number, text = "", live = false): Moment {
    const m: Moment = { id: this.nextMoment++, t: +Math.max(0, t).toFixed(2), text, tags: [], outPos: null, inPos: null, phaseErrMs: null, live };
    this.locate(e, m);
    (e.moments ??= []).push(m); e.moments.sort((a, b) => a.t - b.t);
    this.save();
    return m;
  }

  /** Work out where each deck was at a moment by interpolating the timing samples. */
  private locate(e: LogEntry, m: Moment) {
    if (!e.clip || e.samples.length < 1) return;
    const at = e.clip.clock0 + m.t, s = e.samples;
    if (at < s[0].t - 1 || at > s[s.length - 1].t + 1) return;
    let i = 0; while (i < s.length - 1 && s[i + 1].t <= at) i++;
    const a = s[i], b = s[Math.min(i + 1, s.length - 1)];
    const f = b.t > a.t ? Math.min(1, Math.max(0, (at - a.t) / (b.t - a.t))) : 0;
    m.outPos = +(a.outPos + (b.outPos - a.outPos) * f).toFixed(2); m.inPos = +(a.inPos + (b.inPos - a.inPos) * f).toFixed(2);
    m.phaseErrMs = (f < 0.5 ? a : b).phaseErrMs;
  }

  setMomentText(m: Moment, text: string) { m.text = text; this.save(true); }
  toggleMomentTag(m: Moment, tag: string) { const i = m.tags.indexOf(tag); if (i >= 0) m.tags.splice(i, 1); else m.tags.push(tag); this.save(); }
  deleteMoment(e: LogEntry, m: Moment) { e.moments = (e.moments ?? []).filter((x) => x !== m); this.save(); }

  /** The user heard something wrong right now: remember where in the blend. */
  flag(): boolean {
    const e = this.current ?? null;
    const target = e ?? this.entries[this.entries.length - 1] ?? null;
    if (!target || !this.outDeck || !this.innDeck || !e) return false;
    const last = e.samples[e.samples.length - 1];
    e.flags.push({ atProgress: last?.progress ?? 0, outPos: +this.outDeck.position.toFixed(2), inPos: +this.innDeck.position.toFixed(2), phaseErrMs: round1(this.innDeck.phaseErrorMs(this.outDeck)) });
    this.save();
    return true;
  }

  latest(): LogEntry | null { return this.entries[this.entries.length - 1] ?? null; }

  rate(e: LogEntry, rating: "good" | "ok" | "bad") { e.feedback.rating = e.feedback.rating === rating ? null : rating; this.save(); }
  toggleTag(e: LogEntry, tag: FeedbackTag) { const i = e.feedback.tags.indexOf(tag); if (i >= 0) e.feedback.tags.splice(i, 1); else e.feedback.tags.push(tag); this.save(); }
  setNotes(e: LogEntry, notes: string) { e.feedback.notes = notes; this.save(true); }
  clear() { this.entries = []; this.current = null; this.recEntry = null; void this.recorder.stop(); void ClipStore.prune([]); this.save(); }

  report(onlyLast = false, one?: LogEntry): string {
    const list = one ? [one] : onlyLast ? this.entries.slice(-1) : this.entries;
    return JSON.stringify({ report: "DJ Tool transition log", createdAt: new Date().toISOString(), analysisVersion: ANALYSIS_VERSION, entries: list }, null, 1);
  }
}

const round1 = (v: number | null) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
