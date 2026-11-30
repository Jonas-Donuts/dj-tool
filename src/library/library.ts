// The music library: collection, linked folders, crates, smart crates, Prepare list, history,
// saved analysis and cues per track, and saved stems next to the music.

import { LibraryDb } from "./db";
import { fingerprint, fileAt, listAudio, permission, pickFolder, readTags, stemsDir, canWrite, AUDIO_RE } from "./files";
import { encodeStems, decodeStems, type StemBuffers } from "./stemfile";
import {
  ANALYSIS_VERSION, PREPARE_ID, emptyTrack,
  type Crate, type FolderRecord, type HistorySession, type SmartRule, type TrackRecord,
} from "./types";
import { camelot, type KeyInfo } from "../key";

export type Access = "granted" | "prompt" | "denied";
export interface ScanProgress { folderId: string; phase: "listing" | "reading"; done: number; total: number }

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

// ---------- key and tempo compatibility (shared with the library browser) ----------

export function parseCamelot(k: KeyInfo | null): { n: number; l: "A" | "B" } | null {
  if (!k) return null;
  const c = camelot(k);
  return { n: parseInt(c, 10), l: c.endsWith("A") ? "A" : "B" };
}

/** Same key, one step round the wheel, or the relative major/minor. */
export function keysCompatible(a: KeyInfo | null, b: KeyInfo | null): boolean {
  const x = parseCamelot(a), y = parseCamelot(b);
  if (!x || !y) return false;
  if (x.n === y.n) return true;
  const d = Math.min((x.n - y.n + 12) % 12, (y.n - x.n + 12) % 12);
  return d === 1 && x.l === y.l;
}

/** Tempos within `pct` percent, allowing half and double time. */
export function tempoCompatible(a: number, b: number, pct = 6): boolean {
  if (!a || !b) return false;
  return [b, b * 2, b / 2].some((t) => Math.abs(a / t - 1) * 100 <= pct);
}

// ---------- library ----------

export class Library extends EventTarget {
  readonly db = new LibraryDb();
  tracks = new Map<string, TrackRecord>();
  folders = new Map<string, FolderRecord>();
  access = new Map<string, Access>();
  crates = new Map<string, Crate>();
  sessions: HistorySession[] = [];
  session: HistorySession | null = null;
  scanning: ScanProgress | null = null;
  ready = false;
  private pending = new Map<string, number>();

  async init(): Promise<void> {
    await this.db.open();
    const [tracks, folders, crates, history] = await Promise.all([
      this.db.all<TrackRecord>("tracks"), this.db.all<FolderRecord>("folders"),
      this.db.all<Crate>("crates"), this.db.all<HistorySession>("history"),
    ]);
    tracks.forEach((t) => this.tracks.set(t.id, t));
    folders.forEach((f) => this.folders.set(f.id, f));
    crates.forEach((c) => this.crates.set(c.id, c));
    this.sessions = history.sort((a, b) => b.started - a.started);
    if (!this.crates.has(PREPARE_ID)) {
      const prep: Crate = { id: PREPARE_ID, name: "Prepare", kind: "prepare", parentId: null, trackIds: [], rules: [], match: "all", created: Date.now() };
      this.crates.set(PREPARE_ID, prep);
      await this.db.put("crates", prep);
    }
    for (const f of folders) {
      try { this.access.set(f.id, (await permission(f.handle, false)) as Access); } catch { this.access.set(f.id, "denied"); }
    }
    // ask the browser not to clear the library when disk space runs low
    try { await navigator.storage?.persist?.(); } catch { /* optional */ }
    this.ready = true;
    this.changed();
  }

  changed(what = "all") { this.dispatchEvent(new CustomEvent("change", { detail: what })); }

  // ---------- folders ----------

  needsReconnect(): boolean { return [...this.folders.keys()].some((id) => this.access.get(id) !== "granted"); }

  async addFolder(): Promise<FolderRecord | null> {
    const handle = await pickFolder();
    for (const f of this.folders.values()) {
      if (await f.handle.isSameEntry(handle)) { await this.reconnect(f.id); await this.scan(f.id); return f; }
    }
    const rec: FolderRecord = { id: uid(), name: handle.name, handle, added: Date.now(), lastScan: 0 };
    this.folders.set(rec.id, rec);
    this.access.set(rec.id, "granted");
    await this.db.put("folders", rec);
    this.changed();
    await this.scan(rec.id);
    return rec;
  }

