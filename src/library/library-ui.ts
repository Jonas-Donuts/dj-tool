// Library browser: a drawer under the decks with folders, collection, Prepare, crates, smart crates and history
// on the left, and a searchable, sortable track table on the right.

import { Library, RULE_FIELDS, camelotOf, keysCompatible, tempoCompatible, parseCamelot, ruleMatches } from "./library";
import { COLOR_TAGS, PREPARE_ID, type Crate, type SmartRule, type TrackRecord } from "./types";
import { fsSupported } from "./files";
import type { KeyInfo } from "../key";

type Label = "A" | "B";
export const TRACK_MIME = "application/x-djtool-tracks";

export interface LibraryApi {
  loadTrack(L: Label, id: string): Promise<void>;
  /** what is on a deck, for the "mixes with" filter */
  deckInfo(L: Label): { trackId: string | null; title: string; bpm: number; key: KeyInfo | null; playing: boolean } | null;
  /** deck to compare against: the one playing (latest started), else the last loaded */
  referenceDeck(): Label | null;
  sendToQueue(files: File[]): void;
  /** decode, analyse and save one track */
  analyze(t: TrackRecord, file: File): Promise<void>;
  /** true while a deck is playing (background analysis waits so the music never stutters) */
  busy(): boolean;
}

type View = { kind: "collection" } | { kind: "crate"; id: string } | { kind: "history"; id: string };
type Col = "order" | "title" | "artist" | "bpm" | "key" | "time" | "rating" | "plays" | "added";

const ROW_H = 30;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const fmtTime = (t: number) => (t > 0 ? `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}` : "");
const fmtDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "2-digit" });
const fmtClock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const keyHue = (t: TrackRecord) => { const c = parseCamelot(t.key); return c ? ((c.n - 1) * 30 + 200) % 360 : 0; };
const colorHex = (name: string) => COLOR_TAGS.find((c) => c.name === name)?.hex ?? "transparent";

export class LibraryUI {
  readonly el: HTMLElement;
  private view: View = { kind: "collection" };
  private search = "";
  private compat = false;
  private sort: { col: Col; dir: 1 | -1 } = { col: "added", dir: -1 };
  private rows: TrackRecord[] = [];
  private sel = new Set<string>();
  private anchor = -1;
  private renaming: string | null = null;
  private analyzing: { stop: boolean; done: number; total: number; waiting: boolean } | null = null;
  private notice = "";
  private dirtyRows = true;

  constructor(private lib: Library, private api: LibraryApi, mount: HTMLElement, private toggleBtn: HTMLElement) {
    this.el = document.createElement("section");
    this.el.className = "lib";
    this.el.id = "lib";
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="lib-grip" title="Drag to resize the library"></div>
      <aside class="lib-side" id="libSide"></aside>
      <div class="lib-main">
        <div class="lib-bar">
          <input type="search" id="libSearch" placeholder="Search title, artist, genre, tags…" spellcheck="false" />
          <button class="small" id="libCompat" title="Show only tracks whose key and tempo mix well with the playing deck">MIXES WITH…</button>
          <button class="small" id="libAnalyze" title="Work out BPM, beat grid, key and sections for tracks that have not been loaded yet. Pauses while a deck is playing."></button>
          <button class="small" id="libQueue" title="Add the tracks shown (or the selected ones) to the Automix queue">TO AUTOMIX</button>
          <span class="lib-note" id="libNote"></span>
          <span class="lib-count" id="libCount"></span>
        </div>
        <div class="lib-insp" id="libInsp" hidden></div>
        <div class="lib-table">
          <div class="lib-head" id="libHead"></div>
          <div class="lib-scroll" id="libScroll" tabindex="0"><div class="lib-spacer" id="libSpacer"></div></div>
        </div>
      </div>
      <dialog class="lib-dlg" id="libSmart"></dialog>`;
    mount.appendChild(this.el);

    const q = <T extends HTMLElement>(id: string) => this.el.querySelector<T>(`#${id}`)!;
    q<HTMLInputElement>("libSearch").oninput = (e) => { this.search = (e.target as HTMLInputElement).value; this.refresh(); };
    q("libCompat").onclick = () => { this.compat = !this.compat; this.refresh(); };
    q("libAnalyze").onclick = () => this.toggleAnalyze();
    q("libQueue").onclick = () => void this.sendToQueue();
    q("libScroll").addEventListener("scroll", () => this.paintRows());
    new ResizeObserver(() => this.paintRows()).observe(q("libScroll"));
    this.wireGrip(this.el.querySelector(".lib-grip")!);
    this.wireKeys();

    lib.addEventListener("change", (e) => {
      const what = (e as CustomEvent).detail as string;
      if (what === "scan") { this.renderSide(); this.renderBar(); return; }
      this.refresh();
    });
    this.refresh();
  }

  get open() { return !this.el.hidden; }
  toggle(force?: boolean) {
    this.el.hidden = force === undefined ? !this.el.hidden : !force;
    this.toggleBtn.classList.toggle("on", this.open);
    document.body.classList.toggle("lib-open", this.open);
    if (this.open) { this.refresh(); this.el.querySelector<HTMLElement>("#libScroll")!.focus({ preventScroll: true }); }
  }

