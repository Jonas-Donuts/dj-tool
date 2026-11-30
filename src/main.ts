import "./style.css";
import { Mixer, Deck, HOT_CUE_COUNT } from "./engine";
import { PRACTICE_TRACKS, renderPractice, practiceBeatTimes, SONG_TRACKS, renderSong, type SongRender } from "./synth";
import { drawZoom, drawOverview, HOT_COLORS, ZOOM_STEPS, DEFAULT_ZOOM, type Mark } from "./waveform";
import { readMeta, generatedArt } from "./art";
import { AutomixUI, profileOf } from "./automix-ui";
import { planTransitions, harmonizeOrder, genreOf } from "./mixplan";
import { kickEnvelope } from "./engine";
import { detectKey, keyName, camelot, transposeKey } from "./key";
import * as spotify from "./spotify";
import { initHelp } from "./help";
import { Recorder, recordingFileName, saveBlob } from "./recorder";
import { shiftGrid, anchorGrid, scaleGrid, markDownbeat, markEdited, reapplyDownbeat, analyze, restoreAnalysis, gridOf, type Analysis } from "./analysis";
import { analyzeStructure, applyHeadings, relabelSection, SECTION_LABELS } from "./sections";
import { FX_TYPES, FX_DIVISIONS, FxType } from "./fx";
import { StemSeparator, StemStatus, StemJob } from "./stems/client";
import { STEM_ORDER, STEM_LABEL, StemName } from "./stems/protocol";
import { Library } from "./library/library";
import { LibraryUI, TRACK_MIME } from "./library/library-ui";
import { ANALYSIS_VERSION, type TrackRecord } from "./library/types";

type Label = "A" | "B";
const LABELS: Label[] = ["A", "B"];
const LOOP_BEATS = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
const LOOP_LABELS = ["¼", "½", "1", "2", "4", "8", "16", "32"];
const DIV_LABELS: Record<number, string> = { 0.25: "1/4", 0.5: "1/2", 1: "1", 2: "2", 4: "4", 8: "8" };
const LOOP_COLOR = "#3ddc84";

let mixer: Mixer | null = null;
const practiceCache = new Map<string, AudioBuffer>();
const padMode: Record<Label, "cue" | "loop"> = { A: "cue", B: "cue" };
const separator = new StemSeparator();
/** Per deck: the running split job, so cancelling one deck never touches the other */
const jobs: Record<Label, StemJob | null> = { A: null, B: null };
const zoomIdx: Record<Label, number> = { A: DEFAULT_ZOOM, B: DEFAULT_ZOOM };
const recorder = new Recorder();
const rampBeats: Record<Label, number> = { A: 4, B: 4 };
const artSource: Record<Label, "file" | "spotify" | "generated"> = { A: "generated", B: "generated" };
let autoSplit = true;

// ---------- library state ----------
const lib = new Library();
/** library track on each deck (null for practice tracks and demo songs) */
const libTrack: Record<Label, string | null> = { A: null, B: null };
/** last saved cue and grid state per deck, to notice edits */
const persistSig: Record<Label, { cue: string; grid: string } | null> = { A: null, B: null };
const playedSec: Record<Label, number> = { A: 0, B: 0 };
const logged: Record<Label, boolean> = { A: false, B: false };
const wasPlaying: Record<Label, boolean> = { A: false, B: false };
let lastStarted: Label | null = null;
let lastLoaded: Label | null = null;

function ensureMixer(): Mixer {
  if (!mixer) mixer = new Mixer();
  return mixer;
}
const deckOf = (l: Label) => ensureMixer().decks[l === "A" ? 0 : 1];
const otherOf = (l: Label) => ensureMixer().decks[l === "A" ? 1 : 0];

// ---------- markup ----------
function screenHtml(d: Label) {
  return `
  <section class="screen" data-deck="${d}">
    <div class="screen-head">
      <span class="badge">${d}</span>
      <img class="thumb" id="${d}-thumb" alt="" />
      <span class="title-wrap"><span class="title" id="${d}-title">Deck ${d} — drop a track anywhere on this deck</span><span class="artist" id="${d}-artist"></span></span>
      <span class="gmode" id="${d}-gmode" title="Fixed = constant tempo grid. Drift = grid follows tempo changes.">—</span>
      <span class="stat">BPM <b id="${d}-bpm">--</b></span>
      <span class="stat">TEMPO <b id="${d}-tempo">0.0%</b></span>
      <span class="stat key" id="${d}-keystat">KEY <b id="${d}-key">--</b><small id="${d}-keyname"></small></span>
      <span class="stat time" id="${d}-time">0:00 / 0:00</span>
    </div>
    <div class="wave" id="${d}-wave" title="Drag to scrub the track. Scroll to zoom."><canvas id="${d}-zoom"></canvas><div class="drophint">Drop audio files to load into deck ${d}</div></div>
    <div class="over"><canvas id="${d}-over"></canvas></div>
    <div class="screen-foot">
      <select id="${d}-practice">
        <option value="">Practice track…</option>
        ${PRACTICE_TRACKS.map((t, i) => `<option value="${i}">${t.name}</option>`).join("")}
        <optgroup label="Full demo songs (exact stems)">${SONG_TRACKS.map((t, i) => `<option value="s${i}">${t.name}</option>`).join("")}</optgroup>
      </select>
      <label class="drop" id="${d}-drop">Drop file or <u>browse</u>
        <input type="file" id="${d}-file" accept="audio/*" multiple hidden />
      </label>
      <div class="zoom-ctl" title="Zoom the waveform (or scroll the mouse wheel over it)">
        <button class="small" id="${d}-zout">−</button>
        <span class="zoom-lbl" id="${d}-zlbl">8s</span>
        <button class="small" id="${d}-zin">+</button>
      </div>
      <div class="grid-ctl">
        <span class="mini">GRID</span>
        <button class="small" id="${d}-gL" title="Shift grid 5 ms earlier">◀</button>
        <button class="small" id="${d}-gR" title="Shift grid 5 ms later">▶</button>
        <button class="small" id="${d}-gAnchor" title="Snap the nearest beat to the playhead">⚓ here</button>
        <button class="small" id="${d}-gHalf" title="Halve BPM (grid every 2nd beat)">½</button>
        <button class="small" id="${d}-gDouble" title="Double BPM">×2</button>
        <button class="small" id="${d}-gOne" title="Mark the nearest beat as bar 1 (shortcut: Z for deck A, M for deck B). Saved with the track.">1</button>
      </div>
      <div class="phase" title="Beat alignment vs the other deck"><i id="${d}-phase"></i></div>
    </div>
  </section>`;
}

function fxHtml(d: Label) {
  return [0, 1, 2].map((i) => `
    <div class="fx-row">
      <button class="fx-on on" id="${d}-fxon${i}" title="Effect ${i + 1} on/off">${i + 1}</button>
      <select id="${d}-fxtype${i}">${FX_TYPES.map((t) => `<option value="${t.id}">${t.label}</option>`).join("")}</select>
      <select id="${d}-fxdiv${i}" title="Length in beats">${FX_DIVISIONS.map((v) => `<option value="${v}" ${v === 1 ? "selected" : ""}>${DIV_LABELS[v]}</option>`).join("")}</select>
      <input type="range" id="${d}-fxamt${i}" min="0" max="1" step="0.01" value="0.5" title="Amount" />
    </div>`).join("");
}