  /** Ask for access again (needs a click). Pass no id to reconnect every folder. */
  async reconnect(id?: string): Promise<void> {
    const ids = id ? [id] : [...this.folders.keys()];
    for (const fid of ids) {
      const f = this.folders.get(fid);
      if (!f) continue;
      try { this.access.set(fid, (await permission(f.handle, true)) as Access); } catch { this.access.set(fid, "denied"); }
    }
    this.changed();
  }

  /** Forget a folder. Its tracks keep their cues and analysis (in case it is added again) but leave the collection. */
  async removeFolder(id: string): Promise<void> {
    const changed: TrackRecord[] = [];
    for (const t of this.tracks.values()) if (t.folderId === id) { t.folderId = null; t.path = null; changed.push(t); }
    await this.db.putMany("tracks", changed);
    this.folders.delete(id);
    this.access.delete(id);
    await this.db.del("folders", id);
    this.changed();
  }

  /** Find new, moved and missing files. Unchanged files are not re-read. */
  async scan(folderId: string): Promise<{ added: number; moved: number; missing: number }> {
    const f = this.folders.get(folderId);
    if (!f) return { added: 0, moved: 0, missing: 0 };
    if (this.access.get(folderId) !== "granted") throw new Error(`Reconnect "${f.name}" first`);
    const prog: ScanProgress = { folderId, phase: "listing", done: 0, total: 0 };
    this.scanning = prog;
    this.changed("scan");
    try {
      const found = await listAudio(f.handle, (n) => { prog.done = n; if (n % 50 === 0) this.changed("scan"); });
      const byPath = new Map<string, TrackRecord>();
      for (const t of this.tracks.values()) if (t.folderId === folderId && t.path) byPath.set(t.path, t);
      prog.phase = "reading"; prog.done = 0; prog.total = found.length;
      this.changed("scan");
      const seen = new Set<string>();
      let added = 0, moved = 0;
      const batch: TrackRecord[] = [];
      const flush = async () => { if (batch.length) { await this.db.putMany("tracks", batch.splice(0)); this.changed("tracks"); } };
      for (const ff of found) {
        prog.done++;
        let file: File;
        try { file = await ff.handle.getFile(); } catch { continue; }
        const known = byPath.get(ff.path);
        if (known && known.size === file.size && known.lastModified === file.lastModified) {
          seen.add(known.id);
          if (known.missing) { known.missing = false; batch.push(known); }
          continue;
        }
        const id = await fingerprint(file);
        seen.add(id);
        let t = this.tracks.get(id);
        if (t) {
          if (t.folderId !== folderId || t.path !== ff.path) moved++;
        } else {
          t = emptyTrack(id);
          this.tracks.set(id, t);
          added++;
        }
        const tags = await readTags(file);
        Object.assign(t, {
          folderId, path: ff.path, fileName: ff.handle.name, size: file.size, lastModified: file.lastModified, missing: false,
          title: tags.title, artist: tags.artist, album: tags.album, genre: tags.genre, year: tags.year,
          duration: t.duration || tags.duration, thumb: tags.thumb,
        });
        batch.push(t);
        if (batch.length >= 40) await flush();
        if (prog.done % 10 === 0) this.changed("scan");
      }
      await flush();
      let missing = 0;
      for (const t of this.tracks.values()) {
        if (t.folderId === folderId && !seen.has(t.id) && !t.missing) { t.missing = true; batch.push(t); missing++; }
      }
      await flush();
      f.lastScan = Date.now();
      await this.db.put("folders", f);
      return { added, moved, missing };
    } finally {
      this.scanning = null;
      this.changed();
    }
  }

  // ---------- tracks ----------

  /** Tracks that are in a linked folder and present on disk. */
  collection(): TrackRecord[] { return [...this.tracks.values()].filter((t) => t.folderId && !t.missing); }

  get(id: string | null | undefined): TrackRecord | undefined { return id ? this.tracks.get(id) : undefined; }

