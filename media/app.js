/* global acquireVsCodeApi */
import { changedRange, mapLine } from "./diff.js";

const vscode = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const oldPane = byId("old");
const newPane = byId("new");
const tree = byId("tree");
const overview = byId("overview");
const mode = byId("mode");
const standaloneGithub = document.body.dataset.mode === "github";
const githubOption = mode.querySelector('option[value="github"]');
const prDescription = byId("pr-description");
const prDetails = byId("pr-details");
const prLink = byId("pr-link");
const discussion = byId("discussion");
const editor = byId("edit-text");
let markers = [];
const saved = vscode.getState();
let pullRequestLabel =
  !standaloneGithub && typeof saved?.pullRequestLabel === "string"
    ? saved.pullRequestLabel
    : undefined;
if (pullRequestLabel) {
  githubOption.hidden = false;
  githubOption.textContent = pullRequestLabel;
}
const notes = byId("notes");
const notesText = byId("notes-text");
notesText.value = saved?.notes ?? "";
notes.hidden = !notesText.value;
mode.value = standaloneGithub
  ? "github"
  : saved?.mode === "local" ||
      saved?.mode === "main" ||
      (saved?.mode === "github" && pullRequestLabel)
    ? saved.mode
    : document.body.dataset.mode;
let currentMode = mode.value;
let github = currentMode === "github";
let newSideLabel = github ? "pull request head" : "working tree";
byId("filter").value = saved?.filter ?? "";
let snapshot;
let file;
let selected = saved?.path;
let requestId = 0;
let listRequest;
let fileRequest;
let renderedFileRequest;
let workingLine;
let edit;
let deferredRefresh = false;
let pullRequestRequest;
let changeIndex = -1;
let pendingDirection;
let pendingLine;
let quietRefresh = false;
let quietFile = false;
let expectedOld;
let expectedNew;
let frame;
let hoveredChange = -1;
let sensitiveLines = { old: [], new: [] };
let ratio = saved?.ratio ?? 0.5;
let treeWidth = saved?.treeWidth ?? 220;
let notesHeight = saved?.notesHeight ?? 96;
const lineHeight = 22;

function persist() {
  vscode.setState({
    mode: mode.value,
    path: selected,
    filter: byId("filter").value,
    ratio,
    treeWidth,
    notesHeight,
    notes: notesText.value,
    pullRequestLabel,
  });
}

function clearFile() {
  file = undefined;
  renderedFileRequest = workingLine = undefined;
  clearDiscussions();
  changeIndex = -1;
  expectedOld = expectedNew = undefined;
  oldPane.replaceChildren();
  newPane.replaceChildren();
  oldPane.scrollTop = newPane.scrollTop = 0;
  byId("filename").textContent = selected ?? "Select a file";
  byId("file-status").textContent = "";
  byId("open").disabled = true;
  byId("edit-open").disabled = true;
  updateNavigation();
  scheduleDraw();
}

function clearError() {
  byId("error").hidden = true;
  byId("error").textContent = "";
}

function toSafeHttpUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const parsed = new URL(value, window.location.href);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    // Invalid URL; fall through to null.
  }
  return null;
}

function closePullRequestDetails(focus = false) {
  prDetails.hidden = true;
  newPane.inert = false;
  prDescription.setAttribute("aria-expanded", "false");
  if (focus && !prDescription.hidden) prDescription.focus();
}

function setViewMode(isGithub, pullRequest) {
  github = isGithub;
  newSideLabel = github ? "pull request head" : "working tree";
  byId("new-label").textContent = github ? "Pull request head" : "Working tree";
  newPane.setAttribute(
    "aria-label",
    github ? "Pull request head" : "Working tree file",
  );
  byId("expressions").hidden = github;
  byId("open").hidden = github;
  byId("edit-open").hidden = github;
  const hasDetails = github && pullRequest?.mode === "github";
  prDescription.hidden = !hasDetails;
  prLink.hidden = !hasDetails;
  if (hasDetails) {
    byId("pr-title").textContent =
      `${pullRequest.directory}: ${pullRequest.title}`;
    byId("pr-body").textContent =
      pullRequest.description === null || pullRequest.description === ""
        ? "No description provided."
        : pullRequest.description;
    const safePullRequestUrl = toSafeHttpUrl(pullRequest.url);
    if (safePullRequestUrl) prLink.href = safePullRequestUrl;
    else prLink.removeAttribute("href");
  } else {
    closePullRequestDetails();
    prLink.removeAttribute("href");
  }
}

/** Reloads the list; a quiet refresh keeps the current view until data arrives. */
function refresh(quiet = false) {
  if (edit) {
    deferredRefresh = true;
    return;
  }
  clearError();
  pullRequestRequest = undefined;
  pendingDirection = undefined;
  fileRequest = undefined;
  quietRefresh = quiet && Boolean(snapshot);
  byId("edit-open").disabled = true;
  if (!quietRefresh) {
    snapshot = undefined;
    clearFile();
    tree.replaceChildren();
    byId("file-count").textContent = "";
    byId("status").textContent = "Loading directory diff...";
    setViewMode(mode.value === "github");
  }
  listRequest = ++requestId;
  persist();
  vscode.postMessage({
    type: "list",
    requestId: listRequest,
    mode: mode.value,
  });
}

/** Reloads the open file in place, without clearing it first. */
function reloadFile() {
  quietFile = true;
  fileRequest = ++requestId;
  vscode.postMessage({ type: "file", requestId: fileRequest, path: selected });
}

