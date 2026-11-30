// Automix panel: suggestions for the playing deck, a harmonic queue, and the controls that run or cancel a blend.

import { Automix } from "./automix";
import { Mixer, type Deck } from "./engine";
import { downbeatConfirmed } from "./analysis";
import { MAX_BPM_GAP, fallbackPlan, GENRE_INFO, genreOf, harmonizeOrder, orderCost, pairFit, planTransitions, STYLE_INFO, topSuggestions, type Genre, type GenreChoice, type Plan, type Style, type TrackProfile } from "./mixplan";
import { analyze, type Groove } from "./analysis";
import { camelot, detectKey, keyName, type KeyInfo } from "./key";
import { analyzeStructure } from "./sections";
import { Reviewer } from "./clip";
import type { Moment } from "./clip";
import { TransitionLog, FEEDBACK_TAGS, type FeedbackTag } from "./translog";
import type { Mark } from "./waveform";

type Label = "A" | "B";
const STYLES = Object.keys(STYLE_INFO) as Style[];
const fmt = (t: number) => `${Math.floor(Math.max(0, t) / 60)}:${String(Math.floor(Math.max(0, t) % 60)).padStart(2, "0")}`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

export interface QueueItem {
  id: number;
  name: string;
  file?: File;
  song?: number; // index into the built-in demo songs
  bpm: number;
  key: KeyInfo | null;
  energy: number;
  duration: number;
  groove?: Groove;
  genre?: Genre;
  state: "analyzing" | "ready" | "error";
}

export interface AutomixApi {
  ensureMixer(): Mixer;
  deckOf(l: Label): Deck;
  profile(l: Label): TrackProfile | null;
  loadFile(l: Label, f: File): Promise<void>;
  loadSong(l: Label, idx: number): Promise<void>;
  /** decode + analyse a file without loading it on a deck */
  analyzeFile(f: File): Promise<{ name: string; bpm: number; key: KeyInfo | null; energy: number; duration: number; groove?: Groove; genre?: Genre }>;
  songInfo(idx: number): Promise<{ name: string; bpm: number; key: KeyInfo | null; energy: number; duration: number; groove?: Groove; genre?: Genre }>;
  songNames: string[];
  /** copy a deck's mixer state to the on-screen controls */
  reflect(l: Label): void;
  /** the header text area that doubles as the coach line */
  coach: HTMLElement;
}

export class AutomixUI {
  automix: Automix | null = null;
  mode: "suggest" | "auto" = "suggest";
  styles = new Set<Style>(STYLES);
  beats: "auto" | 16 | 32 = "auto";
  genre: GenreChoice = "auto";
  autoHarmonize = false;
  harmMsg = "";
  queue: QueueItem[] = [];
  queueRun = false;
  qIndex = 0;
  plans: Plan[] = [];
  sel = 0;
  pair: { out: Label; inn: Label } | null = null;
  status = "";
  private deckTrack: Record<Label, number> = { A: -1, B: -1 };
  private loading: Record<Label, boolean> = { A: false, B: false };
  private el: HTMLElement;
  private api: AutomixApi;
  private nextId = 1;
  private lastPlan = 0;
  private sig = "";
  private qSig = "";
  readonly log = new TransitionLog();
  private review = new Reviewer();
  private viewId: number | null = null;
  private logDirty = false;
  private noAudio = new Set<number>();

