export type DiffMode = "local" | "main" | "github";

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
  oldNumbers?: number[];
  newNumbers?: number[];
  unavailable?: string;
  discussions?: ReviewDiscussion[];
}

export interface ReviewDiscussion {
  side: "old" | "new";
  line: number;
  comments: { author: string; body: string }[];
}

interface Snapshot {
  baseLabel: string;
  directory: string;
  files: DiffEntry[];
}

export interface DiffSnapshot extends Snapshot {
  mode: Exclude<DiffMode, "github">;
  root: string;
  base: string;
  head: string | null;
}

export interface GitHubSnapshot extends Snapshot {
  mode: "github";
  title: string;
  description: string | null;
  url: string;
}
