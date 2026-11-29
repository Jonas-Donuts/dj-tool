// Saved stems: the four separated parts of a track, compressed into one ".djstems" file.
//
// Opus at 160 kb/s per stem via WebCodecs (built into Chrome and Edge): about 80 kB per second of music for all four,
// so roughly 19 MB for a 4-minute track instead of ~400 MB of raw audio. If Opus is not available, the stems are
// stored as 16-bit audio squeezed with gzip (much bigger, but still works).
//
// Codecs add a short delay at the start. When saving, one stem is decoded again straight away and lined up against
// the original to measure that delay to the sample; the measured value is stored and trimmed on load, so saved stems
// sit exactly on the beat grid.
//
// File layout: "DJST" | u32 version | u32 header length | header JSON | stem data (see header).

import type { StemName } from "../stems/protocol";
import { STEM_ORDER } from "../stems/protocol";

export type StemBuffers = Record<StemName, AudioBuffer>;

const MAGIC = "DJST";
const VERSION = 1;
const BITRATE = 160_000;
const BLOCK = 8192; // frames per AudioData handed to the encoder

interface StemPart { name: StemName; chunks: number; bytes: number }
export interface StemHeader {
  format: "djtool-stems";
  trackId: string;
  codec: "opus" | "pcm16-gzip";
  /** sample rate of the decoded audio */
  rate: number;
  frames: number;
  /** frames to drop from the start of each decoded stem */
  skip: number;
  description: string; // base64 decoder config (Opus header)
  bitrate: number;
  backend: string;
  created: number;
  stems: StemPart[];
}

const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const part = (u: Uint8Array) => u as unknown as BlobPart;
const toB64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); };
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function opusSupported(rate: number): Promise<boolean> {
  if (typeof AudioEncoder === "undefined" || typeof AudioDecoder === "undefined") return false;
  try {
    const e = await AudioEncoder.isConfigSupported({ codec: "opus", sampleRate: rate, numberOfChannels: 2, bitrate: BITRATE });
    return !!e.supported;
  } catch { return false; }
}

interface Encoded { chunks: Uint8Array[]; description: Uint8Array | null; outRate: number }

async function encodeOpus(buf: AudioBuffer): Promise<Encoded> {
  const chunks: Uint8Array[] = [];
  let description: Uint8Array | null = null;
  let outRate = 48000;
  let failure: unknown = null;
  const enc = new AudioEncoder({
    output: (c, meta) => {
      const dc = meta?.decoderConfig;
      if (dc && !description) {
        outRate = dc.sampleRate;
        if (dc.description) description = new Uint8Array(dc.description instanceof ArrayBuffer ? dc.description : (dc.description as ArrayBufferView).buffer.slice(0));
      }
      const b = new Uint8Array(c.byteLength);
      c.copyTo(b);
      chunks.push(b);
    },
    error: (e) => { failure = e; },
  });
  enc.configure({ codec: "opus", sampleRate: buf.sampleRate, numberOfChannels: 2, bitrate: BITRATE });
  const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  for (let o = 0; o < buf.length; o += BLOCK) {
    const n = Math.min(BLOCK, buf.length - o);
    const data = new Float32Array(n * 2);
    data.set(L.subarray(o, o + n), 0);
    data.set(R.subarray(o, o + n), n);
    const ad = new AudioData({ format: "f32-planar", sampleRate: buf.sampleRate, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((o / buf.sampleRate) * 1e6), data });
    enc.encode(ad);
    ad.close();
    // keep the encoder queue short so memory stays flat
    if (enc.encodeQueueSize > 32) await new Promise((r) => setTimeout(r, 0));
  }
  await enc.flush();
  enc.close();
  if (failure) throw failure;
  return { chunks, description, outRate };
}