  constructor(api: AutomixApi) {
    this.api = api;
    this.el = document.createElement("aside");
    this.el.className = "amx";
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="amx-head"><b>AUTOMIX</b><span class="amx-status" id="amxStatus"></span><button class="small" id="amxClose" title="Close the Automix panel">✕</button></div>
      <div class="amx-body">
        <div class="amx-sec">
          <div class="amx-row">
            <span class="mini">MODE</span>
            <button class="small mode on" id="amxSuggest" title="Only suggest transitions. You mix by hand, or press RUN on a suggestion.">SUGGEST</button>
            <button class="small mode" id="amxAuto" title="Run the best transition automatically when the playing track reaches its mix-out point.">AUTO-MIX</button>
          </div>
          <div class="amx-row">
            <span class="mini">BLEND</span>
            <select id="amxBeats" title="Length of the overlap in beats"><option value="auto">Auto length</option><option value="16">16 beats</option><option value="32">32 beats</option></select>
            <select id="amxGenre" title="Feel of the music: decides blend length and which transition styles are favoured">${(Object.keys(GENRE_INFO) as GenreChoice[]).map((g) => `<option value="${g}">${esc(GENRE_INFO[g].label)}</option>`).join("")}</select>
            <select id="amxRamp" title="After a blend, return the new track to its own tempo over this many beats"><option value="0">Stay matched</option><option value="8" selected>Return in 8 counts</option><option value="16">Return in 16 counts</option><option value="32">Return in 32 counts</option></select>
          </div>
          <div class="amx-row">
            <span class="mini">STRETCH</span>
            <select id="amxStretch" title="How tempo changes keep the pitch. If a blend sounds smeared or watery, try another and compare.">${Object.entries(Mixer.ENGINES).map(([k, v]) => `<option value="${k}" ${(() => { try { return (localStorage.getItem("djtool.stretch") ?? "soundtouch") === k; } catch { return k === "soundtouch"; } })() ? "selected" : ""}>${esc(v.label)}</option>`).join("")}</select>
          </div>
          <div class="amx-row amx-styles">${STYLES.map((s) => `<label title="${esc(STYLE_INFO[s].blurb)}"><input type="checkbox" data-style="${s}" checked /> ${STYLE_INFO[s].label}</label>`).join("")}</div>
        </div>
        <div class="amx-sec">
          <div class="amx-title">SUGGESTED TRANSITIONS</div>
          <div id="amxPlans" class="amx-plans"></div>
        </div>
        <div class="amx-sec">
          <div class="amx-title">TRANSITION LOG <span class="mini">your feedback, saved with every detail of the blend</span></div>
          <div id="amxLog" class="amx-log"></div>
        </div>
        <div class="amx-sec">
          <div class="amx-title">QUEUE <span class="mini">drop files here or use ADD</span></div>
          <div class="amx-row">
            <button class="small" id="qAdd" title="Add audio files to the queue">+ ADD FILES</button>
            <button class="small" id="qDemo" title="Add the three built-in demo songs (with exact stems)">+ DEMO SONGS</button>
            <button class="small" id="qHarm" title="Reorder the queue so neighbouring tracks share keys and tempo and the energy changes gradually">HARMONIZE</button>
            <button class="small" id="qClear" title="Remove all tracks from the queue">CLEAR</button>
            <label class="amx-auto" title="Reorder the queue by itself whenever a track finishes analysing (the playing track and the one before it stay put)"><input type="checkbox" id="qAuto" /> Auto-harmonize</label>
            <input type="file" id="qFile" accept="audio/*" multiple hidden />
          </div>
          <div class="amx-row"><button class="small amx-go" id="qPlay" title="Load the first track, start it, and mix through the whole queue automatically">▶ PLAY QUEUE (AUTO-MIX)</button><button class="small" id="qStop" title="Stop auto-mixing the queue (the current track keeps playing)">STOP</button></div>
          <div id="qMsg" class="qmsg" aria-live="polite"></div>
          <div id="qList" class="qlist"></div>
        </div>
      </div>`;
    document.body.appendChild(this.el);
    this.wire();
    this.$<HTMLSelectElement>("amxStretch").onchange = (e) => void this.api.ensureMixer().setEngine((e.target as HTMLSelectElement).value as keyof typeof Mixer.ENGINES);
    this.log.onChange = () => this.renderLog();
    this.$("amxLog").addEventListener("focusout", () => setTimeout(() => { if (this.logDirty && !this.typing()) this.renderLog(); }, 0));
    this.renderLog();
  }

  private $ = <T extends HTMLElement>(id: string) => this.el.querySelector(`#${id}`) as T;

  toggle() { this.el.hidden = !this.el.hidden; }
  get open() { return !this.el.hidden; }

  private wire() {
    this.$("amxClose").onclick = () => (this.el.hidden = true);
    this.$("amxSuggest").onclick = () => this.setMode("suggest");
    this.$("amxAuto").onclick = () => this.setMode("auto");
    this.$<HTMLSelectElement>("amxBeats").onchange = (e) => { const v = (e.target as HTMLSelectElement).value; this.beats = v === "auto" ? "auto" : (parseInt(v, 10) as 16 | 32); this.lastPlan = 0; };
    this.$<HTMLSelectElement>("amxGenre").onchange = (e) => { this.genre = (e.target as HTMLSelectElement).value as GenreChoice; this.lastPlan = 0; };
    this.$<HTMLInputElement>("qAuto").onchange = (e) => { this.autoHarmonize = (e.target as HTMLInputElement).checked; this.harmMsg = this.autoHarmonize ? "Auto-harmonize is on: the queue reorders itself as tracks are added." : "Auto-harmonize is off."; if (this.autoHarmonize) this.harmonize(true); else this.renderQueue(true); };
    this.$<HTMLSelectElement>("amxRamp").onchange = (e) => { if (this.automix) this.automix.rampBackBeats = parseInt((e.target as HTMLSelectElement).value, 10); this.rampBack = parseInt((e.target as HTMLSelectElement).value, 10); };
    this.el.querySelectorAll<HTMLInputElement>("[data-style]").forEach((c) => (c.onchange = () => { c.checked ? this.styles.add(c.dataset.style as Style) : this.styles.delete(c.dataset.style as Style); this.lastPlan = 0; }));
    this.$("qAdd").onclick = () => this.$<HTMLInputElement>("qFile").click();
    this.$<HTMLInputElement>("qFile").onchange = (e) => { const f = (e.target as HTMLInputElement).files; if (f) this.addFiles([...f]); (e.target as HTMLInputElement).value = ""; };
    this.$("qDemo").onclick = () => this.api.songNames.forEach((_, i) => this.addSong(i));
    this.$("qHarm").onclick = () => this.harmonize(false);
    this.$("qClear").onclick = () => { this.queue = []; this.queueRun = false; this.qIndex = 0; this.deckTrack = { A: -1, B: -1 }; this.renderQueue(true); };
    this.$("qPlay").onclick = () => void this.playQueue();
    this.$("qStop").onclick = () => { this.queueRun = false; this.setMode("suggest"); this.status = "Queue auto-mix stopped"; };
    this.el.addEventListener("dragover", (e) => e.preventDefault());
    this.el.addEventListener("drop", (e) => { e.preventDefault(); e.stopPropagation(); this.addFiles([...(e.dataTransfer?.files ?? [])]); });
  }

  private rampBack = 8;

  setMode(m: "suggest" | "auto") {
    this.mode = m;
    this.$("amxSuggest").classList.toggle("on", m === "suggest");
    this.$("amxAuto").classList.toggle("on", m === "auto");
  }

  // ---------- queue ----------
  async addFiles(files: File[]) {
    for (const f of files.filter((x) => x.type.startsWith("audio/") || /\.(mp3|wav|flac|ogg|m4a|aac|aif|aiff|opus)$/i.test(x.name))) {
      const item: QueueItem = { id: this.nextId++, name: f.name.replace(/\.[a-z0-9]{2,5}$/i, ""), file: f, bpm: 0, key: null, energy: 0, duration: 0, state: "analyzing" };
      this.queue.push(item);
      this.renderQueue(true);
      try { Object.assign(item, await this.api.analyzeFile(f), { state: "ready" }); } catch { item.state = "error"; }
      if (this.autoHarmonize) this.harmonize(true);
      this.renderQueue(true);
    }
  }

  async addSong(idx: number) {
    const item: QueueItem = { id: this.nextId++, name: this.api.songNames[idx], song: idx, bpm: 0, key: null, energy: 0, duration: 0, state: "analyzing" };
    this.queue.push(item);
    this.renderQueue(true);
    try { Object.assign(item, await this.api.songInfo(idx), { state: "ready" }); } catch { item.state = "error"; }
    if (this.autoHarmonize) this.harmonize(true);
    this.renderQueue(true);
  }

  /** Reorder the not-yet-played part of the queue. `auto` = triggered by the toggle (quiet when nothing changes). */
  harmonize(auto: boolean) {
    // the playing track and the one before it (and a track already loaded on the free deck) stay where they are
    const pinned = this.queueRun ? Math.min(this.queue.length, this.qIndex + 1 + (this.deckTrack.A === this.qIndex + 1 || this.deckTrack.B === this.qIndex + 1 ? 1 : 0)) : 0;
    const head = this.queue.slice(0, pinned);
    const tailAll = this.queue.slice(pinned);
    const rest = tailAll.filter((q) => q.state === "ready");
    const waiting = tailAll.length - rest.length;
    if (rest.length < 3) {
      if (!auto) this.harmMsg = rest.length < 2 ? "Nothing to reorder yet: add at least 3 analysed tracks." : "Only 2 tracks: nothing to reorder. Check the pair note under them instead.";
      this.renderQueue(true);
      return;
    }
    const meta = rest.map((q) => ({ bpm: q.bpm, key: q.key, energy: q.energy, groove: q.groove }));
    const before = rest.map((_, i) => i);
    const order = harmonizeOrder(meta, 0); // the first of the remaining tracks stays first: you choose the opener
    const cb = orderCost(meta, before), ca = orderCost(meta, order);
    const smooth = (c: number) => Math.max(0, Math.min(10, 10 * (1 - c / 1.6)));
    const moved = order.reduce((n, v, i) => n + (v !== before[i] ? 1 : 0), 0);
    const unchanged = moved === 0 || ca >= cb - 1e-6;
    if (unchanged) {
      this.harmMsg = `${auto ? "Auto-harmonize: " : ""}Already the smoothest order I can find (flow ${smooth(cb).toFixed(1)}/10).`;
    } else {
      this.queue = [...head, ...order.map((i) => rest[i]), ...tailAll.filter((q) => q.state !== "ready")];
      this.harmMsg = `${auto ? "Auto-harmonize: " : ""}Reordered ${moved} of ${rest.length} tracks. Flow ${smooth(cb).toFixed(1)} → ${smooth(ca).toFixed(1)} / 10 (key, tempo, groove and energy).${waiting ? ` ${waiting} still analysing.` : ""}`;
    }
    const fin = this.queue.filter((q) => q.state === "ready");
    const blocked: string[] = [];
    for (let i = 1; i < fin.length; i++) if (Math.abs(fin[i].bpm - fin[i - 1].bpm) > MAX_BPM_GAP) blocked.push(`${fin[i - 1].bpm.toFixed(0)} → ${fin[i].bpm.toFixed(0)}: ${Math.abs(fin[i].bpm - fin[i - 1].bpm).toFixed(0)} BPM apart`);
    if (blocked.length) this.harmMsg += ` Blocked (over ${MAX_BPM_GAP} BPM): ${blocked.join("; ")}.`;
    this.status = this.harmMsg;
    this.renderQueue(true);
  }

  private async loadItem(l: Label, idx: number) {
    const item = this.queue[idx];
    if (!item || this.loading[l]) return;
    this.loading[l] = true;
    this.deckTrack[l] = idx;
    try {
      if (item.file) await this.api.loadFile(l, item.file);
      else if (item.song !== undefined) await this.api.loadSong(l, item.song);
    } finally { this.loading[l] = false; }
    this.renderQueue(true);
  }

  async playQueue() {
    const ready = this.queue.filter((q) => q.state === "ready");
    if (!ready.length) { this.status = "Add tracks to the queue first"; return; }
    const m = this.api.ensureMixer();
    await m.resume();
    if (this.automix?.active) this.automix.cancel();
    this.qIndex = 0;
    this.queueRun = true;
    this.setMode("auto");
    this.deckTrack = { A: -1, B: -1 };
    await this.loadItem("A", 0);
    this.api.deckOf("A").play();
    this.status = "Playing the queue with auto-mix";
  }

  // ---------- planning ----------
  private outLabel(): Label | null {
    if (this.automix?.active && this.automix.out) return this.automix.out.label as Label;
    const a = this.api.deckOf("A"), b = this.api.deckOf("B");
    if (a.playing && !b.playing) return "A";
    if (b.playing && !a.playing) return "B";
    return null;
  }

  private refreshPlans() {
    this.lastPlan = performance.now();
    if (this.automix?.active) return;
    const out = this.outLabel();
    if (!out) { this.plans = []; this.pair = null; return; }
    const inn: Label = out === "A" ? "B" : "A";
    const po = this.api.profile(out), pi = this.api.profile(inn);
    const d = this.api.deckOf(out);
    if (!po || !pi) { this.plans = []; this.pair = { out, inn }; return; }
    if (!po.structure || !pi.structure) {
      const fb = fallbackPlan(po, pi, d.position, d.rate);
      this.plans = fb ? [fb] : []; this.sel = 0; this.pair = { out, inn };
      return;
    }
    const gapBpm = Math.abs(po.analysis.bpm * d.rate - pi.analysis.bpm);
    if (gapBpm > MAX_BPM_GAP) {
      this.plans = []; this.pair = { out, inn };
      this.status = `Blocked: ${(po.analysis.bpm * d.rate).toFixed(0)} → ${pi.analysis.bpm.toFixed(0)} BPM is ${gapBpm.toFixed(0)} BPM apart (max ${MAX_BPM_GAP}). Load a closer track on the other deck.`;
      return;
    }
    const all = planTransitions(po, pi, { now: d.position, outRate: d.rate, styles: [...this.styles], genre: this.genre, beats: this.beats === "auto" ? undefined : this.beats });
    const prev = this.plans[this.sel]?.style;
    this.plans = topSuggestions(all, 3);
    if (!this.plans.length) { const fb = fallbackPlan(po, pi, d.position, d.rate); if (fb && fb.outStart < po.duration - 1) this.plans = [fb]; }
    const keep = this.plans.findIndex((p) => p.style === prev);
    this.sel = keep >= 0 ? keep : 0;
    this.pair = { out, inn };
  }

  run(plan: Plan) {
    const m = this.api.ensureMixer();
    if (!this.automix) { this.automix = new Automix(m); this.automix.rampBackBeats = this.rampBack; this.automix.onFinish = () => this.onFinished(); }
    if (!this.pair) return;
    this.automix.rampBackBeats = this.rampBack;
    this.automix.arm(plan, this.api.deckOf(this.pair.out), this.api.deckOf(this.pair.inn));
    this.log.setMixer(m);
    this.log.begin(plan, this.api.deckOf(this.pair.out), this.api.deckOf(this.pair.inn));
    this.viewId = null;
    this.status = `Armed: ${plan.label}, starts at ${fmt(plan.outStart)}`;
  }

  private onFinished() {
    this.status = "Transition complete";
    const done = this.pair?.out;
    if (this.queueRun) {
      this.qIndex++;
      if (done) this.deckTrack[done] = -1;
    }
    this.plans = []; this.lastPlan = 0;
    if (this.pair) this.api.reflect(this.pair.out), this.api.reflect(this.pair.inn);
  }

  // ---------- per-frame ----------
  /** Called from the render loop (cheap; heavier work is throttled). */
  tick(now: number) {
    const m = this.api;
    this.log.tick(this.automix, now);
    this.drawWave();
    // lazily create the executor once the audio engine exists
    if (this.automix?.active) {
      this.automix.tick();
      (["A", "B"] as Label[]).forEach((l) => m.reflect(l));
    }
    if (now - this.lastPlan > 1000) {
      this.refreshPlans();
      this.queueStep();
      this.autoStep();
    }
    this.draw();
  }

  /** In queue mode, keep the next track loaded on the free deck so its stems are ready in time. */
  private queueStep() {
    if (!this.queueRun || this.automix?.active) return;
    const cur = this.outLabel();
    if (!cur) return;
    const free: Label = cur === "A" ? "B" : "A";
    const next = this.qIndex + 1;
    // 15 BPM rule: the next track must be within 15 BPM of the one playing. Pull a closer one forward, or stop at the end of this track.
    const here = this.queue[this.qIndex];
    if (here && next < this.queue.length && this.deckTrack[free] !== next && this.queue[next].state === "ready" && Math.abs(this.queue[next].bpm - here.bpm) > MAX_BPM_GAP) {
      const alt = this.queue.findIndex((q, i) => i > next && q.state === "ready" && Math.abs(q.bpm - here.bpm) <= MAX_BPM_GAP);
      if (alt > 0) {
        const [m] = this.queue.splice(alt, 1);
        this.queue.splice(next, 0, m);
        this.harmMsg = `Skipped ahead: ${this.queue[next + 1].name} is ${Math.abs(this.queue[next + 1].bpm - here.bpm).toFixed(0)} BPM from ${here.name}; ${m.name} plays next instead.`;
        this.renderQueue(true);
      } else {
        this.status = `Queue paused after this track: nothing left within ${MAX_BPM_GAP} BPM of ${here.bpm.toFixed(0)}`;
        return;
      }
    }
    if (next < this.queue.length && this.queue[next].state === "ready" && this.deckTrack[free] !== next && !this.loading[free]) void this.loadItem(free, next);
  }

  private autoStep() {
    if (this.mode !== "auto" || this.automix?.active || !this.pair || !this.plans.length) return;
    const out = this.api.deckOf(this.pair.out);
    const inn = this.api.deckOf(this.pair.inn);
    if (!out.playing || !inn.buffer) return;
    if (this.queueRun && this.deckTrack[this.pair.inn] !== this.qIndex + 1) return; // wait for the right next track
    // arm shortly before the blend; give the stem split a head start by waiting while it runs, up to a point
    const plan = this.plans[this.sel] ?? this.plans[0];
    const lead = plan.outStart - out.position;
    if (lead < 14) this.run(plan);
  }

  // ---------- drawing ----------
  marks(l: Label): Mark[] {
    const am = this.automix;
    const plan = am?.active ? am.plan : this.plans[this.sel];
    const pair = am?.active && am.out && am.inn ? { out: am.out.label as Label, inn: am.inn.label as Label } : this.pair;
    if (!plan || !pair) return [];
    if (l === pair.out) return [{ t: plan.outStart, label: `MIX OUT · ${plan.label}`, color: "#e8a24a" }, { t: plan.outEnd, label: "END", color: "#8a6a3a" }];
    if (l === pair.inn) return [{ t: plan.inStart, label: "MIX IN", color: "#5cc98a" }];
    return [];
  }

  private draw() {
    this.$("amxStatus").textContent = this.status;
    // coach line in the header
    const c = this.api.coach;
    const am = this.automix;
    if (am?.active && am.plan && am.out && am.inn) {
      const o = am.out;
      const txt = am.state === "armed"
        ? `${am.out.label} → ${am.inn.label} · ${am.plan.label} armed · blending in ${fmt(am.plan.outStart - o.position)}`
        : `${am.out.label} → ${am.inn.label} · ${am.plan.label} · ${Math.round(am.progress * 100)}%`;
      c.textContent = txt; c.className = "hint coach on";
    } else if (this.plans.length && this.pair) {
      const p = this.plans[this.sel];
      const o = this.api.deckOf(this.pair.out);
      const left = p.outStart - o.position;
      c.textContent = `Suggestion: ${p.label} — leave ${this.pair.out} at ${fmt(p.outStart)} (${p.outLabel}), enter ${this.pair.inn} at its ${p.inLabel}${left > 0 ? ` · start in ${fmt(left)}` : ""}`;
      c.className = "hint coach";
    } else if (c.classList.contains("coach")) {
      c.textContent = "Drag audio files anywhere onto the window · pads A: Q W E R / A S D F · B: Y U I O / H J K L · Space = A · Enter = B";
      c.className = "hint";
    }
    this.renderPlans();
    this.renderQueue(false);
  }

  private typing(): boolean { const a = document.activeElement as HTMLElement | null; return !!a && this.$("amxLog").contains(a) && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && (a as HTMLInputElement).type === "text")); }

  private viewed() { return this.log.recording ?? this.log.entries.find((x) => x.id === this.viewId) ?? this.log.latest(); }

  /** Mark a moment while a recording runs (button or X key). */
  markLive(): boolean {
    const m = this.log.markLive();
    if (!m) return false;
    this.viewId = this.log.recording?.id ?? this.viewId;
    const el = this.el.querySelector("#logLive"); if (el) { el.classList.add("hit"); setTimeout(() => el.classList.remove("hit"), 400); }
    return true;
  }

  private tsec(t: number) { return `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`; }

  private renderLog() {
    const box = this.$("amxLog");
    if (!box) return;
    if (this.typing()) { this.logDirty = true; return; }
    this.logDirty = false;
    const e = this.viewed();
    const rec = this.log.recording;
    const manual = this.log.current?.kind === "manual";
    const head = `<div class="amx-row">
        <select id="logPick" title="Pick a saved transition to review">${[...this.log.entries].reverse().map((x) => `<option value="${x.id}" ${e && x.id === e.id ? "selected" : ""}>#${x.id} ${x.kind === "manual" ? "Manual mix" : esc(x.out.title.slice(0, 18)) + " → " + esc(x.inn.title.slice(0, 18))}${x.feedback.rating ? " · " + x.feedback.rating : ""}${x.clip ? " ♪" : ""}</option>`).join("") || "<option>No transitions yet</option>"}</select>
        <button class="small rec ${manual ? "on" : ""}" id="logRec" title="Record whatever you mix by hand, then listen back and comment. Blends run by Automix are recorded automatically.">${manual ? "■ STOP" : "● REC MIX"}</button>
        <label class="mini" title="Record every Automix blend (from 10 seconds before it starts until 6 seconds after it ends)"><input type="checkbox" id="logAuto" ${this.log.autoRecord ? "checked" : ""} /> record blends</label></div>`;
    const live = rec ? `<div class="log-live" id="logLive"><span class="recdot">●</span> RECORDING <b id="logElapsed">${this.tsec(this.log.recorder.elapsed)}</b><button class="small mark" id="logMark" title="Press whenever you hear something worth a comment. Shortcut: X. You describe it afterwards, while listening back.">◆ MARK THIS MOMENT (X)</button></div>` : "";
    if (!e) { box.innerHTML = head + `<div class="muted">Run an Automix blend (it records itself) or press ● REC MIX and mix by hand. Then listen back, mark moments and type what you heard.</div>`; this.wireHead(box, null); return; }
    const p = e.plan as { label?: string };
    const fb = e.feedback;
    const ms = e.moments ?? [];
    let review = "";
    if (rec?.id === e.id) review = `<div class="muted">Recording. Press ◆ MARK (or X) when you hear something; you can listen back and write comments as soon as it stops.</div>`;
    else if (e.clip && e.clip.duration === 0) review = `<div class="muted">Saving the recording…</div>`;
    else if (e.clip && !this.noAudio.has(e.id)) {
      review = `<div class="log-wave"><canvas id="logWave" height="72"></canvas></div>
        <div class="amx-row"><button class="small" id="rvPlay" ${rec?.id === e.id ? "disabled" : ""}>▶ PLAY</button><button class="small" id="rvBack" title="Back 5 seconds">−5 s</button><button class="small" id="rvFwd" title="Forward 5 seconds">+5 s</button>
          <span class="mini" id="rvTime">0:00.0</span><button class="small mark" id="rvMark" ${rec?.id === e.id ? "disabled" : ""} title="Pins a comment at the playhead and pauses so you can type">＋ COMMENT HERE</button></div>`;
    } else if (e.clip) review = `<div class="muted">The audio for this one is no longer stored on this computer, but its details and comments are kept.</div>`;
    else if (e.kind === "automix") review = `<div class="muted">No recording for this blend (blend recording was off).</div>`;
    const tagOpts = FEEDBACK_TAGS.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("");
    const rows = ms.map((m) => `<div class="mom" data-mid="${m.id}"><div class="amx-row"><button class="small mt" data-seek="${m.t}" title="Jump here">${this.tsec(m.t)}</button><input type="text" class="mtext" data-mtext="${m.id}" value="${esc(m.text)}" placeholder="What did you hear here?" /><button class="small" data-mdel="${m.id}" title="Delete this comment">✕</button></div>
        <div class="mini mmeta">${m.inPos !== null ? `incoming song at ${this.tsec(m.inPos)} · outgoing at ${this.tsec(m.outPos ?? 0)}${m.phaseErrMs !== null ? ` · beat error ${m.phaseErrMs} ms` : ""}` : "position not available"}${m.live ? " · marked live" : ""}</div>
        <div class="log-tags">${m.tags.map((t) => `<label class="on" data-mtag="${m.id}:${t}" title="Remove">${esc(FEEDBACK_TAGS.find((x) => x[0] === t)?.[1] ?? t)} ✕</label>`).join("")}<select data-madd="${m.id}"><option value="">+ tag</option>${tagOpts}</select></div></div>`).join("");
    box.innerHTML = head + live + `
      <div class="log-line"><b>#${e.id}</b> ${e.kind === "manual" ? esc(String(p.label ?? "Manual mix")) : `${esc(e.out.title)} → ${esc(e.inn.title)}<br><span class="mini">${esc(String(p.label ?? ""))}`} · ${esc(e.result.outcome)}${e.result.maxPhaseErrMs !== null ? ` · beat error median ${e.result.medianPhaseErrMs} ms, worst ${e.result.maxPhaseErrMs} ms` : ""}${e.kind === "manual" ? "" : "</span>"}</div>
      ${review}
      <div class="log-moms">${rows || (e.clip ? `<div class="muted">No comments yet. Listen, then press ＋ COMMENT HERE.</div>` : "")}</div>
      <div class="amx-row"><span class="mini">OVERALL</span>${(["good", "ok", "bad"] as const).map((r) => `<button class="small rate ${fb.rating === r ? "on" : ""}" data-rate="${r}">${r.toUpperCase()}</button>`).join("")}</div>
      <div class="log-tags">${FEEDBACK_TAGS.map(([k, label]) => `<label class="${fb.tags.includes(k) ? "on" : ""}"><input type="checkbox" data-tag="${k}" ${fb.tags.includes(k) ? "checked" : ""} /> ${esc(label)}</label>`).join("")}</div>
      <textarea id="logNotes" rows="2" placeholder="Overall notes about this blend">${esc(fb.notes)}</textarea>
      <div class="amx-row"><button class="small" id="logCopy" title="Copy this transition as JSON">COPY THIS</button><button class="small" id="logCopyAll" title="Copy every saved transition as JSON">COPY ALL</button><button class="small" id="logDl" title="Download every saved transition as a .json file">DOWNLOAD</button><button class="small" id="logClear" title="Delete the saved log and recordings">CLEAR</button><span class="mini" id="logMsg">${this.log.entries.length} saved</span></div>`;
    const msg = (t: string) => { this.$("logMsg").textContent = t; };
    this.wireHead(box, e);
    box.querySelectorAll<HTMLElement>("[data-rate]").forEach((b) => (b.onclick = () => this.log.rate(e, b.dataset.rate as "good" | "ok" | "bad")));
    box.querySelectorAll<HTMLInputElement>("[data-tag]").forEach((c) => (c.onchange = () => { this.log.toggleTag(e, c.dataset.tag as FeedbackTag); }));
    this.$<HTMLTextAreaElement>("logNotes").oninput = (ev) => this.log.setNotes(e, (ev.target as HTMLTextAreaElement).value);
    const copy = async (all: boolean) => { try { await navigator.clipboard.writeText(this.log.report(!all, all ? undefined : e)); msg(all ? "Copied all" : "Copied this one"); } catch { msg("Copy blocked: use DOWNLOAD"); } };
    this.$("logCopy").onclick = () => void copy(false);
    this.$("logCopyAll").onclick = () => void copy(true);
    this.$("logDl").onclick = () => {
      const url = URL.createObjectURL(new Blob([this.log.report(false)], { type: "application/json" }));
      const a = document.createElement("a"); a.href = url; a.download = `djtool-transitions-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`; a.click(); URL.revokeObjectURL(url); msg("Downloaded");
    };
    this.$("logClear").onclick = () => { this.review.stop(); this.log.clear(); };
    // review player
    const byId = (id: string) => ms.find((m) => String(m.id) === id) as Moment;
    box.querySelectorAll<HTMLElement>("[data-seek]").forEach((b) => (b.onclick = () => { this.review.seek(parseFloat(b.dataset.seek!)); this.review.play(); }));
    box.querySelectorAll<HTMLInputElement>("[data-mtext]").forEach((i) => (i.oninput = () => this.log.setMomentText(byId(i.dataset.mtext!), i.value)));
    box.querySelectorAll<HTMLElement>("[data-mdel]").forEach((b) => (b.onclick = () => this.log.deleteMoment(e, byId(b.dataset.mdel!))));
    box.querySelectorAll<HTMLElement>("[data-mtag]").forEach((l) => (l.onclick = () => { const [id, t] = l.dataset.mtag!.split(":"); this.log.toggleMomentTag(byId(id), t); }));
    box.querySelectorAll<HTMLSelectElement>("[data-madd]").forEach((sel) => (sel.onchange = () => { sel.blur(); if (sel.value) this.log.toggleMomentTag(byId(sel.dataset.madd!), sel.value); }));
    const play = box.querySelector<HTMLButtonElement>("#rvPlay");
    if (play) {
      play.onclick = () => { if (this.review.playing) this.review.pause(); else this.review.play(); this.drawWave(); };
      this.$("rvBack").onclick = () => this.review.seek(this.review.position - 5);
      this.$("rvFwd").onclick = () => this.review.seek(this.review.position + 5);
      this.$("rvMark").onclick = () => {
        const t = this.review.position; this.review.pause();
        const m = this.log.addMoment(e, t);
        setTimeout(() => this.el.querySelector<HTMLInputElement>(`[data-mtext="${m.id}"]`)?.focus(), 30);
      };
      const cv = this.$<HTMLCanvasElement>("logWave");
      cv.onclick = (ev) => { const r = cv.getBoundingClientRect(); this.review.seek(((ev.clientX - r.left) / r.width) * this.review.duration); if (!this.review.playing) this.review.play(); };
      if ((this.review.clipId !== e.id || !this.review.buffer) && e.clip) {
        const id = e.id;
        void this.review.load(id).then((ok) => { if (!ok && this.review.clipId === id && !this.review.loading && (e.clip?.duration ?? 0) > 0) { this.noAudio.add(id); this.renderLog(); } else this.drawWave(); });
      }
    }
    this.drawWave();
  }

  private wireHead(box: HTMLElement, e: { id: number } | null) {
    const pick = box.querySelector<HTMLSelectElement>("#logPick");
    if (pick) pick.onchange = () => { this.review.stop(); this.viewId = parseInt(pick.value, 10); this.renderLog(); };
    this.$("logAuto").onchange = (ev) => { this.log.autoRecord = (ev.target as HTMLInputElement).checked; };
    this.$("logRec").onclick = async () => {
      const m = this.api.ensureMixer(); await m.resume(); this.log.setMixer(m);
      if (this.log.current?.kind === "manual") { this.log.stopManual(); return; }
      if (!this.log.startManual(m.decks[0], m.decks[1])) this.$("amxLog").insertAdjacentHTML("afterbegin", `<div class="mini">Could not start recording.</div>`);
      this.viewId = null; this.review.stop();
    };
    box.querySelector<HTMLElement>("#logMark")?.addEventListener("click", () => this.markLive());
    void e;
  }

  /** Waveform with comment pins and the playhead; also keeps the clock fresh. */
  private drawWave() {
    const rec = this.log.recording;
    const el = this.el.querySelector("#logElapsed"); if (el && rec) el.textContent = this.tsec(this.log.recorder.elapsed);
    const cv = this.el.querySelector<HTMLCanvasElement>("#logWave");
    const e = this.viewed();
    if (!cv || !e) return;
    const rv = this.review, w = cv.clientWidth || 300, h = cv.height;
    if (cv.width !== w) cv.width = w;
    const g = cv.getContext("2d")!;
    g.clearRect(0, 0, w, h); g.fillStyle = "#141824"; g.fillRect(0, 0, w, h);
    if (!rv.buffer || rv.clipId !== e.id) { g.fillStyle = "#8a93ab"; g.font = "11px sans-serif"; g.fillText(rv.loading ? "Loading audio…" : "", 8, h / 2); return; }
    const pk = rv.peaks;
    g.fillStyle = "#4a6fb3";
    for (let x = 0; x < w; x++) { const v = pk[Math.min(pk.length - 1, Math.floor((x / w) * pk.length))]; const bh = Math.max(1, v * (h - 6)); g.fillRect(x, (h - bh) / 2, 1, bh); }
    for (const m of e.moments ?? []) { const x = (m.t / rv.duration) * w; g.fillStyle = "#e8a24a"; g.fillRect(x - 1, 0, 2, h); g.beginPath(); g.moveTo(x - 5, 0); g.lineTo(x + 5, 0); g.lineTo(x, 7); g.fill(); }
    const px = (rv.position / rv.duration) * w;
    g.fillStyle = "#fff"; g.fillRect(px - 1, 0, 2, h);
    const t = this.el.querySelector("#rvTime"); if (t) t.textContent = `${this.tsec(rv.position)} / ${this.tsec(rv.duration)}`;
    const pb = this.el.querySelector("#rvPlay"); if (pb) pb.textContent = rv.playing ? "❚❚ PAUSE" : "▶ PLAY";
  }

  /** Bar 1 is only a guess on a deck the user has not marked: kicks can land on snares if the guess is wrong. */
  private downbeatNote(): string {
    if (!this.pair) return "";
    const guess: string[] = [];
    for (const l of [this.pair.out, this.pair.inn]) {
      const key = l === "A" ? "Z" : "M";
      const pr = this.api.profile(l);
      if (pr && !downbeatConfirmed(pr.analysis)) guess.push(`${l} (${key})`);
    }
    if (!guess.length) return "";
    return `Bar 1 on deck ${guess.join(" and ")} is auto-detected. If the kicks of the two songs land on each other's snares, play the first kick and press the key in brackets, or the 1 button, to set bar 1.`;
  }

  private renderPlans() {
    const am = this.automix;
    const note = this.downbeatNote();
    const sig = `${note}|${am?.active}|${this.sel}|${this.plans.map((p) => p.style + p.outStart.toFixed(1) + p.inStart.toFixed(1) + p.score.toFixed(2)).join(",")}|${this.pair?.out}`;
    if (sig === this.sig) return;
    this.sig = sig;
    const box = this.$("amxPlans");
    if (am?.active && am.plan) {
      box.innerHTML = `<div class="plan run"><b>${am.plan.label}</b> ${am.state === "armed" ? "armed" : "running"}<div class="bar"><i style="width:${Math.round(am.progress * 100)}%"></i></div><button class="small" id="amxCancel">CANCEL BLEND</button></div>`;
      this.$("amxCancel").onclick = () => { am.cancel(); this.status = "Blend cancelled"; this.lastPlan = 0; this.sig = ""; };
      return;
    }
    if (!this.pair) { box.innerHTML = `<div class="muted">Start a track on one deck and load another on the other deck to see suggestions.</div>`; return; }
    if (!this.plans.length) { box.innerHTML = `<div class="muted">No suggestion yet. Both decks need a loaded track with a detected beat grid, and the playing track needs a clean mix-out point still ahead.</div>`; return; }
    box.innerHTML = (note ? `<div class="plan-note">${esc(note)}</div>` : "") + this.plans.map((p, i) => `
      <div class="plan ${i === this.sel ? "sel" : ""}" data-i="${i}">
        <div class="plan-top"><b>${p.label}</b><span class="score" title="Overall fit: section, key, tempo and energy">${Math.round(p.score * 100)}</span></div>
        <div class="plan-line">${this.pair!.out} ${fmt(p.outStart)} (${p.outLabel}) → ${this.pair!.inn} ${fmt(p.inStart)} (${p.inLabel}) · ${p.beats} beats</div>
        <ul>${p.reasons.slice(1).map((r) => `<li>${esc(r)}</li>`).join("")}${p.warnings.map((w) => `<li class="warn">${esc(w)}</li>`).join("")}</ul>
        <div class="amx-row"><button class="small run-btn" data-run="${i}" title="Arm this transition: the new track starts on the planned bar and everything is automated">RUN THIS</button><span class="mini">${esc(STYLE_INFO[p.style].blurb)}</span></div>
      </div>`).join("");
    box.querySelectorAll<HTMLElement>(".plan").forEach((el) => (el.onclick = () => { this.sel = parseInt(el.dataset.i!, 10); this.sig = ""; }));
    box.querySelectorAll<HTMLButtonElement>("[data-run]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); const p = this.plans[parseInt(b.dataset.run!, 10)]; if (p) this.run(p); this.sig = ""; }));
  }

  /** A small note between two queue rows: how well the next track follows. */
  private pairChip(i: number): string {
    const a = this.queue[i], b = this.queue[i + 1];
    if (!a || !b || a.state !== "ready" || b.state !== "ready") return "";
    const f = pairFit({ bpm: a.bpm, key: a.key, energy: a.energy, groove: a.groove }, { bpm: b.bpm, key: b.key, energy: b.energy, groove: b.groove });
    return `<div class="qpair ${f.label}" title="How well the next track follows this one (key, tempo, groove, energy)"><i></i>${f.label === "smooth" ? "Smooth" : f.label === "ok" ? "Workable" : f.label === "blocked" ? "Blocked" : "Rough"} · ${esc(f.text)}</div>`;
  }

  private renderQueue(force: boolean) {
    const sig = `${this.harmMsg}|${this.qIndex}|${this.queueRun}|${this.deckTrack.A}|${this.deckTrack.B}|${this.queue.map((q) => q.id + q.state + q.bpm).join(",")}`;
    if (!force && sig === this.qSig) return;
    this.qSig = sig;
    this.$("qMsg").textContent = this.harmMsg;
    const box = this.$("qList");
    if (!this.queue.length) { box.innerHTML = `<div class="muted">Empty. Drop audio files on this panel, or add the demo songs.</div>`; return; }
    box.innerHTML = this.queue.map((q, i) => {
      const cur = this.queueRun && i === this.qIndex, nxt = this.queueRun && i === this.qIndex + 1, past = this.queueRun && i < this.qIndex;
      const info = q.state === "ready" ? `${q.bpm.toFixed(0)} BPM · ${q.key ? camelot(q.key) + " " + keyName(q.key) : "key ?"} · energy ${Math.round(q.energy * 10)} · ${fmt(q.duration)}` : q.state === "analyzing" ? "analysing…" : "could not read";
      return `<div class="qrow ${cur ? "cur" : ""} ${nxt ? "nxt" : ""} ${past ? "past" : ""}"><span class="qn">${i + 1}</span><span class="qt"><b>${esc(q.name)}</b><small>${info}</small></span><button class="small" data-up="${i}" title="Move up">↑</button><button class="small" data-dn="${i}" title="Move down">↓</button><button class="small" data-rm="${i}" title="Remove from the queue">✕</button></div>${this.pairChip(i)}`;
    }).join("");
    const move = (i: number, d: number) => { const j = i + d; if (j < 0 || j >= this.queue.length) return; [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]]; this.renderQueue(true); };
    box.querySelectorAll<HTMLElement>("[data-up]").forEach((b) => (b.onclick = () => move(parseInt(b.dataset.up!, 10), -1)));
    box.querySelectorAll<HTMLElement>("[data-dn]").forEach((b) => (b.onclick = () => move(parseInt(b.dataset.dn!, 10), 1)));
    box.querySelectorAll<HTMLElement>("[data-rm]").forEach((b) => (b.onclick = () => { this.queue.splice(parseInt(b.dataset.rm!, 10), 1); this.renderQueue(true); }));
  }
}

/** Analysis used for the queue (no deck needed). */
export function profileOf(name: string, buf: AudioBuffer): { name: string; bpm: number; key: KeyInfo | null; energy: number; duration: number; groove: Groove; genre: Genre } {
  const a = analyze(buf);
  const key = detectKey(buf);
  const st = analyzeStructure(buf, a, null);
  return { name, bpm: a.bpm, key, energy: st?.energy ?? 0.5, duration: buf.duration, groove: a.groove, genre: genreOf({ analysis: a, structure: st }) };
}