  /** The library record for a file (by content), creating one for files from outside the linked folders. */
  async recordFor(file: File): Promise<TrackRecord> {
    const id = await fingerprint(file);
    let t = this.tracks.get(id);
    if (!t) {
      t = emptyTrack(id);
      t.fileName = file.name; t.size = file.size; t.lastModified = file.lastModified;
      t.title = file.name.replace(/\.[a-z0-9]{2,5}$/i, "");
      this.tracks.set(id, t);
      await this.db.put("tracks", t);
    }
    return t;
  }

  /** Open a track's audio file from its linked folder. */
  async fileFor(t: TrackRecord): Promise<File | null> {
    if (!t.folderId || !t.path) return null;
    const f = this.folders.get(t.folderId);
    if (!f) return null;
    if (this.access.get(f.id) !== "granted") throw new Error(`Reconnect "${f.name}" to load this track`);
    const file = await fileAt(f.handle, t.path);
    if (!file) { t.missing = true; this.save(t); }
    return file;
  }

  hasCurrentAnalysis(t: TrackRecord | undefined): boolean {
    // a grid the user edited by hand is theirs: it stays valid across analysis versions
    return !!t && !!t.grid && (t.analysisVersion === ANALYSIS_VERSION || !!t.grid.manual?.edited);
  }

  /** Change fields and write them (coalesced, so fast edits like hot cues don't hammer the disk). */
  update(id: string, patch: Partial<TrackRecord>, what = "tracks"): TrackRecord | undefined {
    const t = this.tracks.get(id);
    if (!t) return;
    Object.assign(t, patch);
    this.save(t, what);
    return t;
  }

  private save(t: TrackRecord, what = "tracks") {
    clearTimeout(this.pending.get(t.id));
    this.pending.set(t.id, window.setTimeout(() => { this.pending.delete(t.id); void this.db.put("tracks", t); }, 300));
    this.changed(what);
  }

  // ---------- stems saved next to the music ----------

  /** Where this track's stems can be saved, or why not. */
  async stemTarget(t: TrackRecord): Promise<{ dir: FileSystemDirectoryHandle | null; reason: string }> {
    if (!t.folderId) return { dir: null, reason: "Add this track's folder to the library to keep its stems" };
    const f = this.folders.get(t.folderId);
    if (!f) return { dir: null, reason: "Folder no longer linked" };
    if (!(await canWrite(f.handle))) return { dir: null, reason: `No permission to save in "${f.name}"` };
    return { dir: f.handle, reason: "" };
  }

  async saveStems(t: TrackRecord, stems: StemBuffers, backend: string, onProgress?: (p: number) => void): Promise<string> {
    const { dir, reason } = await this.stemTarget(t);
    if (!dir) return reason;
    const blob = await encodeStems(t.id, stems, backend, onProgress);
    const sd = await stemsDir(dir, true);
    if (!sd) return "Could not create the stems folder";
    const name = `${t.id}.djstems`;
    const fh = await sd.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
    this.update(t.id, { stems: { file: name, bytes: blob.size, created: Date.now(), codec: "opus" } });
    return "";
  }

  /** Load saved stems. Null when there are none (or the file is gone or damaged; the record is then cleared). */
  async loadStems(t: TrackRecord): Promise<StemBuffers | null> {
    if (!t.stems || !t.folderId) return null;
    const f = this.folders.get(t.folderId);
    if (!f || this.access.get(f.id) !== "granted") return null;
    try {
      const sd = await stemsDir(f.handle, false);
      if (!sd) throw new Error("no stems folder");
      const file = await (await sd.getFileHandle(t.stems.file)).getFile();
      const { stems } = await decodeStems(await file.arrayBuffer(), t.id);
      const st = stems.vocals;
      if (t.duration && Math.abs(st.duration - t.duration) > 0.25) throw new Error("length mismatch");
      return stems;
    } catch (e) {
      console.warn("Saved stems unusable, will separate again:", e);
      this.update(t.id, { stems: null });
      return null;
    }
  }

  /** Delete a track's saved stems file (frees disk space). */
  async deleteStems(t: TrackRecord): Promise<void> {
    if (!t.stems || !t.folderId) return;
    const f = this.folders.get(t.folderId);
    const sd = f ? await stemsDir(f.handle, false) : null;
    try { await sd?.removeEntry(t.stems.file); } catch { /* already gone */ }
    this.update(t.id, { stems: null });
  }