  /** Called ~10x a second by the app: keeps the "mixes with" filter and deck badges current. */
  tick() {
    const lit = this.lib.needsReconnect();
    this.toggleBtn.classList.toggle("alert", lit);
    if (!this.open) return;
    const sig = this.deckSig();
    if (sig !== this.lastDeckSig) { this.lastDeckSig = sig; this.refresh(); }
  }
  private lastDeckSig = "";
  private deckSig() {
    const r = this.api.referenceDeck();
    const a = this.api.deckInfo("A"), b = this.api.deckInfo("B");
    const ref = r ? this.api.deckInfo(r) : null;
    return `${r}|${a?.trackId}|${b?.trackId}|${ref ? camelotKey(ref.key) + Math.round(ref.bpm) : ""}`;
  }

  setNotice(s: string) { this.notice = s; this.renderBar(); }

  // ---------- rows ----------

  private sourceRows(): TrackRecord[] {
    const v = this.view;
    if (v.kind === "collection") return this.lib.collection();
    if (v.kind === "crate") { const c = this.lib.crates.get(v.id); return c ? this.lib.crateTracks(c) : []; }
    const s = this.lib.sessions.find((x) => x.id === v.id);
    return s ? s.entries.map((e) => this.lib.get(e.trackId)).filter((t): t is TrackRecord => !!t) : [];
  }