function selectFile(path, direction) {
  if (edit) return;
  quietFile = false;
  closePullRequestDetails();
  selected = path;
  pendingDirection = direction;
  clearError();
  clearFile();
  renderTree();
  byId("file-status").textContent = "Loading file...";
  fileRequest = ++requestId;
  persist();
  if (!findBox.hidden) runFind();
  vscode.postMessage({ type: "file", requestId: fileRequest, path });
}

function renderTree() {
  const collapsed = new Set(
    [...tree.querySelectorAll("details:not([open])")].map(
      (folder) => folder.dataset.path,
    ),
  );
  tree.replaceChildren();
  const filter = byId("filter").value.toLocaleLowerCase();
  const files = (snapshot?.files ?? []).filter((entry) =>
    entry.path.toLocaleLowerCase().includes(filter),
  );
  byId("file-count").textContent =
    `${files.length} / ${snapshot?.files.length ?? 0}`;
  const folders = new Map([["", tree]]);
  for (const entry of files) {
    const parts = entry.path.split("/");
    const name = parts.pop();
    let parent = tree;
    let prefix = "";
    for (const part of parts) {
      prefix += `${part}/`;
      if (!folders.has(prefix)) {
        const details = document.createElement("details");
        details.dataset.path = prefix;
        details.open = !collapsed.has(prefix);
        const summary = document.createElement("summary");
        summary.textContent = part;
        details.append(summary);
        parent.append(details);
        folders.set(prefix, details);
      }
      parent = folders.get(prefix);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.title = `${entry.status} ${entry.path}${
      entry.commentOnly ? " (comments only)" : ""
    }${entry.sensitive ? " (possible secrets, identifiers or search matches)" : ""}`;
    button.dataset.path = entry.path;
    button.dataset.vscodeContext = JSON.stringify({
      webviewSection: "file",
      filePath: entry.path,
      fileOpenable: !github && entry.status !== "D" && entry.status !== "T",
      preventDefaultContextMenuItems: true,
    });
    button.setAttribute("aria-current", String(entry.path === selected));
    const status = document.createElement("span");
    status.className = `status status-${entry.status}`;
    status.textContent = entry.status;
    button.append(status, document.createTextNode(name));
    if (entry.commentOnly) {
      const badge = document.createElement("span");
      badge.className = "comment-only";
      badge.textContent = "comments";
      button.append(badge);
    }
    if (entry.sensitive) {
      const badge = document.createElement("span");
      badge.className = "sensitive-file";
      badge.textContent = "secrets";
      button.append(badge);
    }
    button.addEventListener("click", () => selectFile(entry.path));
    parent.append(button);
  }
  if (!files.length)
    tree.textContent = filter
      ? "No file path matches. To search text in the open file, press Ctrl+F."
      : "No changes.";
}

function canEdit(result) {
  return (
    !github &&
    result &&
    !result.binary &&
    !result.unavailable &&
    !["D", "T", "U"].includes(result.status)
  );
}

function targetWorkingLine() {
  return Math.min(
    file.newLines.length || 1,
    workingLine ?? Math.floor(newPane.scrollTop / lineHeight) + 1,
  );
}

function setEditing(active) {
  byId("edit").hidden = !active;
  byId("split").classList.toggle("editing", active);
  for (const id of ["controls", "sidebar", "file-heading", "notes"])
    byId(id).inert = active;
}

function startEditing(line) {
  if (edit || listRequest || fileRequest || !canEdit(file)) return;
  if (
    !Number.isSafeInteger(line) ||
    line < 1 ||
    line > (file.newLines.length || 1)
  )
    return;
  clearError();
  byId("secret-info").hidden = true;
  const text = (
    file.newLines.join("\n") +
    (file.newLines.length && !file.newNoFinalNewline ? "\n" : "")
  ).replace(/^\uFEFF/, "");
  const offset = text
    .split("\n", line - 1)
    .reduce((length, part) => length + part.length + 1, 0);
  edit = { text };
  setEditing(true);
  editor.value = text;
  editor.focus();
  editor.setSelectionRange(offset, offset);
  editor.scrollTop = Math.max(0, (line - 4) * lineHeight);
  editor.scrollLeft = 0;
}

function setSaving(saving) {
  editor.readOnly = saving;
  byId("edit-save").disabled = saving;
  byId("edit-cancel").disabled = saving;
}

function finishEditing(refreshDiff = false) {
  clearError();
  edit = undefined;
  setSaving(false);
  setEditing(false);
  editor.value = "";
  newPane.focus({ preventScroll: true });
  if (refreshDiff || deferredRefresh) {
    deferredRefresh = false;
    refresh(true);
  }
}

function saveEdit() {
  if (!edit || edit.requestId) return;
  if (editor.value === edit.text) {
    finishEditing();
    return;
  }
  clearError();
  edit.requestId = ++requestId;
  setSaving(true);
  vscode.postMessage({
    type: "saveFile",
    requestId: edit.requestId,
    fileRequestId: renderedFileRequest,
    text: editor.value,
  });
}

byId("edit-open").addEventListener("click", () => {
  if (file) startEditing(targetWorkingLine());
});
byId("edit-save").addEventListener("click", saveEdit);
byId("edit-cancel").addEventListener("click", () => finishEditing());
byId("edit").addEventListener("keydown", (event) => {
  if (!edit || event.isComposing) return;
  if (event.key === "Escape" && !edit.requestId) {
    event.preventDefault();
    finishEditing();
  } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    saveEdit();
  }
});

