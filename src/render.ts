import { randomBytes } from "node:crypto";
import type { DiffMode } from "./types";

export interface Resources {
  script: string;
  style: string;
  cspSource: string;
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character]!;
  });
}

export function renderHtml(resources: Resources, mode: DiffMode): string {
  const nonce = randomBytes(18).toString("base64");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${escape(resources.cspSource)} 'nonce-${nonce}'; style-src ${escape(resources.cspSource)}; base-uri 'none'; form-action 'none';">
  <link rel="stylesheet" href="${escape(resources.style)}">
  <title>Code Review Sankey</title>
</head>
<body data-mode="${mode}">
  <header id="controls" class="toolbar">
    <strong>Code Review Sankey</strong>
    <label for="mode">Compare</label>
    <select id="mode"${mode === "github" ? " disabled" : ""}>
      ${
        mode === "github"
          ? '<option value="github">GitHub pull request</option>'
          : `<option value="local">Local changes vs HEAD</option>
      <option value="main">Changes since main (including local)</option>
      <option value="github" hidden>GitHub pull request</option>
      <option value="choose-github">Choose a GitHub pull request...</option>`
      }
    </select>
    <button id="refresh" type="button">Refresh</button>
    <button id="expressions" type="button"${mode === "github" ? " hidden" : ""}>Search expressions...</button>
    <button id="previous" type="button" disabled>Previous change</button>
    <button id="next" type="button" disabled>Next change</button>
    <label><input id="sync" type="checkbox" checked> Sync scrolling</label>
  </header>
  <p id="status" role="status">Loading directory diff...</p>
  <p id="error" role="alert" hidden></p>
  <div id="secret-info" role="dialog" aria-label="Sensitive value" hidden></div>
  <dialog id="discussion" aria-labelledby="discussion-title">
    <h2 id="discussion-title"></h2>
    <div id="discussion-comments"></div>
    <button id="discussion-close" type="button" autofocus>Close</button>
  </dialog>
  <main id="layout">
    <aside id="sidebar" aria-label="Changed files">
      <label class="filter-label" for="filter">Files <span id="file-count"></span></label>
      <input id="filter" type="search" placeholder="Filter by path..." autocomplete="off">
      <nav id="tree" aria-label="Changed file tree"></nav>
    </aside>
    <div id="tree-divider" class="divider" role="separator" aria-label="Resize file tree" aria-orientation="vertical" aria-valuemin="120" aria-valuemax="600" aria-valuenow="220" tabindex="0"></div>
    <section id="file" aria-label="File comparison">
      <div id="file-heading" class="file-heading">
        <strong id="filename">Select a file</strong>
        <div id="find" role="search" hidden>
          <input id="find-text" type="search" placeholder="Find in file (Enter: next, Shift+Enter: previous)" aria-label="Find in file" autocomplete="off">
          <span id="find-count" role="status" aria-live="polite"></span>
          <button id="find-previous" type="button" title="Previous match (Shift+Enter)" aria-label="Previous match">↑</button>
          <button id="find-next" type="button" title="Next match (Enter)" aria-label="Next match">↓</button>
          <button id="find-close" type="button" title="Close (Escape)" aria-label="Close find">✕</button>
        </div>
        <button id="find-open" type="button" title="Find in file (Ctrl+F)">Find</button>
        <button id="edit-open" type="button" title="Edit the working tree at the last clicked or first visible line" disabled${mode === "github" ? " hidden" : ""}>Edit in Place</button>
        <button id="open" type="button" disabled${mode === "github" ? " hidden" : ""}>Open file in editor</button>
      </div>
      <p id="file-status" role="status"></p>
      <div id="side-labels">
        <span id="old-label">HEAD</span>
        <span class="side-controls">
          <button id="pr-description" type="button" aria-controls="pr-details" aria-expanded="false" hidden>PR description</button>
          <a id="pr-link" href="#" target="_blank" rel="noopener noreferrer" hidden>Open on GitHub</a>
          <span id="new-label">${mode === "github" ? "Pull request head" : "Working tree"}</span>
        </span>
      </div>
      <div id="split">
        <div id="old" class="code" tabindex="0" aria-label="Base file"></div>
        <div id="divider" class="divider" role="separator" aria-label="Resize diff sides" aria-orientation="vertical" aria-valuemin="15" aria-valuemax="85" aria-valuenow="50" tabindex="0">
          <svg id="links" aria-hidden="true" preserveAspectRatio="none"></svg>
        </div>
        <div id="new" class="code" tabindex="0" aria-label="${mode === "github" ? "Pull request head" : "Working tree file"}"></div>
        <section id="edit" aria-label="Edit working tree file" hidden>
          <textarea id="edit-text" class="code" aria-label="Working tree text" spellcheck="false" wrap="off"></textarea>
          <div class="edit-actions">
            <button id="edit-save" type="button" title="Ctrl+Enter (Cmd+Enter on macOS)">Save</button>
            <button id="edit-cancel" type="button" title="Escape">Cancel</button>
          </div>
        </section>
        <section id="pr-details" tabindex="-1" aria-labelledby="pr-title" hidden>
          <div class="pr-details-heading">
            <strong id="pr-title"></strong>
            <button id="pr-details-close" type="button">Close</button>
          </div>
          <p id="pr-body"></p>
        </section>
        <div id="overview" role="slider" aria-label="File change overview" aria-orientation="vertical" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-disabled="true" tabindex="-1" title="Removed lines on the left, added lines on the right. Click or use arrow keys to scroll.">
          <svg id="overview-marks" viewBox="0 0 2 10000" preserveAspectRatio="none" aria-hidden="true"><path id="removed-marks"></path><path id="added-marks"></path><path id="removed-comment-marks" class="comment-marks"></path><path id="added-comment-marks" class="comment-marks"></path><path id="old-sensitive-marks" class="sensitive-marks"></path><path id="new-sensitive-marks" class="sensitive-marks"></path></svg>
          <span id="old-window" class="viewport" hidden></span>
          <span id="new-window" class="viewport" hidden></span>
        </div>
      </div>
    </section>
  </main>
  <section id="notes" aria-label="Review notes" hidden>
    <div id="notes-divider" class="divider" role="separator" aria-label="Resize review notes" aria-orientation="horizontal" aria-valuemin="48" aria-valuenow="96" tabindex="0"></div>
    <div class="notes-body">
      <textarea id="notes-text" spellcheck="true" placeholder="Click a line to add a reference, then type a comment."></textarea>
      <div class="notes-actions">
        <button id="notes-copy" type="button">Copy</button>
        <button id="notes-clear" type="button">Clear</button>
      </div>
    </div>
  </section>
  <script nonce="${nonce}" type="module" src="${escape(resources.script)}"></script>
</body>
</html>`;
}
