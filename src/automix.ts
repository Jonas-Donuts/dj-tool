// Runs a planned transition on two decks: arms the incoming deck, starts it on the planned bar,
// then automates EQ, faders, filter, FX and stems across the blend and tidies up afterwards.

import type { Deck, Mixer } from "./engine";
import type { Plan } from "./mixplan";
import type { FxSlot, FxType } from "./fx";
import type { StemName } from "./stems/protocol";
import { measureLag } from "./beatlock";
import { localBpm } from "./analysis";

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
/** 0 before a, 1 after b, smooth in between */
const ramp = (p: number, a: number, b: number) => { const x = clamp01((p - a) / (b - a)); return x * x * (3 - 2 * x); };
const lerp = (a: number, b: number, x: number) => a + (b - a) * x;
const KILL = -26;

interface FxSaved { type: FxType; amount: number; division: number; on: boolean }

export class Automix {
  state: "idle" | "armed" | "running" = "idle";
  plan: Plan | null = null;
  out: Deck | null = null;
  inn: Deck | null = null;
  progress = 0;
  /** Last audio-based beat correction in ms (null = none applied). */
  alignMs: number | null = null;
  /** how long (in beats) to glide the new track back to its own tempo once the old one is gone; 0 = stay matched */
  rampBackBeats = 8;
  onFinish: ((p: Plan) => void) | null = null;

  private mixer: Mixer;
  private vOut = 0.9;
  private vIn = 0.9;
  private vOutBase = 0.9;
  private vInMuted = false;
  private vOutMuted = false;
  private bridgeMuted = false;
  private drumsHeld = false;
  private outDrumsMuted = false;
  private outRate0 = 1;
  private inStarted = false;
  /** Last live (audio-output) lag measurement in ms and how many corrections were applied this blend. */
  liveLagMs: number | null = null;
  liveFixes = 0;
  private inT0 = 0;
  private lastLock = 0;
  private unsettled = 0;
  private loopOn = false;
  private loopDone = false;
  private fxSaved: FxSaved | null = null;

  constructor(mixer: Mixer) { this.mixer = mixer; }

  get active() { return this.state !== "idle"; }

  /** Prepare the incoming deck (tempo matched, positioned at the entry bar, muted) and wait for the start bar. */
  arm(plan: Plan, out: Deck, inn: Deck) {
    if (this.active) this.cancel();
    this.plan = plan; this.out = out; this.inn = inn;
    this.vOutBase = out.volume; this.vOut = out.volume; this.vIn = Math.max(0.6, inn.volume);
    // keep perceived loudness steady: trim the new track toward the old one's level (cap at full volume, take the rest off the old track)
    const r = Math.pow(10, plan.trimDb / 20);
    const gIn = Math.min(r, 1 / this.vIn);
    this.vIn = this.vIn * gIn; this.vOut = this.vOut * (gIn / r);
    this.vInMuted = false; this.vOutMuted = false; this.bridgeMuted = false; this.drumsHeld = false; this.outDrumsMuted = false;
    this.outRate0 = out.rate;
    if (plan.tempoMode === "ramp") { out.disableSync(); out.ramp = null; }
    // tempos meet in the middle: the playing deck glides before the blend, so it needs key lock too
    if (plan.meet) { out.disableSync(); out.ramp = null; void out.setKeyLock(true).catch(() => { /* SoundTouch unavailable: the glide then also moves the pitch */ }); }
    void this.mixer.ensureTaps();
    this.liveLagMs = null; this.liveFixes = 0; this.lastLock = 0; this.unsettled = 0;
    this.inStarted = false; this.loopOn = false; this.loopDone = false; this.progress = 0;
    this.mixer.setCrossfader(0.5);
    const slot = out.fx[0];
    this.fxSaved = { type: slot.type, amount: slot.amount, division: slot.division, on: slot.on };

    inn.pause();
    inn.exitLoop(false);
    inn.disableSync();
    inn.setTempoPercent((plan.rate - 1) * 100);
    inn.seek(plan.inStart);
    inn.setVolume(0);
    // key lock keeps the pitch while the tempo moves; the planner may also ask for a semitone shift
    if (Math.abs(plan.rate - 1) > 0.002 || plan.keyShift) void (async () => { try { await inn.setKeyLock(true); await inn.setPitchSemis(plan.keyShift ?? 0); } catch { /* SoundTouch unavailable: play unlocked */ } })();
    inn.setEq("low", KILL); inn.setEq("mid", 0); inn.setEq("high", 0);
    inn.setFilter(plan.style === "filter-echo" ? -0.85 : 0);
    if (plan.introLoop && inn.stems && !plan.mutesIncomingVocal) { inn.setStemMuted("vocals" as StemName, true); this.vInMuted = true; }
    if (plan.mutesIncomingVocal && inn.stems) { inn.setStemMuted("vocals" as StemName, true); this.vInMuted = true; }
    if (plan.keyBridge && inn.stems) { inn.setStemMuted("vocals" as StemName, true); inn.setStemMuted("other" as StemName, true); this.bridgeMuted = true; this.vInMuted = true; }
    if (plan.drumHandoff && inn.stems) { inn.setStemMuted("drums" as StemName, true); this.drumsHeld = true; }
    this.state = "armed";
  }