/** Splits a line into text, changed-range marks and sensitive-value spans. */
function highlight(text, range, secrets) {
  const changed = range && range[0] < range[1] ? range : undefined;
  const cuts = new Set([0, text.length]);
  if (changed) cuts.add(changed[0]).add(changed[1]);
  for (const secret of secrets) cuts.add(secret.start).add(secret.end);
  const points = [...cuts].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const [start, end] = [points[i], points[i + 1]];
    const value = text.slice(start, end);
    const inChange = changed && start >= changed[0] && end <= changed[1];
    const secret = secrets.find(
      (item) => start >= item.start && end <= item.end,
    );
    if (!inChange && !secret) {
      parts.push(value);
      continue;
    }
    const element = document.createElement(inChange ? "mark" : "span");
    element.textContent = value;
    if (secret) {
      element.classList.add("sensitive");
      element.title = "Click for details, right-click to allow";
      element.tabIndex = 0;
      element.dataset.kind = secret.kind;
      if (secret.note) element.dataset.note = secret.note;
      if (secret.note && end === secret.end) element.classList.add("reserved");
      element.dataset.vscodeContext = JSON.stringify({
        webviewSection: "sensitive",
        sensitiveValue: text.slice(secret.start, secret.end),
        preventDefaultContextMenuItems: true,
      });
    }
    parts.push(element);
  }
  return parts;
}

function renderFile(result, keepView = false) {
  const view = keepView && {
    old: [oldPane.scrollTop, oldPane.scrollLeft],
    new: [newPane.scrollTop, newPane.scrollLeft],
    changeIndex,
    findIndex,
  };
  file = result;
  const editable = canEdit(file);
  hoveredChange = -1;
  const oldChanged = new Map();
  const newChanged = new Map();
  const oldRanges = new Map();
  const newRanges = new Map();
  file.changes.forEach((change, changeAt) => {
    for (let i = 0; i < change.oldCount; i++)
      oldChanged.set(change.oldStart + i, changeAt);
    for (let i = 0; i < change.newCount; i++)
      newChanged.set(change.newStart + i, changeAt);
    if (change.oldCount === change.newCount) {
      for (let i = 0; i < change.oldCount; i++) {
        const range = changedRange(
          file.oldLines[change.oldStart + i],
          file.newLines[change.newStart + i],
        );
        oldRanges.set(change.oldStart + i, [range.start, range.oldEnd]);
        newRanges.set(change.newStart + i, [range.start, range.newEnd]);
      }
    }
  });
  sensitiveLines = { old: [], new: [] };
  const renderSide = (pane, lines, changed, ranges, className, side) => {
    const fragment = document.createDocumentFragment();
    const found = new Map(
      (file[`${side}Sensitive`] ?? []).map((item) => [item.line, item.ranges]),
    );
    lines.forEach((text, index) => {
      const row = document.createElement("div");
      row.className = `line${changed.has(index) ? ` ${className}` : ""}`;
      row.dataset.line = String(file[`${side}Numbers`]?.[index] ?? index + 1);
      if (side === "new" && editable)
        row.dataset.vscodeContext = JSON.stringify({
          webviewSection: "file",
          filePath: file.path,
          fileLine: index + 1,
          fileOpenable: true,
          fileEditable: true,
          preventDefaultContextMenuItems: true,
        });
      if (changed.has(index)) row.dataset.change = String(changed.get(index));
      const number = document.createElement("span");
      number.className = "line-number";
      number.textContent = row.dataset.line;
      const code = document.createElement("span");
      code.className = "line-code";
      const range = ranges.get(index);
      const secrets = found.get(index) ?? [];
      if (secrets.length) sensitiveLines[side].push(index);
      code.append(...highlight(text, range, secrets));
      row.append(number, code);
      fragment.append(row);
    });
    pane.replaceChildren(fragment);
    pane.scrollTop = pane.scrollLeft = 0;
  };
  renderSide(oldPane, file.oldLines, oldChanged, oldRanges, "removed", "old");
  renderSide(newPane, file.newLines, newChanged, newRanges, "added", "new");
  renderDiscussions();
  byId("filename").textContent = file.path;
  byId("open").disabled = github || file.status === "D" || file.status === "T";
  byId("edit-open").disabled = !editable;
  byId("file-status").textContent =
    file.unavailable ??
    (file.binary
      ? "Binary file: text comparison is unavailable."
      : [
          `${file.changes.length} changed block(s)`,
          file.commentOnly ? "Only comments changed" : "",
          file.oldNoFinalNewline ? "Base has no final newline" : "",
          file.newNoFinalNewline
            ? github
              ? "Head has no final newline"
              : "Working tree has no final newline"
            : "",
          !file.changes.length
            ? "No text changes (empty file or metadata only)."
            : "",
        ]
          .filter(Boolean)
          .join(" · "));
  expectedOld = expectedNew = undefined;
  const direction = pendingDirection;
  pendingDirection = undefined;
  changeIndex = -1;
  if (direction && file.changes.length)
    showChange(direction === 1 ? 0 : file.changes.length - 1);
  else if (direction) navigate(direction);
  updateNavigation();
  scheduleDraw();
  const target = pendingLine;
  pendingLine = undefined;
  if (target?.path === file.path) goToLine(target.line, target.fromOld);
  if (!findBox.hidden) runFind();
  if (view) {
    if (findMatches.length && view.findIndex >= 0)
      showMatch(Math.min(view.findIndex, findMatches.length - 1));
    changeIndex = Math.min(view.changeIndex, file.changes.length - 1);
    if (changeIndex >= 0)
      byId("file-status").textContent =
        `Change ${changeIndex + 1} of ${file.changes.length}`;
    [oldPane.scrollTop, oldPane.scrollLeft] = view.old;
    [newPane.scrollTop, newPane.scrollLeft] = view.new;
    expectedOld = oldPane.scrollTop;
    expectedNew = newPane.scrollTop;
    updateNavigation();
    scheduleDraw();
  }
}