  private computeRows() {
    let rows = this.sourceRows();
    const order = new Map<TrackRecord, number>();
    rows.forEach((t, i) => { if (!order.has(t)) order.set(t, i); });
    const words = this.search.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length) {
      rows = rows.filter((t) => {
        const hay = `${t.title} ${t.artist} ${t.album} ${t.genre} ${t.tags.join(" ")} ${t.comment} ${t.fileName} ${camelotOf(t)}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
    }
    if (this.compat) {
      const r = this.api.referenceDeck();
      const ref = r ? this.api.deckInfo(r) : null;
      if (ref && ref.key) rows = rows.filter((t) => t.id !== ref.trackId && keysCompatible(t.key, ref.key) && tempoCompatible(t.grid?.bpm ?? 0, ref.bpm));
      else rows = [];
    }
    const { col, dir } = this.sort;
    const val = (t: TrackRecord): number | string => {
      switch (col) {
        case "order": return order.get(t) ?? 0;
        case "title": return t.title.toLowerCase();
        case "artist": return t.artist.toLowerCase();
        case "bpm": return t.grid?.bpm ?? 0;
        case "key": { const c = parseCamelot(t.key); return c ? c.n * 2 + (c.l === "B" ? 1 : 0) : 99; }
        case "time": return t.duration;
        case "rating": return t.rating;
        case "plays": return t.playCount;
        case "added": return t.dateAdded;
      }
    };
    // history keeps every play (a track can appear twice); others are de-duplicated by the source
    rows = rows.map((t, i) => ({ t, i, v: val(t) })).sort((a, b) => (a.v < b.v ? -dir : a.v > b.v ? dir : a.i - b.i)).map((x) => x.t);
    this.rows = rows;
  }

  refresh() {
    if (!this.open) { this.dirtyRows = true; return; }
    this.computeRows();
    for (const id of [...this.sel]) if (!this.rows.some((r) => r.id === id)) this.sel.delete(id);
    this.renderSide();
    this.renderBar();
    this.renderHead();
    this.renderInspector();
    this.paintRows();
    this.dirtyRows = false;
  }

  // ---------- sidebar ----------

  private renderSide() {
    const side = this.el.querySelector<HTMLElement>("#libSide")!;
    const lib = this.lib;
    const isView = (v: View) => JSON.stringify(v) === JSON.stringify(this.view);
    const sc = lib.scanning;
    const folders = [...lib.folders.values()].map((f) => {
      const acc = lib.access.get(f.id);
      const busy = sc?.folderId === f.id;
      const state = busy
        ? `<span class="lib-fstate">${sc!.phase === "listing" ? `Finding files… ${sc!.done}` : `Reading ${sc!.done} / ${sc!.total}`}</span>`
        : acc === "granted" ? "" : `<button class="small lib-reconnect" data-reconnect="${f.id}" title="Allow access to this folder again (Chrome asks once per visit)">RECONNECT</button>`;
      return `<div class="lib-folder ${acc === "granted" ? "" : "off"}">
        <span class="lib-fname" title="${esc(f.name)}">${esc(f.name)}</span>${state}
        ${acc === "granted" && !busy ? `<button class="icon" data-rescan="${f.id}" title="Look for new, moved and missing files">↻</button>` : ""}
        <button class="icon" data-unlink="${f.id}" title="Remove this folder from the library (cues and analysis are kept)">✕</button>
      </div>`;
    }).join("");

    const item = (v: View, label: string, count: number | string, extra = "", attrs = "") =>
      `<div class="lib-item ${isView(v) ? "on" : ""}" data-view='${JSON.stringify(v)}' ${attrs}><span class="lib-iname">${label}</span><span class="lib-icount">${count}</span>${extra}</div>`;

    const crates = lib.crateList().filter((c) => c.kind === "crate");
    const tree = (parent: string | null, depth: number): string => crates.filter((c) => c.parentId === parent).map((c) => {
      const name = this.renaming === c.id
        ? `<input class="lib-rename" data-rename="${c.id}" value="${esc(c.name)}" />`
        : `<span class="lib-iname" style="padding-left:${depth * 14}px">${esc(c.name)}</span>`;
      return `<div class="lib-item ${isView({ kind: "crate", id: c.id }) ? "on" : ""}" data-view='${JSON.stringify({ kind: "crate", id: c.id })}' data-drop="${c.id}">
        ${name}<span class="lib-icount">${c.trackIds.length}</span>
        <span class="lib-iact"><button class="icon" data-sub="${c.id}" title="New crate inside this one">+</button><button class="icon" data-ren="${c.id}" title="Rename">✎</button><button class="icon" data-del="${c.id}" title="Delete crate (tracks stay in the collection)">✕</button></span>
      </div>${tree(c.id, depth + 1)}`;
    }).join("");

    const smart = lib.crateList().filter((c) => c.kind === "smart").map((c) =>
      `<div class="lib-item ${isView({ kind: "crate", id: c.id }) ? "on" : ""}" data-view='${JSON.stringify({ kind: "crate", id: c.id })}'>
        <span class="lib-iname">${esc(c.name)}</span><span class="lib-icount">${lib.crateTracks(c).length}</span>
        <span class="lib-iact"><button class="icon" data-edit="${c.id}" title="Edit rules">✎</button><button class="icon" data-del="${c.id}" title="Delete smart crate">✕</button></span>
      </div>`).join("");

    const hist = lib.sessions.slice(0, 30).map((s) => item({ kind: "history", id: s.id }, `${fmtDate(s.started)} ${fmtClock(s.started)}`, s.entries.length,
      `<span class="lib-iact"><button class="icon" data-histcrate="${s.id}" title="Save this set as a crate">⇩</button><button class="icon" data-histdel="${s.id}" title="Delete this history entry">✕</button></span>`)).join("");

    const support = fsSupported() ? "" : `<p class="lib-warn">Linking music folders needs Chrome or Edge.</p>`;
    side.innerHTML = `
      <div class="lib-sec"><span class="lib-sech">Music folders</span>${lib.needsReconnect() && lib.folders.size > 1 ? `<button class="small lib-reconnect" data-reconnect="*">RECONNECT ALL</button>` : ""}</div>
      ${folders || `<p class="lib-empty">Link the folder where you keep your music. Audio stays where it is; the library only stores track details, cues and analysis.</p>`}
      ${support}
      <button class="small lib-add" id="libAddFolder" ${fsSupported() ? "" : "disabled"}>+ Add music folder</button>
      <div class="lib-sec"><span class="lib-sech">Library</span></div>
      ${item({ kind: "collection" }, "Collection", lib.collection().length)}
      ${item({ kind: "crate", id: PREPARE_ID }, "Prepare", lib.prepare.trackIds.length, "", `data-drop="${PREPARE_ID}" title="Tracks lined up for tonight. Drag tracks here."`)}
      <div class="lib-sec"><span class="lib-sech">Crates</span><button class="icon" id="libNewCrate" title="New crate">+</button></div>
      ${tree(null, 0) || `<p class="lib-empty">Drag tracks onto a crate to add them.</p>`}
      <div class="lib-sec"><span class="lib-sech">Smart crates</span><button class="icon" id="libNewSmart" title="New smart crate: fills itself from rules">+</button></div>
      ${smart || `<p class="lib-empty">Example: house, 120–126 BPM, added in the last 30 days.</p>`}
      <div class="lib-sec"><span class="lib-sech">History</span></div>
      ${hist || `<p class="lib-empty">Every track you play is logged here, one entry per session.</p>`}
      <div class="lib-backup"><button class="small" id="libExport" title="Save the library (cues, tags, crates, history) to a file">Back up</button><label class="small lib-restore" title="Merge a library backup file">Restore<input type="file" id="libImport" accept="application/json,.json" hidden /></label></div>`;

    side.querySelectorAll<HTMLElement>("[data-view]").forEach((el) => {
      el.onclick = (e) => {
        if ((e.target as HTMLElement).closest("button,input")) return;
        this.view = JSON.parse(el.dataset.view!);
        this.sort = this.view.kind === "collection" ? { col: "added", dir: -1 } : { col: "order", dir: 1 };
        this.sel.clear();
        this.refresh();
      };
    });
    side.querySelectorAll<HTMLElement>("[data-drop]").forEach((el) => {
      el.addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes(TRACK_MIME)) { e.preventDefault(); el.classList.add("hot"); } });
      el.addEventListener("dragleave", () => el.classList.remove("hot"));
      el.addEventListener("drop", (e) => {
        el.classList.remove("hot");
        const ids = e.dataTransfer?.getData(TRACK_MIME);
        if (!ids) return;
        e.preventDefault();
        const list = JSON.parse(ids) as string[];
        void lib.addToCrate(el.dataset.drop!, list).then(() => this.setNotice(`Added ${list.length} to ${lib.crates.get(el.dataset.drop!)?.name}`));
      });
    });
    const on = (sel: string, fn: (el: HTMLElement) => void) => side.querySelectorAll<HTMLElement>(sel).forEach((el) => { el.onclick = (e) => { e.stopPropagation(); fn(el); }; });
    on("[data-reconnect]", (el) => void lib.reconnect(el.dataset.reconnect === "*" ? undefined : el.dataset.reconnect));
    on("[data-rescan]", (el) => void this.rescan(el.dataset.rescan!));
    on("[data-unlink]", (el) => {
      const f = lib.folders.get(el.dataset.unlink!);
      if (f && confirm(`Remove "${f.name}" from the library?\n\nYour music files are not touched. Cues and analysis are kept in case you add the folder again.`)) void lib.removeFolder(f.id);
    });
    on("[data-sub]", async (el) => { const c = await lib.createCrate("New crate", "crate", el.dataset.sub!); this.renaming = c.id; this.renderSide(); this.focusRename(); });
    on("[data-ren]", (el) => { this.renaming = el.dataset.ren!; this.renderSide(); this.focusRename(); });
    on("[data-del]", (el) => {
      const c = lib.crates.get(el.dataset.del!);
      if (c && confirm(`Delete the crate "${c.name}"? The tracks stay in your collection.`)) {
        if (this.view.kind === "crate" && this.view.id === c.id) this.view = { kind: "collection" };
        void lib.deleteCrate(c.id);
      }
    });
    on("[data-edit]", (el) => this.smartDialog(lib.crates.get(el.dataset.edit!)));
    on("[data-histcrate]", async (el) => {
      const s = lib.sessions.find((x) => x.id === el.dataset.histcrate);
      if (!s) return;
      const c = await lib.createCrate(`Set ${fmtDate(s.started)}`);
      await lib.addToCrate(c.id, s.entries.map((e) => e.trackId));
      this.view = { kind: "crate", id: c.id };
      this.sort = { col: "order", dir: 1 };
      this.refresh();
    });
    on("[data-histdel]", (el) => { if (confirm("Delete this history entry?")) { if (this.view.kind === "history") this.view = { kind: "collection" }; void lib.deleteSession(el.dataset.histdel!); } });
    const add = side.querySelector<HTMLButtonElement>("#libAddFolder")!;
    add.onclick = async () => {
      try {
        const before = lib.collection().length;
        const f = await lib.addFolder();
        if (f) this.setNotice(`${f.name}: ${lib.collection().length - before} new tracks`);
      } catch (e) {
        if ((e as Error).name !== "AbortError") this.setNotice((e as Error).message);
      }
    };
    side.querySelector<HTMLElement>("#libNewCrate")!.onclick = async () => { const c = await lib.createCrate("New crate"); this.renaming = c.id; this.renderSide(); this.focusRename(); };
    side.querySelector<HTMLElement>("#libNewSmart")!.onclick = () => this.smartDialog();
    side.querySelector<HTMLElement>("#libExport")!.onclick = async () => {
      const blob = await lib.exportJson();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `djtool-library-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    };
    side.querySelector<HTMLInputElement>("#libImport")!.onchange = async (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      try { this.setNotice(`Restored ${await lib.importJson(f)} tracks from the backup`); } catch (err) { this.setNotice((err as Error).message); }
    };
  }

  private focusRename() {
    const inp = this.el.querySelector<HTMLInputElement>(".lib-rename");
    if (!inp) return;
    inp.focus();
    inp.select();
    const done = (save: boolean) => {
      const c = this.lib.crates.get(inp.dataset.rename!);
      this.renaming = null;
      if (c && save && inp.value.trim()) { c.name = inp.value.trim(); void this.lib.saveCrate(c); } else this.renderSide();
    };
    inp.onkeydown = (e) => { if (e.key === "Enter") done(true); if (e.key === "Escape") done(false); };
    inp.onblur = () => done(true);
  }

  private async rescan(id: string) {
    try {
      const r = await this.lib.scan(id);
      const parts = [r.added && `${r.added} new`, r.moved && `${r.moved} moved`, r.missing && `${r.missing} missing`].filter(Boolean);
      this.setNotice(parts.length ? `Scan done: ${parts.join(", ")}` : "Scan done: no changes");
    } catch (e) { this.setNotice((e as Error).message); }
  }

  // ---------- toolbar ----------

  private renderBar() {
    const q = <T extends HTMLElement>(id: string) => this.el.querySelector<T>(`#${id}`)!;
    const r = this.api.referenceDeck();
    const ref = r ? this.api.deckInfo(r) : null;
    const cb = q("libCompat");
    cb.classList.toggle("on", this.compat);
    cb.textContent = this.compat
      ? ref?.key ? `MIXES WITH ${r} · ${camelotKey(ref.key)} · ${ref.bpm.toFixed(0)}` : "MIXES WITH: load a track first"
      : "MIXES WITH…";
    const todo = this.lib.collection().filter((t) => !this.lib.hasCurrentAnalysis(t)).length;
    const an = q<HTMLButtonElement>("libAnalyze");
    if (this.analyzing) {
      an.textContent = this.analyzing.waiting ? `PAUSED (DECK PLAYING) · STOP` : `ANALYSING ${this.analyzing.done}/${this.analyzing.total} · STOP`;
      an.classList.add("on");
      an.disabled = false;
    } else {
      an.textContent = todo ? `ANALYSE ${todo} NEW` : "ALL ANALYSED";
      an.classList.remove("on");
      an.disabled = todo === 0;
    }
    q("libNote").textContent = this.notice;
    q("libCount").textContent = `${this.rows.length} track${this.rows.length === 1 ? "" : "s"}`;
  }

  private async toggleAnalyze() {
    if (this.analyzing) { this.analyzing.stop = true; return; }
    const todo = this.lib.collection().filter((t) => !this.lib.hasCurrentAnalysis(t));
    const st: { stop: boolean; done: number; total: number; waiting: boolean } = { stop: false, done: 0, total: todo.length, waiting: false };
    this.analyzing = st;
    this.renderBar();
    let failed = 0;
    for (const t of todo) {
      while (this.api.busy() && !st.stop) { st.waiting = true; this.renderBar(); await new Promise((r) => setTimeout(r, 1500)); }
      st.waiting = false;
      if (st.stop) break;
      try {
        const file = await this.lib.fileFor(t);
        if (file) await this.api.analyze(t, file); else failed++;
      } catch (e) { failed++; console.warn("Analysis failed", t.fileName, e); }
      st.done++;
      this.renderBar();
      await new Promise((r) => setTimeout(r, 30)); // let the screen breathe between tracks
    }
    this.analyzing = null;
    this.setNotice(st.stop ? `Analysis stopped after ${st.done}` : `Analysed ${st.done - failed} track${st.done - failed === 1 ? "" : "s"}${failed ? `, ${failed} could not be read` : ""}`);
  }

  private async sendToQueue() {
    const list = this.sel.size ? this.rows.filter((t) => this.sel.has(t.id)) : this.rows;
    if (!list.length) { this.setNotice("Nothing to add"); return; }
    const files: File[] = [];
    for (const t of list.slice(0, 200)) {
      try { const f = await this.lib.fileFor(t); if (f) files.push(f); } catch (e) { this.setNotice((e as Error).message); return; }
    }
    this.api.sendToQueue(files);
    this.setNotice(`Sent ${files.length} track${files.length === 1 ? "" : "s"} to the Automix queue`);
  }

  // ---------- table ----------

  private columns(): { col: Col | null; label: string; cls: string; title?: string }[] {
    const hist = this.view.kind === "history";
    const ordered = this.view.kind !== "collection";
    return [
      { col: ordered ? "order" : null, label: ordered ? "#" : "", cls: "c-num" },
      { col: null, label: "", cls: "c-art" },
      { col: "title", label: "Title", cls: "c-title" },
      { col: "artist", label: "Artist", cls: "c-artist" },
      { col: "bpm", label: "BPM", cls: "c-bpm" },
      { col: "key", label: "Key", cls: "c-key" },
      { col: "time", label: "Time", cls: "c-time" },
      { col: "rating", label: "Rating", cls: "c-rating" },
      { col: null, label: "Tags", cls: "c-tags" },
      { col: "plays", label: "Plays", cls: "c-plays" },
      { col: hist ? null : "added", label: hist ? "Played" : "Added", cls: "c-added" },
      { col: null, label: "", cls: "c-load" },
    ];
  }

  private renderHead() {
    const head = this.el.querySelector<HTMLElement>("#libHead")!;
    head.innerHTML = this.columns().map((c) => {
      const on = c.col && this.sort.col === c.col;
      return `<span class="${c.cls} ${c.col ? "sortable" : ""} ${on ? "on" : ""}" ${c.col ? `data-sort="${c.col}"` : ""}>${c.label}${on ? (this.sort.dir > 0 ? " ▲" : " ▼") : ""}</span>`;
    }).join("");
    head.querySelectorAll<HTMLElement>("[data-sort]").forEach((el) => {
      el.onclick = () => {
        const col = el.dataset.sort as Col;
        this.sort = this.sort.col === col ? { col, dir: (-this.sort.dir) as 1 | -1 } : { col, dir: col === "title" || col === "artist" || col === "order" || col === "key" ? 1 : -1 };
        this.refresh();
      };
    });
  }

  private paintRows() {
    const scroll = this.el.querySelector<HTMLElement>("#libScroll")!;
    const spacer = this.el.querySelector<HTMLElement>("#libSpacer")!;
    if (!this.open) return;
    spacer.style.height = `${this.rows.length * ROW_H}px`;
    const first = Math.max(0, Math.floor(scroll.scrollTop / ROW_H) - 5);
    const last = Math.min(this.rows.length, Math.ceil((scroll.scrollTop + scroll.clientHeight) / ROW_H) + 5);
    const onA = this.api.deckInfo("A")?.trackId, onB = this.api.deckInfo("B")?.trackId;
    const hist = this.view.kind === "history" ? this.lib.sessions.find((s) => s.id === (this.view as { id: string }).id) : null;
    let html = "";
    if (!this.rows.length) {
      const msg = this.lib.folders.size === 0 ? "Add a music folder to build your collection."
        : this.compat ? (this.api.referenceDeck() ? `No analysed tracks mix with deck ${this.api.referenceDeck()}'s key and tempo. Analyse more tracks or turn the filter off.` : "Load a track on a deck to see what mixes with it.")
        : this.search ? "No tracks match your search."
        : this.view.kind === "crate" && this.view.id === PREPARE_ID ? "Drag tracks here to line them up for your set."
        : this.view.kind === "crate" ? (this.lib.crates.get(this.view.id)?.kind === "smart" ? "No tracks match these rules yet." : "Empty. Drag tracks from the collection onto this crate in the sidebar.")
        : "Nothing here yet.";
      html = `<div class="lib-none">${msg}</div>`;
    }
    for (let i = first; i < last; i++) {
      const t = this.rows[i];
      const deck = t.id === onA ? "A" : t.id === onB ? "B" : "";
      const bpm = t.grid?.bpm;
      const cam = camelotOf(t);
      const played = hist ? hist.entries[i]?.at : 0;
      html += `<div class="lib-row ${this.sel.has(t.id) ? "sel" : ""} ${deck ? `on${deck}` : ""}" style="top:${i * ROW_H}px;--tag:${colorHex(t.color)}" data-i="${i}" draggable="true">
        <span class="c-num">${this.view.kind === "collection" ? "" : i + 1}</span>
        <span class="c-art">${t.thumb ? `<img src="${t.thumb}" alt="" />` : ""}</span>
        <span class="c-title" title="${esc(t.fileName)}">${esc(t.title)}${t.stems ? `<i class="lib-badge" title="Stems saved: loads without separating">STEMS</i>` : ""}${deck ? `<i class="lib-deck d${deck}" title="Loaded on deck ${deck}">${deck}</i>` : ""}</span>
        <span class="c-artist">${esc(t.artist)}</span>
        <span class="c-bpm">${bpm ? bpm.toFixed(1) : "–"}</span>
        <span class="c-key">${cam ? `<b style="--h:${keyHue(t)}">${cam}</b>` : "–"}</span>
        <span class="c-time">${fmtTime(t.duration)}</span>
        <span class="c-rating" data-rate="${t.id}">${[1, 2, 3, 4, 5].map((n) => `<i data-star="${n}" class="${n <= t.rating ? "lit" : ""}">★</i>`).join("")}</span>
        <span class="c-tags">${t.tags.map((x) => `<em>${esc(x)}</em>`).join("")}</span>
        <span class="c-plays">${t.playCount || ""}</span>
        <span class="c-added">${played ? fmtClock(played) : fmtDate(t.dateAdded)}</span>
        <span class="c-load"><button class="lA" data-load="A" title="Load on deck A">A</button><button class="lB" data-load="B" title="Load on deck B">B</button></span>
      </div>`;
    }
    // keep the spacer, replace rows
    scroll.querySelectorAll(".lib-row,.lib-none").forEach((n) => n.remove());
    scroll.insertAdjacentHTML("beforeend", html);
    scroll.querySelectorAll<HTMLElement>(".lib-row").forEach((row) => this.wireRow(row));
  }

  private wireRow(row: HTMLElement) {
    const i = parseInt(row.dataset.i!, 10);
    const t = this.rows[i];
    row.onclick = (e) => {
      const star = (e.target as HTMLElement).closest<HTMLElement>("[data-star]");
      if (star) { const n = parseInt(star.dataset.star!, 10); this.lib.update(t.id, { rating: t.rating === n ? 0 : n }); return; }
      const load = (e.target as HTMLElement).closest<HTMLElement>("[data-load]");
      if (load) { void this.load(load.dataset.load as Label, t); return; }
      this.select(i, e.shiftKey, e.metaKey || e.ctrlKey);
    };
    row.ondblclick = (e) => {
      if ((e.target as HTMLElement).closest("button,[data-star]")) return;
      const free: Label = this.api.deckInfo("A")?.playing && !this.api.deckInfo("B")?.playing ? "B" : this.api.deckInfo("B")?.playing && !this.api.deckInfo("A")?.playing ? "A" : "A";
      void this.load(free, t);
    };
    row.ondragstart = (e) => {
      if (!this.sel.has(t.id)) { this.sel = new Set([t.id]); this.anchor = i; this.renderInspector(); }
      const ids = this.rows.filter((r) => this.sel.has(r.id)).map((r) => r.id);
      e.dataTransfer!.setData(TRACK_MIME, JSON.stringify(ids));
      e.dataTransfer!.effectAllowed = "copy";
    };
  }

  private async load(L: Label, t: TrackRecord) {
    try { await this.api.loadTrack(L, t.id); } catch (e) { this.setNotice((e as Error).message); }
  }

  private select(i: number, range: boolean, add: boolean) {
    const id = this.rows[i]?.id;
    if (!id) return;
    if (range && this.anchor >= 0) {
      const [a, b] = [Math.min(this.anchor, i), Math.max(this.anchor, i)];
      if (!add) this.sel.clear();
      for (let k = a; k <= b; k++) this.sel.add(this.rows[k].id);
    } else if (add) {
      if (this.sel.has(id)) this.sel.delete(id); else this.sel.add(id);
      this.anchor = i;
    } else {
      this.sel = new Set([id]);
      this.anchor = i;
    }
    this.renderInspector();
    this.paintRows();
  }

  private wireKeys() {
    window.addEventListener("keydown", (e) => {
      if (!this.open) return;
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.code === "ArrowDown" || e.code === "ArrowUp") {
        e.preventDefault();
        if (!this.rows.length) return;
        const i = Math.max(0, Math.min(this.rows.length - 1, this.anchor + (e.code === "ArrowDown" ? 1 : -1)));
        this.select(i, false, false);
        const scroll = this.el.querySelector<HTMLElement>("#libScroll")!;
        if (i * ROW_H < scroll.scrollTop) scroll.scrollTop = i * ROW_H;
        else if ((i + 1) * ROW_H > scroll.scrollTop + scroll.clientHeight) scroll.scrollTop = (i + 1) * ROW_H - scroll.clientHeight;
      } else if (e.shiftKey && (e.code === "ArrowLeft" || e.code === "ArrowRight")) {
        e.preventDefault();
        const t = this.rows[this.anchor];
        if (t) void this.load(e.code === "ArrowLeft" ? "A" : "B", t);
      }
    });
  }

