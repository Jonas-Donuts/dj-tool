// Records the master output (what you hear) so a blend can be listened to again and commented on at exact moments.
// Clips live in IndexedDB (the log JSON only keeps the small metadata), and a Reviewer plays one back with a waveform.

export interface Moment {
  id: number;
  /** Seconds from the start of the recording. */
  t: number;
  text: string;
  tags: string[];
  /** Where each deck was at this moment (filled from the timing samples), so the comment points at a place in the songs. */
  outPos: number | null;
  inPos: number | null;
  phaseErrMs: number | null;
  /** True when it was marked while recording. */
  live: boolean;
}

const DB = "djtool-clips";
const STORE = "clips";

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

export const ClipStore = {
  async put(id: number, blob: Blob): Promise<void> {
    try {
      const db = await open();
      await new Promise<void>((res, rej) => { const tx = db.transaction(STORE, "readwrite"); tx.objectStore(STORE).put(blob, id); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
      db.close();
    } catch { /* storage blocked: the log still works without audio */ }
  },
  async get(id: number): Promise<Blob | null> {
    try {
      const db = await open();
      const b = await new Promise<Blob | null>((res, rej) => { const r = db.transaction(STORE).objectStore(STORE).get(id); r.onsuccess = () => res((r.result as Blob) ?? null); r.onerror = () => rej(r.error); });
      db.close();
      return b;
    } catch { return null; }
  },
  /** Delete every clip whose id is not in `keep`. */
  async prune(keep: number[]): Promise<void> {
    try {
      const db = await open();
      await new Promise<void>((res, rej) => {
        const tx = db.transaction(STORE, "readwrite"); const st = tx.objectStore(STORE);
        const k = st.getAllKeys(); k.onsuccess = () => { for (const key of k.result as number[]) if (!keep.includes(key)) st.delete(key); };
        tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
      });
      db.close();
    } catch { /* ignore */ }
  },
};

export class ClipRecorder {
  private rec: MediaRecorder | null = null;
  private dest: MediaStreamAudioDestinationNode | null = null;
  private chunks: Blob[] = [];
  private src: AudioNode | null = null;
  /** performance.now() in seconds at the start of the recording (the same clock the timing samples use). */
  clock0 = 0;
  get active(): boolean { return this.rec !== null && this.rec.state !== "inactive"; }
  get elapsed(): number { return this.active ? performance.now() / 1000 - this.clock0 : 0; }

  start(ctx: AudioContext, master: AudioNode): boolean {
    if (this.active || typeof MediaRecorder === "undefined") return this.active;
    const dest = ctx.createMediaStreamDestination();
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m));
    const chunks: Blob[] = [];
    let rec: MediaRecorder;
    try { rec = new MediaRecorder(dest.stream, mime ? { mimeType: mime, audioBitsPerSecond: 160000 } : undefined); } catch { return false; }
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    master.connect(dest);
    this.rec = rec; this.dest = dest; this.src = master; this.chunks = chunks;
    this.clock0 = performance.now() / 1000;
    rec.start(1000);
    return true;
  }

  /** Stop and return the audio (null when nothing was recorded). The recorder is free to start again at once. */
  stop(): Promise<{ blob: Blob; duration: number } | null> {
    const r = this.rec, dest = this.dest, src = this.src, chunks = this.chunks;
    this.rec = null; this.dest = null; this.src = null; this.chunks = [];
    if (!r || r.state === "inactive") return Promise.resolve(null);
    const duration = performance.now() / 1000 - this.clock0;
    return new Promise((res) => {
      r.onstop = () => { try { if (src && dest) src.disconnect(dest); } catch { /* already disconnected */ } const blob = new Blob(chunks, { type: r.mimeType }); res(blob.size ? { blob, duration } : null); };
      r.stop();
    });
  }
}

/** Plays a recorded clip with its own audio context (so it is never recorded again) and keeps a waveform for drawing. */
export class Reviewer {
  clipId: number | null = null;
  buffer: AudioBuffer | null = null;
  peaks: Float32Array = new Float32Array(0);
  loading = false;
  private ctx: AudioContext | null = null;
  private src: AudioBufferSourceNode | null = null;
  private startedAt = 0;
  private offset = 0;
  playing = false;

  get duration(): number { return this.buffer?.duration ?? 0; }
  get position(): number {
    if (!this.buffer) return 0;
    const p = this.playing && this.ctx ? this.offset + (this.ctx.currentTime - this.startedAt) : this.offset;
    return Math.min(this.buffer.duration, Math.max(0, p));
  }

  async load(id: number): Promise<boolean> {
    if (this.clipId === id && this.buffer) return true;
    this.stop(); this.clipId = id; this.buffer = null; this.peaks = new Float32Array(0); this.loading = true;
    const blob = await ClipStore.get(id);
    if (this.clipId !== id) return false; // another clip was chosen while this one loaded
    if (!blob) { this.loading = false; return false; }
    try {
      this.ctx ??= new AudioContext();
      const buf = await this.ctx.decodeAudioData(await blob.arrayBuffer());
      if (this.clipId !== id) return false;
      this.buffer = buf;
      const n = 600, ch = buf.getChannelData(0), step = Math.max(1, Math.floor(ch.length / n)), pk = new Float32Array(n);
      for (let i = 0; i < n; i++) { let m = 0; for (let j = i * step; j < Math.min(ch.length, (i + 1) * step); j += 8) { const v = Math.abs(ch[j]); if (v > m) m = v; } pk[i] = m; }
      this.peaks = pk;
      this.loading = false;
      return true;
    } catch { this.loading = false; return false; }
  }

  play(from?: number) {
    if (!this.buffer || !this.ctx) return;
    this.halt();
    if (from !== undefined) this.offset = Math.min(Math.max(0, from), this.buffer.duration - 0.05);
    if (this.offset >= this.buffer.duration - 0.05) this.offset = 0;
    void this.ctx.resume();
    const s = this.ctx.createBufferSource(); s.buffer = this.buffer; s.connect(this.ctx.destination);
    s.onended = () => { if (this.src === s) { this.offset = this.buffer ? this.buffer.duration : 0; this.playing = false; this.src = null; } };
    this.startedAt = this.ctx.currentTime; s.start(0, this.offset); this.src = s; this.playing = true;
  }
  pause() { if (this.playing) { this.offset = this.position; this.halt(); } }
  seek(t: number) { const was = this.playing; this.offset = Math.min(Math.max(0, t), this.duration); if (was) this.play(); }
  stop() { this.halt(); this.offset = 0; }
  private halt() { if (this.src) { this.src.onended = null; try { this.src.stop(); } catch { /* not started */ } this.src.disconnect(); this.src = null; } this.playing = false; }
}