  // ---------- crates ----------

  crateList(): Crate[] { return [...this.crates.values()].filter((c) => c.kind !== "prepare").sort((a, b) => a.name.localeCompare(b.name)); }
  get prepare(): Crate { return this.crates.get(PREPARE_ID)!; }

  async createCrate(name: string, kind: "crate" | "smart" = "crate", parentId: string | null = null, rules: SmartRule[] = [], match: "all" | "any" = "all"): Promise<Crate> {
    const c: Crate = { id: uid(), name, kind, parentId, trackIds: [], rules, match, created: Date.now() };
    this.crates.set(c.id, c);
    await this.db.put("crates", c);
    this.changed("crates");
    return c;
  }

  async saveCrate(c: Crate): Promise<void> { this.crates.set(c.id, c); await this.db.put("crates", c); this.changed("crates"); }

  async deleteCrate(id: string): Promise<void> {
    if (id === PREPARE_ID) return;
    // sub-crates move up a level
    for (const c of this.crates.values()) if (c.parentId === id) { c.parentId = this.crates.get(id)?.parentId ?? null; await this.db.put("crates", c); }
    this.crates.delete(id);
    await this.db.del("crates", id);
    this.changed("crates");
  }

  async addToCrate(id: string, trackIds: string[]): Promise<void> {
    const c = this.crates.get(id);
    if (!c || c.kind === "smart") return;
    const have = new Set(c.trackIds);
    for (const t of trackIds) if (!have.has(t)) { c.trackIds.push(t); have.add(t); }
    await this.saveCrate(c);
  }

  async removeFromCrate(id: string, trackIds: string[]): Promise<void> {
    const c = this.crates.get(id);
    if (!c || c.kind === "smart") return;
    const drop = new Set(trackIds);
    c.trackIds = c.trackIds.filter((t) => !drop.has(t));
    await this.saveCrate(c);
  }

  /** Tracks in a crate, in crate order. Smart crates are worked out from their rules. */
  crateTracks(c: Crate): TrackRecord[] {
    if (c.kind === "smart") return this.collection().filter((t) => matchRules(t, c.rules, c.match));
    return c.trackIds.map((id) => this.tracks.get(id)).filter((t): t is TrackRecord => !!t && !t.missing);
  }

  // ---------- history ----------

  async logPlay(t: TrackRecord, deck: string): Promise<void> {
    if (!this.session) {
      this.session = { id: uid(), started: Date.now(), entries: [] };
      this.sessions.unshift(this.session);
    }
    this.session.entries.push({ trackId: t.id, title: t.title, artist: t.artist, deck, at: Date.now() });
    await this.db.put("history", this.session);
    this.update(t.id, { playCount: t.playCount + 1, lastPlayed: Date.now() }, "history");
  }

  async deleteSession(id: string): Promise<void> {
    this.sessions = this.sessions.filter((s) => s.id !== id);
    if (this.session?.id === id) this.session = null;
    await this.db.del("history", id);
    this.changed("history");
  }

  // ---------- backup ----------

  async exportJson(): Promise<Blob> {
    const conv = (v: unknown): unknown => (ArrayBuffer.isView(v) ? Array.from(v as unknown as ArrayLike<number>) : v);
    const tracks = [...this.tracks.values()].map((t) => (t.grid ? { ...t, grid: { ...t.grid, beats: conv(t.grid.beats) } } : t));
    const data = { format: "djtool-library", version: 1, exported: Date.now(), tracks, crates: [...this.crates.values()], history: this.sessions };
    return new Blob([JSON.stringify(data)], { type: "application/json" });
  }