  cancel() {
    if (!this.active) return;
    this.cleanup(false);
  }

  /** Call every frame. */
  tick() {
    const plan = this.plan, out = this.out, inn = this.inn;
    if (!this.active || !plan || !out || !inn) return;
    if (!out.playing) { if (this.state === "running" && this.progress > 0.02) this.finish(); else if (this.state === "running") this.cleanup(false); return; }
    const pos = out.position;
    const span = plan.outEnd - plan.outStart;
    if (this.state === "armed") {
      const m = plan.meet;
      if (m && out.analysis) {
        const preSec = m.preBeats / (localBpm(out.analysis, plan.outStart) / 60);
        const t0 = plan.outStart - preSec;
        if (pos >= t0 && pos < plan.outStart) { const q = clamp01((pos - t0) / preSec); out.setRate(lerp(this.outRate0, m.outRate, q * q * (3 - 2 * q))); }
      }
      if (pos < plan.outStart - 0.01) return;
      if (m) out.setRate(m.outRate);
      this.state = "running";
    }
    const p = clamp01((pos - plan.outStart) / span);
    this.progress = p;
    // tempo bridge: the old track's tempo glides to the new one's inside the breakdown (position-based, so it follows the bar grid)
    if (plan.tempoMode === "ramp" && plan.outRateTarget !== null && plan.rampEndBar !== null && !this.inStarted) {
      const endPos = plan.outStart + (plan.rampEndBar / (plan.beats / 4)) * span;
      const q = clamp01((pos - plan.outStart) / Math.max(0.5, endPos - plan.outStart));
      out.setRate(lerp(this.outRate0, plan.outRateTarget, q * q * (3 - 2 * q)));
    }
    if (!this.inStarted && pos >= plan.outStart + plan.inDelay - 0.01) {
      this.inStarted = true;
      if (plan.tempoMode === "ramp" && plan.outRateTarget !== null) out.setRate(plan.outRateTarget);
      inn.play();
      this.inT0 = this.mixer.clock();
      if (plan.tempoMode !== "reset") {
        inn.enableSync(out);
        this.alignMs = inn.alignToAudio(out);
      }
    }
    this.apply(plan, p, out, inn);
    this.liveLock(out, inn);
    if (p >= 1) this.finish();
  }

