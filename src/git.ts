import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import {
  type CommentLanguage,
  commentLanguage,
  commentOnlyChange,
} from "./comments";
import {
  checkLines,
  decodeText,
  emptyFile,
  MAX_BYTES,
  parsePatch,
  textLines,
} from "./patch";
import { findSensitive } from "./sensitive";
import type { SensitivePattern } from "./sensitive-patterns";
import type { DiffEntry, DiffFile, DiffSnapshot, SensitiveLine } from "./types";

const COMMENT_MAX_BYTES = 1024 * 1024;
const COMMENT_BUDGET = 12 * 1024 * 1024;
const COMMENT_MAX_BLOCKS = 200;
const SENSITIVE_BUDGET = 16 * 1024 * 1024;

const diffOptions = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--ignore-submodules=none",
  "--submodule=short",
  "--output-indicator-old=-",
  "--output-indicator-new=+",
  "--output-indicator-context= ",
];

async function readBoundedFile(absolute: string): Promise<Buffer> {
  const handle = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    if (!(await handle.stat()).isFile())
      throw new Error("Only regular files can be displayed.");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_BYTES)
      throw new Error("File too large to display (maximum 4 MiB).");
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export async function readEditableText(
  root: string,
  name: string,
): Promise<string> {
  const absolute = path.resolve(root, name);
  const relative = path.relative(root, absolute);
  if (
    !isDiffPath(relative.split(path.sep).join("/")) ||
    (await realpath(absolute)) !== absolute ||
    !(await lstat(absolute)).isFile()
  )
    throw new Error("Only regular files in the working tree can be edited.");
  const buffer = await readBoundedFile(absolute);
  if (buffer.includes(0)) throw new Error("Binary files cannot be edited.");
  return decodeText(buffer);
}

export function directoryTitle(directory: string, maxLength = 30): string {
  const name =
    path.basename(directory.replace(/[\\/]+$/, "")) || directory || "Directory";
  const chars = [...name];
  return chars.length > maxLength
    ? `${chars.slice(0, maxLength - 1).join("")}…`
    : name;
}

export function isDiffPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    !path.posix.isAbsolute(value) &&
    !path.win32.isAbsolute(value) &&
    !value.split("/").some((part) => !part || part === "." || part === "..")
  );
}

export function parseEntries(output: string): DiffEntry[] {
  if (!output) return [];
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0)
    throw new Error("Invalid Git changed-file list.");
  const entries = new Map<string, DiffEntry>();
  for (let index = 0; index < fields.length; index += 2) {
    const status = fields[index];
    const file = fields[index + 1];
    if (
      !isDiffPath(file) ||
      (status !== "A" &&
        status !== "M" &&
        status !== "D" &&
        status !== "T" &&
        status !== "U")
    )
      throw new Error("Unsupported Git file path or status.");
    if (entries.get(file)?.status !== "U")
      entries.set(file, { path: file, status });
  }
  return [...entries.values()];
}

export class DiffRepository {
  private constructor(
    readonly root: string,
    readonly directory: string,
    readonly scope: string,
  ) {}

  /** Values the user marked as not sensitive. */
  allowed: ReadonlySet<string> = new Set();

  expressions: readonly SensitivePattern[] = [];

  static async open(directory: string): Promise<DiffRepository> {
    const resolved = await realpath(directory);
    if (!(await lstat(resolved)).isDirectory())
      throw new Error("Select a directory inside a Git working tree.");
    const probe = new DiffRepository(resolved, resolved, ".");
    const root = (await probe.git(["rev-parse", "--show-toplevel"]))
      .toString("utf8")
      .replace(/\r?\n$/, "");
    const canonicalRoot = await realpath(root);
    const scope = path
      .relative(canonicalRoot, resolved)
      .split(path.sep)
      .join("/");
    return new DiffRepository(canonicalRoot, resolved, scope || ".");
  }

  async remoteUrls(): Promise<string[]> {
    const names = (await this.git(["remote"]))
      .toString("utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    const ordered = [
      ...names.filter((name) => name === "origin"),
      ...names.filter((name) => name !== "origin"),
    ];
    return Promise.all(
      ordered.map(async (name) =>
        (await this.git(["remote", "get-url", "--", name]))
          .toString("utf8")
          .trim(),
      ),
    );
  }