const findBox = byId("find");
const findInput = byId("find-text");
const findCount = byId("find-count");
const MAX_FIND = 10000;
let findMatches = [];
let findIndex = -1;

/** DOM range covering text offsets [start, end) of a rendered line. */
function textRange(row, start, end) {
  const walker = document.createTreeWalker(
    row.querySelector(".line-code"),
    NodeFilter.SHOW_TEXT,
  );
  const range = document.createRange();
  let offset = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + node.data.length;
    if (!started && start < next) {
      range.setStart(node, start - offset);
      started = true;
    }
    if (started && end <= next) {
      range.setEnd(node, end - offset);
      return range;
    }
    offset = next;
  }
  return undefined;
}

function setHighlight(name, ranges) {
  if (!globalThis.CSS?.highlights) return;
  if (ranges.length) CSS.highlights.set(name, new Highlight(...ranges));
  else CSS.highlights.delete(name);
}

/** Finds the query (case-insensitive) in both versions of the open file. */
function runFind() {
  findMatches = [];
  findIndex = -1;
  const query = findInput.value;
  if (query && file && !file.binary) {
    const pattern = new RegExp(
      query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "giu",
    );
    for (const [pane, lines] of [
      [oldPane, file.oldLines],
      [newPane, file.newLines],
    ])
      lines.forEach((text, line) => {
        if (findMatches.length >= MAX_FIND) return;
        for (const match of text.matchAll(pattern))
          findMatches.push({
            pane,
            line,
            start: match.index,
            end: match.index + match[0].length,
          });
      });
    findMatches.sort(
      (a, b) =>
        a.line - b.line ||
        (a.pane === b.pane ? 0 : a.pane === oldPane ? -1 : 1) ||
        a.start - b.start,
    );
    findMatches.length = Math.min(findMatches.length, MAX_FIND);
  }
  setHighlight(
    "find",
    findMatches
      .map((match) =>
        textRange(match.pane.children[match.line], match.start, match.end),
      )
      .filter(Boolean),
  );
  if (findMatches.length) showMatch(0);
  else {
    setHighlight("find-current", []);
    findCount.textContent = !query
      ? ""
      : !file
        ? fileRequest
          ? "Waiting for the file to load..."
          : "Select a file first"
        : file.binary
          ? "Binary file: nothing to search"
          : "No matches";
    findBox.classList.toggle("no-match", Boolean(query && file));
  }
}

function showMatch(index) {
  if (!findMatches.length) {
    runFind();
    return;
  }
  findIndex = (index + findMatches.length) % findMatches.length;
  const match = findMatches[findIndex];
  const row = match.pane.children[match.line];
  const range = textRange(row, match.start, match.end);
  setHighlight("find-current", range ? [range] : []);
  findBox.classList.remove("no-match");
  findCount.textContent = `${findIndex + 1} of ${findMatches.length}${
    findMatches.length >= MAX_FIND ? "+" : ""
  } (${match.pane === oldPane ? "base" : newSideLabel} line ${row.dataset.line})`;
  const pane = match.pane;
  pane.scrollTop = Math.max(
    0,
    match.line * lineHeight - pane.clientHeight / 2 + lineHeight,
  );
  const rect = range?.getBoundingClientRect();
  const box = pane.getBoundingClientRect();
  if (rect && (rect.left < box.left + 80 || rect.right > box.right - 10))
    pane.scrollLeft += rect.left - box.left - box.width / 2;
}

function openFind() {
  findBox.hidden = false;
  byId("find-open").hidden = true;
  findInput.focus();
  findInput.select();
  runFind();
}

function closeFind() {
  findBox.hidden = true;
  byId("find-open").hidden = false;
  findMatches = [];
  setHighlight("find", []);
  setHighlight("find-current", []);
}

findInput.addEventListener("input", runFind);
findInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    showMatch(findIndex + (event.shiftKey ? -1 : 1));
  } else if (event.key === "Escape") {
    event.stopPropagation();
    closeFind();
  }
});
byId("find-next").addEventListener("click", () => showMatch(findIndex + 1));
byId("find-previous").addEventListener("click", () => showMatch(findIndex - 1));
byId("find-close").addEventListener("click", closeFind);
byId("find-open").addEventListener("click", openFind);
window.addEventListener(
  "keydown",
  (event) => {
    if (discussion.open || edit) return;
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      event.key.toLowerCase() === "f"
    ) {
      event.preventDefault();
      event.stopPropagation();
      openFind();
    } else if (event.key === "F3" && !findBox.hidden) {
      event.preventDefault();
      showMatch(findIndex + (event.shiftKey ? -1 : 1));
    }
  },
  true,
);