  private apply(plan: Plan, p: number, out: Deck, inn: Deck) {
    const slot: FxSlot = out.fx[0];
    // Every transition is EQ- and filter-driven: the new deck is open from the start (bass killed, high-pass sweeping open) and the
    // old deck leaves band by band. Faders never do the work, so there is no fade in/out and no dip. The old fader closes only once it is inaudible.
    const closeOut = (from: number) => out.setVolume(this.vOut * (1 - ramp(p, from, 1)));
    switch (plan.style) {
      case "bass-swap": {
        inn.setVolume(this.vIn);
        inn.setFilter(0.6 * (1 - ramp(p, 0, 0.5)));
        const swap = ramp(p, 0.5, 0.53);
        inn.setEq("low", lerp(KILL, 0, swap));
        out.setEq("low", lerp(0, KILL, swap));
        out.setEq("mid", lerp(0, KILL, ramp(p, 0.5, 0.93)));
        out.setEq("high", lerp(0, KILL, ramp(p, 0.6, 0.95)));
        closeOut(0.97);
        break;
      }
      case "instrumental-layer": {
        // The new song's instrumental sits under the old chorus with its bass and low mids held out (high-passed and cut), so the old
        // vocal and bass stay clean. The old chorus plays to its end; only in its last bar does the bass swap and the old song leave.
        const bars = plan.beats / 4;
        const swapAt = bars >= 4 ? (bars - 1) / bars : 0.75;
        inn.setVolume(this.vIn);
        inn.setFilter(0.6 * (1 - ramp(p, swapAt - 0.02, swapAt + 0.08)));
        const swap = ramp(p, swapAt, swapAt + 0.02);
        inn.setEq("low", lerp(KILL, 0, swap));
        out.setEq("low", lerp(0, KILL, swap));
        out.setEq("mid", lerp(0, KILL, ramp(p, swapAt + 0.03, 0.99)));
        out.setEq("high", lerp(0, KILL, ramp(p, swapAt + 0.02, 0.99)));
        closeOut(0.99);
        break;
      }
      case "filter-echo": {
        out.setFilter(0.9 * ramp(p, 0, 0.8));
        if (p >= 0.3 && slot.type !== "echo") { slot.setType("echo"); slot.setDivision(1); slot.setOn(true); }
        if (slot.type === "echo") slot.setAmount(lerp(0.2, 0.7, ramp(p, 0.3, 0.9)));
        inn.setVolume(this.vIn);
        inn.setFilter(lerp(0.7, 0, ramp(p, 0, 0.6)));
        inn.setEq("low", lerp(KILL, 0, ramp(p, 0.45, 0.6)));
        // old track's bands go out at the end; the echo tail keeps ringing because the fader stays open
        const k = ramp(p, 0.8, 0.95);
        out.setEq("low", lerp(0, KILL, ramp(p, 0.45, 0.55)));
        out.setEq("mid", lerp(0, KILL, k));
        out.setEq("high", lerp(0, KILL, k));
        break;
      }
      case "quick-cut": {
        if (p >= 0.3 && slot.type !== "echo") { slot.setType("echo"); slot.setDivision(0.5); slot.setAmount(0.65); slot.setOn(true); }
        const cut = plan.span01 ?? 0.5;
        inn.setEq("low", p >= cut ? 0 : KILL);
        inn.setVolume(this.vIn);
        // the old track is cut with its EQ at the hit; its echo keeps ringing out under the new track
        if (p >= cut) { out.setEq("low", KILL); out.setEq("mid", KILL); out.setEq("high", KILL); }
        break;
      }
      case "tempo-bridge": {
        const s0 = plan.span01;
        inn.setVolume(p < s0 ? 0 : this.vIn);
        inn.setFilter(0.5 * (1 - ramp(p, s0, s0 + 0.1)));
        const swap = ramp(p, s0 + 0.1, s0 + 0.13);
        inn.setEq("low", lerp(KILL, 0, swap));
        out.setEq("low", lerp(0, KILL, swap));
        out.setEq("mid", lerp(0, KILL, ramp(p, s0 + 0.13, 0.95)));
        out.setEq("high", lerp(0, KILL, ramp(p, s0 + 0.13, 0.95)));
        closeOut(0.97);
        break;
      }
    }
    this.voiceAndLanes(plan, p, out, inn);
  }

  /** One voice at a time, clear mid-range lanes, drums-only bridge, and steady overall level. */
  private voiceAndLanes(plan: Plan, p: number, out: Deck, inn: Deck) {
    const bars = plan.beats / 4;
    const barsEl = p * bars;
    this.introLoopStep(plan, barsEl, out, inn);
    // drum hand-off: two different grooves never run together; at the midpoint the new drums replace the old ones on the downbeat
    if (plan.drumHandoff && p >= 0.5) {
      if (this.drumsHeld && inn.stems) { inn.setStemMuted("drums" as StemName, false); this.drumsHeld = false; }
      if (!this.outDrumsMuted && out.stems) { out.setStemMuted("drums" as StemName, true); this.outDrumsMuted = true; }
    }
    // vocal hand-off: the new voice is released once the old one is done
    if (this.vInMuted && inn.stems && !this.bridgeMuted && plan.handoffBar !== null && barsEl >= plan.handoffBar) {
      inn.setStemMuted("vocals" as StemName, false); this.vInMuted = false;
    }
    // drums-only bridge when keys clash: melody and vocal join once the old track is nearly gone
    if (this.bridgeMuted && inn.stems && p >= 0.85) {
      inn.setStemMuted("other" as StemName, false); this.bridgeMuted = false;
      if (plan.handoffBar === null || barsEl >= plan.handoffBar) { inn.setStemMuted("vocals" as StemName, false); this.vInMuted = false; }
    }
    if (this.vInMuted && !this.bridgeMuted && inn.stems && plan.handoffBar === null) { inn.setStemMuted("vocals" as StemName, false); this.vInMuted = false; }
    // the old voice yields when only the playing track has stems
    if (!this.vOutMuted && out.stems && plan.outVocalMuteBar !== null && barsEl >= plan.outVocalMuteBar) {
      out.setStemMuted("vocals" as StemName, true); this.vOutMuted = true;
    }
    // mid-range lane: the new track keeps its mids low until the hand-off point, then the old track's mids give way
    if (plan.style !== "quick-cut") {
      const layer = plan.style === "instrumental-layer";
      const mp = layer ? Math.max(0.5, (bars - 1) / bars + 0.03) : plan.handoffBar !== null ? Math.max(0.15, Math.min(0.85, plan.handoffBar / bars)) : 0.5;
      inn.setEq("mid", lerp(layer ? -9 : -6, 0, layer ? ramp(p, mp - 0.03, mp + 0.07) : ramp(p, mp - 0.08, mp + 0.1)));
    }
    // both faders up must not sound louder than one: shave the overlap by up to ~2 dB
    const a = this.vIn > 0 ? inn.volume / this.vIn : 0, b = clamp01(1 + out.eqDb.mid / 20) * (this.vOut > 0 ? out.volume / this.vOut : 0);
    const k = 1 - 0.2 * Math.min(1, a, b);
    inn.setVolume(inn.volume * k); out.setVolume(out.volume * k);
  }

