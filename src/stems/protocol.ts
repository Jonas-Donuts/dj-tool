// Messages between the main thread and the stem-separation worker.

export type StemName = "vocals" | "other" | "bass" | "drums";
/** Order used for buttons (Serato calls "other" the melody stem). */
export const STEM_ORDER: StemName[] = ["vocals", "other", "bass", "drums"];
export const STEM_LABEL: Record<StemName, string> = { vocals: "VOCALS", other: "MELODY", bass: "BASS", drums: "DRUMS" };

export interface StereoPcm { left: Float32Array; right: Float32Array }
export type StemPcm = Record<StemName, StereoPcm>;

export type WorkerIn =
  | { type: "separate"; id: number; left: Float32Array; right: Float32Array; modelUrl: string }
  | { type: "selftest"; id: number; model: ArrayBuffer };

export type StemPhase = "model-download" | "model-load" | "separating";

export type WorkerOut =
  | { type: "status"; id: number; phase: StemPhase; progress: number; detail?: string }
  | { type: "done"; id: number; stems: StemPcm; backend: string }
  | { type: "selftest"; id: number; info: Record<string, unknown> }
  | { type: "error"; id: number; message: string };

export const DEFAULT_MODEL_URL = "https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx";
