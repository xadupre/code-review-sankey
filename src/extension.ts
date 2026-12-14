import * as vscode from "vscode";
import { addToAllowlist, allowlistPath, loadAllowlist } from "./allowlist";
import {
  githubRepository,
  GitHubRequestError,
  listOpenPullRequests,
  loadPullRequest,
  parsePullRequestInput,
  parsePullRequestUrl,
  type PullRequest,
} from "./github";
import { DiffRepository, directoryTitle, readEditableText } from "./git";
import { checkLines, MAX_BYTES, textLines } from "./patch";
import { renderHtml } from "./render";
import {
  compileSearchExpressions,
  type SearchExpression,
} from "./search-expressions";
import type { DiffFile, DiffMode, DiffSnapshot, GitHubSnapshot } from "./types";

/** Open panels, each with a function opening one of its files in an editor. */
const panels = new Map<
  vscode.WebviewPanel,
  (path: string, preview: boolean, line?: number) => Promise<void>
>();

function isLine(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function configuredAllowlist(): string {
  return allowlistPath(
    vscode.workspace
      .getConfiguration("codeReviewSankey")
      .get<string>("allowlistPath", ""),
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function configuredExpressions(resource: vscode.Uri) {
  return compileSearchExpressions(
    vscode.workspace
      .getConfiguration("codeReviewSankey", resource)
      .get<unknown>("searchExpressions", []),
  );
}

async function editExpressions(resource: vscode.Uri): Promise<void> {
  const config = vscode.workspace.getConfiguration(
    "codeReviewSankey",
    resource,
  );
  const expressions = config.get<SearchExpression[]>("searchExpressions", []);
  compileSearchExpressions(expressions);
  const items: (vscode.QuickPickItem & {
    action: "text" | "regex" | "remove";
    index?: number;
  })[] = [
    { label: "Add exact text...", action: "text" },
    { label: "Add regular expression...", action: "regex" },
    ...expressions.map((entry, index) => ({
      label: `Remove: ${entry.expression}`,
      description: entry.regex ? "Regular expression" : "Exact text",
      action: "remove" as const,
      index,
    })),
  ];
  const selected = await vscode.window.showQuickPick(items, {
    placeHolder: "Search expressions highlighted like secrets (case-sensitive)",
  });
  if (!selected) return;
  let updated: SearchExpression[];
  if (selected.action === "remove") {
    updated = expressions.filter((_, index) => index !== selected.index);
  } else {
    const regex = selected.action === "regex";
    const expression = await vscode.window.showInputBox({
      title: regex ? "Add regular expression" : "Add exact text",
      prompt: regex
        ? "JavaScript regex without / delimiters; searches each line separately."
        : "Case-sensitive text to highlight in the diff.",
      ignoreFocusOut: true,
      validateInput: (expression) => {
        try {
          compileSearchExpressions([{ expression, regex }]);
          return undefined;
        } catch (error) {
          return errorMessage(error);
        }
      },
    });
    if (expression === undefined) return;
    updated = [...expressions, { expression, regex }];
  }
  compileSearchExpressions(updated);
  const target = vscode.workspace.getWorkspaceFolder(resource)
    ? (vscode.workspace.workspaceFolders?.length ?? 0) > 1
      ? vscode.ConfigurationTarget.WorkspaceFolder
      : vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
  await config.update("searchExpressions", updated, target);
}

async function chooseDirectory(
  uri?: vscode.Uri,
): Promise<vscode.Uri | undefined> {
  if (uri) return uri;
  const folders = vscode.workspace.workspaceFolders ?? [];
  const items = [
    ...folders.map((folder) => ({
      label: folder.name,
      description: folder.uri.fsPath,
      uri: folder.uri,
    })),
    { label: "Browse for a directory...", description: "", uri: undefined },
  ];
  const chosen = await vscode.window.showQuickPick(items, {
    placeHolder: "Choose the Git directory to compare",
  });
  if (!chosen) return undefined;
  if (chosen.uri) return chosen.uri;
  return (
    await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Compare directory",
    })
  )?.[0];
}

async function openDiff(
  context: vscode.ExtensionContext,
  mode: DiffSnapshot["mode"],
  uri?: vscode.Uri,
): Promise<void> {
  if (!vscode.workspace.isTrusted)
    throw new Error("Trust this workspace before running Git comparisons.");
  const directory = await chooseDirectory(uri);
  if (!directory) return;
  if (directory.scheme !== "file")
    throw new Error("Virtual directories are not supported.");
  const repository = await DiffRepository.open(directory.fsPath);
  const configure = async () => {
    repository.expressions = configuredExpressions(directory);
    repository.allowed = await loadAllowlist(configuredAllowlist());
  };
  openPanel(
    context,
    mode,
    `Diff: ${directoryTitle(directory.fsPath)}`,
    async (mode) => {
      if (mode === "github") throw new Error("Invalid directory diff mode.");
      await configure();
      const snapshot = await repository.snapshot(mode);
      return {
        snapshot,
        async loadFile(name) {
          await configure();
          return repository.loadFile(snapshot, name);
        },
      };
    },
    directory,
    async (signal) => {
      const github = (await repository.remoteUrls())
        .map(githubRepository)
        .find(Boolean);
      if (signal.aborted) return;
      if (!github)
        throw new Error("The compared repository has no github.com remote.");
      return pickPullRequest(github, signal);
    },
  );
}

async function workspaceGitHubRepository(): Promise<string | undefined> {
  if (!vscode.workspace.isTrusted) return;
  const active = vscode.window.activeTextEditor?.document.uri;
  const directories = (vscode.workspace.workspaceFolders ?? []).map(
    (folder) => folder.uri,
  );
  if (active?.scheme === "file" && vscode.workspace.getWorkspaceFolder(active))
    directories.unshift(vscode.Uri.joinPath(active, ".."));
  for (const directory of directories) {
    if (directory.scheme !== "file") continue;
    try {
      const git = await DiffRepository.open(directory.fsPath);
      const repository = (await git.remoteUrls())
        .map(githubRepository)
        .find(Boolean);
      if (repository) return repository;
    } catch {
      // A workspace folder need not be a Git checkout.
    }
  }
}

function pickPullRequest(
  repository: string,
  signal?: AbortSignal,
): Promise<PullRequest | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  type Item = vscode.QuickPickItem & { pr: PullRequest };
  const picker = vscode.window.createQuickPick<Item>();
  const abort = new AbortController();
  const cancel = () => picker.hide();
  signal?.addEventListener("abort", cancel, { once: true });
  picker.title = `Open GitHub Pull Request — ${repository}`;
  picker.placeholder = "Enter a PR number or paste a GitHub PR URL";
  picker.matchOnDescription = true;
  picker.ignoreFocusOut = true;
  picker.busy = true;
  let suggestions: Item[] = [];
  const updateItems = () => {
    let input: Item | undefined;
    try {
      const pr = parsePullRequestInput(picker.value, repository);
      input = {
        label: `Open ${pr.repository}#${pr.number}`,
        pr,
        alwaysShow: true,
      };
    } catch {
      // A partial search can still match a suggested pull request.
    }
    picker.items = input ? [input, ...suggestions] : suggestions;
    if (input) picker.activeItems = [input];
  };
  return new Promise((resolve) => {
    const subscriptions = [
      picker.onDidChangeValue(updateItems),
      picker.onDidAccept(() => {
        const pr = picker.selectedItems[0]?.pr ?? picker.activeItems[0]?.pr;
        if (pr) {
          resolve(pr);
          picker.hide();
        }
      }),
      picker.onDidHide(() => {
        signal?.removeEventListener("abort", cancel);
        abort.abort();
        for (const subscription of subscriptions) subscription.dispose();
        picker.dispose();
        resolve(undefined);
      }),
    ];
    picker.show();
    void (async () => {
      try {
        const session = await vscode.authentication.getSession(
          "github",
          ["repo"],
          { silent: true },
        );
        if (abort.signal.aborted) return;
        const pulls = await listOpenPullRequests(
          repository,
          session?.accessToken,
          abort.signal,
        );
        if (abort.signal.aborted) return;
        suggestions = pulls.map(({ number, title }) => ({
          label: `#${number}`,
          description: title,
          pr: { repository, number: String(number) },
        }));
        updateItems();
      } catch {
        if (!abort.signal.aborted)
          picker.placeholder =
            "Could not load PRs. Enter a number or paste a GitHub PR URL";
      } finally {
        if (!abort.signal.aborted) picker.busy = false;
      }
    })();
  });
}