  /**
   * Beat lock from the real output: every few seconds, cross-correlate what both decks are actually sending out and feed the
   * measured offset into the sync bias, so the smooth tempo nudge pulls the kicks together. Skipped in loops and when the
   * correlation is not clear (sparse intros, breakdowns).
   */
  private liveLock(out: Deck, inn: Deck) {
    if (!this.inStarted || !out.tap || !inn.tap || inn.loop || !inn.syncTo || !inn.analysis) return;
    const t = this.mixer.clock();
    // only measure once the sync nudge has settled for the whole window; otherwise the average includes the move itself and we would overshoot
    const pe = inn.phaseErrorMs(out);
    if (pe === null || Math.abs(pe) > 15) { this.unsettled = t; return; }
    if (t - this.inT0 < 3.5 || t - this.unsettled < 3.3 || t - this.lastLock < 1.5) return;
    this.lastLock = t;
    const period = 60000 / Math.max(60, out.bpm);
    const r = measureLag(out.tap, inn.tap, 3000, period);
    if (!r || r.confidence < 4) return;
    this.liveLagMs = r.lagMs;
    if (Math.abs(r.lagMs) < 4) return;
    inn.syncBias += ((Math.max(-120, Math.min(120, r.lagMs)) / 1000) * inn.rate) / (60 / localBpm(inn.analysis, inn.position));
    this.liveFixes++;
    this.unsettled = t;
  }

  /** Short intro: loop its last bars under the chorus (vocals held back), then release on the planned bar and drop onto the verse. */
  private introLoopStep(plan: Plan, barsEl: number, out: Deck, inn: Deck) {
    const L = plan.introLoop;
    if (!L || this.loopDone) return;
    if (!this.loopOn && inn.position >= L.loopStart - 0.001) {
      inn.enterLoop(L.loopStart, L.resumeAt);
      this.loopOn = true;
    }
    if (barsEl >= L.releaseBar - 1e-6) {
      const barDur = (plan.outEnd - plan.outStart) / (plan.beats / 4);
      const late = Math.max(0, out.position - (plan.outStart + L.releaseBar * barDur));
      inn.exitLoop(false);
      inn.seek(L.resumeAt + late * inn.rate);
      this.loopDone = true;
    }
  }

  private finish() {
    const plan = this.plan!;
    this.cleanup(true);
    this.onFinish?.(plan);
  }

  /** Restore both decks. `completed` = the incoming deck keeps playing as the new main track. */
  private cleanup(completed: boolean) {
    const out = this.out, inn = this.inn;
    const rampedOut = this.plan?.tempoMode === "ramp";
    if (out) {
      out.pause();
      out.seek(out.cuePoint);
      out.setEq("low", 0); out.setEq("mid", 0); out.setEq("high", 0);
      out.setFilter(0);
      out.setVolume(this.vOutBase);
      if (this.vOutMuted && out.stems) out.setStemMuted("vocals" as StemName, false);
      if (this.outDrumsMuted && out.stems) out.setStemMuted("drums" as StemName, false);
      if (rampedOut || this.plan?.meet) out.setRate(this.outRate0);
      const slot = out.fx[0], s = this.fxSaved;
      if (s) { slot.setType(s.type); slot.setAmount(s.amount); slot.setDivision(s.division); slot.setOn(s.on); }
    }
    if (inn) {
      inn.setEq("low", 0); inn.setEq("mid", 0); inn.setEq("high", 0);
      inn.setFilter(0);
      inn.setVolume(this.vIn);
      if (inn.stems) for (const n of ["vocals", "other", "bass", "drums"] as StemName[]) if (inn.stemMuted[n]) inn.setStemMuted(n, false);
      inn.disableSync();
      if (completed && this.rampBackBeats > 0) inn.returnToNative(this.rampBackBeats);
      else if (!completed) { inn.pause(); }
    }
    this.state = "idle";
    this.progress = 0;
    this.out = null; this.inn = null;
  }
}
