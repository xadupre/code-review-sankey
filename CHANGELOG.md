# Changelog

All notable changes to Code Review Sankey are documented here.

## [0.1.1] - Unreleased

### Added

- Open public or private GitHub pull requests from the Command Palette. Paste a PR URL without a local checkout, or select a recent open PR or enter its number from a workspace with a GitHub remote.
- Review GitHub patch excerpts side by side with original line numbers. Click inline markers to read review discussions and their replies without leaving VS Code.
- Build and attach a VSIX package automatically when a GitHub release is published.
- Add an icon for the VS Code extension and show it in the README.
- Show the compared directory name in the diff tab title, truncated when too long.

### Fixed

- Update the VSIX packaging dependency to address a security advisory.
- Harden path handling in the webview test server and fix test shutdown on Windows.

## [0.1.0] - 2026-12-02

### Added

- Compare local Git changes against HEAD or the merge base of main.
- Review side-by-side diffs with a file tree, Sankey links, and a change overview.
- Find text in both file versions and open working-tree files in editor tabs.
- Write review notes with clickable file and line references.
- Identify comment-only changes and highlight possible secrets and identifiers.
- Configure custom search expressions and allowlist non-sensitive values.