async function promptPullRequestUrl(): Promise<PullRequest | undefined> {
  const url = await vscode.window.showInputBox({
    title: "Open GitHub Pull Request",
    prompt: "Paste the pull request URL from github.com.",
    ignoreFocusOut: true,
    validateInput(input) {
      try {
        parsePullRequestUrl(input);
        return undefined;
      } catch (error) {
        return errorMessage(error);
      }
    },
  });
  return url === undefined ? undefined : parsePullRequestUrl(url);
}

async function signInForGitHubError(
  error: unknown,
  token: string | undefined,
): Promise<string> {
  if (
    token ||
    !(error instanceof GitHubRequestError) ||
    ![403, 404, 429].includes(error.status)
  )
    throw error;
  const signIn = "Sign in to GitHub";
  if (
    (await vscode.window.showInformationMessage(
      "Sign in to try opening a private pull request or if GitHub's public API limit was reached.",
      signIn,
    )) !== signIn
  )
    throw error;
  const session = await vscode.authentication.getSession("github", ["repo"], {
    createIfNone: true,
  });
  return session.accessToken;
}

async function openGitHub(context: vscode.ExtensionContext): Promise<void> {
  const repository = await workspaceGitHubRepository();
  const pr = repository
    ? await pickPullRequest(repository)
    : await promptPullRequestUrl();
  if (!pr) return;
  openPanel(
    context,
    "github",
    `${pr.repository}#${pr.number}`,
    pullRequestLoader(pr),
  );
}

