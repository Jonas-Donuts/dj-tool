// File helpers: content fingerprints, linked music folders (File System Access API), scanning and thumbnails.

import { parseBlob } from "music-metadata";

export const AUDIO_RE = /\.(mp3|wav|flac|ogg|m4a|aac|aif|aiff|opus|webm)$/i;
/** Hidden folder inside each linked music folder, where saved stems go. */
export const APP_DIR = ".djtool";
export const STEMS_DIR = "stems";

const SLICE = 64 * 1024;

/** A track's ID: SHA-256 over the file size plus three 64 kB slices (start, middle, end).
 *  Renaming or moving a file keeps its ID. Editing its tags changes it. Reads at most 192 kB. */
export async function fingerprint(file: Blob): Promise<string> {
  const n = file.size;
  const parts: BlobPart[] = [new TextEncoder().encode(`djt1:${n}:`)];
  if (n <= SLICE * 3) parts.push(file);
  else {
    const mid = Math.floor(n / 2 - SLICE / 2);
    parts.push(file.slice(0, SLICE), file.slice(mid, mid + SLICE), file.slice(n - SLICE));
  }
  const buf = await new Blob(parts).arrayBuffer();
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  return [...h.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const fsSupported = () => typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";

export async function pickFolder(): Promise<FileSystemDirectoryHandle> {
  if (!window.showDirectoryPicker) throw new Error("This browser can't link folders. Use Chrome or Edge.");
  return window.showDirectoryPicker({ id: "djtool-music", mode: "readwrite" });
}

/** "granted" when we can read and write; "prompt" when a click on Reconnect is needed. */
export async function permission(h: FileSystemDirectoryHandle, ask: boolean): Promise<PermissionState> {
  const opts = { mode: "readwrite" as const };
  let st = await h.queryPermission(opts);
  if (st !== "granted" && ask) st = await h.requestPermission(opts);
  if (st !== "granted") {
    // read-only access is still useful: tracks play, stems just can't be saved
    const r = await h.queryPermission({ mode: "read" });
    if (r === "granted") return "granted";
  }
  return st;
}

export async function canWrite(h: FileSystemDirectoryHandle): Promise<boolean> {
  return (await h.queryPermission({ mode: "readwrite" })) === "granted";
}

export interface FoundFile { path: string; handle: FileSystemFileHandle }

/** Every audio file under a folder, skipping hidden folders (including our own .djtool). */
export async function listAudio(dir: FileSystemDirectoryHandle, onFound?: (count: number) => void): Promise<FoundFile[]> {
  const out: FoundFile[] = [];
  const walk = async (d: FileSystemDirectoryHandle, prefix: string) => {
    for await (const h of d.values()) {
      if (h.name.startsWith(".")) continue;
      if (h.kind === "directory") await walk(h as FileSystemDirectoryHandle, `${prefix}${h.name}/`);
      else if (AUDIO_RE.test(h.name)) { out.push({ path: prefix + h.name, handle: h as FileSystemFileHandle }); onFound?.(out.length); }
    }
  };
  await walk(dir, "");
  return out;
}

/** Open a file by its path inside a linked folder. Null when it is gone. */
export async function fileAt(dir: FileSystemDirectoryHandle, path: string): Promise<File | null> {
  try {
    const parts = path.split("/");
    let d = dir;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
    return await (await d.getFileHandle(parts[parts.length - 1])).getFile();
  } catch {
    return null;
  }
}

export async function stemsDir(dir: FileSystemDirectoryHandle, create: boolean): Promise<FileSystemDirectoryHandle | null> {
  try {
    const app = await dir.getDirectoryHandle(APP_DIR, { create });
    return await app.getDirectoryHandle(STEMS_DIR, { create });
  } catch {
    return null;
  }
}

export interface FileTags {
  title: string; artist: string; album: string; genre: string; year: number | null; duration: number; thumb: string;
}

/** Tags, length and a small cover thumbnail. Never throws. */
export async function readTags(file: File): Promise<FileTags> {
  const base = file.name.replace(/\.[a-z0-9]{2,5}$/i, "");
  try {
    const md = await parseBlob(file, { skipPostHeaders: true, duration: false });
    const c = md.common;
    const pic = c.picture?.[0];
    let thumb = "";
    if (pic && pic.data.length) thumb = await thumbnail(new Blob([new Uint8Array(pic.data)], { type: pic.format || "image/jpeg" }));
    return {
      title: c.title || base, artist: c.artist || "", album: c.album || "", genre: c.genres?.[0] || "",
      year: c.year ?? null, duration: md.format.duration ?? 0, thumb,
    };
  } catch {
    return { title: base, artist: "", album: "", genre: "", year: null, duration: 0, thumb: "" };
  }
}

/** 64 px JPEG, about 2-3 kB. */
async function thumbnail(img: Blob): Promise<string> {
  try {
    const bmp = await createImageBitmap(img, { resizeWidth: 64, resizeHeight: 64, resizeQuality: "medium" });
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    c.getContext("2d")!.drawImage(bmp, 0, 0);
    bmp.close();
    return c.toDataURL("image/jpeg", 0.7);
  } catch {
    return "";
  }
}
