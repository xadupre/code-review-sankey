import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPullRequest, parsePullRequestUrl } from "../src/github";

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
    patch: "@@ -11 +11 @@\n-old\n+new\n@@ -40 +40,2 @@\n context\n+extra",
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
    assert.equal(url.searchParams.get("per_page"), "100");
    const route = `${url.pathname}?${url.searchParams.get("page")}`;
    endpoints.push(route);
    switch (route) {
      case "/repos/owner/repo/pulls/9/files?1":
        return Response.json([file], {
          headers: { Link: '<https://api.github.com/>; rel="next"' },
        });
      case "/repos/owner/repo/pulls/9/files?2":
        return Response.json([{ filename: "asset.bin", status: "added" }]);
      case "/repos/owner/repo/pulls/9/comments?1":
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
  assert.equal(endpoints.length, 3);
  assert.deepEqual(result.snapshot.files, [
    { path: "file.txt", status: "M" },
    { path: "asset.bin", status: "A" },
  ]);
  const diff = result.loadFile("file.txt");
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
  assert.match(result.loadFile("asset.bin").unavailable!, /did not provide/);
});