  // ---------- inspector (selected tracks) ----------

  private renderInspector() {
    const box = this.el.querySelector<HTMLElement>("#libInsp")!;
    const picked = this.rows.filter((t) => this.sel.has(t.id));
    if (!picked.length) { box.hidden = true; return; }
    box.hidden = false;
    const crates = this.lib.crateList().filter((c) => c.kind === "crate");
    const inCrate = this.view.kind === "crate" && this.lib.crates.get(this.view.id)?.kind !== "smart";
    const prepIds = new Set(this.lib.prepare.trackIds);
    const allPrepared = picked.every((t) => prepIds.has(t.id));
    const crateSel = `<select data-act="crate"><option value="">Add to crate…</option>${crates.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("")}<option value="__new">New crate…</option></select>`;
    const common = `${crateSel}
      <button class="small ${allPrepared ? "on" : ""}" data-act="prep" title="Line up for tonight's set">${allPrepared ? "IN PREPARE ✓" : "+ PREPARE"}</button>
      ${inCrate ? `<button class="small" data-act="out" title="Take out of this crate (stays in the collection)">REMOVE FROM ${this.view.kind === "crate" && this.view.id === PREPARE_ID ? "PREPARE" : "CRATE"}</button>` : ""}`;
    if (picked.length > 1) {
      box.innerHTML = `<b class="lib-isel">${picked.length} tracks selected</b>${common}`;
    } else {
      const t = picked[0];
      const where = t.folderId ? `${esc(this.lib.folders.get(t.folderId)?.name ?? "")}/${esc(t.path ?? "")}` : "Not in a linked folder";
      box.innerHTML = `
        ${t.thumb ? `<img class="lib-ithumb" src="${t.thumb}" alt="" />` : ""}
        <div class="lib-imeta"><b>${esc(t.title)}</b><span title="${where}">${esc(t.artist || "Unknown artist")}${t.genre ? ` · ${esc(t.genre)}` : ""}</span></div>
        <div class="lib-colors" title="Colour tag">${COLOR_TAGS.map((c) => `<i data-color="${c.name}" class="${t.color === c.name ? "on" : ""}" style="--c:${c.hex}" title="${c.name}"></i>`).join("")}</div>
        <input class="lib-itags" data-act="tags" placeholder="Tags, comma separated (vocal intro, peak time)" value="${esc(t.tags.join(", "))}" />
        <input class="lib-icomment" data-act="comment" placeholder="Comment" value="${esc(t.comment)}" />
        ${common}
        ${t.stems ? `<button class="small" data-act="dropstems" title="Delete the saved stems file (${(t.stems.bytes / 1e6).toFixed(0)} MB). They are made again next time the track loads.">FORGET STEMS</button>` : ""}`;
      box.querySelectorAll<HTMLElement>("[data-color]").forEach((el) => { el.onclick = () => this.lib.update(t.id, { color: t.color === el.dataset.color ? "" : el.dataset.color! }); });
      const tags = box.querySelector<HTMLInputElement>("[data-act=tags]")!;
      const saveTags = () => { const v = tags.value.split(",").map((s) => s.trim()).filter(Boolean); if (v.join("|") !== t.tags.join("|")) this.lib.update(t.id, { tags: [...new Set(v)] }); };
      tags.onchange = saveTags;
      tags.onkeydown = (e) => { if (e.key === "Enter") tags.blur(); };
      const com = box.querySelector<HTMLInputElement>("[data-act=comment]")!;
      com.onchange = () => this.lib.update(t.id, { comment: com.value.trim() });
      com.onkeydown = (e) => { if (e.key === "Enter") com.blur(); };
      const ds = box.querySelector<HTMLElement>("[data-act=dropstems]");
      if (ds) ds.onclick = () => { if (confirm("Delete the saved stems for this track? They will be separated again the next time it loads.")) void this.lib.deleteStems(t); };
    }
    const ids = picked.map((t) => t.id);
    box.querySelector<HTMLSelectElement>("[data-act=crate]")!.onchange = async (e) => {
      const sel = e.target as HTMLSelectElement;
      let id = sel.value;
      sel.value = "";
      if (!id) return;
      if (id === "__new") { const name = prompt("Name for the new crate:"); if (!name?.trim()) return; id = (await this.lib.createCrate(name.trim())).id; }
      await this.lib.addToCrate(id, ids);
      this.setNotice(`Added ${ids.length} to ${this.lib.crates.get(id)?.name}`);
    };
    box.querySelector<HTMLElement>("[data-act=prep]")!.onclick = () => void (allPrepared ? this.lib.removeFromCrate(PREPARE_ID, ids) : this.lib.addToCrate(PREPARE_ID, ids));
    const out = box.querySelector<HTMLElement>("[data-act=out]");
    if (out && this.view.kind === "crate") { const cid = this.view.id; out.onclick = () => { this.sel.clear(); void this.lib.removeFromCrate(cid, ids); }; }
  }

