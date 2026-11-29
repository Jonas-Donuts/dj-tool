// Records the master output (everything you hear: decks, stems, EQ, FX, crossfader) to a 16-bit WAV file.

export type RecState = "idle" | "recording" | "unsaved";

function pcm16(x: number): number {
  const v = Math.max(-1, Math.min(1, x));
  return v < 0 ? v * 0x8000 : v * 0x7fff;
}

export function encodeWav(left: Float32Array[], right: Float32Array[], sampleRate: number): Blob {
  const frames = left.reduce((n, c) => n + c.length, 0);
  const data = new Int16Array(frames * 2);
  let o = 0;
  for (let k = 0; k < left.length; k++) {
    const L = left[k], R = right[k];
    for (let i = 0; i < L.length; i++) { data[o++] = pcm16(L[i]); data[o++] = pcm16(R[i]); }
  }
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const str = (off: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + data.byteLength, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, data.byteLength, true);
  return new Blob([header, data], { type: "audio/wav" });
}

export class Recorder {
  state: RecState = "idle";
  peak = 0; // recent peak level 0..1, for the meter
  sampleRate = 44100;
  private frames = 0;
  private left: Float32Array[] = [];
  private right: Float32Array[] = [];
  private node: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;
  private loaded = new WeakSet<BaseAudioContext>();
  blob: Blob | null = null;

  get seconds(): number { return this.frames / this.sampleRate; }

  async start(ctx: AudioContext, source: AudioNode) {
    if (this.state === "recording") return;
    if (!this.loaded.has(ctx)) {
      await ctx.audioWorklet.addModule(`${import.meta.env.BASE_URL}recorder-worklet.js`);
      this.loaded.add(ctx);
    }
    this.left = []; this.right = []; this.frames = 0; this.peak = 0; this.blob = null;
    this.sampleRate = ctx.sampleRate;
    const node = new AudioWorkletNode(ctx, "recorder-processor", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, outputChannelCount: [2] });
    node.port.onmessage = (e) => {
      const m = e.data;
      if (typeof m === "string") return;
      this.left.push(m.l); this.right.push(m.r);
      this.frames += m.l.length;
      let p = 0;
      for (let i = 0; i < m.l.length; i += 8) p = Math.max(p, Math.abs(m.l[i]), Math.abs(m.r[i]));
      this.peak = p;
    };
    // The worklet only runs while it is connected to the output, so route it through a silent gain.
    const sink = new GainNode(ctx, { gain: 0 });
    source.connect(node);
    node.connect(sink).connect(ctx.destination);
    this.node = node; this.sink = sink;
    this.state = "recording";
  }

  /** Stop and build the WAV. Resolves with the finished file. */
  async stop(source: AudioNode): Promise<Blob> {
    const node = this.node!;
    await new Promise<void>((resolve) => {
      const prev = node.port.onmessage as ((e: MessageEvent) => void) | null;
      node.port.onmessage = (e) => {
        if (e.data === "stopped") resolve();
        else prev?.(e);
      };
      node.port.postMessage("stop");
    });
    try { source.disconnect(node); } catch { /* already disconnected */ }
    node.disconnect();
    this.sink?.disconnect();
    this.node = null; this.sink = null;
    this.blob = encodeWav(this.left, this.right, this.sampleRate);
    this.left = []; this.right = [];
    this.state = "unsaved";
    this.peak = 0;
    return this.blob;
  }

  markSaved() {
    this.state = "idle";
    this.blob = null;
  }
}

export function recordingFileName(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `DJ-mix-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.wav`;
}

/** Save with the browser's "Save as" dialog where available (Chrome/Edge), otherwise a normal download. */
export async function saveBlob(blob: Blob, name: string): Promise<"saved" | "cancelled"> {
  const w = window as unknown as {
    showSaveFilePicker?: (o: unknown) => Promise<{ createWritable(): Promise<{ write(b: Blob): Promise<void>; close(): Promise<void> }> }>;
  };
  if (w.showSaveFilePicker) {
    try {
      const handle = await w.showSaveFilePicker({ suggestedName: name, types: [{ description: "WAV audio", accept: { "audio/wav": [".wav"] } }] });
      const stream = await handle.createWritable();
      await stream.write(blob);
      await stream.close();
      return "saved";
    } catch (e) {
      if ((e as Error).name === "AbortError") return "cancelled";
      // any other failure: fall back to a plain download
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return "saved";
}