async function decodeOpus(chunks: Uint8Array[], description: Uint8Array | null, rate: number): Promise<[Float32Array, Float32Array]> {
  const left: Float32Array[] = [], right: Float32Array[] = [];
  let failure: unknown = null;
  const dec = new AudioDecoder({
    output: (ad) => {
      const n = ad.numberOfFrames;
      const l = new Float32Array(n), r = new Float32Array(n);
      ad.copyTo(l, { planeIndex: 0, format: "f32-planar" });
      if (ad.numberOfChannels > 1) ad.copyTo(r, { planeIndex: 1, format: "f32-planar" }); else r.set(l);
      left.push(l); right.push(r);
      ad.close();
    },
    error: (e) => { failure = e; },
  });
  dec.configure({ codec: "opus", sampleRate: rate, numberOfChannels: 2, ...(description ? { description } : {}) });
  let ts = 0;
  for (const c of chunks) {
    dec.decode(new EncodedAudioChunk({ type: "key", timestamp: ts, data: c }));
    ts += 20000;
    if (dec.decodeQueueSize > 64) await new Promise((r) => setTimeout(r, 0));
  }
  await dec.flush();
  dec.close();
  if (failure) throw failure;
  const join = (parts: Float32Array[]) => {
    const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  return [join(left), join(right)];
}

/** Where the decoded audio lines up with the original, in decoded frames. */
export function measureDelay(src: Float32Array, srcRate: number, out: Float32Array, outRate: number): number {
  const W = Math.round(0.5 * outRate);
  const MAXLAG = Math.round(0.03 * outRate);
  const ratio = srcRate / outRate;
  // loudest half second of the source (in output frames)
  const step = Math.round(0.1 * outRate);
  let best = 0, bestE = -1;
  for (let s = MAXLAG; s + W + MAXLAG < out.length; s += step) {
    let e = 0;
    for (let i = s; i < s + W; i += 16) { const v = src[Math.floor(i * ratio)] ?? 0; e += v * v; }
    if (e > bestE) { bestE = e; best = s; }
  }
  if (bestE <= 1e-6) return 0;
  const ref = new Float32Array(W);
  for (let i = 0; i < W; i++) {
    const x = (best + i) * ratio, k = Math.floor(x), f = x - k;
    ref[i] = (src[k] ?? 0) * (1 - f) + (src[k + 1] ?? 0) * f;
  }
  let lagBest = 0, cBest = -Infinity;
  for (let lag = -Math.min(MAXLAG, best); lag <= MAXLAG; lag++) {
    let c = 0;
    const o = best + lag;
    for (let i = 0; i < W; i++) c += ref[i] * (out[o + i] ?? 0);
    if (c > cBest) { cBest = c; lagBest = lag; }
  }
  return lagBest;
}

async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([part(data)]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([part(data)]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

function pcm16(buf: AudioBuffer): Uint8Array {
  const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  const out = new Int16Array(buf.length * 2);
  for (let i = 0; i < buf.length; i++) {
    out[i * 2] = Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767)));
    out[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767)));
  }
  return new Uint8Array(out.buffer);
}