/** Scrolls one side to a 1-based line; synchronization moves the other side. */
function goToLine(line, fromOld) {
  const pane = fromOld ? oldPane : newPane;
  const row = pane.querySelector(`.line[data-line="${line}"]`);
  if (!row) {
    byId("file-status").textContent =
      `Line ${line} is not shown on the ${fromOld ? "base" : newSideLabel} side.`;
    return;
  }
  if (!fromOld) workingLine = line;
  for (const marked of document.querySelectorAll(".line.goto"))
    marked.classList.remove("goto");
  row.classList.add("goto");
  const top =
    row.getBoundingClientRect().top - pane.getBoundingClientRect().top;
  pane.scrollTop += top - pane.clientTop - 3 * lineHeight;
}

function updateNavigation() {
  const files = snapshot?.files ?? [];
  const index = files.findIndex((entry) => entry.path === selected);
  byId("previous").disabled = (changeIndex <= 0 && index <= 0) || index < 0;
  byId("next").disabled =
    (changeIndex >= (file?.changes.length ?? 0) - 1 &&
      index >= files.length - 1) ||
    index < 0;
}

function showChange(index) {
  const change = file?.changes[index];
  if (!change) return;
  changeIndex = index;
  oldPane.scrollTop = Math.max(
    0,
    change.oldStart * lineHeight - 3 * lineHeight,
  );
  newPane.scrollTop = Math.max(
    0,
    change.newStart * lineHeight - 3 * lineHeight,
  );
  expectedOld = oldPane.scrollTop;
  expectedNew = newPane.scrollTop;
  byId("file-status").textContent =
    `Change ${index + 1} of ${file.changes.length}`;
  updateNavigation();
  scheduleDraw();
}

function navigate(direction) {
  if (!snapshot) return;
  const next = changeIndex + direction;
  if (next >= 0 && next < (file?.changes.length ?? 0)) showChange(next);
  else {
    const files = snapshot.files;
    const index = files.findIndex((entry) => entry.path === selected);
    const nextFile = files[index + direction];
    if (nextFile) selectFile(nextFile.path, direction);
  }
}

function synchronize(fromOld) {
  const source = fromOld ? oldPane : newPane;
  const target = fromOld ? newPane : oldPane;
  const expected = fromOld ? expectedOld : expectedNew;
  if (fromOld) expectedOld = undefined;
  else expectedNew = undefined;
  if (expected !== undefined && Math.abs(source.scrollTop - expected) < 1) {
    scheduleDraw();
    return;
  }
  if (file && byId("sync").checked) {
    const top = mapLine(source.scrollTop / lineHeight, fromOld, file.changes);
    if (Math.abs(target.scrollTop - top * lineHeight) >= 1) {
      target.scrollTop = top * lineHeight;
      if (fromOld) expectedNew = target.scrollTop;
      else expectedOld = target.scrollTop;
    }
  }
  if (file) {
    const top = source.scrollTop / lineHeight;
    changeIndex = file.changes.findLastIndex(
      (change) => (fromOld ? change.oldStart : change.newStart) <= top,
    );
    updateNavigation();
  }
  scheduleDraw();
}

function scheduleDraw() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    draw();
  });
}

function draw() {
  const links = byId("links");
  links.replaceChildren();
  const height = byId("split").clientHeight;
  for (const { button, pane, index } of markers) {
    const top = pane.clientTop + index * lineHeight - pane.scrollTop;
    button.hidden =
      top + lineHeight <= pane.clientTop ||
      top >= pane.clientTop + pane.clientHeight;
    button.style.top = `${top}px`;
  }
  links.setAttribute("viewBox", `0 0 48 ${height || 1}`);
  const enabled =
    file && !file.binary && (file.oldLines.length || file.newLines.length);
  overview.setAttribute("aria-disabled", String(!enabled));
  overview.tabIndex = enabled ? 0 : -1;
  for (const [side, pane] of [
    ["old", oldPane],
    ["new", newPane],
  ]) {
    const old = side === "old";
    const count = file?.[old ? "oldLines" : "newLines"].length ?? 0;
    const marks = [];
    const commentMarks = [];
    for (const change of file?.changes ?? []) {
      const start = old ? change.oldStart : change.newStart;
      const size = old ? change.oldCount : change.newCount;
      if (count && size)
        (change.commentOnly ? commentMarks : marks).push(
          `M${old ? 0.15 : 1.15} ${(start / count) * 10000}h.7v${Math.max(20, (size / count) * 10000)}h-.7z`,
        );
    }
    byId(old ? "removed-marks" : "added-marks").setAttribute(
      "d",
      marks.join(""),
    );
    byId(old ? "removed-comment-marks" : "added-comment-marks").setAttribute(
      "d",
      commentMarks.join(""),
    );
    byId(`${side}-sensitive-marks`).setAttribute(
      "d",
      count
        ? sensitiveLines[side]
            .map(
              (line) =>
                `M${old ? 0 : 1} ${(line / count) * 10000}h1v${Math.max(25, 10000 / count)}h-1z`,
            )
            .join("")
        : "",
    );
    const viewport = byId(`${side}-window`);
    viewport.hidden = !enabled || !count;
    if (count) {
      const total = count * lineHeight;
      viewport.style.top = `${Math.min(1, pane.scrollTop / total) * 100}%`;
      viewport.style.height = `${Math.min(1 - pane.scrollTop / total, pane.clientHeight / total) * 100}%`;
    }
  }
  const maxScroll = newPane.scrollHeight - newPane.clientHeight;
  overview.setAttribute(
    "aria-valuenow",
    String(
      maxScroll > 0 ? Math.round((newPane.scrollTop / maxScroll) * 100) : 0,
    ),
  );
  for (const [index, change] of (file?.changes ?? []).entries()) {
    const y1 = change.oldStart * lineHeight - oldPane.scrollTop;
    const y2 = y1 + change.oldCount * lineHeight;
    const y3 = change.newStart * lineHeight - newPane.scrollTop;
    const y4 = y3 + change.newCount * lineHeight;
    if (Math.max(y2, y4) < 0 || Math.min(y1, y3) > height) continue;
    const link = document.createElementNS("http://www.w3.org/2000/svg", "path");
    link.setAttribute(
      "d",
      `M0 ${y1} C24 ${y1} 24 ${y3} 48 ${y3} L48 ${y4} C24 ${y4} 24 ${y2} 0 ${y2} Z`,
    );
    if (!change.newCount) link.classList.add("deletion");
    if (index === hoveredChange) link.classList.add("hover");
    links.append(link);
  }
}

