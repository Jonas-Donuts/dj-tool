// Runs a planned transition on two decks: arms the incoming deck, starts it on the planned bar,
// then automates EQ, faders, filter, FX and stems across the blend and tidies up afterwards.

import type { Deck, Mixer } from "./engine";
import type { Plan } from "./mixplan";
import type { FxSlot, FxType } from "./fx";
import type { StemName } from "./stems/protocol";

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
    this.inStarted = false; this.progress = 0;
    this.mixer.setCrossfader(0.5);
    const slot = out.fx[0];
    this.fxSaved = { type: slot.type, amount: slot.amount, division: slot.division, on: slot.on };

    inn.pause();
    inn.exitLoop(false);
    inn.disableSync();
    inn.setTempoPercent((plan.rate - 1) * 100);
    inn.seek(plan.inStart);
    inn.setVolume(0);
    inn.setEq("low", KILL); inn.setEq("mid", 0); inn.setEq("high", 0);
    inn.setFilter(plan.style === "filter-echo" ? -0.85 : 0);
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
      if (pos < plan.outStart - 0.01) return;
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
      if (plan.tempoMode !== "reset") {
        inn.enableSync(out);
        this.alignMs = inn.alignToAudio(out);
      }
    }
    this.apply(plan, p, out, inn);
    if (p >= 1) this.finish();
  }

  private apply(plan: Plan, p: number, out: Deck, inn: Deck) {
    const slot: FxSlot = out.fx[0];
    switch (plan.style) {
      case "bass-swap": {
        inn.setVolume(this.vIn * Math.sin(ramp(p, 0, 0.25) * Math.PI / 2));
        const swap = ramp(p, 0.5, 0.53);
        inn.setEq("low", lerp(KILL, 0, swap));
        out.setEq("low", lerp(0, KILL, swap));
        out.setEq("mid", lerp(0, -10, ramp(p, 0.5, 1)));
        out.setEq("high", lerp(0, KILL, ramp(p, 0.6, 1)));
        out.setVolume(this.vOut * (1 - ramp(p, 0.78, 1)));
        break;
      }
      case "instrumental-layer": {
        inn.setVolume(this.vIn * Math.sin(ramp(p, 0, 0.3) * Math.PI / 2));
        const swap = ramp(p, 0.5, 0.53);
        inn.setEq("low", lerp(KILL, 0, swap));
        out.setEq("low", lerp(0, KILL, swap));
        out.setEq("mid", lerp(0, -8, ramp(p, 0.5, 1)));
        out.setEq("high", lerp(0, -14, ramp(p, 0.4, 1)));
        out.setVolume(this.vOut * (1 - ramp(p, 0.72, 1)));
        break;
      }
      case "filter-echo": {
        // reset variant: the new track lands at span01 on its own tempo, so the old one is gone just before; u re-times the new track's automation
        const s0 = plan.tempoMode === "reset" ? plan.span01 : 0;
        const u = clamp01((p - s0) / Math.max(0.01, 1 - s0));
        out.setFilter(0.9 * ramp(p, 0, plan.tempoMode === "reset" ? s0 : 0.8));
        if (p >= 0.3 && slot.type !== "echo") { slot.setType("echo"); slot.setDivision(1); slot.setOn(true); }
        if (slot.type === "echo") slot.setAmount(lerp(0.2, 0.7, ramp(p, 0.3, 0.9)));
        out.setVolume(this.vOut * (1 - (plan.tempoMode === "reset" ? ramp(p, s0 - 0.1, s0 + 0.02) : ramp(p, 0.8, 1))));
        inn.setVolume(p < s0 ? 0 : this.vIn * Math.sin(ramp(u, 0, 0.35) * Math.PI / 2));
        inn.setEq("low", lerp(KILL, 0, ramp(u, 0.4, 0.6)));
        inn.setFilter(lerp(-0.85, 0, ramp(u, 0, 0.6)));
        break;
      }
      case "quick-cut": {
        if (p >= 0.3 && slot.type !== "echo") { slot.setType("echo"); slot.setDivision(0.5); slot.setAmount(0.65); slot.setOn(true); }
        const cut = plan.span01 ?? 0.5;
        inn.setEq("low", p >= cut ? 0 : KILL);
        inn.setVolume(p >= cut ? this.vIn : 0);
        out.setVolume(this.vOut * (1 - (plan.tempoMode === "reset" ? ramp(p, cut - 0.05, cut + 0.08) : ramp(p, cut, Math.min(1, cut + 0.35)))));
        break;
      }
      case "tempo-bridge": {
        const s0 = plan.span01;
        inn.setVolume(p < s0 ? 0 : this.vIn * Math.sin(ramp(p, s0, s0 + 0.1) * Math.PI / 2));
        const swap = ramp(p, s0 + 0.1, s0 + 0.13);
        inn.setEq("low", lerp(KILL, 0, swap));
        out.setEq("low", lerp(0, KILL, swap));
        out.setEq("high", lerp(0, KILL, ramp(p, s0 + 0.13, 1)));
        out.setVolume(this.vOut * (1 - ramp(p, 0.86, 1)));
        break;
      }
    }
    this.voiceAndLanes(plan, p, out, inn);
  }

  /** One voice at a time, clear mid-range lanes, drums-only bridge, and steady overall level. */
  private voiceAndLanes(plan: Plan, p: number, out: Deck, inn: Deck) {
    const bars = plan.beats / 4;
    const barsEl = p * bars;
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
      const mp = plan.handoffBar !== null ? Math.max(0.15, Math.min(0.85, plan.handoffBar / bars)) : 0.5;
      inn.setEq("mid", lerp(-6, 0, ramp(p, mp - 0.08, mp + 0.1)));
      out.setEq("mid", lerp(0, -10, ramp(p, mp, Math.min(1, mp + 0.4))));
    }
    // both faders up must not sound louder than one: shave the overlap by up to ~2 dB
    const a = this.vIn > 0 ? inn.volume / this.vIn : 0, b = this.vOut > 0 ? out.volume / this.vOut : 0;
    const k = 1 - 0.2 * Math.min(1, a, b);
    inn.setVolume(inn.volume * k); out.setVolume(out.volume * k);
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
      if (rampedOut) out.setRate(this.outRate0);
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
