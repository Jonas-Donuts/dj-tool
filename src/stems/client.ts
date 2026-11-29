import { DEFAULT_MODEL_URL, STEM_ORDER, StemName, StemPcm, StemPhase, WorkerIn, WorkerOut } from "./protocol";
import { roughSplit } from "./rough";

export type StemSet = Record<StemName, AudioBuffer>;

export interface StemStatus {
  phase: StemPhase | "queued" | "resampling";
  progress: number; // 0..1 within the phase
  detail?: string;
}

/** A running or queued split. cancel() only affects this job, never another deck's. */
export interface StemJob {
  promise: Promise<StemSet>;
  cancel(): void;
}

const MODEL_RATE = 44100;

/** Resample to 44.1 kHz stereo, which is what the model expects. Returns fresh arrays we may transfer. */
async function toModelInput(buf: AudioBuffer): Promise<{ left: Float32Array; right: Float32Array }> {
  if (buf.sampleRate === MODEL_RATE && buf.numberOfChannels >= 2) {
    return { left: buf.getChannelData(0).slice(), right: buf.getChannelData(1).slice() };
  }
  const off = new OfflineAudioContext(2, Math.ceil(buf.duration * MODEL_RATE), MODEL_RATE);
  const src = off.createBufferSource();
  src.buffer = buf; // mono is up-mixed to stereo by the destination
  src.connect(off.destination);
  src.start();
  const out = await off.startRendering();
  return { left: out.getChannelData(0).slice(), right: out.getChannelData(1).slice() };
}

function toAudioBuffers(pcm: StemPcm): StemSet {
  const set = {} as StemSet;
  for (const name of STEM_ORDER) {
    const { left, right } = pcm[name];
    const b = new AudioBuffer({ numberOfChannels: 2, length: left.length, sampleRate: MODEL_RATE });
    b.copyToChannel(left as Float32Array<ArrayBuffer>, 0);
    b.copyToChannel(right as Float32Array<ArrayBuffer>, 1);
    set[name] = b;
  }
  return set;
}

interface JobState {
  cancelled: boolean;
  started: boolean;
  abort: (() => void) | null;
}

export class StemSeparator {
  private worker: Worker | null = null;
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();
  /** Dev mode (add ?stems=rough to the URL): instant, low-quality frequency split instead of the AI model. */
  readonly rough = new URLSearchParams(location.search).get("stems") === "rough";
  modelUrl = DEFAULT_MODEL_URL;
  backend = "";

  private getWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL("./stems.worker.ts", import.meta.url), { type: "module" });
    }
    return this.worker;
  }

  /** Run a diagnostic inside the worker (used by automated tests). */
  async selftest(model: ArrayBuffer): Promise<Record<string, unknown>> {
    const w = this.getWorker();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onMsg = (e: MessageEvent<WorkerOut>) => {
        if (e.data.id !== id) return;
        w.removeEventListener("message", onMsg);
        if (e.data.type === "selftest") resolve(e.data.info);
        else if (e.data.type === "error") reject(new Error(e.data.message));
      };
      w.addEventListener("message", onMsg);
      w.postMessage({ type: "selftest", id, model } satisfies WorkerIn, [model]);
    });
  }

  /** Queue a split. Jobs run one at a time, in the order requested. */
  split(buffer: AudioBuffer, onStatus: (s: StemStatus) => void): StemJob {
    const state: JobState = { cancelled: false, started: false, abort: null };
    onStatus({ phase: "queued", progress: 0 });
    const promise = this.chain.then(() => this.run(buffer, onStatus, state));
    this.chain = promise.catch(() => undefined);
    return {
      promise,
      cancel: () => {
        state.cancelled = true;
        if (state.started && state.abort) state.abort();
      },
    };
  }

  private async run(buffer: AudioBuffer, onStatus: (s: StemStatus) => void, state: JobState): Promise<StemSet> {
    if (state.cancelled) throw new Error("cancelled");
    state.started = true;
    if (this.rough) {
      onStatus({ phase: "separating", progress: 0.5, detail: "rough dev split" });
      this.backend = "rough";
      return roughSplit(buffer);
    }
    onStatus({ phase: "resampling", progress: 0 });
    const input = await toModelInput(buffer);
    if (state.cancelled) throw new Error("cancelled");
    const w = this.getWorker();
    const id = this.nextId++;
    return new Promise<StemSet>((resolve, reject) => {
      const cleanup = () => { w.removeEventListener("message", onMsg); w.removeEventListener("error", onErr); state.abort = null; };
      const onMsg = (e: MessageEvent<WorkerOut>) => {
        const m = e.data;
        if (m.id !== id) return;
        if (m.type === "status") onStatus({ phase: m.phase, progress: m.progress, detail: m.detail });
        else if (m.type === "done") { cleanup(); this.backend = m.backend; resolve(toAudioBuffers(m.stems)); }
        else if (m.type === "error") { cleanup(); reject(new Error(m.message)); }
      };
      const onErr = (e: ErrorEvent) => { cleanup(); reject(new Error(e.message || "Stem worker crashed")); };
      state.abort = () => {
        cleanup();
        w.terminate(); // the model stays cached; the next job starts a fresh worker
        if (this.worker === w) this.worker = null;
        reject(new Error("cancelled"));
      };
      w.addEventListener("message", onMsg);
      w.addEventListener("error", onErr);
      w.postMessage(
        { type: "separate", id, left: input.left, right: input.right, modelUrl: this.modelUrl } satisfies WorkerIn,
        [input.left.buffer, input.right.buffer],
      );
    });
  }
}
