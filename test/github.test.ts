import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import {
  githubRepository,
  GitHubRequestError,
  listOpenPullRequests,
  loadPullRequest,
  parsePullRequestInput,
  parsePullRequestUrl,
} from "../src/github";
import { DiffRepository } from "../src/git";
import { createRepository, git } from "./helpers";

test("finds GitHub remotes in checkout order with origin first", async (t) => {
  const directory = await createRepository();
  t.after(() => rm(directory, { recursive: true, force: true }));
  await git(
    directory,
    "remote",
    "add",
    "alternate",
    "git@github.com:owner/alternate.git",
  );
  await git(
    directory,
    "remote",
    "add",
    "origin",
    "https://github.com/owner/repo.git",
  );
  const checkout = await DiffRepository.open(directory);
  assert.deepEqual((await checkout.remoteUrls()).map(githubRepository), [
    "owner/repo",
    "owner/alternate",
  ]);
  assert.equal(
    githubRepository("ssh://git@github.com/owner/repo.git"),
    "owner/repo",
  );
  assert.equal(
    githubRepository("https://github.com.example/owner/repo.git"),
    undefined,
  );
  assert.equal(githubRepository("https://github.com/owner/.."), undefined);
});

test("accepts a typed number before suggestions arrive and preserves full URLs", async () => {
  const repository = "owner/repo";
  const controller = new AbortController();
  let finish!: (response: Response) => void;
  const pulls = listOpenPullRequests(
    repository,
    undefined,
    controller.signal,
    async (input, options) => {
      assert.equal(
        String(input),
        "https://api.github.com/repos/owner/repo/pulls?state=open&per_page=100",
      );
      assert.equal(options?.redirect, "error");
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  );
  assert.deepEqual(parsePullRequestInput(" 17 ", repository), {
    repository,
    number: "17",
  });
  assert.deepEqual(parsePullRequestInput("#18", repository), {
    repository,
    number: "18",
  });
  assert.throws(() => parsePullRequestInput("0", repository));
  assert.deepEqual(
    parsePullRequestInput(
      "https://github.com/elsewhere/other/pull/9",
      repository,
    ),
    {
      repository: "elsewhere/other",
      number: "9",
    },
  );
  finish(Response.json([{ number: 22, title: "A reviewed change" }]));
  assert.deepEqual(await pulls, [{ number: 22, title: "A reviewed change" }]);
});

test("accepts GitHub PR URLs (including the Files changed tab)", () => {
  assert.deepEqual(
    parsePullRequestUrl(" https://github.com/owner/repo/pull/9/files "),
    {
      repository: "owner/repo",
      number: "9",
    },
  );
  for (const url of [
    "https://github.com.evil.example/owner/repo/pull/9",
    "https://github.com/owner/../pull/9",
    "https://github.com/owner/repo/issues/9",
  ])
    assert.throws(() => parsePullRequestUrl(url), /GitHub pull request URL/);
});

test("loads paginated files and discussions with true hunk line numbers", async () => {
  const pr = parsePullRequestUrl("https://github.com/owner/repo/pull/9");
  const file = {
    filename: "file.txt",
    status: "modified",
    changes: 3,
  };
  const baseComment = {
    path: file.filename,
    user: { login: "reviewer" },
    body: "Check this",
  };
  const endpoints: string[] = [];
  const result = await loadPullRequest(pr, undefined, async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    const route = `${url.pathname}?${url.searchParams.get("page")}:${url.searchParams.get("per_page")}`;
    endpoints.push(route);
    switch (route) {
      case "/repos/owner/repo/pulls/9?null:null":
        return Response.json({
          title: "Improve review",
          body: "First line\n\nFull description",
        });
      case "/repos/owner/repo/pulls/9/files?1:100":
        return Response.json([file], {
          headers: { Link: '<https://api.github.com/>; rel="next"' },
        });
      case "/repos/owner/repo/pulls/9/files?2:100":
        return Response.json([
          { filename: "asset.bin", status: "added", changes: 0 },
        ]);
      case "/repos/owner/repo/pulls/9/files?1:10":
        return Response.json([
          {
            ...file,
            patch:
              "@@ -11 +11 @@\n-old\n+new\n@@ -40 +40,2 @@\n context\n+extra",
          },
        ]);
      case "/repos/owner/repo/pulls/9/comments?1:100":
        return Response.json([
          { ...baseComment, id: 2, in_reply_to_id: 1, body: "Reply" },
          { ...baseComment, id: 1, side: "RIGHT", line: 41 },
          { ...baseComment, id: 3, side: "LEFT", line: 11 },
          { ...baseComment, id: 4, side: "RIGHT", line: null },
          { ...baseComment, id: 5, side: "RIGHT", line: 12 },
          {
            ...baseComment,
            id: 6,
            side: "RIGHT",
            line: 41,
            subject_type: "file",
          },
        ]);
      default:
        throw new Error(`Unexpected endpoint: ${route}`);
    }
  });
  assert.equal(endpoints.length, 4);
  assert.equal(result.snapshot.title, "Improve review");
  assert.equal(result.snapshot.description, "First line\n\nFull description");
  assert.equal(result.snapshot.url, "https://github.com/owner/repo/pull/9");
  assert.deepEqual(result.snapshot.files, [
    { path: "file.txt", status: "M" },
    { path: "asset.bin", status: "A" },
  ]);
  const diff = await result.loadFile("file.txt");
  assert.deepEqual(diff.oldNumbers, [11, 40]);
  assert.deepEqual(diff.newNumbers, [11, 40, 41]);
  assert.deepEqual(diff.changes, [
    { oldStart: 0, oldCount: 1, newStart: 0, newCount: 1 },
    { oldStart: 2, oldCount: 0, newStart: 2, newCount: 1 },
  ]);
  assert.deepEqual(diff.discussions, [
    {
      side: "new",
      line: 41,
      comments: [
        { author: "reviewer", body: "Check this" },
        { author: "reviewer", body: "Reply" },
      ],
    },
    {
      side: "old",
      line: 11,
      comments: [{ author: "reviewer", body: "Check this" }],
    },
  ]);
  assert.match(
    (await result.loadFile("asset.bin")).unavailable!,
    /did not provide/,
  );
  assert.equal(endpoints.length, 5);
});

test("accepts empty PR descriptions and rejects invalid metadata", async () => {
  const pr = parsePullRequestUrl("https://github.com/owner/repo/pull/9");
  const load = (metadata: unknown) =>
    loadPullRequest(pr, undefined, async (input) =>
      Response.json(
        new URL(String(input)).pathname.endsWith("/9") ? metadata : [],
      ),
    );
  assert.equal(
    (await load({ title: "No description", body: null })).snapshot.description,
    null,
  );
  await assert.rejects(
    load({ title: "Invalid", body: 42 }),
    /Invalid GitHub pull request response/,
  );
  await assert.rejects(
    loadPullRequest(pr, undefined, async (input) =>
      new URL(String(input)).pathname.endsWith("/9")
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : Response.json([]),
    ),
    (error: unknown) =>
      error instanceof GitHubRequestError && error.status === 404,
  );
});
