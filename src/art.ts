import { parseBlob } from "music-metadata";

export interface TrackMeta {
  title?: string;
  artist?: string;
  artUrl: string;
  /** true when the cover came from the file's tags rather than being generated */
  embedded: boolean;
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Original, deterministic cover art for tracks without any (and for the built-in practice tracks). */
export function generatedArt(seed: string): string {
  const c = document.createElement("canvas");
  c.width = c.height = 320;
  const g = c.getContext("2d")!;
  const h = hash(seed);
  const h1 = h % 360, h2 = (h1 + 40 + ((h >>> 8) % 120)) % 360;
  const grad = g.createLinearGradient(0, 0, 320, 320);
  grad.addColorStop(0, `hsl(${h1} 55% 32%)`);
  grad.addColorStop(1, `hsl(${h2} 60% 22%)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, 320, 320);
  for (let i = 0; i < 5; i++) {
    const r = 40 + ((h >>> (i * 3)) % 110);
    const x = ((h >>> (i * 5 + 1)) % 320), y = ((h >>> (i * 4 + 2)) % 320);
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fillStyle = `hsla(${(h1 + i * 47) % 360} 70% 60% / 0.14)`;
    g.fill();
  }
  g.strokeStyle = "rgba(255,255,255,0.16)";
  g.lineWidth = 2;
  for (let r = 30; r < 170; r += 28) { g.beginPath(); g.arc(160, 160, r, 0, Math.PI * 2); g.stroke(); }
  const initials = seed.replace(/\.[a-z0-9]{2,4}$/i, "").split(/[\s_\-–]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
  g.fillStyle = "rgba(255,255,255,0.75)";
  g.font = "700 96px system-ui, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(initials || "♪", 160, 168);
  return c.toDataURL("image/jpeg", 0.85);
}

let lastBlobUrl: Record<string, string | undefined> = {};

/** Read title, artist and embedded cover art. Never throws: falls back to generated art. */
export async function readMeta(file: File, slot: string): Promise<TrackMeta> {
  if (lastBlobUrl[slot]) { URL.revokeObjectURL(lastBlobUrl[slot]!); lastBlobUrl[slot] = undefined; }
  try {
    const md = await parseBlob(file, { skipPostHeaders: true });
    const pic = md.common.picture?.[0];
    let artUrl: string | null = null;
    if (pic && pic.data.length > 0) {
      const bytes = new Uint8Array(pic.data);
      artUrl = URL.createObjectURL(new Blob([bytes], { type: pic.format || "image/jpeg" }));
      lastBlobUrl[slot] = artUrl;
    }
    return { title: md.common.title, artist: md.common.artist, artUrl: artUrl ?? generatedArt(file.name), embedded: artUrl !== null };
  } catch {
    return { artUrl: generatedArt(file.name), embedded: false };
  }
}