function deckHtml(d: Label) {
  return `
  <section class="deck" data-deck="${d}">
   <div class="deck-left">
    <div class="deck-top">
      <div class="jog" id="${d}-jog" title="Drag left/right to pitch-bend (nudge the speed)">
        <div class="jog-disc" id="${d}-disc"><i></i></div>
        <div class="jog-label">${d}</div>
        <div class="jog-readout"><b id="${d}-jbpm">--</b><span>BPM</span><em id="${d}-jtime">0:00</em><small id="${d}-jrem"></small></div>
      </div>
      <div class="tempo">
        <span class="mini">TEMPO</span>
        <input type="range" class="vert" id="${d}-tempoSlider" min="-8" max="8" step="0.1" value="0" />
        <button class="small keylock" id="${d}-keylock" title="Key lock: keep the key the same when the tempo changes">KEY LOCK</button>
        <button class="small native" id="${d}-reset" title="Return to the track's native BPM">NATIVE BPM</button>
        <select id="${d}-ramp" class="ramp" title="How fast the tempo returns to native">
          <option value="0">Immediate</option><option value="4" selected>4 counts</option><option value="8">8 counts</option><option value="16">16 counts</option>
        </select>
      </div>
    </div>
    <div class="transport">
      <button class="cue-btn" id="${d}-cue" title="Cue: set when stopped, return when playing">CUE</button>
      <button class="play-btn" id="${d}-play" title="Play / pause">▶ ❙❙</button>
      <button class="sync-btn" id="${d}-sync" title="Lock tempo and beats to the other deck. Moving the tempo slider unlocks.">SYNC</button>
    </div>
    <div class="bend">
      <button class="small" id="${d}-bendL" title="Hold to slow down">◀ BEND</button>
      <button class="small" id="${d}-bendR" title="Hold to speed up">BEND ▶</button>
      <button class="small" id="${d}-snap" title="Snap this deck's beats onto the other deck's beats right now (tempo untouched)">SNAP</button>
      <button class="small" id="${d}-quant" title="Quantize: PLAY waits for the other deck's beat, so you cannot miss it by clicking early or late">QUANT</button>
    </div>
   </div>
   <div class="deck-right">
    <div class="stems">
      <div class="stems-head">
        <span class="mini">STEMS</span>
        <button class="small" id="${d}-split" title="Separate this track into vocals, melody, bass and drums using an AI model that runs on your computer">SPLIT</button>
        <button class="small" id="${d}-stemsOn" title="Switch between the stems and the original mix" disabled>STEMS ON</button>
        <span class="stem-status" id="${d}-stemStatus">Load a track, then press SPLIT</span>
      </div>
      <div class="stem-bar"><i id="${d}-stemProg"></i></div>
      <div class="stem-btns">
        ${STEM_ORDER.map((n) => `<button class="stem" data-stem="${n}" id="${d}-stem-${n}" disabled title="Click to mute / unmute. Shift+click to solo.">${STEM_LABEL[n]}</button>`).join("")}
      </div>
    </div>
    <div class="pad-row">
     <div class="pad-modes">
      <button class="small mode on" id="${d}-modeCue">HOT CUE</button>
      <button class="small mode" id="${d}-modeLoop">LOOP</button>
     </div>
     <div class="loop-ctl">
      <button class="small" id="${d}-lin" title="Set loop in-point">IN</button>
      <button class="small" id="${d}-lout" title="Set loop out-point and start the loop">OUT</button>
      <button class="small" id="${d}-lre" title="Exit loop / re-enter last loop">RELOOP</button>
      <button class="small" id="${d}-lhalf" title="Halve the loop">½</button>
      <button class="small" id="${d}-ldbl" title="Double the loop">×2</button>
     </div>
    </div>
    <div class="pads" aria-label="Performance pads">
      ${Array.from({ length: HOT_CUE_COUNT }, (_, i) => `<button class="pad" id="${d}-pad${i}" style="--c:${HOT_COLORS[i]}">${i + 1}</button>`).join("")}
    </div>
    <div class="fx">
      <span class="mini">FX · TYPE · BEATS · AMOUNT</span>
      ${fxHtml(d)}
    </div>
   </div>
  </section>`;
}

function slider(id: string, label: string) {
  return `<div class="fader-col"><span class="mini">${label}</span><input type="range" class="vert eq" id="${id}" min="-1" max="1" step="0.01" value="0" /></div>`;
}

function channelHtml(d: Label) {
  return `
  <div class="channel" data-chan="${d}">
    <div class="chan-title">CH ${d}</div>
    <div class="knob-wrap"><div class="knob" id="${d}-filter" title="Filter: left = low-pass, right = high-pass. Double-click to reset."><i></i></div><div class="filter-lbl"><span id="${d}-lpf" class="lpf">LPF</span><span class="mini">FILTER</span><span id="${d}-hpf" class="hpf">HPF</span></div><span class="fval" id="${d}-fval">OFF</span></div>
    <div class="eq-row">
      ${slider(`${d}-high`, "HI")}${slider(`${d}-mid`, "MID")}${slider(`${d}-low`, "LOW")}
      <div class="fader-col vol"><span class="mini">VOL</span>
        <input type="range" class="vert" id="${d}-vol" min="0" max="1" step="0.01" value="0.9" />
      </div>
    </div>
  </div>`;
}

