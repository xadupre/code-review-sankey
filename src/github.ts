import { emptyFile, MAX_BYTES, parsePatch } from "./patch";
import type { DiffEntry, GitHubSnapshot, ReviewDiscussion } from "./types";

export interface PullRequest {
  repository: string;
  number: string;
}

export function githubRepository(remote: string): string | undefined {
  const match =
    /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+)\/?$/i.exec(
      remote,
    );
  const repository = match?.[1]?.replace(/\.git$/i, "");
  if (repository && !/\/(?:\.|\.\.)?$/.test(repository)) return repository;
}

export function parsePullRequestInput(
  input: string,
  repository: string,
): PullRequest {
  const value = input.trim();
  const number = /^#?([1-9]\d*)$/.exec(value)?.[1];
  return number ? { repository, number } : parsePullRequestUrl(value);
}

interface GitHubFile {
  filename: string;
  status: string;
  changes: number;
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

function githubHeaders(token?: string) {
  return {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: "Bearer " + token } : {}),
  };
}

export async function listOpenPullRequests(
  repository: string,
  token?: string,
  signal?: AbortSignal,
  request = fetch,
): Promise<{ number: number; title: string }[]> {
  const response = await request(
    `https://api.github.com/repos/${repository}/pulls?state=open&per_page=100`,
    {
      headers: githubHeaders(token),
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(30_000),
        ...(signal ? [signal] : []),
      ]),
    },
  );
  if (!response.ok) throw new GitHubRequestError(response.status);
  const data: unknown = await response.json();
  if (!Array.isArray(data)) throw new Error("Invalid GitHub API response.");
  return data.filter(
    (item): item is { number: number; title: string } =>
      Number.isSafeInteger(item?.number) &&
      item.number > 0 &&
      typeof item.title === "string",
  );
}

export async function loadPullRequest(
  { repository, number }: PullRequest,
  token?: string,
  request = fetch,
) {
  const endpoint = `https://api.github.com/repos/${repository}/pulls/${number}`;
  const headers = githubHeaders(token);
  async function details() {
    const response = await request(endpoint, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new GitHubRequestError(response.status);
    const data: unknown = await response.json();
    if (
      !data ||
      typeof data !== "object" ||
      !("title" in data) ||
      typeof data.title !== "string" ||
      !("body" in data) ||
      (typeof data.body !== "string" && data.body !== null)
    )
      throw new Error("Invalid GitHub pull request response.");
    return { title: data.title, description: data.body };
  }
  async function getPage<T>(
    resource: "files" | "comments",
    page: number,
    size: number,
  ) {
    const response = await request(
      `${endpoint}/${resource}?per_page=${size}&page=${page}`,
      { headers, redirect: "error", signal: AbortSignal.timeout(30_000) },
    );
    if (!response.ok) throw new GitHubRequestError(response.status);
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error("Invalid GitHub API response.");
    return {
      data: data as T[],
      next: response.headers.get("link")?.includes('rel="next"'),
    };
  }
  async function list<T>(resource: "files" | "comments"): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= 30; page++) {
      const { data, next } = await getPage<T>(resource, page, 100);
      items.push(...data);
      if (!next) return items;
    }
    throw new Error(`This pull request has too many ${resource} to display.`);
  }
  const [metadata, files, comments] = await Promise.all([
    details(),
    list<GitHubFile>("files"),
    list<GitHubComment>("comments"),
  ]);
  const entries = new Map<
    string,
    { entry: DiffEntry; source: GitHubFile; index: number }
  >();
  for (const [index, source] of files.entries()) {
    const status =
      source.status === "added" || source.status === "copied"
        ? "A"
        : source.status === "removed"
          ? "D"
          : "M";
    const entry: DiffEntry = { path: source.filename, status };
    entries.set(entry.path, { entry, source, index });
  }
  const snapshot: GitHubSnapshot = {
    mode: "github",
    directory: `${repository}#${number}`,
    baseLabel: "Pull request base",
    title: metadata.title,
    description: metadata.description,
    url: `https://github.com/${repository}/pull/${number}`,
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
    async loadFile(name: string) {
      const match = entries.get(name);
      if (!match) throw new Error("File is not part of this pull request.");
      const { entry, source, index } = match;
      let patch = source.patch;
      if (!patch && source.changes > 0) {
        // GitHub may omit text patches when the response page is too large.
        const { data } = await getPage<GitHubFile>(
          "files",
          Math.floor(index / 10) + 1,
          10,
        );
        patch = data.find((file) => file.filename === name)?.patch;
      }
      if (!patch)
        return {
          ...emptyFile(entry),
          unavailable:
            "GitHub did not provide a text patch (binary, too large, or no text changes).",
        };
      if (Buffer.byteLength(patch) > MAX_BYTES)
        throw new Error("File patch too large to display (maximum 4 MiB).");
      const file = parsePatch(entry, patch, true);
      const oldLines = new Set(file.oldNumbers);
      const newLines = new Set(file.newNumbers);
      file.discussions = (byPath.get(name) ?? []).filter(({ side, line }) =>
        (side === "old" ? oldLines : newLines).has(line),
      );
      return file;
    },
  };
}
