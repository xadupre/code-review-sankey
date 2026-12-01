import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export async function git(
  directory: string,
  ...args: string[]
): Promise<string> {
  const { stdout } = await execute("git", args, {
    cwd: directory,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      // Git for Windows maps "/dev/null" to NUL but rejects os.devNull.
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  return stdout.trim();
}

export async function createRepository(): Promise<string> {
  const directory = await mkdtemp(
    path.join(tmpdir(), "code-review-sankey-test-"),
  );
  await git(directory, "init", "--initial-branch=main");
  await git(directory, "config", "user.name", "Diff Test");
  await git(directory, "config", "user.email", "test@example.invalid");
  await git(directory, "config", "commit.gpgsign", "false");
  await git(directory, "config", "core.autocrlf", "false");
  return directory;
}

export async function write(
  directory: string,
  name: string,
  contents: string | Buffer,
): Promise<void> {
  const target = path.join(directory, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
}

export async function commit(
  directory: string,
  message = "Fixture",
): Promise<void> {
  await git(directory, "add", "--all");
  await git(directory, "commit", "--allow-empty", "-m", message);
}