/** Compress four stems into one file. `onProgress` gets 0..1. */
export async function encodeStems(trackId: string, stems: StemBuffers, backend: string, onProgress?: (p: number) => void): Promise<Blob> {
  const first = stems[STEM_ORDER[0]];
  const useOpus = await opusSupported(first.sampleRate);
  const body: BlobPart[] = [];
  const parts: StemPart[] = [];
  let description = "", rate = first.sampleRate, frames = first.length, skip = 0;

  if (useOpus) {
    // the stem with the most energy is used to measure the codec delay
    const loudest = STEM_ORDER.map((n) => {
      const d = stems[n].getChannelData(0); let e = 0;
      for (let i = 0; i < d.length; i += 64) e += d[i] * d[i];
      return { n, e };
    }).sort((a, b) => b.e - a.e)[0].n;
    for (let i = 0; i < STEM_ORDER.length; i++) {
      const name = STEM_ORDER[i];
      const enc = await encodeOpus(stems[name]);
      if (i === 0) { rate = enc.outRate; description = enc.description ? toB64(enc.description) : ""; }
      let bytes = 0;
      for (const c of enc.chunks) { body.push(u32(c.length), part(c)); bytes += 4 + c.length; }
      parts.push({ name, chunks: enc.chunks.length, bytes });
      if (name === loudest) {
        const [l] = await decodeOpus(enc.chunks, enc.description, enc.outRate);
        skip = Math.max(0, measureDelay(stems[name].getChannelData(0), stems[name].sampleRate, l, enc.outRate));
      }
      onProgress?.((i + 1) / STEM_ORDER.length);
    }
    frames = Math.round((first.length * rate) / first.sampleRate);
  } else {
    for (let i = 0; i < STEM_ORDER.length; i++) {
      const name = STEM_ORDER[i];
      const z = await gzip(pcm16(stems[name]));
      body.push(part(z));
      parts.push({ name, chunks: 1, bytes: z.length });
      onProgress?.((i + 1) / STEM_ORDER.length);
    }
  }

  const header: StemHeader = {
    format: "djtool-stems", trackId, codec: useOpus ? "opus" : "pcm16-gzip", rate, frames, skip, description,
    bitrate: useOpus ? BITRATE : 0, backend, created: Date.now(), stems: parts,
  };
  const hj = new TextEncoder().encode(JSON.stringify(header));
  return new Blob([new TextEncoder().encode(MAGIC), u32(VERSION), u32(hj.length), hj, ...body], { type: "application/octet-stream" });
}

export function readHeader(bytes: Uint8Array): { header: StemHeader; offset: number } {
  if (new TextDecoder().decode(bytes.subarray(0, 4)) !== MAGIC) throw new Error("Not a stems file");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== VERSION) throw new Error(`Unsupported stems file version ${version}`);
  const hl = dv.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + hl))) as StemHeader;
  return { header, offset: 12 + hl };
}

/** Read a stems file back into four AudioBuffers lined up with the track. */
export async function decodeStems(data: ArrayBuffer, expectId?: string): Promise<{ stems: StemBuffers; header: StemHeader }> {
  const bytes = new Uint8Array(data);
  const { header: h, offset } = readHeader(bytes);
  if (expectId && h.trackId !== expectId) throw new Error("Stems file belongs to another track");
  const dv = new DataView(data);
  let o = offset;
  const jobs: Promise<[StemName, AudioBuffer]>[] = [];
  for (const part of h.stems) {
    const start = o;
    o += part.bytes;
    if (h.codec === "opus") {
      const chunks: Uint8Array[] = [];
      let p = start;
      for (let k = 0; k < part.chunks; k++) {
        const n = dv.getUint32(p, true);
        chunks.push(bytes.subarray(p + 4, p + 4 + n));
        p += 4 + n;
      }
      const desc = h.description ? fromB64(h.description) : null;
      jobs.push(decodeOpus(chunks, desc, h.rate).then(([l, r]) => [part.name, toBuffer(l, r, h.rate, h.frames, h.skip)]));
    } else {
      jobs.push(gunzip(bytes.subarray(start, start + part.bytes)).then((raw) => {
        const s = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
        const n = s.length / 2;
        const l = new Float32Array(n), r = new Float32Array(n);
        for (let i = 0; i < n; i++) { l[i] = s[i * 2] / 32767; r[i] = s[i * 2 + 1] / 32767; }
        return [part.name, toBuffer(l, r, h.rate, h.frames, 0)];
      }));
    }
  }
  const stems = {} as StemBuffers;
  for (const [name, b] of await Promise.all(jobs)) stems[name] = b;
  for (const n of STEM_ORDER) if (!stems[n]) throw new Error(`Stems file is missing ${n}`);
  return { stems, header: h };
}

function toBuffer(l: Float32Array, r: Float32Array, rate: number, frames: number, skip: number): AudioBuffer {
  const b = new AudioBuffer({ numberOfChannels: 2, length: Math.max(1, frames), sampleRate: rate });
  const take = (x: Float32Array) => {
    const out = new Float32Array(frames);
    out.set(x.subarray(skip, skip + frames));
    return out;
  };
  b.copyToChannel(take(l), 0);
  b.copyToChannel(take(r), 1);
  return b;
}