  private git(
    args: string[],
    allowedCodes: number[] = [0],
    input = "",
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        [
          "--no-pager",
          "--literal-pathspecs",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "diff.suppressBlankEmpty=false",
          ...args,
        ],
        {
          cwd: this.root,
          encoding: "buffer",
          timeout: 30_000,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            GIT_OPTIONAL_LOCKS: "0",
          },
        },
        (error, stdout, stderr) => {
          if (
            error &&
            !(
              typeof error.code === "number" &&
              allowedCodes.includes(error.code)
            )
          )
            reject(
              new Error(
                `Git: ${stderr.toString("utf8").trim() || error.message}`,
                { cause: error },
              ),
            );
          else resolve(stdout);
        },
      );
      // Git may exit without reading stdin; the exit status reports failures.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  }

  private async revision(ref: string): Promise<string | null> {
    const result = (
      await this.git(
        ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
        [0, 1],
      )
    )
      .toString("utf8")
      .trim();
    return result || null;
  }

  private async assertHead(snapshot: DiffSnapshot): Promise<void> {
    if ((await this.revision("HEAD")) !== snapshot.head)
      throw new Error("HEAD changed. Refresh the diff before continuing.");
  }

  private async entries(base: string, scope: string): Promise<DiffEntry[]> {
    const [tracked, untracked, unmerged] = await Promise.all([
      this.git([...diffOptions, "--name-status", "-z", base, "--", scope]),
      this.git([
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        scope,
      ]),
      this.git(["ls-files", "--unmerged", "-z", "--", scope]),
    ]);
    const entries = parseEntries(decodeText(tracked));
    const names = decodeText(untracked).split("\0");
    if (names.pop() !== "") throw new Error("Invalid Git untracked-file list.");
    for (const name of names) {
      if (!isDiffPath(name))
        throw new Error("Unsupported untracked file path.");
      entries.push({ path: name, status: "?" });
    }
    const conflicts = decodeText(unmerged).split("\0");
    if (conflicts.pop() !== "") throw new Error("Invalid Git conflict list.");
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    for (const record of conflicts) {
      const separator = record.indexOf("\t");
      const name = record.slice(separator + 1);
      if (separator < 0 || !isDiffPath(name))
        throw new Error("Invalid Git conflict path.");
      const entry = byPath.get(name);
      if (entry) entry.status = "U";
      else {
        const conflict: DiffEntry = { path: name, status: "U" };
        entries.push(conflict);
        byPath.set(name, conflict);
      }
    }
    if (entries.length > 5_000)
      throw new Error(
        "More than 5000 changed files. Select a smaller directory.",
      );
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  async snapshot(mode: DiffSnapshot["mode"]): Promise<DiffSnapshot> {
    const head = await this.revision("HEAD");
    let base: string;
    let baseLabel: string;
    if (mode === "main") {
      const main =
        (await this.revision("refs/heads/main")) ??
        (await this.revision("refs/remotes/origin/main"));
      if (!main)
        throw new Error(
          "No main or origin/main branch found. Fetch or create main first.",
        );
      if (!head)
        throw new Error(
          "Commit the initial changes before comparing with main.",
        );
      base = (await this.git(["merge-base", main, head]))
        .toString("utf8")
        .trim();
      baseLabel = `merge-base(main, HEAD) ${base.slice(0, 8)}`;
    } else {
      base =
        head ??
        (await this.git(["hash-object", "-t", "tree", "-w", "--stdin"]))
          .toString("utf8")
          .trim();
      baseLabel = head ? `HEAD ${head.slice(0, 8)}` : "Empty tree (no commits)";
    }
    const files = await this.entries(base, this.scope);
    await Promise.all([
      this.markCommentOnly(base, files),
      this.markSensitive(base, files),
    ]);
    const snapshot: DiffSnapshot = {
      mode,
      root: this.root,
      directory: this.directory,
      head,
      base,
      baseLabel,
      files,
    };
    await this.assertHead(snapshot);
    return snapshot;
  }

  /** Flags files whose added or removed lines contain possible secrets. */
  private async markSensitive(base: string, files: DiffEntry[]): Promise<void> {
    const tracked = files.filter((entry) => entry.status !== "?");
    const scanPatch = (patch: string, entries: DiffEntry[]): void => {
      const byPath = new Map(entries.map((entry) => [entry.path, entry]));
      let oldName: string | undefined;
      let current: DiffEntry | undefined;
      for (const line of patch.split("\n")) {
        if (line.startsWith("diff --git ")) current = oldName = undefined;
        else if (!current && line.startsWith("--- "))
          oldName = patchPath(line.slice(4), "a/");
        else if (!current && line.startsWith("+++ "))
          current = byPath.get(patchPath(line.slice(4), "b/") ?? oldName ?? "");
        else if (
          current &&
          !current.sensitive &&
          (line[0] === "+" || line[0] === "-") &&
          findSensitive(line.slice(1), this.allowed, this.expressions).length
        )
          current.sensitive = true;
      }
    };
    const scan = async (entries: DiffEntry[]): Promise<void> => {
      let output: Buffer;
      try {
        output = await this.git([
          "-c",
          "core.quotePath=false",
          ...diffOptions,
          "--no-color",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          "--unified=0",
          base,
          "--",
          ...entries.map((entry) => entry.path),
        ]);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/maxBuffer length exceeded/i.test(message)) throw error;
        if (entries.length > 1) {
          const middle = Math.floor(entries.length / 2);
          await scan(entries.slice(0, middle));
          await scan(entries.slice(middle));
        }
        return;
      }
      let patch: string;
      try {
        patch = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(output);
      } catch {
        if (entries.length > 1) {
          const middle = Math.floor(entries.length / 2);
          await scan(entries.slice(0, middle));
          await scan(entries.slice(middle));
        }
        return;
      }
      scanPatch(patch, entries);
    };
    for (let index = 0; index < tracked.length; index += 32)
      await scan(tracked.slice(index, index + 32));
    let budget = SENSITIVE_BUDGET;
    for (const entry of files) {
      if (entry.status !== "?" || budget <= 0) continue;
      try {
        const absolute = path.join(this.root, entry.path);
        const info = await lstat(absolute);
        if (!info.isFile() || info.size > MAX_BYTES) continue;
        budget -= info.size;
        const buffer = await readBoundedFile(absolute);
        if (buffer.includes(0)) continue;
        if (
          textLines(decodeText(buffer)).some(
            (text) =>
              findSensitive(text, this.allowed, this.expressions).length,
          )
        )
          entry.sensitive = true;
      } catch {
        // Unreadable or non-UTF-8 files are simply not flagged.
      }
    }
  }

  private async markCommentOnly(
    base: string,
    files: DiffEntry[],
  ): Promise<void> {
    const candidates = files.filter(
      (entry) =>
        entry.status === "M" &&
        !entry.path.includes("\n") &&
        commentLanguage(entry.path),
    );
    if (!candidates.length) return;
    const specs = candidates.map((entry) => `${base}:${entry.path}`);
    const sizes = decodeText(
      await this.git(
        ["cat-file", "--batch-check=%(objecttype) %(objectsize)"],
        [0],
        `${specs.join("\n")}\n`,
      ),
    ).split("\n");
    let budget = COMMENT_BUDGET;
    const selected = candidates.filter((_, index) => {
      const [type, size] = (sizes[index] ?? "").split(" ");
      const bytes = Number(size);
      if (type !== "blob" || !(bytes <= COMMENT_MAX_BYTES) || bytes > budget)
        return false;
      budget -= bytes;
      return true;
    });
    if (!selected.length) return;
    const output = await this.git(
      ["cat-file", "--batch"],
      [0],
      `${selected.map((entry) => `${base}:${entry.path}`).join("\n")}\n`,
    );
    let offset = 0;
    for (const entry of selected) {
      const header = output.indexOf(10, offset);
      if (header < 0) return;
      const [, type, size] = output
        .subarray(offset, header)
        .toString("utf8")
        .split(" ");
      if (type !== "blob") return;
      const start = header + 1;
      offset = start + Number(size) + 1;
      const language = commentLanguage(entry.path);
      try {
        const info = await lstat(path.join(this.root, entry.path));
        if (!language || !info.isFile() || info.size > COMMENT_MAX_BYTES)
          continue;
        const before = output.subarray(start, start + Number(size));
        const after = await readBoundedFile(path.join(this.root, entry.path));
        if (before.includes(0) || after.includes(0)) continue;
        if (commentOnlyChange(decodeText(before), decodeText(after), language))
          entry.commentOnly = true;
      } catch {
        // Unreadable or non-UTF-8 files are simply not flagged.
      }
    }
  }

  async loadFile(snapshot: DiffSnapshot, name: string): Promise<DiffFile> {
    if (
      snapshot.root !== this.root ||
      snapshot.directory !== this.directory ||
      !isDiffPath(name)
    )
      throw new Error("Invalid diff file request.");
    const entry = snapshot.files.find((file) => file.path === name);
    if (!entry) throw new Error("File is not part of this diff.");
    await this.assertHead(snapshot);
    const current = (await this.entries(snapshot.base, name)).find(
      (file) => file.path === name,
    );
    if (!current || current.status !== entry.status)
      throw new Error(
        "File changed since the list was loaded. Refresh the diff.",
      );
    if (entry.status === "U")
      throw new Error(
        "Resolve this file's merge conflict before viewing its diff.",
      );
    let file: DiffFile;
    if (entry.status === "?") {
      const absolute = path.join(this.root, name);
      const info = await lstat(absolute);
      if (!info.isFile() && !info.isSymbolicLink())
        throw new Error(
          "Only regular files and symbolic links can be displayed.",
        );
      if (info.size > MAX_BYTES)
        throw new Error("File too large to display (maximum 4 MiB).");
      const buffer = info.isSymbolicLink()
        ? Buffer.from(await readlink(absolute))
        : await readBoundedFile(absolute);
      file = emptyFile(entry);
      file.binary = buffer.includes(0);
      if (!file.binary) {
        const text = decodeText(buffer);
        file.newLines = textLines(text);
        checkLines(file.newLines);
        file.newNoFinalNewline = Boolean(text && !text.endsWith("\n"));
        if (file.newLines.length)
          file.changes.push({
            oldStart: 0,
            oldCount: 0,
            newStart: 0,
            newCount: file.newLines.length,
          });
      }
    } else {
      const patch = decodeText(
        await this.git([
          ...diffOptions,
          "--no-color",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          "--unified=1000000",
          snapshot.base,
          "--",
          name,
        ]),
      );
      if (!patch) throw new Error("File no longer differs. Refresh the diff.");
      file = parsePatch(entry, patch);
      if (
        !file.binary &&
        !file.oldLines.length &&
        !file.newLines.length &&
        entry.status === "M"
      ) {
        const buffer = await this.git(["show", `${snapshot.base}:${name}`]);
        file.binary = buffer.includes(0);
        if (!file.binary) {
          const text = decodeText(buffer);
          file.oldLines = textLines(text);
          checkLines(file.oldLines);
          file.newLines = [...file.oldLines];
          file.oldNoFinalNewline = file.newNoFinalNewline = Boolean(
            text && !text.endsWith("\n"),
          );
        }
      }
    }
    markCommentBlocks(file);
    if (!file.binary) {
      file.oldSensitive = sensitiveLines(
        file.oldLines,
        this.allowed,
        this.expressions,
      );
      file.newSensitive = sensitiveLines(
        file.newLines,
        this.allowed,
        this.expressions,
      );
    }
    await this.assertHead(snapshot);
    return file;
  }
}

