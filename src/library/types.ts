// Library records. Everything here is small (a few kilobytes per track) and lives in IndexedDB.
// Audio never goes into the browser: it stays in the user's linked music folders, and saved stems
// are written next to it in a hidden ".djtool" folder.

import type { GridData } from "../analysis";
import type { KeyInfo } from "../key";
import type { Structure } from "../sections";

/** Bump when the analysers change enough that saved results should be redone. */
export const ANALYSIS_VERSION = 1;

export interface SavedLoop { start: number; end: number }

export interface StemFileInfo {
  /** path inside the folder's .djtool/stems directory */
  file: string;
  bytes: number;
  created: number;
  codec: string;
}

export interface TrackRecord {
  /** content fingerprint: survives renames and moves */
  id: string;
  /** linked folder this track lives in; null for a file that was dropped in from somewhere else */
  folderId: string | null;
  /** path inside the folder, using "/" */
  path: string | null;
  fileName: string;
  size: number;
  lastModified: number;
  missing: boolean;

  title: string;
  artist: string;
  album: string;
  genre: string;
  year: number | null;
  duration: number;
  /** small cover thumbnail as a data URL (a few kB), or "" */
  thumb: string;

  analysisVersion: number;
  grid: GridData | null;
  key: KeyInfo | null;
  structure: Structure | null;

  cuePoint: number | null;
  hotCues: (number | null)[];
  loop: SavedLoop | null;

  rating: number; // 0..5
  color: string; // "" or a colour tag name
  tags: string[];
  comment: string;

  playCount: number;
  lastPlayed: number;
  dateAdded: number;

  stems: StemFileInfo | null;
}

export interface FolderRecord {
  id: string;
  name: string;
  handle: FileSystemDirectoryHandle;
  added: number;
  lastScan: number;
}

export type RuleField = "bpm" | "key" | "genre" | "artist" | "title" | "tag" | "rating" | "added" | "plays" | "color";
export interface SmartRule {
  field: RuleField;
  /** between, compatible, is, contains, atLeast, withinDays */
  op: string;
  value: string;
  value2?: string;
}

export interface Crate {
  id: string;
  name: string;
  kind: "crate" | "smart" | "prepare";
  parentId: string | null;
  trackIds: string[];
  rules: SmartRule[];
  match: "all" | "any";
  created: number;
}

export interface HistoryEntry { trackId: string; title: string; artist: string; deck: string; at: number }
export interface HistorySession { id: string; started: number; entries: HistoryEntry[] }

export const COLOR_TAGS: { name: string; hex: string }[] = [
  { name: "red", hex: "#e5545f" },
  { name: "orange", hex: "#e8a24a" },
  { name: "yellow", hex: "#e3cf5c" },
  { name: "green", hex: "#5cc98a" },
  { name: "blue", hex: "#4fb6d6" },
  { name: "purple", hex: "#b7a6f5" },
];

export const PREPARE_ID = "prepare";

export function emptyTrack(id: string): TrackRecord {
  return {
    id, folderId: null, path: null, fileName: "", size: 0, lastModified: 0, missing: false,
    title: "", artist: "", album: "", genre: "", year: null, duration: 0, thumb: "",
    analysisVersion: 0, grid: null, key: null, structure: null,
    cuePoint: null, hotCues: [], loop: null,
    rating: 0, color: "", tags: [], comment: "",
    playCount: 0, lastPlayed: 0, dateAdded: Date.now(),
    stems: null,
  };
}