function pullRequestLoader(pr: PullRequest): () => Promise<PanelDiff> {
  let token: string | undefined;
  return async () => {
    let pullRequest: Awaited<ReturnType<typeof loadPullRequest>>;
    try {
      pullRequest = await loadPullRequest(pr, token);
    } catch (error) {
      token = await signInForGitHubError(error, token);
      pullRequest = await loadPullRequest(pr, token);
    }
    return {
      snapshot: pullRequest.snapshot,
      async loadFile(name) {
        try {
          return await pullRequest.loadFile(name);
        } catch (error) {
          token = await signInForGitHubError(error, token);
          pullRequest = await loadPullRequest(pr, token);
          return pullRequest.loadFile(name);
        }
      },
    };
  };
}

interface PanelDiff {
  snapshot: DiffSnapshot | GitHubSnapshot;
  loadFile(name: string): DiffFile | Promise<DiffFile>;
}

async function saveWorkingTreeFile(
  snapshot: DiffSnapshot,
  file: DiffFile,
  text: string,
  isCurrent: () => boolean,
): Promise<void> {
  if (
    file.binary ||
    file.unavailable ||
    file.status === "D" ||
    file.status === "T" ||
    file.status === "U"
  )
    throw new Error("This file cannot be edited in place.");
  if (Buffer.byteLength(text) > MAX_BYTES || /[\0\r]/.test(text))
    throw new Error("The edit must be plain text and at most 4 MiB.");
  checkLines(textLines(text));

  const expected =
    file.newLines.join("\n") +
    (file.newLines.length > 0 && !file.newNoFinalNewline ? "\n" : "");
  const stale = "The file changed on disk. Refresh the diff before editing.";
  const diskText = await readEditableText(snapshot.root, file.path);
  if (diskText.replace(/\r\n/g, "\n") !== expected) throw new Error(stale);

  const target = vscode.Uri.joinPath(vscode.Uri.file(snapshot.root), file.path);
  const document = await vscode.workspace.openTextDocument(target);
  if ((await readEditableText(snapshot.root, file.path)) !== diskText)
    throw new Error(stale);
  if (!isCurrent()) throw new Error("The comparison changed. Try again.");
  if (document.isDirty)
    throw new Error("Save or discard this file's changes in VS Code first.");
  const original = document.getText();
  if (original.replace(/\r\n/g, "\n") !== expected.replace(/^\uFEFF/, ""))
    throw new Error(stale);
  const replacement =
    document.eol === vscode.EndOfLine.CRLF ? text.replace(/\n/g, "\r\n") : text;
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    target,
    new vscode.Range(
      document.positionAt(0),
      document.positionAt(original.length),
    ),
    replacement,
  );
  if (!(await vscode.workspace.applyEdit(edit)))
    throw new Error("VS Code could not apply the edit.");
  if (document.getText() !== replacement)
    throw new Error(
      "The VS Code buffer changed while applying the edit. Review it before saving.",
    );
  if (!(await document.save()))
    throw new Error(
      "VS Code could not save the file. Check its editor buffer.",
    );
}

