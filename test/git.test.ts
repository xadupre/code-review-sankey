import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  DiffRepository,
  directoryTitle,
  isDiffPath,
  parseEntries,
} from "../src/git";
import { parsePatch } from "../src/patch";
import { compileSearchExpressions } from "../src/search-expressions";
import { commit, createRepository, git, write } from "./helpers";

async function fixture(t: TestContext): Promise<string> {
  const directory = await createRepository();
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("directory title shows the folder name, truncated when too long", () => {
  assert.equal(directoryTitle(path.join("home", "user", "project")), "project");
  assert.equal(
    directoryTitle(`${path.join("home", "project")}${path.sep}`),
    "project",
  );
  assert.equal(directoryTitle("a-very-long-directory-name", 10), "a-very-lo…");
  assert.equal(directoryTitle("exactly-10", 10), "exactly-10");
  assert.equal(directoryTitle(path.sep), path.sep);
});

test("local diff combines staged, unstaged and untracked changes, excluding ignored files", async (t) => {
  const directory = await fixture(t);
  await write(directory, "src/code.ts", "first\nold\nlast\n");
  await write(directory, ".gitignore", "*.ignored\n");
  await commit(directory);
  await write(directory, "src/code.ts", "first\nstaged\nlast\n");
  await git(directory, "add", ".");
  await write(directory, "src/code.ts", "first\nworking\nextra\nlast\n");
  await write(directory, "new.txt", "hello");
  await write(directory, "empty.txt", "");
  await write(directory, "skip.ignored", "ignored");
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("local");
  assert.deepEqual(snapshot.files, [
    { path: "empty.txt", status: "?" },
    { path: "new.txt", status: "?" },
    { path: "src/code.ts", status: "M" },
  ]);
  const file = await repository.loadFile(snapshot, "src/code.ts");
  assert.deepEqual(file.oldLines, ["first", "old", "last"]);
  assert.deepEqual(file.newLines, ["first", "working", "extra", "last"]);
  assert.deepEqual(file.changes, [
    { oldStart: 1, oldCount: 1, newStart: 1, newCount: 2 },
  ]);
  const added = await repository.loadFile(snapshot, "new.txt");
  assert.deepEqual(added.oldLines, []);
  assert.deepEqual(added.newLines, ["hello"]);
  assert.equal(added.newNoFinalNewline, true);
  assert.deepEqual(
    (await repository.loadFile(snapshot, "empty.txt")).changes,
    [],
  );
});

test("main comparison uses the common ancestor and includes branch commits and local edits", async (t) => {
  const directory = await fixture(t);
  await write(directory, "base.txt", "base\n");
  await commit(directory);
  const ancestor = await git(directory, "rev-parse", "HEAD");
  await git(directory, "switch", "-c", "feature");
  await write(directory, "feature.txt", "feature\n");
  await commit(directory);
  await git(directory, "switch", "main");
  await write(directory, "main-only.txt", "unrelated main change\n");
  await commit(directory);
  await git(directory, "switch", "feature");
  await write(directory, "base.txt", "local\n");
  await write(directory, "untracked.txt", "new\n");
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("main");
  assert.equal(snapshot.base, ancestor);
  assert.deepEqual(
    snapshot.files.map((file) => file.path),
    ["base.txt", "feature.txt", "untracked.txt"],
  );
  assert.deepEqual(
    (await repository.loadFile(snapshot, "feature.txt")).newLines,
    ["feature"],
  );
  const local = await repository.snapshot("local");
  assert.deepEqual(
    local.files.map((file) => file.path),
    ["base.txt", "untracked.txt"],
  );
  await git(directory, "update-ref", "refs/remotes/origin/main", ancestor);
  await git(directory, "branch", "-D", "main");
  assert.equal((await repository.snapshot("main")).base, ancestor);
});

test("directory scope and literal Git pathspecs preserve unusual filenames", async (t) => {
  const directory = await fixture(t);
  await write(directory, "nested/[a].txt", "before\n");
  await write(directory, "nested/a.txt", "unchanged\n");
  await write(directory, "outside.txt", "before\n");
  await commit(directory);
  await write(directory, "nested/[a].txt", "after\n");
  const unusualPath =
    process.platform === "win32"
      ? "nested/!special & file.txt"
      : "nested/:(glob)*\nfile.txt";
  await write(directory, unusualPath, "<script>unsafe()</script>\n");
  await write(directory, "outside.txt", "after\n");
  const repository = await DiffRepository.open(path.join(directory, "nested"));
  const snapshot = await repository.snapshot("local");
  assert.equal(snapshot.files.length, 2);
  assert.deepEqual(
    (await repository.loadFile(snapshot, "nested/[a].txt")).newLines,
    ["after"],
  );
  const unusual = await repository.loadFile(snapshot, unusualPath);
  assert.deepEqual(unusual.newLines, ["<script>unsafe()</script>"]);
  await assert.rejects(
    repository.loadFile(snapshot, "outside.txt"),
    /not part/,
  );
  await assert.rejects(
    repository.loadFile(snapshot, "../outside.txt"),
    /Invalid/,
  );
});

test("initial repositories support indexed and untracked files without creating a commit", async (t) => {
  const directory = await fixture(t);
  await write(directory, "staged.txt", "staged\n");
  await git(directory, "add", ".");
  await write(directory, "new.txt", "new\n");
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("local");
  assert.equal(snapshot.head, null);
  assert.deepEqual(snapshot.files, [
    { path: "new.txt", status: "?" },
    { path: "staged.txt", status: "A" },
  ]);
  assert.deepEqual(
    (await repository.loadFile(snapshot, "staged.txt")).newLines,
    ["staged"],
  );
  await assert.rejects(git(directory, "rev-parse", "--verify", "HEAD"));
  await assert.rejects(repository.snapshot("main"), /No main/);
});

test("deletions, renames, CRLF and missing final newlines retain correct line ranges", async (t) => {
  const directory = await fixture(t);
  await write(directory, "deleted.txt", "gone\n");
  await write(directory, "rename.txt", "rename\n");
  await write(directory, "crlf.txt", "before\r\nlast");
  await commit(directory);
  await git(directory, "rm", "deleted.txt");
  await git(directory, "mv", "rename.txt", "renamed.txt");
  await write(directory, "crlf.txt", "after\r\nlast\r\n");
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("local");
  assert.deepEqual(snapshot.files, [
    { path: "crlf.txt", status: "M" },
    { path: "deleted.txt", status: "D" },
    { path: "rename.txt", status: "D" },
    { path: "renamed.txt", status: "A" },
  ]);
  const removed = await repository.loadFile(snapshot, "deleted.txt");
  assert.deepEqual(removed.oldLines, ["gone"]);
  assert.deepEqual(removed.newLines, []);
  const crlf = await repository.loadFile(snapshot, "crlf.txt");
  assert.deepEqual(crlf.oldLines, ["before", "last"]);
  assert.deepEqual(crlf.newLines, ["after", "last"]);
  assert.equal(crlf.oldNoFinalNewline, true);
  assert.equal(crlf.newNoFinalNewline, false);
  assert.deepEqual(
    (await repository.loadFile(snapshot, "renamed.txt")).newLines,
    ["rename"],
  );
});

test("binary files are reported without rendering bytes; invalid UTF-8 is explicit", async (t) => {
  const directory = await fixture(t);
  await write(directory, "binary", Buffer.from([0, 1, 2]));
  await commit(directory);
  await write(directory, "binary", Buffer.from([0, 3, 4]));
  await write(directory, "new-binary", Buffer.from([0, 5]));
  await write(directory, "invalid.txt", Buffer.from([0xff, 0xfe, 0x41]));
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("local");
  assert.equal((await repository.loadFile(snapshot, "binary")).binary, true);
  assert.equal(
    (await repository.loadFile(snapshot, "new-binary")).binary,
    true,
  );
  await assert.rejects(repository.loadFile(snapshot, "invalid.txt"), /UTF-8/);
});

test(
  "metadata-only and symbolic-link type changes remain readable",
  { skip: process.platform === "win32" },
  async (t) => {
    const directory = await fixture(t);
    await git(directory, "config", "core.filemode", "true");
    await write(directory, "mode.txt", "same\n");
    await write(directory, "type.txt", "regular\n");
    await commit(directory);
    await chmod(path.join(directory, "mode.txt"), 0o755);
    await rm(path.join(directory, "type.txt"));
    await symlink("mode.txt", path.join(directory, "type.txt"));
    await symlink("/nonexistent/outside", path.join(directory, "new-link"));
    const repository = await DiffRepository.open(directory);
    const snapshot = await repository.snapshot("local");
    const mode = await repository.loadFile(snapshot, "mode.txt");
    assert.deepEqual(mode.oldLines, ["same"]);
    assert.deepEqual(mode.newLines, ["same"]);
    assert.deepEqual(mode.changes, []);
    const type = await repository.loadFile(snapshot, "type.txt");
    assert.equal(type.status, "T");
    assert.deepEqual(type.oldLines, ["regular"]);
    assert.deepEqual(type.newLines, ["mode.txt"]);
    assert.deepEqual(
      (await repository.loadFile(snapshot, "new-link")).newLines,
      ["/nonexistent/outside"],
    );
  },
);

test("HEAD changes, restored files, missing branches and display limits give actionable errors", async (t) => {
  const directory = await fixture(t);
  await write(directory, "file.txt", "before\n");
  await commit(directory);
  await git(directory, "branch", "-m", "feature");
  await write(directory, "file.txt", "after\n");
  const repository = await DiffRepository.open(directory);
  await assert.rejects(repository.snapshot("main"), /No main/);
  const snapshot = await repository.snapshot("local");
  await write(directory, "file.txt", "before\n");
  await assert.rejects(repository.loadFile(snapshot, "file.txt"), /Refresh/);
  await write(directory, "file.txt", "new commit\n");
  await commit(directory);
  await assert.rejects(
    repository.loadFile(snapshot, "file.txt"),
    /HEAD changed/,
  );
  await write(directory, "large.txt", "x\n".repeat(10_001));
  await write(directory, "bytes.txt", "x".repeat(4 * 1024 * 1024 + 1));
  const large = await repository.snapshot("local");
  await assert.rejects(repository.loadFile(large, "large.txt"), /10000 lines/);
  await assert.rejects(repository.loadFile(large, "bytes.txt"), /4 MiB/);
});

test("unresolved conflicts are listed once and cannot be mistaken for normal modifications", async (t) => {
  const directory = await fixture(t);
  await write(directory, "conflict.txt", "base\n");
  await commit(directory);
  await git(directory, "switch", "-c", "other");
  await write(directory, "conflict.txt", "other\n");
  await commit(directory);
  await git(directory, "switch", "main");
  await write(directory, "conflict.txt", "main\n");
  await commit(directory);
  await assert.rejects(git(directory, "merge", "other"));
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("local");
  assert.deepEqual(snapshot.files, [{ path: "conflict.txt", status: "U" }]);
  await assert.rejects(
    repository.loadFile(snapshot, "conflict.txt"),
    /merge conflict/,
  );
});

test("custom Git diff output settings cannot corrupt displayed text", async (t) => {
  const directory = await fixture(t);
  await write(directory, "code.txt", "first\n\nbefore\nlast\n");
  await commit(directory);
  await git(directory, "config", "diff.suppressBlankEmpty", "true");
  await git(directory, "config", "diff.outputIndicatorOld", "<");
  await git(directory, "config", "diff.outputIndicatorNew", ">");
  await git(directory, "config", "diff.outputIndicatorContext", ".");
  await git(directory, "config", "diff.noprefix", "true");
  await write(directory, "code.txt", "first\n\nafter\nlast\n");
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("local");
  const file = await repository.loadFile(snapshot, "code.txt");
  assert.deepEqual(file.oldLines, ["first", "", "before", "last"]);
  assert.deepEqual(file.newLines, ["first", "", "after", "last"]);
});

test("dirty submodules display Git pointer changes even when log output is configured", async (t) => {
  const source = await fixture(t);
  await write(source, "file.txt", "before\n");
  await commit(source);
  const directory = await fixture(t);
  await git(
    directory,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    source,
    "module",
  );
  await commit(directory);
  await git(directory, "config", "diff.submodule", "log");
  await write(directory, "module/file.txt", "dirty\n");
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("local");
  assert.deepEqual(snapshot.files, [{ path: "module", status: "M" }]);
  const file = await repository.loadFile(snapshot, "module");
  assert.match(file.oldLines[0]!, /^Subproject commit [a-f0-9]+$/);
  assert.match(file.newLines[0]!, /^Subproject commit [a-f0-9]+-dirty$/);
});

test("non-repositories and malformed diff data are rejected", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "diff-viewer-nonrepo-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(DiffRepository.open(directory), /Git:/);
  assert.equal(isDiffPath("src/file.ts"), true);
  for (const name of [
    "",
    "../file",
    "/etc/passwd",
    "C:\\file",
    "a/../b",
    "a\0b",
  ])
    assert.equal(isDiffPath(name), false);
  assert.throws(() => parseEntries("M\0file"), /Invalid/);
  assert.throws(() => parseEntries("R100\0old\0new\0"), /Invalid/);
  assert.throws(
    () => parsePatch({ path: "file", status: "M" }, "@@ -1 +1 @@\n-old\n"),
    /hunk|truncated/,
  );
  assert.throws(
    () =>
      parsePatch({ path: "file", status: "M" }, "@@ -10 +10 @@\n-old\n+new\n"),
    /incomplete/,
  );
});

