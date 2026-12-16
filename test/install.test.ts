import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("install repairs incomplete dependencies before packaging and installing", async (t) => {
  if (process.platform === "win32") {
    t.skip("The installer is a POSIX shell script.");
    return;
  }
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "sankey-install-")),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  await Promise.all([
    mkdir(bin),
    mkdir(path.join(root, "node_modules")),
    copyFile("install.sh", path.join(root, "install.sh")),
  ]);
  await Promise.all(
    Object.entries({
      npm: `#!/usr/bin/env bash
set -eu
case "$*" in
    prefix) printf '%s\\n' "\${TEST_NPM_PREFIX:-$PWD}" ;;
    'ci --include=dev')
        mkdir -p node_modules/.bin
        touch node_modules/.bin/{tsc,vsce}
        chmod +x node_modules/.bin/{tsc,vsce}
        echo "dependencies restored" ;;
    'run package -- --out '*)
        test -x node_modules/.bin/tsc
        test -x node_modules/.bin/vsce
        touch -- "$5" ;;
    *) exit 42 ;;
esac
`,
      code: `#!/usr/bin/env bash
set -eu
test "$1" = --install-extension
test -f "$2"
test "$3" = --force
printf 'installed %s\\n' "\${2##*/}"
`,
      wslpath: "#!/usr/bin/env bash\nexit 0\n",
    }).map(([name, contents]) =>
      writeFile(path.join(bin, name), contents, { mode: 0o755 }),
    ),
  );
  const install = (prefix?: string) =>
    spawnSync("bash", ["install.sh"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(
          path.delimiter,
        ),
        TEST_NPM_PREFIX: prefix,
      },
    });
  if (process.platform === "linux") {
    const windowsNpm = install("C:\\workspace");
    assert.equal(windowsNpm.status, 1);
    assert.match(windowsNpm.stderr, /Windows npm was found on PATH/);
  }
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /dependencies restored/);
  assert.match(first.stdout, /installed code-review-sankey\.vsix/);
  const second = install();
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stdout, /dependencies restored/);
  assert.match(second.stdout, /installed code-review-sankey\.vsix/);
});
