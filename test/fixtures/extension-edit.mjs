import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import vscode from "./vscode.js";
import { activate } from "../../dist/src/extension.js";
import { MAX_LINES } from "../../dist/src/patch.js";

const directory = await realpath(process.argv[2]);
const uri = vscode.Uri.file(path.join(directory, "sample.txt"));
activate({ extensionUri: vscode.Uri.file(process.cwd()), subscriptions: [] });
await vscode.state.commands.get("codeReviewSankey.open")(
  vscode.Uri.file(directory),
);
const [panel] = vscode.state.panels;
let requestId = 0;
const last = () => panel.webview.messages.at(-1);
async function load(filePath) {
  await panel.send({ type: "list", requestId: ++requestId, mode: "local" });
  await panel.send({ type: "file", requestId: ++requestId, path: filePath });
  assert.equal(last().file.path, filePath);
  return requestId;
}
async function save(fileRequestId, text) {
  await panel.send({
    type: "saveFile",
    requestId: ++requestId,
    fileRequestId,
    text,
  });
  return last();
}

let fileRequest = await load("sample.txt");
assert.deepEqual(last().file.newLines, ["\uFEFFfirst", "working", "last"]);
await vscode.state.commands.get("codeReviewSankey.editInPlace")({
  filePath: "sample.txt",
  fileLine: 2,
});
assert.deepEqual(last(), { type: "editLine", path: "sample.txt", line: 2 });

const replacement = "first\nreplacement\ninserted\nlast\n";
const external = "\uFEFFfirst\r\nexternal change\r\nlast\r\n";
await writeFile(uri.fsPath, external);
assert.match((await save(fileRequest, replacement)).error, /changed on disk/);
assert.equal(await readFile(uri.fsPath, "utf8"), external);

fileRequest = await load("sample.txt");
const dirty = await vscode.workspace.openTextDocument(uri);
dirty.isDirty = true;
dirty.text = "unsaved";
assert.match((await save(fileRequest, replacement)).error, /save or discard/i);
assert.equal(await readFile(uri.fsPath, "utf8"), external);
assert.equal(dirty.text, "unsaved");
vscode.state.documents.delete(uri.fsPath);

const atLimit = `first\n${"replacement\n".repeat(MAX_LINES - 2)}last\n`;
const tooMany = await save(fileRequest, `${atLimit}\n`);
assert.equal(tooMany.type, "error", "Saving more than MAX_LINES must fail");
assert.match(tooMany.error, new RegExp(`maximum ${MAX_LINES} lines`));
assert.equal(await readFile(uri.fsPath, "utf8"), external);

assert.equal((await save(fileRequest, atLimit)).type, "fileSaved");
assert.equal(
  await readFile(uri.fsPath, "utf8"),
  `\uFEFF${atLimit.replaceAll("\n", "\r\n")}`,
);
assert.deepEqual(vscode.state.editors, []);
assert.match((await save(fileRequest, "stale")).error, /no longer/);
await load("sample.txt");
assert.equal(last().file.newLines.length, MAX_LINES);

const lineContext = { filePath: "sample.txt", fileLine: 3 };
await panel.send({
  type: "open",
  requestId: ++requestId,
  path: "sample.txt",
  line: 3,
});
await vscode.state.commands.get("codeReviewSankey.openFileInNewTab")(
  lineContext,
);
const [preview, beside] = vscode.state.editors;
for (const editor of [preview, beside]) {
  assert.equal(editor.uri.fsPath, uri.fsPath);
  assert.deepEqual(editor.options.selection.start, { line: 2, character: 0 });
}

if (process.platform !== "win32") {
  fileRequest = await load("symlink.txt");
  assert.match(
    (await save(fileRequest, "don't follow this")).error,
    /regular files/,
  );
  assert.equal(
    await readFile(path.join(directory, "target.txt"), "utf8"),
    "untouched\n",
  );
}