test("snapshot flags modified files whose changes are only comments", async (t) => {
  const directory = await fixture(t);
  await write(directory, "a.py", "x = 1  # old\n");
  await write(directory, "b.py", "x = 1\n");
  await write(directory, "c.txt", "# old\n");
  await write(directory, "d.sh", "echo hi\n");
  await commit(directory);
  await write(directory, "a.py", 'x = 1  # new\n"""Docstring."""\n');
  await write(directory, "b.py", "x = 2\n");
  await write(directory, "c.txt", "# new\n");
  if (process.platform !== "win32")
    await symlink("a.py", path.join(directory, "e.sh"));
  await write(directory, "d.sh", "echo hi # note\n");
  const snapshot = await (
    await DiffRepository.open(directory)
  ).snapshot("local");
  assert.deepEqual(snapshot.files, [
    { path: "a.py", status: "M", commentOnly: true },
    { path: "b.py", status: "M" },
    { path: "c.txt", status: "M" },
    { path: "d.sh", status: "M", commentOnly: true },
    ...(process.platform === "win32" ? [] : [{ path: "e.sh", status: "?" }]),
  ]);
});

test("change blocks that only edit comments are flagged individually", async (t) => {
  const directory = await fixture(t);
  const filler = Array.from(
    { length: 20 },
    (_, index) => `y${index} = ${index}`,
  );
  await write(
    directory,
    "mixed.py",
    ["x = 1  # old", ...filler, "z = 2", ...filler, "s = '# kept'"].join("\n"),
  );
  await commit(directory);
  await write(
    directory,
    "mixed.py",
    ["x = 1  # new", ...filler, "z = 3", ...filler, "s = '# edited'"].join(
      "\n",
    ),
  );
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("local");
  const file = await repository.loadFile(snapshot, "mixed.py");
  assert.equal(file.commentOnly, undefined);
  assert.deepEqual(
    file.changes.map((change) => Boolean(change.commentOnly)),
    [true, false, false],
  );
});