function sensitiveLines(
  lines: string[],
  allowed: ReadonlySet<string>,
  expressions: readonly SensitivePattern[],
): SensitiveLine[] {
  const result: SensitiveLine[] = [];
  lines.forEach((text, line) => {
    const ranges = findSensitive(text, allowed, expressions);
    if (ranges.length) result.push({ line, ranges });
  });
  return result;
}

/** Decodes a path from a `---`/`+++` patch header; undefined for /dev/null. */
export function patchPath(header: string, prefix: string): string | undefined {
  let name = header.replace(/\t$/, "");
  if (name.startsWith('"') && name.endsWith('"')) {
    const bytes: number[] = [];
    const escapes: Record<string, number> = {
      a: 7,
      b: 8,
      t: 9,
      n: 10,
      v: 11,
      f: 12,
      r: 13,
      '"': 34,
      "\\": 92,
    };
    const body = name.slice(1, -1);
    for (let i = 0; i < body.length; i++) {
      const char = body[i]!;
      if (char !== "\\") {
        bytes.push(...Buffer.from(char, "utf8"));
        continue;
      }
      const next = body[++i] ?? "";
      if (/[0-7]/.test(next)) {
        bytes.push(parseInt(body.slice(i, i + 3), 8));
        i += 2;
      } else bytes.push(escapes[next] ?? next.charCodeAt(0));
    }
    name = Buffer.from(bytes).toString("utf8");
  }
  return name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
}

/** Flags each change block whose sole application only edits comments. */
function markCommentBlocks(file: DiffFile): void {
  const language = commentLanguage(file.path);
  if (
    !language ||
    file.binary ||
    file.status !== "M" ||
    file.changes.length > COMMENT_MAX_BLOCKS
  )
    return;
  const oldText = file.oldLines.join("\n");
  if (oldText.length > COMMENT_MAX_BYTES) return;
  for (const change of file.changes) {
    if (
      file.commentOnly ||
      blockOnlyEditsComments(file, change, oldText, language)
    )
      change.commentOnly = true;
  }
}

function blockOnlyEditsComments(
  file: DiffFile,
  change: DiffFile["changes"][number],
  oldText: string,
  language: CommentLanguage,
): boolean {
  const patched = [
    ...file.oldLines.slice(0, change.oldStart),
    ...file.newLines.slice(change.newStart, change.newStart + change.newCount),
    ...file.oldLines.slice(change.oldStart + change.oldCount),
  ].join("\n");
  return commentOnlyChange(oldText, patched, language);
}
