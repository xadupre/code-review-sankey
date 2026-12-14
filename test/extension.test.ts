import { execFile } from "node:child_process";
import { rm, symlink } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { commit, createRepository, git, write } from "./helpers";

const execute = promisify(execFile);

test("the compare panel selects a PR from its own repository and opens its GitHub link", async (t) => {
  const selected = await createRepository();
  const workspace = await createRepository();
  const noRemote = await createRepository();
  t.after(() =>
    Promise.all(
      [selected, workspace, noRemote].map((directory) =>
        rm(directory, { recursive: true, force: true }),
      ),
    ),
  );
  await git(
    selected,
    "remote",
    "add",
    "origin",
    "https://github.com/owner/target.git",
  );
  await git(
    workspace,
    "remote",
    "add",
    "origin",
    "https://github.com/owner/workspace.git",
  );
  await write(selected, "sample.txt", "old\n");
  await commit(selected);
  await write(selected, "sample.txt", "new\n");
  const fixtures = path.join(process.cwd(), "test", "fixtures");
  await execute(
    process.execPath,
    [path.join(fixtures, "extension-host.mjs"), selected, workspace, noRemote],
    {
      timeout: 30_000,
      env: {
        ...process.env,
        NODE_PATH: fixtures,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        SANKEY_TEST_ALLOWLIST: path.join(selected, ".test-allowlist.json"),
      },
    },
  );
});

test("in-place edits save local files without opening an editor or overwriting newer text", async (t) => {
  const directory = await createRepository();
  t.after(() => rm(directory, { recursive: true, force: true }));
  await write(directory, "sample.txt", "\uFEFFfirst\r\nbefore\r\nlast\r\n");
  await commit(directory);
  await write(directory, "sample.txt", "\uFEFFfirst\r\nworking\r\nlast\r\n");
  if (process.platform !== "win32") {
    await write(directory, "target.txt", "untouched\n");
    await symlink("target.txt", path.join(directory, "symlink.txt"));
  }
  const fixtures = path.join(process.cwd(), "test", "fixtures");
  await execute(
    process.execPath,
    [path.join(fixtures, "extension-edit.mjs"), directory],
    {
      timeout: 30_000,
      env: {
        ...process.env,
        NODE_PATH: fixtures,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        SANKEY_TEST_ALLOWLIST: path.join(directory, ".test-allowlist.json"),
      },
    },
  );
});