function clearDiscussions() {
  if (discussion.open) discussion.close();
  for (const { button } of markers) button.remove();
  markers = [];
}

function renderDiscussions() {
  clearDiscussions();
  if (!file.discussions?.length) return;
  const positions = {
    old: new Map(file.oldNumbers.map((line, index) => [line, index])),
    new: new Map(file.newNumbers.map((line, index) => [line, index])),
  };
  const anchors = new Map();
  for (const thread of file.discussions) {
    const key = `${thread.side}:${thread.line}`;
    if (!anchors.has(key)) anchors.set(key, []);
    anchors.get(key).push(thread);
  }
  for (const threads of anchors.values()) {
    const { side, line } = threads[0];
    const index = positions[side].get(line);
    if (index === undefined) continue;
    const label = `${side === "old" ? "Base" : "Head"} line ${line}`;
    const button = document.createElement("button");
    button.type = "button";
    button.hidden = true;
    button.className = `discussion-marker ${side}`;
    button.title = `Review discussion: ${label}`;
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-haspopup", "dialog");
    button.textContent = "💬";
    button.addEventListener("click", () => {
      byId("discussion-title").textContent = `${file.path} — ${label}`;
      const content = byId("discussion-comments");
      content.replaceChildren();
      for (const thread of threads) {
        const section = document.createElement("section");
        for (const { author, body } of thread.comments) {
          const name = document.createElement("strong");
          const text = document.createElement("p");
          name.textContent = author;
          text.textContent = body;
          section.append(name, text);
        }
        content.append(section);
      }
      discussion.showModal();
    });
    byId("divider").append(button);
    markers.push({ button, pane: side === "old" ? oldPane : newPane, index });
  }
}

byId("discussion-close").addEventListener("click", () => discussion.close());

function setHoveredChange(index) {
  if (index === hoveredChange) return;
  for (const row of document.querySelectorAll(".line.hover"))
    row.classList.remove("hover");
  hoveredChange = index;
  if (index >= 0)
    for (const row of document.querySelectorAll(
      `.line[data-change="${index}"]`,
    ))
      row.classList.add("hover");
  scheduleDraw();
}

for (const pane of [oldPane, newPane]) {
  pane.addEventListener("mouseover", (event) => {
    const row = event.target.closest?.(".line");
    setHoveredChange(row?.dataset.change ? Number(row.dataset.change) : -1);
  });
  pane.addEventListener("mouseleave", () => setHoveredChange(-1));
}

function scrollOverview(position, fromOld) {
  if (!file || file.binary) return;
  if (!(fromOld ? file.oldLines : file.newLines).length) fromOld = !fromOld;
  const pane = fromOld ? oldPane : newPane;
  pane.scrollTop = position(pane, fromOld);
  synchronize(fromOld);
}

overview.addEventListener("click", (event) => {
  const bounds = overview.getBoundingClientRect();
  const fraction = Math.max(
    0,
    Math.min(1, (event.clientY - bounds.top) / bounds.height),
  );
  scrollOverview(
    (pane, old) =>
      fraction * file[old ? "oldLines" : "newLines"].length * lineHeight -
      pane.clientHeight / 2,
    event.clientX < bounds.left + bounds.width / 2,
  );
});
overview.addEventListener("keydown", (event) => {
  const steps = {
    ArrowUp: -lineHeight,
    ArrowDown: lineHeight,
    PageUp: -newPane.clientHeight,
    PageDown: newPane.clientHeight,
    Home: -Infinity,
    End: Infinity,
  };
  if (!(event.key in steps)) return;
  event.preventDefault();
  scrollOverview((pane) => {
    if (event.key === "Home") return 0;
    if (event.key === "End") return pane.scrollHeight;
    return pane.scrollTop + steps[event.key];
  }, false);
});

function resize() {
  ratio = Math.max(0.15, Math.min(0.85, ratio));
  treeWidth = Math.max(120, Math.min(600, treeWidth));
  byId("split").style.gridTemplateColumns =
    `minmax(0, ${ratio}fr) 48px minmax(0, ${1 - ratio}fr) 24px`;
  byId("sidebar").style.width = `${treeWidth}px`;
  notesHeight = Math.max(
    48,
    Math.min(Math.max(48, window.innerHeight * 0.7), notesHeight),
  );
  byId("notes").querySelector(".notes-body").style.height = `${notesHeight}px`;
  byId("notes-divider").setAttribute(
    "aria-valuenow",
    String(Math.round(notesHeight)),
  );
  byId("divider").setAttribute(
    "aria-valuenow",
    String(Math.round(ratio * 100)),
  );
  byId("tree-divider").setAttribute(
    "aria-valuenow",
    String(Math.round(treeWidth)),
  );
  scheduleDraw();
}