  /** Merge a backup into the library. Existing tracks keep their folder links; cues and tags come from the backup. */
  async importJson(file: File): Promise<number> {
    const data = JSON.parse(await file.text());
    if (data?.format !== "djtool-library") throw new Error("This is not a DJ Tool library backup");
    const tracks: TrackRecord[] = [];
    for (const raw of data.tracks as TrackRecord[]) {
      if (raw.grid) raw.grid.beats = Float64Array.from(raw.grid.beats as unknown as number[]);
      const cur = this.tracks.get(raw.id);
      const t = cur ? { ...raw, folderId: cur.folderId, path: cur.path, missing: cur.missing, stems: cur.stems } : { ...raw, folderId: null, path: null, stems: null };
      this.tracks.set(t.id, t);
      tracks.push(t);
    }
    await this.db.putMany("tracks", tracks);
    for (const c of data.crates as Crate[]) {
      const cur = this.crates.get(c.id);
      if (cur && cur.kind !== "smart") c.trackIds = [...new Set([...cur.trackIds, ...c.trackIds])];
      this.crates.set(c.id, c);
    }
    await this.db.putMany("crates", [...this.crates.values()]);
    const have = new Set(this.sessions.map((s) => s.id));
    const add = (data.history as HistorySession[]).filter((s) => !have.has(s.id));
    await this.db.putMany("history", add);
    this.sessions = [...this.sessions, ...add].sort((a, b) => b.started - a.started);
    this.changed();
    return tracks.length;
  }
}

// ---------- smart crate rules ----------

export const RULE_FIELDS: { field: SmartRule["field"]; label: string; ops: { op: string; label: string }[] }[] = [
  { field: "bpm", label: "BPM", ops: [{ op: "between", label: "is between" }] },
  { field: "key", label: "Key", ops: [{ op: "compatible", label: "mixes with" }, { op: "is", label: "is" }] },
  { field: "genre", label: "Genre", ops: [{ op: "contains", label: "contains" }] },
  { field: "artist", label: "Artist", ops: [{ op: "contains", label: "contains" }] },
  { field: "title", label: "Title", ops: [{ op: "contains", label: "contains" }] },
  { field: "tag", label: "Tag", ops: [{ op: "is", label: "is" }] },
  { field: "rating", label: "Rating", ops: [{ op: "atLeast", label: "at least" }] },
  { field: "added", label: "Added", ops: [{ op: "withinDays", label: "in the last (days)" }] },
  { field: "plays", label: "Plays", ops: [{ op: "atLeast", label: "at least" }] },
  { field: "color", label: "Colour", ops: [{ op: "is", label: "is" }] },
];

const has = (hay: string, needle: string) => hay.toLowerCase().includes(needle.trim().toLowerCase());

export function camelotOf(t: TrackRecord): string { return t.key ? camelot(t.key) : ""; }

export function ruleMatches(t: TrackRecord, r: SmartRule): boolean {
  const v = r.value.trim();
  switch (r.field) {
    case "bpm": {
      const bpm = t.grid?.bpm ?? 0;
      const lo = parseFloat(v), hi = parseFloat(r.value2 ?? "");
      return bpm > 0 && (isNaN(lo) || bpm >= lo) && (isNaN(hi) || bpm <= hi);
    }
    case "key": {
      if (!t.key || !v) return false;
      const want = v.toUpperCase();
      if (r.op === "is") return camelotOf(t) === want;
      const m = /^(\d{1,2})([AB])$/.exec(want);
      if (!m) return false;
      const n = parseInt(m[1], 10), l = m[2];
      const c = parseCamelot(t.key)!;
      if (c.n === n) return true;
      const d = Math.min((c.n - n + 12) % 12, (n - c.n + 12) % 12);
      return d === 1 && c.l === l;
    }
    case "genre": return has(t.genre, v);
    case "artist": return has(t.artist, v);
    case "title": return has(t.title, v);
    case "tag": return t.tags.some((x) => x.toLowerCase() === v.toLowerCase());
    case "rating": return t.rating >= (parseInt(v, 10) || 0);
    case "added": return Date.now() - t.dateAdded <= (parseFloat(v) || 0) * 86400_000;
    case "plays": return t.playCount >= (parseInt(v, 10) || 0);
    case "color": return t.color === v;
  }
  return false;
}

export function matchRules(t: TrackRecord, rules: SmartRule[], match: "all" | "any"): boolean {
  if (!rules.length) return false;
  return match === "all" ? rules.every((r) => ruleMatches(t, r)) : rules.some((r) => ruleMatches(t, r));
}

export function isAudioName(name: string) { return AUDIO_RE.test(name); }
