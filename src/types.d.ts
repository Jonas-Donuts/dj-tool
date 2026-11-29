/// <reference types="vite/client" />
declare module "demucs-web" {
  export const CONSTANTS: {
    SAMPLE_RATE: number;
    TRACKS: string[];
    DEFAULT_MODEL_URL: string;
  };
  export interface StemChannels { left: Float32Array; right: Float32Array }
  export interface SeparationResult { drums: StemChannels; bass: StemChannels; other: StemChannels; vocals: StemChannels }
  export class DemucsProcessor {
    constructor(options?: {
      ort: unknown;
      sessionOptions?: Record<string, unknown>;
      onProgress?: (p: { progress: number; currentSegment: number; totalSegments: number }) => void;
      onLog?: (phase: string, message: string) => void;
      onDownloadProgress?: (loaded: number, total: number) => void;
    });
    loadModel(pathOrBuffer?: string | ArrayBuffer): Promise<unknown>;
    separate(left: Float32Array, right: Float32Array): Promise<SeparationResult>;
  }
}
