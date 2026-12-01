import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("start script validates the directory and launches the desktop CLI", async (t) => {
  if (process.platform === "win32") {
    t.skip("The launcher is a POSIX shell script.");
    return;
  }
  const root = await realpath(process.cwd());
  const script = path.join(root, "start.sh");
  const temporary = await realpath(
    await mkdtemp(path.join(tmpdir(), "sankey-start-")),
  );
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const workspace = path.join(temporary, "workspace with spaces");
  const remote = path.join(temporary, "remote-cli");
  const desktop = path.join(temporary, "desktop");
  await Promise.all([workspace, remote, desktop].map((dir) => mkdir(dir)));
  const desktopCode = path.join(desktop, "code");
  await writeFile(
    desktopCode,
    '#!/usr/bin/env bash\nprintf "hook=%s\\n" "${VSCODE_IPC_HOOK_CLI-unset}"\nprintf "%s\\n" "$@"\n',
  );
  await chmod(desktopCode, 0o755);
  const remoteCode = path.join(remote, "code");
  await writeFile(remoteCode, "#!/usr/bin/env bash\nexit 42\n");
  await chmod(remoteCode, 0o755);
  const env = {
    ...process.env,
    PATH: [remote, desktop, process.env.PATH].join(path.delimiter),
    VSCODE_IPC_HOOK_CLI: "should-be-unset",
  };
  const output = execFileSync(script, [workspace], {
    cwd: temporary,
    encoding: "utf8",
    env,
  });
  assert.deepEqual(output.trim().split("\n"), [
    "hook=unset",
    "--new-window",
    "--disable-extensions",
    `--extensionDevelopmentPath=${root}`,
    workspace,
  ]);
  const defaultOutput = execFileSync(script, [], {
    cwd: temporary,
    encoding: "utf8",
    env,
  });
  assert.equal(defaultOutput.trim().split("\n").at(-1), path.dirname(root));
  const remoteOnly = spawnSync(script, [workspace], {
    encoding: "utf8",
    env: { ...env, PATH: [remote, "/usr/bin", "/bin"].join(path.delimiter) },
  });
  assert.equal(remoteOnly.status, 1);
  assert.match(remoteOnly.stderr, /remote VS Code CLI cannot launch/);
  const invalid = spawnSync(script, [path.join(temporary, "missing")], {
    encoding: "utf8",
    env,
  });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /Directory not found/);
  const extra = spawnSync(script, [workspace, workspace], {
    encoding: "utf8",
    env,
  });
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /Usage:/);
});
