// Transition log: a record of every Automix blend (the plan, both tracks, the timing measured while it ran) plus the user's
// rating, tags, notes and "flag" moments, so feedback can be sent as one accurate JSON report.

import type { Automix } from "./automix";
import { downbeatConfirmed } from "./analysis";
import { ANALYSIS_VERSION } from "./library/types";
import { camelot } from "./key";
import type { Deck } from "./engine";
import type { Plan } from "./mixplan";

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
  private nextId = 1;
  onChange: (() => void) | null = null;

  constructor() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) { this.entries = JSON.parse(raw) as LogEntry[]; this.nextId = Math.max(0, ...this.entries.map((e) => e.id)) + 1; }
    } catch { this.entries = []; }
  }

  private save(quiet = false) {
    try { localStorage.setItem(KEY, JSON.stringify(this.entries.slice(-CAP))); } catch { /* storage full or blocked: the log still works for this session */ }
    if (!quiet) this.onChange?.();
  }

  /** A blend was armed: take the snapshot of the plan and both tracks. */
  begin(plan: Plan, out: Deck, inn: Deck) {
    if (!out.analysis || !inn.analysis) return;
    this.finalise("cancelled");
    const e: LogEntry = {
      id: this.nextId++, at: new Date().toISOString(), analysisVersion: ANALYSIS_VERSION,
      plan: JSON.parse(JSON.stringify(plan)),
      out: snap(out, out.label, plan.outStart), inn: snap(inn, inn.label, plan.inStart),
      bpmGap: +Math.abs(out.analysis.bpm * out.rate - inn.analysis.bpm).toFixed(2),
      result: { outcome: "armed", alignMs: null, liveLagMs: null, liveFixes: 0, maxPhaseErrMs: null, medianPhaseErrMs: null },
      samples: [], flags: [], feedback: { rating: null, tags: [], notes: "" },
    };
    this.entries.push(e); this.entries = this.entries.slice(-CAP);
    this.current = e; this.outDeck = out; this.innDeck = inn; this.lastSample = 0;
    this.save();
  }

  /** Called every frame: sample the running blend about twice a second. */
  tick(am: Automix | null, now: number) {
    const e = this.current;
    if (!e) return;
    if (!am || !am.active) { this.finalise(am && am.progress > 0.97 ? "completed" : e.samples.length && (e.samples[e.samples.length - 1].progress > 0.97) ? "completed" : "cancelled"); return; }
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
    this.save();
  }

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
  clear() { this.entries = []; this.current = null; this.save(); }

  report(onlyLast = false): string {
    const list = onlyLast ? this.entries.slice(-1) : this.entries;
    return JSON.stringify({ report: "DJ Tool transition log", createdAt: new Date().toISOString(), analysisVersion: ANALYSIS_VERSION, entries: list }, null, 1);
  }
}

const round1 = (v: number | null) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