function openPanel(
  context: vscode.ExtensionContext,
  mode: DiffMode,
  title: string,
  load: (mode: DiffMode) => Promise<PanelDiff>,
  directory?: vscode.Uri,
  choosePullRequest?: (signal: AbortSignal) => Promise<PullRequest | undefined>,
): void {
  const media = vscode.Uri.joinPath(context.extensionUri, "media");
  const panel = vscode.window.createWebviewPanel(
    "codeReviewSankey",
    title,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      localResourceRoots: [media],
      retainContextWhenHidden: true,
    },
  );
  let diff: PanelDiff | undefined;
  let currentPullRequestUrl: string | undefined;
  let loadSelectedPullRequest: (() => Promise<PanelDiff>) | undefined;
  let selectingPullRequest: AbortController | undefined;
  let generation = 0;
  let latestFileRequest: number | undefined;
  let displayedFile: DiffFile | undefined;
  let savingFile = false;
  let disposed = false;
  const cancelPullRequestSelection = () => {
    selectingPullRequest?.abort();
    selectingPullRequest = undefined;
  };
  const openEntry = async (
    name: string,
    preview: boolean,
    line?: number,
  ): Promise<void> => {
    const snapshot = diff?.snapshot;
    if (!snapshot || snapshot.mode === "github")
      throw new Error("This file cannot be opened from the working tree.");
    const entry = snapshot.files.find((file) => file.path === name);
    if (!entry || entry.status === "D" || entry.status === "T")
      throw new Error("This file cannot be opened from the working tree.");
    const target = vscode.Uri.joinPath(
      vscode.Uri.file(snapshot.root),
      entry.path,
    );
    await vscode.window.showTextDocument(target, {
      preview,
      viewColumn: preview ? vscode.ViewColumn.Active : vscode.ViewColumn.Beside,
      selection:
        line === undefined
          ? undefined
          : new vscode.Range(line - 1, 0, line - 1, 0),
    });
  };
  const listener = panel.webview.onDidReceiveMessage(
    async (message: unknown) => {
      if (!message || typeof message !== "object") return;
      if (!("type" in message) || !("requestId" in message)) return;
      const { type, requestId } = message;
      if (typeof requestId !== "number" || !Number.isSafeInteger(requestId))
        return;
      try {
        if (
          type === "list" &&
          "mode" in message &&
          ((mode === "github" && message.mode === "github") ||
            (mode !== "github" &&
              (message.mode === "local" ||
                message.mode === "main" ||
                (message.mode === "github" && choosePullRequest))))
        ) {
          cancelPullRequestSelection();
          const currentGeneration = ++generation;
          if (message.mode !== "github") currentPullRequestUrl = undefined;
          diff = undefined;
          displayedFile = undefined;
          let result: PanelDiff;
          if (message.mode === "github" && choosePullRequest) {
            if (!loadSelectedPullRequest)
              throw new Error("Choose a pull request first.");
            result = await loadSelectedPullRequest();
          } else result = await load(message.mode);
          if (disposed || generation !== currentGeneration) return;
          diff = result;
          currentPullRequestUrl =
            result.snapshot.mode === "github" ? result.snapshot.url : undefined;
          panel.title =
            result.snapshot.mode === "github"
              ? result.snapshot.directory
              : title;
          await panel.webview.postMessage({
            type: "list",
            requestId,
            snapshot: result.snapshot,
          });
        } else if (type === "choosePullRequest" && choosePullRequest) {
          cancelPullRequestSelection();
          const controller = new AbortController();
          selectingPullRequest = controller;
          try {
            const pr = await choosePullRequest(controller.signal);
            if (disposed || controller.signal.aborted) return;
            if (pr) loadSelectedPullRequest = pullRequestLoader(pr);
            await panel.webview.postMessage({
              type: "pullRequest",
              requestId,
              pr: pr ? `${pr.repository}#${pr.number}` : null,
            });
          } catch (error) {
            if (disposed || controller.signal.aborted) return;
            throw error;
          } finally {
            if (selectingPullRequest === controller)
              selectingPullRequest = undefined;
          }
        } else if (
          type === "file" &&
          "path" in message &&
          typeof message.path === "string"
        ) {
          if (!diff) throw new Error("Refresh the file list first.");
          const currentGeneration = generation;
          latestFileRequest = requestId;
          displayedFile = undefined;
          const file = await diff.loadFile(message.path);
          if (
            disposed ||
            generation !== currentGeneration ||
            latestFileRequest !== requestId
          )
            return;
          displayedFile = file;
          await panel.webview.postMessage({ type: "file", requestId, file });
        } else if (type === "saveFile") {
          const snapshot = diff?.snapshot;
          const file = displayedFile;
          if (
            !snapshot ||
            snapshot.mode === "github" ||
            !file ||
            !("fileRequestId" in message) ||
            message.fileRequestId !== latestFileRequest ||
            !("text" in message) ||
            typeof message.text !== "string"
          )
            throw new Error("This comparison no longer has an editable file.");
          if (savingFile) throw new Error("A save is already in progress.");
          savingFile = true;
          try {
            await saveWorkingTreeFile(
              snapshot,
              file,
              message.text,
              () => !disposed && displayedFile === file,
            );
            if (displayedFile === file) displayedFile = undefined;
            if (!disposed)
              await panel.webview.postMessage({ type: "fileSaved", requestId });
          } finally {
            savingFile = false;
          }
        } else if (type === "expressions" && directory) {
          await editExpressions(directory);
        } else if (type === "openPullRequest") {
          if (!currentPullRequestUrl)
            throw new Error("No pull request is currently displayed.");
          if (!("url" in message) || message.url !== currentPullRequestUrl)
            throw new Error("The pull request changed. Try again.");
          if (
            !(await vscode.env.openExternal(
              vscode.Uri.parse(currentPullRequestUrl),
            ))
          )
            throw new Error("Could not open the pull request on GitHub.");
        } else if (
          type === "copy" &&
          "text" in message &&
          typeof message.text === "string"
        ) {
          await vscode.env.clipboard.writeText(message.text);
          void vscode.window.setStatusBarMessage("Review notes copied.", 3000);
        } else if (
          type === "open" &&
          "path" in message &&
          typeof message.path === "string"
        ) {
          await openEntry(
            message.path,
            true,
            "line" in message && isLine(message.line)
              ? message.line
              : undefined,
          );
        }
      } catch (error) {
        if (type === "expressions")
          await vscode.window.showErrorMessage(errorMessage(error));
        else if (!disposed)
          await panel.webview.postMessage({
            type: "error",
            requestId,
            error: errorMessage(error),
          });
      }
    },
  );
  panels.set(panel, openEntry);
  panel.onDidDispose(() => {
    panels.delete(panel);
    disposed = true;
    cancelPullRequestSelection();
    generation++;
    listener.dispose();
  });
  panel.webview.html = renderHtml(
    {
      script: panel.webview
        .asWebviewUri(vscode.Uri.joinPath(media, "app.js"))
        .toString(),
      style: panel.webview
        .asWebviewUri(vscode.Uri.joinPath(media, "app.css"))
        .toString(),
      cspSource: panel.webview.cspSource,
    },
    mode,
  );
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("codeReviewSankey.github", async () => {
      try {
        await openGitHub(context);
      } catch (error) {
        await vscode.window.showErrorMessage(errorMessage(error));
      }
    }),
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (!event.affectsConfiguration("codeReviewSankey")) return;
      for (const panel of panels.keys())
        await panel.webview.postMessage({ type: "refresh" });
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "codeReviewSankey.openFileInNewTab",
      async (context?: { filePath?: unknown; fileLine?: unknown }) => {
        const name = context?.filePath;
        const open = [...panels].find(([panel]) => panel.active)?.[1];
        if (typeof name !== "string" || !open) return;
        try {
          await open(
            name,
            false,
            isLine(context?.fileLine) ? context.fileLine : undefined,
          );
        } catch (error) {
          await vscode.window.showErrorMessage(errorMessage(error));
        }
      },
    ),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "codeReviewSankey.editInPlace",
      async (context?: { filePath?: unknown; fileLine?: unknown }) => {
        const panel = [...panels.keys()].find((panel) => panel.active);
        const name = context?.filePath;
        const line = context?.fileLine;
        if (panel && typeof name === "string" && isLine(line))
          await panel.webview.postMessage({
            type: "editLine",
            path: name,
            line,
          });
      },
    ),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "codeReviewSankey.allowValue",
      async (context?: { sensitiveValue?: unknown }) => {
        const value = context?.sensitiveValue;
        if (typeof value !== "string") return;
        try {
          const file = configuredAllowlist();
          await addToAllowlist(value, file);
          for (const panel of panels.keys())
            await panel.webview.postMessage({ type: "refresh" });
          void vscode.window.showInformationMessage(
            `Added to the allowlist (${file}).`,
          );
        } catch (error) {
          await vscode.window.showErrorMessage(errorMessage(error));
        }
      },
    ),
  );
  for (const [command, mode] of [
    ["codeReviewSankey.open", "local"],
    ["codeReviewSankey.main", "main"],
  ] as const)
    context.subscriptions.push(
      vscode.commands.registerCommand(command, async (uri?: vscode.Uri) => {
        try {
          await openDiff(context, mode, uri);
        } catch (error) {
          await vscode.window.showErrorMessage(errorMessage(error));
        }
      }),
    );
}
