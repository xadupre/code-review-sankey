# Code Review Sankey

<img src="media/icon.png" alt="Code Review Sankey icon" width="96">

A VS Code extension for reviewing Git directory changes side by side, with a
file tree, inline highlights, Sankey links, and a clickable change overview.

![Code Review Sankey: file tree, side-by-side diff with Sankey links, overview ruler and review notes](images/screenshot.png)

## Install

Download the `.vsix` file from a [GitHub release](https://github.com/xadupre/code-review-sankey/releases)
and install it with `code --install-extension path/to/package.vsix`.

Run `./install.sh` to build the extension package and install it with
`code --install-extension`, then reload VS Code windows. Requires Node.js 22+,
npm, and the VS Code `code` command. In WSL, install Node.js and npm inside your
Linux distribution; the Windows versions on `PATH` cannot build from the WSL
checkout.

## Run

Run `./start.sh [directory]` to compile the extension and open a VS Code
development window. The optional directory is the workspace to open; by default
the script opens this repository's parent directory. Requires Git, Node.js 22+,
npm, and the VS Code Desktop `code` command.

In the Extension Development Host, right-click a directory in Explorer and
select **Code Review Sankey → Local Changes** or **Changes Since main**. The
same commands are available from the Command Palette. The workspace must be
trusted; untrusted workspaces are not supported.

### Review a GitHub pull request

In a directory comparison, choose **Choose a GitHub pull request...** under
**Compare**. Select a recent open PR or enter its number or URL, even while the
list is loading. The picker uses the compared directory's repository and prefers
its GitHub `origin` remote. You can switch back to local comparisons or choose
another PR in the same panel.

Alternatively, run **Code Review Sankey: Open GitHub Pull Request** from the
Command Palette. Its picker uses the active file's repository when available,
or accepts a `https://github.com/owner/repo/pull/123` URL without a checkout.
Public PRs can be opened without signing in; for a private PR, sign in to
GitHub when prompted with an account that can access it.

Select a changed file to see the side-by-side patch. Click a speech bubble
between the panes to read the review comment and its replies. Above the right
pane, **PR description** shows the full description as Markdown text, and
**Open on GitHub** opens the PR in a browser. The view is read-only and shows
the changed lines and context GitHub returns, not the entire file. Outdated and
file-level comments are not shown as line markers.

## Compare

- **Local changes vs HEAD** includes staged, unstaged, and untracked files.
- **Changes since main (including local)** compares from the merge base of
  `main` and HEAD, including local changes. Uses `origin/main` if needed.
- **GitHub pull request** shows the changes in the selected PR.

The selected directory scopes local comparisons; PR comparisons show the whole
PR. The extension does not fetch or modify your Git state; run `git fetch` to
update `main`. Unsaved editor changes are not included. Renames appear as
deletions and additions; binary files are identified but not displayed.

Press **Ctrl+F** (**Cmd+F** on macOS) or click **Find** to search the open
file (both versions, case-insensitive). **Enter**/**Shift+Enter** (or **F3**)
go to the next/previous match; the count and line are shown next to the box,
and **No matches** when nothing is found. The file filter on the left only
matches paths; press **Enter** there to open the first matching file.

Right-click a file in the tree and choose **Open in New Editor Tab** to open
the working-tree version beside the diff. To stay in the review panel, right-click
a line on the working-tree side and choose **Edit in Place**. The editor starts
at that line. **Save** (Ctrl+Enter, or Cmd+Enter on macOS) writes the local file
and refreshes the diff; **Cancel** or Escape leaves it unchanged. The base and
GitHub PR views are read-only.

Click a line to append its `path:line` reference to the review notes box at the
bottom (`(base)` marks lines of the old version) and type a comment after it.
Double-click a reference in the box to jump back to that line. Drag the bar
above the box to resize it. Notes are kept with the panel; **Copy** puts them on
the clipboard and **Clear** empties the box.

Modified files whose changes are only comments are marked **comments** in the
tree, and comment-only change blocks are dimmed in the overview ruler.
Supported: Python (docstrings count as comments), C/C++, C#, Java,
JavaScript/TypeScript (not JSX), shell, Makefile and PowerShell. Detection is
conservative: whitespace-only changes and anything the lexer is unsure about
are not marked.

Possible secrets and identifiers (passwords, tokens, API keys, private keys,
credentials in URLs, IP and MAC addresses, GUIDs, e-mail addresses) are
highlighted, with a white line in the overview ruler; click one for details.
Loopback, private, link-local and documentation IP addresses get a **!**
because they are usually harmless. Files whose changed
lines contain one are marked **secrets** in the tree. Right-click a highlighted
value and choose **Not Sensitive: Add to Allowlist** to ignore it from then on;
the list is stored in `~/.cache/code-review-sankey/allowlist.json`, or in the
file set by the `codeReviewSankey.allowlistPath` setting.

### Custom search expressions

Click **Search expressions...** in the diff toolbar to add exact text or a
regular expression, or remove an existing expression. Expressions are saved in
VS Code's workspace settings (folder settings in a multi-root workspace, user
settings if no workspace is open). Open diff views refresh automatically.

You can also edit `codeReviewSankey.searchExpressions` in settings:

```json
"codeReviewSankey.searchExpressions": [
  { "expression": "internal.example", "regex": false },
  { "expression": "TASK-\\d+", "regex": true }
]
```

Searches are case-sensitive and run separately on each line. Regex entries use
JavaScript syntax without `/` delimiters; the entire non-empty match is
highlighted. Matches use the same highlighting, details popup, overview marks,
**secrets** file badge and allowlist as built-in detection. As with secrets, file
badges consider only added or removed lines, while the open file highlights both
versions including unchanged context. The existing 10,000-character line limit
also applies to custom searches. Avoid expensive regexes on large diffs.

## Package and test

```sh
npm test
npm run lint
npm run package
code --install-extension code-review-sankey-0.1.1.vsix
```

Tests use temporary Git repositories and Chromium. Install Chromium for browser
tests with `npx playwright install chromium`.

## Releases

See [CHANGELOG.md](CHANGELOG.md) for notable changes. Before releasing, update
the changelog and the version in `package.json` and `package-lock.json`.
Publish a GitHub release for the corresponding Git tag; the release workflow
builds the extension from that tag and attaches the `.vsix` package to the
release, including prereleases. It does not publish to the VS Code Marketplace.