for (const id of ["divider", "tree-divider", "notes-divider"]) {
  const divider = byId(id);
  let pointer;
  let start;
  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest?.(".discussion-marker"))
      return;
    event.preventDefault();
    pointer = event.pointerId;
    start = { y: event.clientY, height: notesHeight };
    divider.setPointerCapture(pointer);
    divider.classList.add("dragging");
    document.body.classList.add("resizing");
  });
  divider.addEventListener("pointermove", (event) => {
    if (event.pointerId !== pointer) return;
    if (id === "divider") {
      const bounds = byId("split").getBoundingClientRect();
      ratio =
        (event.clientX - bounds.left - 24) / Math.max(1, bounds.width - 72);
    } else if (id === "notes-divider")
      notesHeight = start.height + start.y - event.clientY;
    else
      treeWidth = event.clientX - byId("layout").getBoundingClientRect().left;
    resize();
  });
  const stop = () => {
    pointer = undefined;
    divider.classList.remove("dragging");
    document.body.classList.remove("resizing");
    persist();
  };
  divider.addEventListener("pointerup", stop);
  divider.addEventListener("pointercancel", stop);
  divider.addEventListener("lostpointercapture", stop);
  divider.addEventListener("keydown", (event) => {
    const keys =
      id === "notes-divider"
        ? { ArrowUp: 1, ArrowDown: -1 }
        : { ArrowLeft: -1, ArrowRight: 1 };
    const direction = keys[event.key];
    if (!direction || event.target !== divider) return;
    event.preventDefault();
    if (id === "notes-divider") notesHeight += direction * 16;
    else if (id === "divider") ratio += direction * 0.025;
    else treeWidth += direction * 20;
    resize();
    persist();
  });
}

window.addEventListener("message", (event) => {
  const message = event.data;
  if (message.type === "list" && message.requestId === listRequest) {
    listRequest = undefined;
    const previous = snapshot;
    snapshot = message.snapshot;
    if (
      previous?.mode === "github" &&
      (snapshot.mode !== "github" || previous.directory !== snapshot.directory)
    )
      closePullRequestDetails();
    setViewMode(snapshot.mode === "github", snapshot);
    if (!standaloneGithub && snapshot.mode === "github") {
      pullRequestLabel = `${snapshot.directory}: ${snapshot.title}`;
      githubOption.hidden = false;
      githubOption.textContent = pullRequestLabel;
    }
    byId("status").textContent =
      `${snapshot.files.length} changed file(s) in ${snapshot.directory}${github ? " · GitHub patch excerpts" : ""}`;
    byId("old-label").textContent = snapshot.baseLabel;
    oldPane.setAttribute("aria-label", snapshot.baseLabel);
    if (!snapshot.files.some((entry) => entry.path === selected))
      selected = snapshot.files[0]?.path;
    renderTree();
    const quiet = quietRefresh && selected && selected === file?.path;
    quietRefresh = false;
    if (quiet) reloadFile();
    else if (selected) selectFile(selected);
    else {
      clearFile();
      byId("filename").textContent = "No changes";
      persist();
    }
  } else if (
    message.type === "pullRequest" &&
    message.requestId === pullRequestRequest
  ) {
    pullRequestRequest = undefined;
    if (typeof message.pr === "string") {
      pullRequestLabel = message.pr;
      githubOption.hidden = false;
      githubOption.textContent = pullRequestLabel;
      mode.value = currentMode = "github";
      refresh();
    }
  } else if (message.type === "refresh") {
    refresh(true);
  } else if (message.type === "file" && message.requestId === fileRequest) {
    renderedFileRequest = fileRequest;
    fileRequest = undefined;
    const keepView = quietFile && file?.path === message.file.path;
    quietFile = false;
    renderFile(message.file, keepView);
  } else if (message.type === "editLine" && message.path === file?.path) {
    startEditing(message.line);
  } else if (
    message.type === "fileSaved" &&
    edit?.requestId &&
    message.requestId === edit.requestId
  ) {
    finishEditing(true);
  } else if (
    message.type === "error" &&
    edit?.requestId &&
    message.requestId === edit.requestId
  ) {
    edit.requestId = undefined;
    setSaving(false);
    byId("error").textContent = message.error;
    byId("error").hidden = false;
    editor.focus();
  } else if (
    message.type === "error" &&
    (message.requestId === listRequest ||
      message.requestId === fileRequest ||
      message.requestId === pullRequestRequest ||
      message.requestId === requestId)
  ) {
    if (message.requestId === pullRequestRequest)
      pullRequestRequest = undefined;
    byId("error").textContent = message.error;
    byId("error").hidden = false;
    byId("file-status").textContent = "";
    pendingDirection = undefined;
    updateNavigation();
    if (message.requestId === listRequest)
      byId("status").textContent = "Diff could not be loaded.";
  }
});

const secretInfo = byId("secret-info");