  // ---------- smart crate editor ----------

  private smartDialog(existing?: Crate) {
    const dlg = this.el.querySelector<HTMLDialogElement>("#libSmart")!;
    let rules: SmartRule[] = existing ? existing.rules.map((r) => ({ ...r })) : [{ field: "bpm", op: "between", value: "120", value2: "126" }];
    let match: "all" | "any" = existing?.match ?? "all";
    let name = existing?.name ?? "";
    const valueInput = (r: SmartRule, i: number) => {
      if (r.field === "color") return `<select data-v="${i}"><option value="">Pick…</option>${COLOR_TAGS.map((c) => `<option ${r.value === c.name ? "selected" : ""}>${c.name}</option>`).join("")}</select>`;
      if (r.field === "rating") return `<select data-v="${i}">${[1, 2, 3, 4, 5].map((n) => `<option ${r.value === String(n) ? "selected" : ""}>${n}</option>`).join("")}</select>`;
      const ph = r.field === "key" ? "8A" : r.field === "added" ? "30" : "";
      const first = `<input data-v="${i}" value="${esc(r.value)}" placeholder="${ph}" />`;
      return r.field === "bpm" ? `${first}<span>and</span><input data-v2="${i}" value="${esc(r.value2 ?? "")}" />` : first;
    };
    const render = () => {
      const count = this.lib.collection().filter((t) => rules.length && (match === "all" ? rules.every((r) => ruleMatches(t, r)) : rules.some((r) => ruleMatches(t, r)))).length;
      dlg.innerHTML = `
        <form method="dialog">
          <h3>${existing ? "Edit smart crate" : "New smart crate"}</h3>
          <label class="lib-dname">Name <input id="smName" value="${esc(name)}" placeholder="Peak-time house" required /></label>
          <p>Include tracks that match <select id="smMatch"><option value="all" ${match === "all" ? "selected" : ""}>all</option><option value="any" ${match === "any" ? "selected" : ""}>any</option></select> of these rules:</p>
          ${rules.map((r, i) => {
            const f = RULE_FIELDS.find((x) => x.field === r.field)!;
            return `<div class="lib-rule">
              <select data-f="${i}">${RULE_FIELDS.map((x) => `<option value="${x.field}" ${x.field === r.field ? "selected" : ""}>${x.label}</option>`).join("")}</select>
              <select data-o="${i}">${f.ops.map((o) => `<option value="${o.op}" ${o.op === r.op ? "selected" : ""}>${o.label}</option>`).join("")}</select>
              ${valueInput(r, i)}
              <button type="button" class="icon" data-rm="${i}" title="Remove rule">✕</button>
            </div>`;
          }).join("")}
          <button type="button" class="small" id="smAdd">+ Rule</button>
          <p class="lib-dcount">${count === 1 ? "1 track matches" : `${count} tracks match`} right now</p>
          <div class="lib-dbtns"><button type="button" class="small" id="smCancel">Cancel</button><button type="submit" class="small on" id="smSave">${existing ? "Save changes" : "Create smart crate"}</button></div>
        </form>`;
      const nameIn = dlg.querySelector<HTMLInputElement>("#smName")!;
      nameIn.oninput = () => { name = nameIn.value; };
      dlg.querySelector<HTMLSelectElement>("#smMatch")!.onchange = (e) => { match = (e.target as HTMLSelectElement).value as "all" | "any"; render(); };
      dlg.querySelectorAll<HTMLSelectElement>("[data-f]").forEach((s) => { s.onchange = () => { const i = +s.dataset.f!; const f = RULE_FIELDS.find((x) => x.field === s.value)!; rules[i] = { field: f.field, op: f.ops[0].op, value: f.field === "rating" ? "3" : "" }; render(); }; });
      dlg.querySelectorAll<HTMLSelectElement>("[data-o]").forEach((s) => { s.onchange = () => { rules[+s.dataset.o!].op = s.value; render(); }; });
      dlg.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-v]").forEach((s) => { s.onchange = () => { rules[+s.dataset.v!].value = s.value; render(); }; });
      dlg.querySelectorAll<HTMLInputElement>("[data-v2]").forEach((s) => { s.onchange = () => { rules[+s.dataset.v2!].value2 = s.value; render(); }; });
      dlg.querySelectorAll<HTMLElement>("[data-rm]").forEach((b) => { b.onclick = () => { rules.splice(+b.dataset.rm!, 1); render(); }; });
      dlg.querySelector<HTMLElement>("#smAdd")!.onclick = () => { rules.push({ field: "genre", op: "contains", value: "" }); render(); };
      dlg.querySelector<HTMLElement>("#smCancel")!.onclick = () => dlg.close();
      dlg.querySelector<HTMLFormElement>("form")!.onsubmit = async (e) => {
        e.preventDefault();
        if (!name.trim() || !rules.length) { nameIn.focus(); return; }
        if (existing) { Object.assign(existing, { name: name.trim(), rules, match }); await this.lib.saveCrate(existing); }
        else { const c = await this.lib.createCrate(name.trim(), "smart", null, rules, match); this.view = { kind: "crate", id: c.id }; this.sort = { col: "order", dir: 1 }; }
        dlg.close();
        this.refresh();
      };
    };
    render();
    dlg.showModal();
  }

  // ---------- resize ----------

  private wireGrip(grip: HTMLElement) {
    let y0 = 0, h0 = 0;
    grip.addEventListener("pointerdown", (e) => { y0 = e.clientY; h0 = this.el.getBoundingClientRect().height; grip.setPointerCapture(e.pointerId); grip.classList.add("drag"); });
    grip.addEventListener("pointermove", (e) => {
      if (!grip.classList.contains("drag")) return;
      const h = Math.max(180, Math.min(window.innerHeight - 120, h0 + (y0 - e.clientY)));
      document.documentElement.style.setProperty("--lib-h", `${h}px`);
    });
    grip.addEventListener("pointerup", () => grip.classList.remove("drag"));
  }

  /** Repaint after the drawer was closed while things changed. */
  ensureFresh() { if (this.dirtyRows) this.refresh(); }
}

function camelotKey(k: KeyInfo | null) { return k ? camelotOfKey(k) : ""; }
function camelotOfKey(k: KeyInfo) { const c = parseCamelot(k)!; return `${c.n}${c.l}`; }
