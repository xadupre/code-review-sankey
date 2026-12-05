import { emptyFile, MAX_BYTES, parsePatch } from "./patch";
import type { DiffEntry, GitHubSnapshot, ReviewDiscussion } from "./types";

interface PullRequest {
  repository: string;
  number: string;
}

interface GitHubFile {
  filename: string;
  status: string;
  patch?: string;
}

interface GitHubComment {
  id: number;
  in_reply_to_id?: number | null;
  path: string;
  line: number | null;
  side: "LEFT" | "RIGHT";
  subject_type?: "line" | "file";
  body: string;
  user: { login: string } | null;
}

export function parsePullRequestUrl(input: string): PullRequest {
  const match =
    /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?:\/files|\/commits|\/checks)?\/?(?:[?#].*)?$/i.exec(
      input.trim(),
    );
  if (!match || match[1]!.endsWith("/.") || match[1]!.endsWith("/.."))
    throw new Error(
      "Enter a GitHub pull request URL, such as https://github.com/owner/repo/pull/123.",
    );
  return { repository: match[1]!, number: match[2]! };
}

export class GitHubRequestError extends Error {
  constructor(readonly status: number) {
    super(
      status === 404
        ? "Pull request not found or your GitHub account does not have access."
        : `GitHub could not load the pull request (HTTP ${status}).`,
    );
  }
}

export async function loadPullRequest(
  { repository, number }: PullRequest,
  token?: string,
  request = fetch,
) {
  const endpoint = `https://api.github.com/repos/${repository}/pulls/${number}`;
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: "Bearer " + token } : {}),
  };
  async function list<T>(resource: "files" | "comments"): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= 30; page++) {
      const response = await request(
        `${endpoint}/${resource}?per_page=100&page=${page}`,
        { headers, redirect: "error", signal: AbortSignal.timeout(30_000) },
      );
      if (!response.ok) throw new GitHubRequestError(response.status);
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error("Invalid GitHub API response.");
      items.push(...data);
      if (!response.headers.get("link")?.includes('rel="next"')) return items;
    }
    throw new Error(`This pull request has too many ${resource} to display.`);
  }
  const [files, comments] = await Promise.all([
    list<GitHubFile>("files"),
    list<GitHubComment>("comments"),
  ]);
  const entries = new Map<string, { entry: DiffEntry; source: GitHubFile }>();
  for (const source of files) {
    const status =
      source.status === "added" || source.status === "copied"
        ? "A"
        : source.status === "removed"
          ? "D"
          : "M";
    const entry: DiffEntry = { path: source.filename, status };
    entries.set(entry.path, { entry, source });
  }
  const snapshot: GitHubSnapshot = {
    mode: "github",
    directory: `${repository}#${number}`,
    baseLabel: "Pull request base",
    files: [...entries.values()].map(({ entry }) => entry),
  };

  const threads = new Map<number, ReviewDiscussion>();
  const byPath = new Map<string, ReviewDiscussion[]>();
  for (const comment of comments) {
    if (
      comment.in_reply_to_id != null ||
      comment.subject_type === "file" ||
      comment.line === null ||
      !Number.isSafeInteger(comment.line) ||
      comment.line < 1 ||
      (comment.side !== "LEFT" && comment.side !== "RIGHT")
    )
      continue;
    const side = comment.side === "LEFT" ? "old" : "new";
    const thread: ReviewDiscussion = { side, line: comment.line, comments: [] };
    threads.set(comment.id, thread);
    let anchors = byPath.get(comment.path);
    if (!anchors) byPath.set(comment.path, (anchors = []));
    anchors.push(thread);
  }
  for (const comment of comments) {
    const thread = threads.get(comment.in_reply_to_id ?? comment.id);
    if (thread) {
      const item = {
        author: comment.user?.login ?? "Ghost",
        body: comment.body,
      };
      if (comment.in_reply_to_id == null) thread.comments.unshift(item);
      else thread.comments.push(item);
    }
  }

  return {
    snapshot,
    loadFile(name: string) {
      const match = entries.get(name);
      if (!match) throw new Error("File is not part of this pull request.");
      const { entry, source } = match;
      if (!source.patch)
        return {
          ...emptyFile(entry),
          unavailable:
            "GitHub did not provide a text patch (binary, too large, or no text changes).",
        };
      if (Buffer.byteLength(source.patch) > MAX_BYTES)
        throw new Error("File patch too large to display (maximum 4 MiB).");
      const file = parsePatch(entry, source.patch, true);
      const oldLines = new Set(file.oldNumbers);
      const newLines = new Set(file.newNumbers);
      file.discussions = (byPath.get(name) ?? []).filter(({ side, line }) =>
        (side === "old" ? oldLines : newLines).has(line),
      );
      return file;
    },
  };
}