function showSecretInfo(target) {
  const value = JSON.parse(target.dataset.vscodeContext).sensitiveValue;
  const title = document.createElement("strong");
  title.textContent = `Possible ${target.dataset.kind}`;
  const code = document.createElement("code");
  code.textContent = value;
  const lines = [title, code];
  const detail = document.createElement("p");
  detail.textContent = target.dataset.note
    ? `! This is a ${target.dataset.note}: it identifies no particular machine and is usually harmless.`
    : "Check that this value should be committed.";
  const hint = document.createElement("p");
  hint.textContent = "Right-click to add it to the allowlist.";
  secretInfo.replaceChildren(...lines, detail, hint);
  secretInfo.hidden = false;
  const box = target.getBoundingClientRect();
  secretInfo.style.left = `${Math.max(4, Math.min(box.left, innerWidth - secretInfo.offsetWidth - 4))}px`;
  secretInfo.style.top = `${box.bottom + secretInfo.offsetHeight + 4 > innerHeight ? box.top - secretInfo.offsetHeight - 4 : box.bottom + 4}px`;
}

document.addEventListener("click", (event) => {
  const target = event.target.closest?.(".line-code .sensitive");
  if (target) showSecretInfo(target);
  else if (!secretInfo.contains(event.target)) secretInfo.hidden = true;
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") secretInfo.hidden = true;
  else if (
    (event.key === "Enter" || event.key === " ") &&
    event.target.matches?.(".line-code .sensitive")
  ) {
    event.preventDefault();
    showSecretInfo(event.target);
  }
});
for (const pane of [oldPane, newPane])
  pane.addEventListener("scroll", () => (secretInfo.hidden = true));
/** Appends a `path:line` reference to the notes and focuses the input. */
function addNote(row, fromOld) {
  if (!file) return;
  const reference = `${file.path}:${row.dataset.line}${fromOld ? " (base)" : ""}`;
  const text = notesText.value.replace(/[ \t]+$/, "");
  notesText.value = `${text && !text.endsWith("\n") ? `${text}\n` : text}${reference} `;
  notes.hidden = false;
  notesText.focus();
  notesText.setSelectionRange(notesText.value.length, notesText.value.length);
  notesText.scrollTop = notesText.scrollHeight;
  persist();
}

for (const pane of [oldPane, newPane])
  pane.addEventListener("click", (event) => {
    const row = event.target.closest?.(".line");
    if (edit || !row || event.target.closest(".sensitive")) return;
    if (!getSelection()?.isCollapsed) return;
    if (pane === newPane) workingLine = Number(row.dataset.line);
    addNote(row, pane === oldPane);
  });
notesText.addEventListener("input", persist);
notesText.addEventListener("dblclick", () => {
  const text = notesText.value;
  const start = text.lastIndexOf("\n", notesText.selectionStart - 1) + 1;
  const end = text.indexOf("\n", start);
  const match = /^\s*(.+?):(\d+)( \(base\))?(?=\s|$)/.exec(
    text.slice(start, end < 0 ? undefined : end),
  );
  if (!match) return;
  const target = {
    path: match[1],
    line: Number(match[2]),
    fromOld: !!match[3],
  };
  if (file?.path === target.path && !fileRequest)
    goToLine(target.line, target.fromOld);
  else if (snapshot?.files.some((entry) => entry.path === target.path)) {
    pendingLine = target;
    selectFile(target.path);
  } else
    byId("file-status").textContent = `${target.path} is not in this diff.`;
});
byId("notes-copy").addEventListener("click", () =>
  vscode.postMessage({
    type: "copy",
    requestId: ++requestId,
    text: notesText.value,
  }),
);
byId("notes-clear").addEventListener("click", () => {
  notesText.value = "";
  notes.hidden = true;
  persist();
});
byId("refresh").addEventListener("click", () => refresh(true));
byId("expressions").addEventListener("click", () =>
  vscode.postMessage({ type: "expressions", requestId: ++requestId }),
);
mode.addEventListener("change", () => {
  if (mode.value === "choose-github") {
    mode.value = currentMode;
    clearError();
    pullRequestRequest = ++requestId;
    vscode.postMessage({
      type: "choosePullRequest",
      requestId: pullRequestRequest,
    });
  } else {
    currentMode = mode.value;
    refresh();
  }
});
prDescription.addEventListener("click", () => {
  if (!prDetails.hidden) closePullRequestDetails(true);
  else {
    prDetails.hidden = false;
    newPane.inert = true;
    prDescription.setAttribute("aria-expanded", "true");
    prDetails.focus();
  }
});
byId("pr-details-close").addEventListener("click", () =>
  closePullRequestDetails(true),
);
prDetails.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.stopPropagation();
    closePullRequestDetails(true);
  }
});
prLink.addEventListener("click", (event) => {
  event.preventDefault();
  if (snapshot?.mode === "github")
    vscode.postMessage({
      type: "openPullRequest",
      requestId: ++requestId,
      url: snapshot.url,
    });
});
byId("filter").addEventListener("input", () => {
  renderTree();
  persist();
});
byId("filter").addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  const first = tree.querySelector("button[data-path]");
  if (first) selectFile(first.dataset.path);
});
byId("previous").addEventListener("click", () => navigate(-1));
byId("next").addEventListener("click", () => navigate(1));
byId("open").addEventListener("click", () => {
  if (file)
    vscode.postMessage({
      type: "open",
      requestId: ++requestId,
      path: file.path,
      line: file.binary ? undefined : targetWorkingLine(),
    });
});
oldPane.addEventListener("scroll", () => synchronize(true));
newPane.addEventListener("scroll", () => synchronize(false));
new ResizeObserver(scheduleDraw).observe(byId("split"));
resize();
refresh();