const app = document.getElementById("app")!;
app.innerHTML = `
<div class="dropveil" id="veil"><div data-deck="A"><b>A</b><span>Drop to load into Deck A</span></div><div data-deck="B"><b>B</b><span>Drop to load into Deck B</span></div></div>
<header>
  <h1>DJ TOOL</h1>
  <label class="auto" title="Separate every loaded file into vocals, melody, bass and drums right away"><input type="checkbox" id="autosplit" checked /> Auto stems on load</label>
  <span class="hint">Drag audio files anywhere onto the window · pads A: Q W E R / A S D F · B: Y U I O / H J K L · Space = A · Enter = B</span>
  <span class="spacer"></span>
  <button id="libBtn" class="small lib-btn" title="Open the music library: linked folders, crates, Prepare list and history">☰ LIBRARY</button>
  <button id="amxBtn" class="small amx-btn" title="Open Automix: transition suggestions, harmonic queue and automatic blending">⇄ AUTOMIX</button>
  <label class="auto"><input type="checkbox" id="helpMode" /> Show descriptions</label>
  <div class="spwrap">
    <button id="spBtn" class="small" title="Spotify cover art">♫ SPOTIFY</button>
    <div class="sppanel" id="spPanel" hidden>
      <b>Spotify cover art</b>
      <p>Used only to find album covers for files that have no artwork. No music is played or downloaded.</p>
      <ol>
        <li>In the Spotify Developer Dashboard, create an app and add this Redirect URI:<br /><code id="spRedirect"></code></li>
        <li>Paste the app's <b>Client ID</b> (never the secret):</li>
      </ol>
      <input type="text" id="spId" placeholder="Client ID" spellcheck="false" />
      <div class="sprow"><button id="spConnect" class="small">Connect</button><button id="spDisconnect" class="small">Disconnect</button><span id="spState"></span></div>
    </div>
  </div>
  <div class="rec" id="rec">
    <button id="recBtn" class="rec-btn" title="Record everything you hear to a WAV file">● REC</button>
    <span class="rec-time" id="recTime">0:00</span>
    <span class="rec-meter"><i id="recMeter"></i></span>
    <button id="recSave" class="small" hidden>SAVE…</button>
    <button id="recDiscard" class="small" hidden>DISCARD</button>
  </div>
  <button id="fsBtn" class="small" title="Full screen">⛶ FULL SCREEN</button>
</header>
<main>
  <div class="screens">${screenHtml("A")}${screenHtml("B")}</div>
  <div class="controller">
    ${deckHtml("A")}
    <section class="mixer">
      <div class="channels">${channelHtml("A")}${channelHtml("B")}</div>
      <div class="xfade">
        <span class="mini">A</span>
        <input type="range" id="xfade" min="0" max="1" step="0.01" value="0.5" />
        <span class="mini">B</span>
      </div>
    </section>
    ${deckHtml("B")}
  </div>
</main>`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const fmt = (t: number) => { t = Math.max(0, t); return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`; };
/** EQ slider -1..1 → dB. Centre = 0 dB (flat), bottom = -26 dB (kill), top = +6 dB. */
const sliderToDb = (v: number) => (v >= 0 ? v * 6 : v * 26);

function filterLabels(L: Label, v: number) {
  const lpf = v < -0.02, hpf = v > 0.02;
  $(`${L}-lpf`).classList.toggle("lit", lpf);
  $(`${L}-hpf`).classList.toggle("lit", hpf);
  const hz = (f: number) => (f >= 1000 ? `${(f / 1000).toFixed(1)} kHz` : `${Math.round(f)} Hz`);
  $(`${L}-fval`).textContent = lpf ? `LPF ${hz(22000 * Math.pow(200 / 22000, -v))}` : hpf ? `HPF ${hz(10 * Math.pow(600, v))}` : "OFF";
}

/** Show a deck's mixer state on the on-screen controls (used while automix moves them). */
function reflectDeck(L: Label) {
  const d = deckOf(L);
  const dbToSlider = (db: number) => (db >= 0 ? db / 6 : db / 26);
  (["high", "mid", "low"] as const).forEach((b) => { $<HTMLInputElement>(`${L}-${b}`).value = String(dbToSlider(d.eqDb[b])); });
  $<HTMLInputElement>(`${L}-vol`).value = String(d.volume);
  knobVisual.get($(`${L}-filter`))?.(d.filterV);
  filterLabels(L, d.filterV);
}

// ---------- knob ----------
const knobVisual = new Map<HTMLElement, (v: number) => void>();
function makeKnob(el: HTMLElement, onChange: (v: number) => void) {
  let value = 0;
  const render = () => ((el.querySelector("i") as HTMLElement).style.transform = `rotate(${value * 135}deg)`);
  knobVisual.set(el, (v) => { value = v; render(); });
  const set = (v: number) => { value = Math.max(-1, Math.min(1, v)); render(); onChange(value); };
  let startY = 0, startV = 0, dragging = false;
  el.addEventListener("pointerdown", (e) => { dragging = true; startY = e.clientY; startV = value; el.setPointerCapture(e.pointerId); });
  el.addEventListener("pointermove", (e) => { if (dragging) set(startV + (startY - e.clientY) / 80); });
  el.addEventListener("pointerup", () => (dragging = false));
  el.addEventListener("dblclick", () => set(0));
  el.addEventListener("wheel", (e) => { e.preventDefault(); set(value - e.deltaY / 800); }, { passive: false });
  render();
}

// ---------- pads ----------
function padPress(L: Label, i: number, shift = false) {
  const d = deckOf(L);
  if (padMode[L] === "cue") {
    if (shift) d.clearHotCue(i);
    else d.hotCue(i);
  } else {
    d.autoLoop(LOOP_BEATS[i]);
  }
}

function setPadMode(L: Label, mode: "cue" | "loop") {
  padMode[L] = mode;
  $(`${L}-modeCue`).classList.toggle("on", mode === "cue");
  $(`${L}-modeLoop`).classList.toggle("on", mode === "loop");
  for (let i = 0; i < HOT_CUE_COUNT; i++) {
    const pad = $(`${L}-pad${i}`);
    pad.textContent = mode === "cue" ? String(i + 1) : LOOP_LABELS[i];
    pad.style.setProperty("--c", mode === "cue" ? HOT_COLORS[i] : LOOP_COLOR);
    pad.dataset.help = mode === "cue"
      ? `Hot cue ${i + 1}: click to set / jump, right-click or Shift+key to clear`
      : `Auto loop ${LOOP_LABELS[i]} beat${LOOP_BEATS[i] === 1 ? "" : "s"} from the nearest beat; press again to exit`;
  }
}

// ---------- loading ----------
function setMeta(L: Label, title: string, artist: string | undefined, artUrl: string, source: "file" | "spotify" | "generated" = "generated") {
  artSource[L] = source;
  $(`${L}-title`).textContent = title;
  $(`${L}-artist`).textContent = artist ?? "";
  $<HTMLImageElement>(`${L}-thumb`).src = artUrl;
  const jog = $(`${L}-jog`);
  jog.style.setProperty("--art", `url("${artUrl}")`);
  jog.classList.add("has-art");
}

async function loadBuffer(L: Label, buf: AudioBuffer, title: string, artist: string | undefined, artUrl: string, autoStems: boolean, artSrc: "file" | "spotify" | "generated" = "generated", rec?: TrackRecord) {
  const deck = deckOf(L);
  jobs[L]?.cancel();
  jobs[L] = null;
  libTrack[L] = rec?.id ?? null;
  persistSig[L] = null;
  playedSec[L] = 0;
  logged[L] = false;
  lastLoaded = L;
  // a track analysed before loads its beat grid from the library: only the waveform is rebuilt
  const saved = rec && lib.hasCurrentAnalysis(rec) ? restoreAnalysis(buf, rec.grid!) : null;
  await deck.load(buf, title, saved);
  // a fresh analysis keeps the bar 1 the user marked before
  if (!saved && deck.analysis && rec?.grid?.manual?.downbeat !== undefined) reapplyDownbeat(deck.analysis, rec.grid.manual.downbeat);
  if (rec) applySavedCues(deck, rec);
  $<HTMLInputElement>(`${L}-tempoSlider`).value = "0";
  setMeta(L, title, artist, artUrl, artSrc);
  renderStems(L, "Press SPLIT to separate this track");
  // key detection takes a moment, so let the screen update first
  setTimeout(() => {
    if (deck.buffer !== buf) return;
    deck.key = saved && rec?.key ? rec.key : detectKey(buf);
    if (deck.analysis) {
      const keep = saved && rec?.structure && (rec.structure.vocalSource === "stems" || !deck.stems);
      deck.structure = keep ? rec!.structure : analyzeStructure(buf, deck.analysis, deck.stems ? deck.stems.vocals : null);
    }
    if (rec) saveAnalysis(rec, deck, buf);
    persistSig[L] = deckSig(deck);
  }, 30);
  if (!autoStems) return;
  if (rec?.stems) void loadSavedStems(L, rec, buf);
  else if (autoSplit) void startSplit(L);
}

// ---------- library: saved analysis, cues and stems ----------
function applySavedCues(deck: Deck, rec: TrackRecord) {
  if (rec.hotCues.length) deck.hotCues = Array.from({ length: HOT_CUE_COUNT }, (_, i) => rec.hotCues[i] ?? null);
  if (rec.loop) deck.lastLoop = { ...rec.loop };
  if (rec.cuePoint !== null && deck.buffer && rec.cuePoint < deck.buffer.duration) {
    deck.cuePoint = rec.cuePoint;
    deck.seek(rec.cuePoint);
  }
}

function saveAnalysis(rec: TrackRecord, deck: Deck, buf: AudioBuffer) {
  if (!deck.analysis) return;
  lib.update(rec.id, { grid: gridOf(deck.analysis), key: deck.key, structure: deck.structure, analysisVersion: ANALYSIS_VERSION, duration: buf.duration });
}

/** Two fingerprints of what the user can edit on a deck: cues/loop, and the beat grid. */
function deckSig(d: Deck): { cue: string; grid: string } {
  const a = d.analysis;
  return {
    cue: `${d.cuePoint.toFixed(3)}|${d.hotCues.map((c) => (c === null ? "-" : c.toFixed(3))).join(",")}|${d.lastLoop ? `${d.lastLoop.start.toFixed(3)}-${d.lastLoop.end.toFixed(3)}` : ""}`,
    grid: a ? `${a.beats.length}|${a.beats[0].toFixed(4)}|${a.beats[a.beats.length - 1].toFixed(4)}|${a.barOffset}|${a.manual?.downbeat?.toFixed(3) ?? ""}|${a.manual?.edited ? 1 : 0}` : "",
  };
}

/** Save cue and grid edits back to the library (checked 10x a second, written only when something changed). */
function persistDeck(L: Label) {
  const id = libTrack[L], prev = persistSig[L];
  if (!id || !prev) return;
  const d = deckOf(L);
  const now = deckSig(d);
  if (now.cue !== prev.cue) lib.update(id, { cuePoint: d.cuePoint, hotCues: [...d.hotCues], loop: d.lastLoop ? { ...d.lastLoop } : null });
  if (now.grid !== prev.grid && d.analysis && d.buffer) {
    // bars moved, so the sections move with them
    d.structure = analyzeStructure(d.buffer, d.analysis, d.stems ? d.stems.vocals : null);
    lib.update(id, { grid: gridOf(d.analysis), structure: d.structure });
  }
  persistSig[L] = now;
}

async function loadSavedStems(L: Label, rec: TrackRecord, buf: AudioBuffer) {
  const d = deckOf(L);
  const f = rec.folderId ? lib.folders.get(rec.folderId) : undefined;
  if (f && lib.access.get(f.id) !== "granted") {
    renderStems(L, `Saved stems are in "${f.name}": open the library and press Reconnect, or press SPLIT`);
    return;
  }
  renderStems(L, "Loading saved stems…", 0.4);
  const set = await lib.loadStems(rec);
  if (d.buffer !== buf) return;
  if (!set) { renderStems(L, "Saved stems were missing, separating again…"); if (autoSplit) void startSplit(L); return; }
  d.setStems(set);
  if (d.analysis && rec.structure?.vocalSource !== "stems") {
    d.structure = analyzeStructure(buf, d.analysis, set.vocals);
    lib.update(rec.id, { structure: d.structure });
  }
  renderStems(L, "Ready · saved stems", 1);
}

/** Full analysis of a file for the library (background "Analyse" and Automix queue). Returns the Automix profile. */
async function analyzeForLibrary(rec: TrackRecord, file: File) {
  const buf = await ensureMixer().ctx.decodeAudioData(await file.arrayBuffer());
  const a = analyze(buf);
  if (rec.grid?.manual?.downbeat !== undefined) reapplyDownbeat(a, rec.grid.manual.downbeat);
  const key = detectKey(buf);
  const st = analyzeStructure(buf, a, null);
  lib.update(rec.id, { grid: gridOf(a), key, structure: st, analysisVersion: ANALYSIS_VERSION, duration: buf.duration });
  return { name: rec.title || file.name.replace(/\.[a-z0-9]{2,5}$/i, ""), bpm: a.bpm, key, energy: st?.energy ?? 0.5, duration: buf.duration, groove: a.groove, genre: genreOf({ analysis: a, structure: st }) };
}

/** Automix profile straight from the library when the track was analysed before (no decoding). */
async function profileForQueue(f: File) {
  let rec: TrackRecord | undefined;
  try { rec = lib.ready ? await lib.recordFor(f) : undefined; } catch { rec = undefined; }
  if (rec && lib.hasCurrentAnalysis(rec) && rec.grid) {
    const g = rec.grid;
    const a = { groove: g.groove, bpm: g.bpm } as Analysis;
    return { name: rec.title || f.name.replace(/\.[a-z0-9]{2,5}$/i, ""), bpm: g.bpm, key: rec.key, energy: rec.structure?.energy ?? 0.5, duration: g.duration, groove: g.groove, genre: genreOf({ analysis: a, structure: rec.structure }) };
  }
  if (rec) return analyzeForLibrary(rec, f);
  return profileOf(f.name.replace(/\.[a-z0-9]{2,5}$/i, ""), await ensureMixer().ctx.decodeAudioData(await f.arrayBuffer()));
}

// ---------- stems ----------
function fmtStatus(s: StemStatus): string {
  const pct = Math.round(s.progress * 100);
  switch (s.phase) {
    case "queued": return "Waiting for the other deck's split to finish…";
    case "resampling": return "Preparing audio…";
    case "model-download": return s.detail === "cached" ? "Loading model from cache…" : `Downloading the AI model (one time) ${pct}% · ${s.detail ?? ""}`;
    case "model-load": return "Starting the model…";
    default: return `Separating ${pct}% · ${s.detail ?? ""}`;
  }
}

function renderStems(L: Label, message?: string, progress = 0) {
  const d = deckOf(L);
  const ready = d.stems !== null;
  const busy = jobs[L] !== null;
  $(`${L}-split`).textContent = busy ? "CANCEL" : ready ? "RE-SPLIT" : "SPLIT";
  ($(`${L}-split`) as HTMLButtonElement).disabled = !d.buffer;
  const on = $<HTMLButtonElement>(`${L}-stemsOn`);
  on.disabled = !ready;
  on.textContent = d.stemsOn ? "STEMS ON" : "STEMS OFF";
  on.classList.toggle("on", ready && d.stemsOn);
  if (message !== undefined) $(`${L}-stemStatus`).textContent = message;
  ($(`${L}-stemProg`) as HTMLElement).style.width = `${Math.round(progress * 100)}%`;
  STEM_ORDER.forEach((n) => {
    const b = $<HTMLButtonElement>(`${L}-stem-${n}`);
    b.disabled = !ready;
    b.classList.toggle("off", ready && d.stemMuted[n]);
    b.classList.toggle("dim", ready && !d.stemsOn);
  });
}

async function startSplit(L: Label) {
  const d = deckOf(L);
  if (!d.buffer) return;
  if (jobs[L]) { jobs[L]!.cancel(); return; }
  renderStems(L, "Starting…", 0);
  const buf = d.buffer;
  let job: StemJob | undefined;
  job = separator.split(buf, (s) => {
    if (job && jobs[L] !== job) return; // stale status from a replaced job
    renderStems(L, fmtStatus(s), s.phase === "separating" || s.phase === "model-download" ? s.progress : 0);
  });
  jobs[L] = job;
  renderStems(L, "Starting…", 0);
  try {
    const set = await job.promise;
    if (jobs[L] !== job || d.buffer !== buf) return; // replaced or another track was loaded
    jobs[L] = null;
    d.setStems(set);
    if (d.analysis) d.structure = analyzeStructure(buf, d.analysis, set.vocals); // vocal stem makes verse/chorus detection reliable
    const how = separator.backend === "webgpu" ? "GPU" : separator.backend === "rough" ? "rough dev split" : "CPU";
    renderStems(L, `Ready · ${how}`, 1);
    const rec = lib.get(libTrack[L]);
    if (rec && separator.backend !== "rough") {
      if (d.structure) lib.update(rec.id, { structure: d.structure });
      // keep the stems next to the music so this track never needs separating again
      renderStems(L, `Ready · ${how} · saving stems…`, 1);
      lib.saveStems(rec, set, separator.backend)
        .then((why) => { if (d.buffer === buf && !jobs[L]) renderStems(L, why ? `Ready · ${how} · not saved: ${why}` : `Ready · ${how} · saved for next time`, 1); })
        .catch((err) => { console.error(err); if (d.buffer === buf && !jobs[L]) renderStems(L, `Ready · ${how} · could not save stems: ${(err as Error).message}`, 1); });
    }
  } catch (e) {
    if (jobs[L] === job) jobs[L] = null;
    else if (d.buffer !== buf) return;
    const msg = e instanceof Error ? e.message : String(e);
    renderStems(L, msg === "cancelled" ? "Cancelled" : `Split failed: ${msg}`, 0);
  }
}

// ---------- demo songs ----------
const songCache = new Map<number, Promise<SongRender>>();
function songOf(idx: number): Promise<SongRender> {
  let p = songCache.get(idx);
  if (!p) { p = renderSong(SONG_TRACKS[idx]); songCache.set(idx, p); }
  return p;
}
async function loadSong(L: Label, idx: number) {
  $(`${L}-title`).textContent = "Rendering demo song…";
  $(`${L}-artist`).textContent = "this takes a few seconds the first time";
  const song = await songOf(idx);
  const spec = SONG_TRACKS[idx];
  await loadBuffer(L, song.mix, spec.name, "Built-in demo song (original, copyright-free)", generatedArt(spec.name), false);
  const d = deckOf(L);
  d.setStems(song.stems);
  if (d.analysis) d.structure = analyzeStructure(song.mix, d.analysis, song.stems.vocals);
  renderStems(L, "Ready · exact demo stems", 1);
}

// ---------- files ----------
async function loadFile(L: Label, file: File, known?: TrackRecord) {
  $(`${L}-title`).textContent = `Decoding ${file.name}…`;
  $(`${L}-artist`).textContent = "";
  try {
    const [buf, meta, rec] = await Promise.all([
      ensureMixer().ctx.decodeAudioData(await file.arrayBuffer()),
      readMeta(file, L),
      known ? Promise.resolve(known) : lib.ready ? lib.recordFor(file).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    const base = file.name.replace(/\.[a-z0-9]{2,5}$/i, "");
    const title = meta.title || base;
    if (rec && !rec.folderId) lib.update(rec.id, { title, artist: meta.artist ?? "", duration: buf.duration });
    await loadBuffer(L, buf, title, meta.artist, meta.artUrl, true, meta.embedded ? "file" : "generated", rec);
    if (!meta.embedded && spotify.isConnected()) {
      const cover = await spotify.findCover(title, meta.artist);
      if (cover && deckOf(L).buffer === buf) setMeta(L, title, meta.artist, cover, "spotify");
    }
  } catch (err) {
    $(`${L}-title`).textContent = `Could not decode ${file.name}`;
    console.error(err);
  }
}

/** Load dropped files: the first goes to the chosen deck, a second one to the other deck. */
function loadFiles(L: Label, files: File[]) {
  const audio = files.filter((f) => f.type.startsWith("audio/") || /\.(mp3|wav|flac|ogg|m4a|aac|aif|aiff|opus|webm)$/i.test(f.name));
  if (!audio.length) return;
  void loadFile(L, audio[0]);
  if (audio[1]) void loadFile(L === "A" ? "B" : "A", audio[1]);
}

// ---------- wiring ----------
LABELS.forEach((L) => {
  $(`${L}-play`).onclick = async () => { await ensureMixer().resume(); deckOf(L).toggle(); };
  $(`${L}-sync`).onclick = () => {
    const d = deckOf(L);
    if (d.syncTo) d.disableSync();
    else d.enableSync(otherOf(L));
  };

  $(`${L}-snap`).onclick = async () => {
    const d = deckOf(L), b = $(`${L}-snap`);
    const ms = d.snapBeats(otherOf(L));
    b.textContent = ms === null ? "SNAP: both decks must play" : Math.abs(ms) < 3 ? "ON BEAT" : `MOVED ${ms > 0 ? "+" : ""}${ms} ms`;
    setTimeout(() => { b.textContent = "SNAP"; }, 1600);
  };
  $(`${L}-quant`).onclick = () => {
    const on = !deckOf(L).quantize;
    LABELS.forEach((x) => { deckOf(x).quantize = on; });
    try { localStorage.setItem("djtool.quant", on ? "1" : "0"); } catch { /* ignore */ }
  };

  // CUE: playing → return to cue and stop; stopped away from cue → set cue here;
  // stopped at cue → hold to preview, release to return.
  const cueBtn = $(`${L}-cue`);
  let previewing = false;
  cueBtn.addEventListener("pointerdown", async () => {
    await ensureMixer().resume();
    const d = deckOf(L);
    if (d.playing) { d.cue(); return; }
    if (Math.abs(d.position - d.cuePoint) > 0.02) { d.cue(); return; }
    d.seek(d.cuePoint);
    d.play();
    previewing = true;
  });
  const endPreview = () => {
    if (!previewing) return;
    previewing = false;
    const d = deckOf(L);
    d.pause();
    d.seek(d.cuePoint);
  };
  cueBtn.addEventListener("pointerup", endPreview);
  cueBtn.addEventListener("pointerleave", endPreview);

  const ts = $<HTMLInputElement>(`${L}-tempoSlider`);
  ts.oninput = () => deckOf(L).setTempoPercent(parseFloat(ts.value));
  // NATIVE BPM: glide (or jump) back to the track's own tempo, at the speed picked in the menu
  $(`${L}-reset`).onclick = () => deckOf(L).returnToNative(rampBeats[L]);
  $<HTMLSelectElement>(`${L}-ramp`).onchange = (e) => { rampBeats[L] = parseInt((e.target as HTMLSelectElement).value, 10); };
  const kl = $<HTMLButtonElement>(`${L}-keylock`);
  kl.onclick = async () => {
    const d = deckOf(L);
    kl.disabled = true;
    try { await ensureMixer().resume(); await d.setKeyLock(!d.keyLock); }
    catch (err) { console.error(err); $(`${L}-stemStatus`).textContent = "Key lock could not start"; }
    kl.disabled = false;
  };

  const bendBtn = (id: string, f: number) => {
    const b = $(id);
    b.addEventListener("pointerdown", () => deckOf(L).setBend(f));
    const up = () => deckOf(L).setBend(1);
    b.addEventListener("pointerup", up);
    b.addEventListener("pointerleave", up);
  };
  bendBtn(`${L}-bendL`, 0.96);
  bendBtn(`${L}-bendR`, 1.04);

  const jog = $(`${L}-jog`);
  let jx = 0, jdrag = false;
  jog.addEventListener("pointerdown", (e) => { jdrag = true; jx = e.clientX; jog.setPointerCapture(e.pointerId); });
  jog.addEventListener("pointermove", (e) => {
    if (!jdrag) return;
    const dx = Math.max(-60, Math.min(60, e.clientX - jx));
    deckOf(L).setBend(1 + dx / 600);
  });
  const jogEnd = () => { if (jdrag) { jdrag = false; deckOf(L).setBend(1); } };
  jog.addEventListener("pointerup", jogEnd);
  jog.addEventListener("pointercancel", jogEnd);

  // pads + loops
  $(`${L}-modeCue`).onclick = () => setPadMode(L, "cue");
  $(`${L}-modeLoop`).onclick = () => setPadMode(L, "loop");
  for (let i = 0; i < HOT_CUE_COUNT; i++) {
    const pad = $(`${L}-pad${i}`);
    pad.onclick = async (e) => { await ensureMixer().resume(); padPress(L, i, e.shiftKey); };
    pad.oncontextmenu = (e) => { e.preventDefault(); if (padMode[L] === "cue") deckOf(L).clearHotCue(i); };
  }
  setPadMode(L, "cue");
  $(`${L}-lin`).onclick = () => deckOf(L).markLoopIn();
  $(`${L}-lout`).onclick = () => deckOf(L).markLoopOut();
  $(`${L}-lre`).onclick = () => deckOf(L).reloop();
  $(`${L}-lhalf`).onclick = () => deckOf(L).scaleLoop(0.5);
  $(`${L}-ldbl`).onclick = () => deckOf(L).scaleLoop(2);

  // beat grid editing
  const withGrid = (fn: (d: Deck) => void) => () => { const d = deckOf(L); if (d.analysis) fn(d); };
  $(`${L}-gL`).onclick = withGrid((d) => { shiftGrid(d.analysis!, -0.005); markEdited(d.analysis!); });
  $(`${L}-gR`).onclick = withGrid((d) => { shiftGrid(d.analysis!, 0.005); markEdited(d.analysis!); });
  $(`${L}-gAnchor`).onclick = withGrid((d) => { anchorGrid(d.analysis!, d.position); markEdited(d.analysis!); });
  $(`${L}-gHalf`).onclick = withGrid((d) => { scaleGrid(d.analysis!, "half"); markEdited(d.analysis!); });
  $(`${L}-gDouble`).onclick = withGrid((d) => { scaleGrid(d.analysis!, "double"); markEdited(d.analysis!); });
  $(`${L}-gOne`).onclick = withGrid((d) => markDownbeat(d.analysis!, d.position));

  // stems
  $(`${L}-split`).onclick = () => startSplit(L);
  $(`${L}-stemsOn`).onclick = () => { const d = deckOf(L); d.setStemsOn(!d.stemsOn); renderStems(L); };
  STEM_ORDER.forEach((n) => {
    $(`${L}-stem-${n}`).onclick = (e) => {
      const d = deckOf(L);
      if ((e as MouseEvent).shiftKey) d.soloStem(n as StemName);
      else d.setStemMuted(n as StemName, !d.stemMuted[n as StemName]);
      renderStems(L);
    };
  });
  renderStems(L);

  // FX
  [0, 1, 2].forEach((i) => {
    const slot = () => deckOf(L).fx[i];
    $<HTMLSelectElement>(`${L}-fxtype${i}`).onchange = async (e) => {
      await ensureMixer().resume();
      slot().setType((e.target as HTMLSelectElement).value as FxType);
    };
    $<HTMLSelectElement>(`${L}-fxdiv${i}`).onchange = (e) => slot().setDivision(parseFloat((e.target as HTMLSelectElement).value));
    $<HTMLInputElement>(`${L}-fxamt${i}`).oninput = (e) => slot().setAmount(parseFloat((e.target as HTMLInputElement).value));
    const on = $(`${L}-fxon${i}`);
    on.onclick = () => { slot().setOn(!slot().on); on.classList.toggle("on", slot().on); };
  });

  // mixer
  (["high", "mid", "low"] as const).forEach((b) => {
    const el = $<HTMLInputElement>(`${L}-${b}`);
    el.oninput = () => deckOf(L).setEq(b, sliderToDb(parseFloat(el.value)));
    el.ondblclick = () => { el.value = "0"; deckOf(L).setEq(b, 0); };
  });
  makeKnob($(`${L}-filter`), (v) => { deckOf(L).setFilter(v); filterLabels(L, v); });
  const vol = $<HTMLInputElement>(`${L}-vol`);
  vol.oninput = () => deckOf(L).setVolume(parseFloat(vol.value));

  // loading
  $<HTMLSelectElement>(`${L}-practice`).onchange = async (e) => {
    const sel = e.target as HTMLSelectElement;
    if (sel.value === "") return;
    const picked = sel.value;
    if (picked.startsWith("s")) { sel.value = ""; await loadSong(L, parseInt(picked.slice(1), 10)); return; }
    const spec = PRACTICE_TRACKS[parseInt(sel.value, 10)];
    $(`${L}-title`).textContent = "Rendering practice track…";
    let buf = practiceCache.get(spec.name);
    if (!buf) { buf = await renderPractice(spec); practiceCache.set(spec.name, buf); }
    await loadBuffer(L, buf, spec.name, "Built-in practice track", generatedArt(spec.name), false);
    sel.value = "";
  };
  const input = $<HTMLInputElement>(`${L}-file`);
  input.onchange = () => { if (input.files) loadFiles(L, [...input.files]); input.value = ""; };

  // the whole screen and deck panels are drop targets too (the full-window veil below is the big one)
  document.querySelectorAll<HTMLElement>(`[data-deck="${L}"]`).forEach((el) => {
    if (el.closest("#veil")) return;
    el.addEventListener("dragover", (e) => { e.preventDefault(); });
    el.addEventListener("drop", (e) => { e.preventDefault(); e.stopPropagation(); hideVeil(); if (!dropLibraryTrack(L, e)) loadFiles(L, [...(e.dataTransfer?.files ?? [])]); });
  });

  // zoom
  const applyZoom = (i: number) => {
    zoomIdx[L] = Math.max(0, Math.min(ZOOM_STEPS.length - 1, i));
    $(`${L}-zlbl`).textContent = `${ZOOM_STEPS[zoomIdx[L]]}s`;
  };
  applyZoom(zoomIdx[L]);
  $(`${L}-zin`).onclick = () => applyZoom(zoomIdx[L] - 1);
  $(`${L}-zout`).onclick = () => applyZoom(zoomIdx[L] + 1);
  const zoomCv = $<HTMLCanvasElement>(`${L}-zoom`);
  let wheelAcc = 0;
  zoomCv.addEventListener("wheel", (e) => {
    e.preventDefault();
    wheelAcc += e.deltaY;
    if (Math.abs(wheelAcc) >= 60) { applyZoom(zoomIdx[L] + Math.sign(wheelAcc)); wheelAcc = 0; }
  }, { passive: false });

  // drag the waveform to scrub in real time (audible, like touching a record)
  let scrub: { x: number; t: number } | null = null;
  zoomCv.addEventListener("pointerdown", async (e) => {
    const d = deckOf(L);
    if (!d.buffer) return;
    await ensureMixer().resume();
    zoomCv.setPointerCapture(e.pointerId);
    d.beginScrub();
    scrub = { x: e.clientX, t: d.position };
    zoomCv.classList.add("grabbing");
  });
  zoomCv.addEventListener("pointermove", (e) => {
    if (!scrub) return;
    const pps = zoomCv.clientWidth / ZOOM_STEPS[zoomIdx[L]];
    deckOf(L).scrubTo(scrub.t - (e.clientX - scrub.x) / pps);
  });
  const scrubEnd = () => { if (!scrub) return; scrub = null; zoomCv.classList.remove("grabbing"); deckOf(L).endScrub(); };
  zoomCv.addEventListener("pointerup", scrubEnd);
  zoomCv.addEventListener("pointercancel", scrubEnd);

  // overview: click or drag to jump
  const over = $<HTMLCanvasElement>(`${L}-over`);
  let seeking = false;
  const seekTo = (e: PointerEvent) => {
    const d = deckOf(L);
    if (!d.buffer) return;
    const r = over.getBoundingClientRect();
    d.seek(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d.buffer.duration);
  };
  over.addEventListener("pointerdown", (e) => {
    // clicking the coloured section strip along the bottom edits that section's label instead of seeking
    const d = deckOf(L), r = over.getBoundingClientRect();
    if (d.structure && d.buffer && e.clientY - r.top >= r.height - Math.min(12, r.height * 0.3) - 2) {
      const t = ((e.clientX - r.left) / r.width) * d.buffer.duration;
      const i = d.structure.sections.findIndex((x) => t >= x.start && t < x.end);
      if (i >= 0) { openSectionMenu(L, i, e.clientX, e.clientY); return; }
    }
    seeking = true; over.setPointerCapture(e.pointerId); seekTo(e);
  });
  over.addEventListener("pointermove", (e) => { if (seeking) seekTo(e); });
  over.addEventListener("pointerup", () => (seeking = false));
});

// ---------- section labels: click a section to relabel it, or paste headings ----------
function closeSectionMenu() { document.getElementById("secMenu")?.remove(); }
function openSectionMenu(L: Label, index: number, x: number, y: number) {
  closeSectionMenu();
  const d = deckOf(L), st = d.structure;
  if (!st) return;
  const sec = st.sections[index];
  const m = document.createElement("div");
  m.id = "secMenu"; m.className = "secmenu";
  m.style.left = `${Math.min(x, window.innerWidth - 190)}px`; m.style.top = `${Math.max(8, y - 230)}px`;
  m.innerHTML = `<div class="secmenu-h">Section ${index + 1} · bars ${sec.startBar + 1}–${sec.endBar}</div>` +
    SECTION_LABELS.map((l) => `<button data-l="${l}" class="${l === sec.label ? "on" : ""}">${l[0].toUpperCase() + l.slice(1)}</button>`).join("") +
    `<button data-paste="1" class="paste">Paste headings…</button>`;
  m.onclick = (e) => {
    const b = (e.target as HTMLElement).closest("button");
    if (!b) return;
    if (b.dataset.l) { relabelSection(st, index, b.dataset.l as never); closeSectionMenu(); }
    else if (b.dataset.paste) { closeSectionMenu(); openHeadingsBox(L); }
  };
  document.body.appendChild(m);
  setTimeout(() => window.addEventListener("pointerdown", function h(ev) { if (!(ev.target as HTMLElement).closest("#secMenu")) { closeSectionMenu(); window.removeEventListener("pointerdown", h); } }), 0);
}
function openHeadingsBox(L: Label) {
  const d = deckOf(L);
  if (!d.structure) return;
  document.getElementById("secBox")?.remove();
  const box = document.createElement("div");
  box.id = "secBox"; box.className = "secbox";
  box.innerHTML = `<div class="secbox-in"><h3>Section headings · Deck ${L}</h3>
    <p>Paste only the tags from a lyrics page (for example <code>[Intro]</code> <code>[Verse 1]</code> <code>[Chorus]</code>). They are fitted to the song in order; Pre-Chorus counts as verse, Bridge as breakdown.</p>
    <textarea placeholder="[Intro]\n[Verse 1]\n[Pre-Chorus]\n[Chorus]\n[Verse 2]\n[Chorus]\n[Bridge]\n[Chorus]\n[Outro]"></textarea>
    <div class="secbox-msg"></div>
    <div class="secbox-btns"><button class="go">Apply</button><button class="close">Close</button></div></div>`;
  const ta = box.querySelector("textarea")!, msg = box.querySelector(".secbox-msg") as HTMLElement;
  (box.querySelector(".go") as HTMLElement).onclick = () => { const r = applyHeadings(d.structure!, ta.value); msg.textContent = r.message; msg.className = "secbox-msg " + (r.ok ? "ok" : "bad"); };
  (box.querySelector(".close") as HTMLElement).onclick = () => box.remove();
  document.body.appendChild(box);
  ta.focus();
}
(window as unknown as { __secTools: unknown }).__secTools = { applyHeadings, relabelSection };

// ---------- full-window drop veil ----------
const veil = $("veil");
let dragDepth = 0;
const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].some((t) => t === "Files" || t === TRACK_MIME);
/** A row dragged out of the library onto a deck. */
function dropLibraryTrack(L: Label, e: DragEvent): boolean {
  const raw = e.dataTransfer?.getData(TRACK_MIME);
  if (!raw) return false;
  const ids = JSON.parse(raw) as string[];
  if (ids[0]) void libApi.loadTrack(L, ids[0]).catch((err) => libUi.setNotice((err as Error).message));
  return true;
}
function hideVeil() { dragDepth = 0; veil.classList.remove("show"); veil.querySelectorAll("div").forEach((x) => x.classList.remove("hot")); }
window.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; veil.classList.add("show"); });
window.addEventListener("dragleave", (e) => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) hideVeil(); });
window.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener("drop", (e) => { if (hasFiles(e)) { e.preventDefault(); hideVeil(); } });
veil.querySelectorAll<HTMLElement>("div[data-deck]").forEach((half) => {
  half.addEventListener("dragover", (e) => { e.preventDefault(); half.classList.add("hot"); });
  half.addEventListener("dragleave", () => half.classList.remove("hot"));
  half.addEventListener("drop", (e) => {
    e.preventDefault(); e.stopPropagation();
    const L = half.dataset.deck as Label;
    hideVeil();
    if (!dropLibraryTrack(L, e)) loadFiles(L, [...(e.dataTransfer?.files ?? [])]);
  });
});

// ---------- Spotify cover art settings ----------
const spPanel = $("spPanel");
$("spRedirect").textContent = spotify.redirectUri();
$<HTMLInputElement>("spId").value = spotify.getClientId();
const spState = () => { $("spState").textContent = spotify.isConnected() ? "● connected" : "not connected"; $("spState").classList.toggle("ok", spotify.isConnected()); };
spState();
$("spBtn").onclick = () => { spPanel.hidden = !spPanel.hidden; };
$("spConnect").onclick = async () => {
  spotify.setClientId($<HTMLInputElement>("spId").value);
  try { await spotify.connect(); } catch (e) { $("spState").textContent = (e as Error).message; }
};
$("spDisconnect").onclick = () => { spotify.disconnect(); spState(); };
void spotify.handleRedirect().then((msg) => { if (msg) { spPanel.hidden = false; spState(); $("spState").textContent = msg; } });

// ---------- options, recording, full screen ----------
$<HTMLInputElement>("autosplit").onchange = (e) => { autoSplit = (e.target as HTMLInputElement).checked; };
$("fsBtn").onclick = () => { if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen(); };

const recBtn = $<HTMLButtonElement>("recBtn");
const recSave = $<HTMLButtonElement>("recSave");
const recDiscard = $<HTMLButtonElement>("recDiscard");
function renderRec() {
  const st = recorder.state;
  recBtn.textContent = st === "recording" ? "■ STOP" : "● REC";
  recBtn.classList.toggle("live", st === "recording");
  recBtn.hidden = st === "unsaved";
  recSave.hidden = recDiscard.hidden = st !== "unsaved";
  $("rec").classList.toggle("live", st === "recording");
}
async function saveRecording() {
  if (!recorder.blob) return;
  const r = await saveBlob(recorder.blob, recordingFileName());
  if (r === "saved") { recorder.markSaved(); renderRec(); }
}
recBtn.onclick = async () => {
  const m = ensureMixer();
  await m.resume();
  if (recorder.state === "idle") {
    await recorder.start(m.ctx, m.master);
    renderRec();
  } else if (recorder.state === "recording") {
    await recorder.stop(m.master);
    renderRec();
    await saveRecording(); // opens the Save dialog straight away
  }
};
recSave.onclick = () => void saveRecording();
recDiscard.onclick = () => { if (confirm("Discard this recording?")) { recorder.markSaved(); renderRec(); } };
window.addEventListener("beforeunload", (e) => { if (recorder.state !== "idle") { e.preventDefault(); e.returnValue = ""; } });

$<HTMLInputElement>("xfade").oninput = (e) => ensureMixer().setCrossfader(parseFloat((e.target as HTMLInputElement).value));
$("xfade").ondblclick = () => { $<HTMLInputElement>("xfade").value = "0.5"; ensureMixer().setCrossfader(0.5); };

// keyboard: pad keys per deck
const KEYS: Record<string, [Label, number]> = {};
["KeyQ", "KeyW", "KeyE", "KeyR", "KeyA", "KeyS", "KeyD", "KeyF"].forEach((c, i) => (KEYS[c] = ["A", i]));
["KeyY", "KeyU", "KeyI", "KeyO", "KeyH", "KeyJ", "KeyK", "KeyL"].forEach((c, i) => (KEYS[c] = ["B", i]));

window.addEventListener("keydown", async (e) => {
  const tag = (e.target as HTMLElement).tagName;
  if (tag === "INPUT" || tag === "SELECT" || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.code === "Space") { e.preventDefault(); await ensureMixer().resume(); deckOf("A").toggle(); return; }
  if (e.code === "Enter") { e.preventDefault(); await ensureMixer().resume(); deckOf("B").toggle(); return; }
  // Z / M: mark the beat under the playhead as bar 1 on deck A / B (tap on the first kick while the track plays)
  if (e.code === "KeyZ" || e.code === "KeyM") {
    const L: Label = e.code === "KeyZ" ? "A" : "B";
    const d = deckOf(L);
    if (d.analysis) { e.preventDefault(); markDownbeat(d.analysis, d.position); }
    return;
  }
  if (e.code === "KeyX") { if (amx.markLive()) e.preventDefault(); return; }
  const hit = KEYS[e.code];
  if (hit) { e.preventDefault(); await ensureMixer().resume(); padPress(hit[0], hit[1], e.shiftKey); }
});

// ---------- automix ----------
/** Steady tempo readout: the track's one tempo times the pitch fader. Tracks whose tempo really changes show their average with a ~. */
function shownBpm(d: Deck): string {
  const a = d.analysis!;
  return (a.bpm * d.rate).toFixed(1) + (a.mode === "variable" ? "~" : "");
}
function deckProfile(l: Label) {
  const d = deckOf(l);
  return d.analysis && d.buffer ? { name: d.title, analysis: d.analysis, structure: d.structure, key: d.key ? transposeKey(d.key, d.keyShift) : null, duration: d.buffer.duration, hasStems: d.stems !== null } : null;
}
const amx = new AutomixUI({
  ensureMixer,
  deckOf,
  profile: deckProfile,
  loadFile: (l, f) => loadFile(l, f),
  loadSong: (l, i) => loadSong(l, i),
  analyzeFile: (f) => profileForQueue(f),
  songInfo: async (i) => profileOf(SONG_TRACKS[i].name, (await songOf(i)).mix),
  songNames: SONG_TRACKS.map((t) => t.name),
  reflect: reflectDeck,
  coach: document.querySelector("header .hint") as HTMLElement,
});
$("amxBtn").onclick = () => amx.toggle();

// ---------- library ----------
const libApi = {
  async loadTrack(L: Label, id: string) {
    const rec = lib.get(id);
    if (!rec) throw new Error("Track not found in the library");
    const file = await lib.fileFor(rec);
    if (!file) throw new Error(`"${rec.fileName}" was moved or deleted. Rescan its folder.`);
    await loadFile(L, file, rec);
  },
  deckInfo(L: Label) {
    if (!mixer) return null;
    const d = deckOf(L);
    return d.buffer ? { trackId: libTrack[L], title: d.title, bpm: d.analysis ? d.bpm : 0, key: d.key, playing: d.playing } : null;
  },
  referenceDeck(): Label | null {
    if (!mixer) return null;
    const playing = LABELS.filter((l) => deckOf(l).playing && deckOf(l).buffer);
    if (playing.length === 1) return playing[0];
    if (playing.length === 2) return lastStarted ?? "A";
    return lastLoaded;
  },
  sendToQueue(files: File[]) { if (!amx.open) amx.toggle(); void amx.addFiles(files); },
  async analyze(t: TrackRecord, file: File) { await analyzeForLibrary(t, file); },
  busy() { return !!mixer && LABELS.some((l) => deckOf(l).playing); },
};
const libUi = new LibraryUI(lib, libApi, app, $("libBtn"));
$("libBtn").onclick = () => libUi.toggle();
void lib.init().catch((e) => { console.error(e); libUi.setNotice(`Library could not open: ${(e as Error).message}`); });

initHelp($<HTMLInputElement>("helpMode"));

// ---------- canvas sizing (sharp on high-DPI screens) ----------
const dprNow = () => Math.min(2, window.devicePixelRatio || 1);
function fitCanvas(c: HTMLCanvasElement) {
  const w = Math.max(1, Math.round(c.clientWidth * dprNow())), h = Math.max(1, Math.round(c.clientHeight * dprNow()));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
}
const ro = new ResizeObserver((entries) => entries.forEach((en) => fitCanvas(en.target as HTMLCanvasElement)));
LABELS.forEach((L) => { ro.observe($(`${L}-zoom`)); ro.observe($(`${L}-over`)); });

// ---------- render loop ----------
const text = new Map<string, string>();
/** Write to the page only when the text changed, so the browser has less to do each frame. */
function setText(id: string, v: string) {
  if (text.get(id) === v) return;
  text.set(id, v);
  $(id).textContent = v;
}
const jogAngle: Record<Label, number> = { A: 0, B: 0 };
let last = performance.now();
let lastSlow = 0;
function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const slow = now - lastSlow > 100; // text and button states update 10x a second; pictures every frame
  if (slow) lastSlow = now;
  if (slow) libUi.tick();
  if (mixer) {
    mixer.tick();
    amx.tick(now);
    LABELS.forEach((L) => {
      const d = deckOf(L);
      if (d.playing) {
        playedSec[L] += dt;
        if (!wasPlaying[L]) lastStarted = L;
        // log to history once a track has really been played (not just previewed from the cue point)
        const rec = lib.get(libTrack[L]);
        if (rec && !logged[L] && playedSec[L] >= 20) { logged[L] = true; void lib.logPlay(rec, L); }
      }
      wasPlaying[L] = d.playing;
      if (slow) persistDeck(L);
    });
    LABELS.forEach((L) => {
      const d = deckOf(L);
      const mk: Mark[] = amx.marks(L);
      drawZoom($<HTMLCanvasElement>(`${L}-zoom`), d, ZOOM_STEPS[zoomIdx[L]], mk);
      drawOverview($<HTMLCanvasElement>(`${L}-over`), d, ZOOM_STEPS[zoomIdx[L]], mk);

      const spin = d.playing ? 200 * d.rate * d.bend : 0;
      jogAngle[L] = (jogAngle[L] + dt * spin) % 360;
      $(`${L}-disc`).style.transform = `rotate(${jogAngle[L].toFixed(2)}deg)`;

      if (!slow) return;
      const o = otherOf(L);
      setText(`${L}-bpm`, d.analysis ? shownBpm(d) : "--");
      setText(`${L}-tempo`, `${((d.rate - 1) * 100).toFixed(1)}%`);
      setText(`${L}-time`, d.buffer ? `${fmt(d.position)} / ${fmt(d.buffer.duration)}` : "0:00 / 0:00");
      setText(`${L}-gmode`, d.analysis ? (d.analysis.mode === "fixed" ? "FIXED GRID" : "DRIFT GRID") : "—");
      $(`${L}-gmode`).classList.toggle("drift", d.analysis?.mode === "variable");

      // jog centre: BPM and time
      const dur = d.buffer?.duration ?? 0, pos = d.position, rem = Math.max(0, dur - pos);
      setText(`${L}-jbpm`, d.analysis ? shownBpm(d) : "--");
      setText(`${L}-jtime`, d.buffer ? fmt(pos) : "0:00");
      setText(`${L}-jrem`, d.buffer ? `-${fmt(rem)}` : "");

      // last 30 seconds: the jog and time pulse, faster in the last 10
      const ending = !!d.buffer && d.playing && !d.loop && rem > 0 && rem <= 30;
      $(`${L}-jog`).classList.toggle("ending", ending);
      $(`${L}-jog`).classList.toggle("urgent", ending && rem <= 10);
      $(`${L}-time`).classList.toggle("ending", ending);

      // key (shifted when key lock is off and the tempo has moved)
      const kb = d.key ? transposeKey(d.key, d.keyShift) : null;
      setText(`${L}-key`, kb ? `${camelot(kb)}${d.key!.confidence < 0.1 ? "?" : ""}` : d.buffer ? "…" : "--");
      setText(`${L}-keyname`, kb ? ` ${keyName(kb)}${d.keyShift ? ` (${d.keyShift > 0 ? "+" : ""}${d.keyShift})` : ""}` : "");
      $(`${L}-keylock`).classList.toggle("on", d.keyLock);
      $(`${L}-reset`).classList.toggle("on", d.ramp !== null);

      $(`${L}-play`).classList.toggle("on", d.playing);
      $(`${L}-play`).classList.toggle("armed", d.armed);
      $(`${L}-quant`).classList.toggle("on", d.quantize);
      $(`${L}-sync`).classList.toggle("on", d.syncTo !== null);
      if (d.syncTo || d.ramp) $<HTMLInputElement>(`${L}-tempoSlider`).value = String(Math.max(-8, Math.min(8, (d.rate - 1) * 100)));

      for (let i = 0; i < HOT_CUE_COUNT; i++) {
        const lit = padMode[L] === "cue" ? d.hotCues[i] !== null : d.loop !== null && d.loopBeats === LOOP_BEATS[i];
        $(`${L}-pad${i}`).classList.toggle("set", lit);
      }
      $(`${L}-lre`).classList.toggle("on", d.loop !== null);
      $(`${L}-lin`).classList.toggle("on", d.loopIn !== null);

      const err = d.phaseErrorMs(o);
      const dot = $(`${L}-phase`);
      if (err === null) dot.style.left = "calc(50% - 2px)";
      else {
        const c = Math.max(-100, Math.min(100, err));
        dot.style.left = `calc(${50 + c / 2}% - 2px)`;
        dot.classList.toggle("bad", Math.abs(err) > 25);
      }
    });
    if (recorder.state === "recording") {
      setText("recTime", fmt(recorder.seconds));
      $("recMeter").style.width = `${Math.min(100, recorder.peak * 100)}%`;
    }
  }
  requestAnimationFrame(frame);
}
LABELS.forEach((L) => { fitCanvas($(`${L}-zoom`)); fitCanvas($(`${L}-over`)); });
requestAnimationFrame(frame);

(window as unknown as { __dj: unknown }).__dj = {
  get mixer() { return ensureMixer(); },
  lib, libUi, libTrack,
  renderPractice, practiceBeatTimes, PRACTICE_TRACKS, separator, startSplit, loadFiles, recorder, jobs, detectKey, spotify, rampBeats, SONG_TRACKS, renderSong, analyze, analyzeStructure, amx, loadSong, planTransitions, kickEnvelope, deckProfile, harmonizeOrder,
};
