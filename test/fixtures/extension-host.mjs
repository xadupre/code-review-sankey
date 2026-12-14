import assert from "node:assert/strict";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import vscode from "./vscode.js";
import { activate } from "../../dist/src/extension.js";

const [selectedDirectory, workspaceDirectory, noRemoteDirectory] =
  process.argv.slice(2);
const signals = [];
let suggestPullRequests = false;
let pauseDetails;
let detailsRequests = 0;

globalThis.fetch = async (input, options) => {
  const url = new URL(String(input));
  assert.equal(url.origin, "https://api.github.com");
  if (url.pathname === "/repos/owner/target/pulls") {
    if (suggestPullRequests)
      return Response.json([{ number: 9, title: "PR title" }]);
    const signal = options.signal;
    signals.push(signal);
    return new Promise((_resolve, reject) => {
      if (signal.aborted) reject(new Error("Request cancelled"));
      else
        signal.addEventListener(
          "abort",
          () => reject(new Error("Request cancelled")),
          { once: true },
        );
    });
  }
  if (url.pathname === "/repos/owner/target/pulls/9") {
    detailsRequests++;
    await pauseDetails;
    return Response.json({ title: "PR title", body: "Full\nPR description" });
  }
  if (url.pathname === "/repos/owner/target/pulls/9/files")
    return Response.json([
      {
        filename: "sample.txt",
        status: "modified",
        changes: 1,
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
    ]);
  if (url.pathname === "/repos/owner/target/pulls/9/comments")
    return Response.json([]);
  throw new Error(`Unexpected request: ${url}`);
};

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error("Timed out waiting for the extension host.");
}

async function run() {
  const folder = {
    uri: vscode.Uri.file(workspaceDirectory),
    name: "workspace",
  };
  vscode.workspace.workspaceFolders = [folder];
  vscode.workspace.getWorkspaceFolder = () => folder;
  vscode.window.activeTextEditor = {
    document: {
      uri: vscode.Uri.file(path.join(workspaceDirectory, "file.txt")),
    },
  };
  activate({
    extensionUri: vscode.Uri.file(process.cwd()),
    subscriptions: [],
  });
  const open = vscode.state.commands.get("codeReviewSankey.open");
  assert.equal(typeof open, "function");
  await open(vscode.Uri.file(selectedDirectory));
  assert.deepEqual(vscode.state.errors, []);
  const panel = vscode.state.panels[0];
  assert.match(panel.webview.html, /Choose a GitHub pull request/);

  const choose = panel.send({ type: "choosePullRequest", requestId: 1 });
  await waitFor(() => vscode.state.pickers[0]?.visible && signals.length === 1);
  const picker = vscode.state.pickers[0];
  assert.equal(picker.title, "Open GitHub Pull Request — owner/target");
  picker.setValue("9");
  assert.equal(picker.activeItems[0].label, "Open owner/target#9");
  picker.accept();
  await choose;
  assert.equal(signals[0].aborted, true);
  assert.equal(picker.disposed, true);
  assert.deepEqual(panel.webview.messages.at(-1), {
    type: "pullRequest",
    requestId: 1,
    pr: "owner/target#9",
  });

  suggestPullRequests = true;
  const chooseSuggestion = panel.send({
    type: "choosePullRequest",
    requestId: 2,
  });
  await waitFor(() => vscode.state.pickers[1]?.items.length === 1);
  const suggestedPicker = vscode.state.pickers[1];
  assert.equal(suggestedPicker.items[0].description, "PR title");
  suggestedPicker.selectedItems = [suggestedPicker.items[0]];
  suggestedPicker.accept();
  await chooseSuggestion;
  assert.equal(panel.webview.messages.at(-1).pr, "owner/target#9");
  suggestPullRequests = false;

  await panel.send({ type: "list", requestId: 3, mode: "github" });
  const snapshot = panel.webview.messages.at(-1).snapshot;
  assert.equal(snapshot.directory, "owner/target#9");
  assert.equal(snapshot.title, "PR title");
  assert.equal(snapshot.description, "Full\nPR description");
  assert.equal(snapshot.url, "https://github.com/owner/target/pull/9");
  assert.equal(panel.title, "owner/target#9");
  await panel.send({ type: "file", requestId: 4, path: "sample.txt" });
  assert.deepEqual(panel.webview.messages.at(-1).file.newLines, ["new"]);
  await panel.send({
    type: "saveFile",
    requestId: 41,
    fileRequestId: 4,
    text: "not local",
  });
  assert.match(
    panel.webview.messages.at(-1).error,
    /no longer has an editable file/,
  );

  await panel.send({
    type: "openPullRequest",
    requestId: 5,
    url: "https://github.com.evil.example/owner/target/pull/9",
  });
  assert.match(panel.webview.messages.at(-1).error, /pull request changed/i);
  assert.deepEqual(vscode.state.opened, []);
  await panel.send({
    type: "openPullRequest",
    requestId: 6,
    url: snapshot.url,
  });
  assert.deepEqual(vscode.state.opened, [snapshot.url]);

  let releaseDetails;
  pauseDetails = new Promise((resolve) => {
    releaseDetails = resolve;
  });
  const refresh = panel.send({ type: "list", requestId: 7, mode: "github" });
  await waitFor(() => detailsRequests === 2);
  await panel.send({
    type: "openPullRequest",
    requestId: 8,
    url: snapshot.url,
  });
  assert.deepEqual(vscode.state.opened, [snapshot.url, snapshot.url]);
  releaseDetails();
  pauseDetails = undefined;
  await refresh;

  const cancel = panel.send({ type: "choosePullRequest", requestId: 9 });
  await waitFor(() => vscode.state.pickers[2]?.visible && signals.length === 2);
  vscode.state.pickers[2].hide();
  await cancel;
  assert.equal(signals[1].aborted, true);
  assert.equal(panel.webview.messages.at(-1).pr, null);
  await panel.send({ type: "list", requestId: 10, mode: "github" });
  assert.equal(
    panel.webview.messages.at(-1).snapshot.directory,
    "owner/target#9",
  );

  const switchWhileChoosing = panel.send({
    type: "choosePullRequest",
    requestId: 11,
  });
  await waitFor(() => vscode.state.pickers[3]?.visible && signals.length === 3);
  await panel.send({ type: "list", requestId: 12, mode: "local" });
  await switchWhileChoosing;
  assert.equal(signals[2].aborted, true);
  assert.equal(vscode.state.pickers[3].visible, false);
  assert.equal(panel.webview.messages.at(-1).snapshot.mode, "local");
  assert.ok(
    !panel.webview.messages.some((message) => message.requestId === 11),
  );
  assert.match(panel.title, /^Diff:/);

  const disposeWhileChoosing = panel.send({
    type: "choosePullRequest",
    requestId: 13,
  });
  await waitFor(() => vscode.state.pickers[4]?.visible && signals.length === 4);
  panel.dispose();
  await disposeWhileChoosing;
  assert.equal(signals[3].aborted, true);
  assert.ok(
    !panel.webview.messages.some((message) => message.requestId === 13),
  );

  await open(vscode.Uri.file(noRemoteDirectory));
  const noRemote = vscode.state.panels[1];
  await noRemote.send({ type: "choosePullRequest", requestId: 14 });
  assert.match(noRemote.webview.messages.at(-1).error, /no github.com remote/i);
  assert.equal(vscode.state.pickers.length, 5);
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
