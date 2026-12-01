export type DiffMode = "local" | "main";

export interface DiffEntry {
  path: string;
  status: "A" | "M" | "D" | "T" | "U" | "?";
  /** Set when only comments (or Python docstrings) differ. */
  commentOnly?: true;
  /** Set when changed lines contain possible secrets or identifiers. */
  sensitive?: true;
}

export interface SensitiveLine {
  line: number;
  ranges: { start: number; end: number; kind: string; note?: string }[];
}

export interface DiffChange {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Set when applying this block alone only changes comments. */
  commentOnly?: true;
}

export interface DiffFile extends DiffEntry {
  oldLines: string[];
  newLines: string[];
  changes: DiffChange[];
  binary: boolean;
  oldNoFinalNewline: boolean;
  newNoFinalNewline: boolean;
  oldSensitive?: SensitiveLine[];
  newSensitive?: SensitiveLine[];
}

export interface DiffSnapshot {
  mode: DiffMode;
  root: string;
  directory: string;
  base: string;
  head: string | null;
  baseLabel: string;
  files: DiffEntry[];
}