test("files are flagged when changed lines contain possible secrets", async (t) => {
  const directory = await fixture(t);
  await write(directory, "old.txt", "host 10.0.0.1\nvalue = 1\n");
  await write(directory, "removed.txt", "password = 'hunter22'\n");
  await commit(directory);
  await write(directory, "old.txt", "host 10.0.0.1\nvalue = 2\n");
  await git(directory, "rm", "-q", "removed.txt");
  const credentialPath =
    process.platform === "win32" ? "caf\u00e9 [x].env" : 'caf\u00e9 "x".env';
  await write(directory, credentialPath, "TOKEN=abcdef123456\n");
  await write(
    directory,
    "new.txt",
    "id 123e4567-e89b-12d3-a456-426614174000\n",
  );
  const repository = await DiffRepository.open(directory);
  const snapshot = await repository.snapshot("local");
  assert.deepEqual(
    snapshot.files
      .filter((entry) => entry.sensitive)
      .map((entry) => entry.path),
    [credentialPath, "new.txt", "removed.txt"],
  );
  const file = await repository.loadFile(snapshot, "old.txt");
  assert.deepEqual(file.newSensitive, [
    {
      line: 0,
      ranges: [
        {
          start: 5,
          end: 13,
          kind: "IP address",
          note: "private network address",
        },
      ],
    },
  ]);
  repository.allowed = new Set(["10.0.0.1", "abcdef123456"]);
  const allowed = await repository.snapshot("local");
  assert.deepEqual(
    allowed.files.filter((entry) => entry.sensitive).map((entry) => entry.path),
    ["new.txt", "removed.txt"],
  );
  assert.deepEqual(
    (await repository.loadFile(allowed, "old.txt")).newSensitive,
    [],
  );
});

