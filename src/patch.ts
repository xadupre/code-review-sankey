import type { DiffChange, DiffEntry, DiffFile } from "./types";

export const MAX_BYTES = 4 * 1024 * 1024;
export const MAX_LINES = 10_000;

export function textLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => line.replace(/\r$/, ""));
}

export function emptyFile(entry: DiffEntry): DiffFile {
  return {
    ...entry,
    oldLines: [],
    newLines: [],
    changes: [],
    binary: false,
    oldNoFinalNewline: false,
    newNoFinalNewline: false,
  };
}

export function decodeText(buffer: Buffer): string {
  if (buffer.length > MAX_BYTES)
    throw new Error("File too large to display (maximum 4 MiB).");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      buffer,
    );
  } catch {
    throw new Error("This file is not valid UTF-8 text.");
  }
}

export function checkLines(lines: string[]): void {
  if (lines.length > MAX_LINES)
    throw new Error(`File too large to display (maximum ${MAX_LINES} lines).`);
}

export function parsePatch(
  entry: DiffEntry,
  patch: string,
  excerpt = false,
): DiffFile {
  const file = emptyFile(entry);
  if (/^Binary files .* differ$/m.test(patch)) {
    file.binary = true;
    return file;
  }
  let oldRemaining = 0;
  let newRemaining = 0;
  let oldLine = 0;
  let newLine = 0;
  if (excerpt) {
    file.oldNumbers = [];
    file.newNumbers = [];
  }
  let previous = "";
  let change: DiffChange | undefined;
  const finish = () => {
    if (change) file.changes.push(change);
    change = undefined;
  };
  for (const line of patch.split("\n")) {
    if (line === "\\ No newline at end of file") {
      if (previous === "-" || previous === " ") file.oldNoFinalNewline = true;
      if (previous === "+" || previous === " ") file.newNoFinalNewline = true;
    } else if (oldRemaining || newRemaining) {
      const prefix = line[0];
      const text = line.slice(1).replace(/\r$/, "");
      if (prefix === " ") {
        finish();
        file.oldLines.push(text);
        file.newLines.push(text);
        file.oldNumbers?.push(oldLine++);
        file.newNumbers?.push(newLine++);
        oldRemaining--;
        newRemaining--;
      } else if (prefix === "-" || prefix === "+") {
        change ??= {
          oldStart: file.oldLines.length,
          oldCount: 0,
          newStart: file.newLines.length,
          newCount: 0,
        };
        if (prefix === "-") {
          file.oldLines.push(text);
          file.oldNumbers?.push(oldLine++);
          change.oldCount++;
          oldRemaining--;
        } else {
          file.newLines.push(text);
          file.newNumbers?.push(newLine++);
          change.newCount++;
          newRemaining--;
        }
      } else throw new Error("Invalid Git diff hunk.");
      if (oldRemaining < 0 || newRemaining < 0)
        throw new Error("Invalid Git diff line counts.");
      previous = prefix;
    } else if (line.startsWith("@@ ")) {
      finish();
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) throw new Error("Invalid Git diff header.");
      oldRemaining = Number(match[2] ?? 1);
      newRemaining = Number(match[4] ?? 1);
      oldLine = Number(match[1]);
      newLine = Number(match[3]);
      // Full-context patches must contain every line, including type changes.
      if (
        !excerpt &&
        ((oldRemaining && oldLine !== 1) || (newRemaining && newLine !== 1))
      )
        throw new Error("Git returned an incomplete file diff.");
    }
    checkLines(file.oldLines);
    checkLines(file.newLines);
  }
  if (oldRemaining || newRemaining)
    throw new Error("Git returned a truncated diff.");
  finish();
  if (entry.status === "T")
    file.changes = [
      {
        oldStart: 0,
        oldCount: file.oldLines.length,
        newStart: 0,
        newCount: file.newLines.length,
      },
    ];
  return file;
}