test("large combined tracked diffs still scan each file for possible secrets", async (t) => {
  const directory = await fixture(t);
  const oldLines = Array.from(
    { length: 100 },
    (_, index) => `old${index} ${"a".repeat(9000)}`,
  );
  const newLines = Array.from(
    { length: 100 },
    (_, index) => `new${index} ${"b".repeat(9000)}`,
  );
  for (const name of ["one.txt", "two.txt", "three.txt"])
    await write(directory, name, `${oldLines.join("\n")}\n`);
  await commit(directory);
  await write(
    directory,
    "two.txt",
    `password = "hunter22"\n${newLines.slice(1).join("\n")}\n`,
  );
  await write(directory, "one.txt", `${newLines.join("\n")}\n`);
  await write(directory, "three.txt", `${newLines.join("\n")}\n`);

  const snapshot = await (
    await DiffRepository.open(directory)
  ).snapshot("local");
  assert.deepEqual(
    snapshot.files
      .filter((entry) => entry.sensitive)
      .map((entry) => entry.path),
    ["two.txt"],
  );
});

test("custom expressions flag changed lines and highlight both versions and untracked files", async (t) => {
  const directory = await fixture(t);
  await write(directory, "context.txt", "company.name\nold\n");
  await write(directory, "changed.txt", "TASK-12\n");
  await write(directory, "removed.txt", "company.name\n");
  await commit(directory);
  await write(directory, "context.txt", "company.name\nnew\n");
  await write(directory, "changed.txt", "TASK-34\n");
  await git(directory, "rm", "-q", "removed.txt");
  await write(directory, "untracked.txt", "company.name TASK-56\n");
  const repository = await DiffRepository.open(directory);
  repository.expressions = compileSearchExpressions([
    { expression: "company.name", regex: false },
    { expression: "TASK-\\d+", regex: true },
  ]);
  const snapshot = await repository.snapshot("local");
  assert.deepEqual(
    snapshot.files
      .filter((entry) => entry.sensitive)
      .map((entry) => entry.path),
    ["changed.txt", "removed.txt", "untracked.txt"],
  );
  const file = await repository.loadFile(snapshot, "changed.txt");
  assert.equal(
    file.oldSensitive?.[0]?.ranges[0]?.kind,
    "Search regex: TASK-\\d+",
  );
  assert.equal(file.newSensitive?.[0]?.ranges[0]?.end, 7);
  const context = await repository.loadFile(snapshot, "context.txt");
  assert.deepEqual(context.oldSensitive, context.newSensitive);
  assert.equal(context.newSensitive?.length, 1);
  const untracked = await repository.loadFile(snapshot, "untracked.txt");
  assert.equal(untracked.newSensitive?.[0]?.ranges.length, 2);
  repository.expressions = [];
  const cleared = await repository.snapshot("local");
  assert.ok(cleared.files.every((entry) => !entry.sensitive));
  assert.deepEqual(
    (await repository.loadFile(cleared, "changed.txt")).newSensitive,
    [],
  );
});
