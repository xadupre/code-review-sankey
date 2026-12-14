import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "node:test";
import { chromium, type Browser } from "playwright";
import { DiffRepository } from "../src/git";
import {
  githubRepository,
  loadPullRequest,
  parsePullRequestUrl,
  type PullRequest,
} from "../src/github";
import { renderHtml } from "../src/render";
import { compileSearchExpressions } from "../src/search-expressions";
import type { DiffMode, DiffSnapshot, GitHubSnapshot } from "../src/types";
import { commit, createRepository, git, write } from "./helpers";

test("Sankey webview loads real Git diffs, navigates, scrolls, resizes and switches modes", async (t) => {
  const progress = (stage: string) => {
    const file = process.env.WEBVIEW_TEST_DIAGNOSTICS;
    if (file) appendFileSync(file, `webview: ${stage}\n`);
  };
  progress("creating repository");
  const directory = await createRepository();
  const resources: {
    browser?: Browser;
    server?: ReturnType<typeof createServer>;
  } = {};
  t.after(async () => {
    try {
      try {
        progress("closing browser");
        await resources.browser?.close();
        progress("browser closed");
      } finally {
        progress("closing server");
        const server = resources.server;
        if (server) {
          await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
        }
        progress("server closed");
      }
    } finally {
      progress("removing repository");
      await rm(directory, { recursive: true, force: true });
      progress("repository removed");
    }
  });
  const lines = Array.from({ length: 240 }, (_, index) => `line ${index + 1}`);
  await write(directory, "src/code.txt", `${lines.join("\n")}\n`);
  await write(directory, "src/doc.py", "x = 1  # old\n");
  await commit(directory);
  await git(directory, "switch", "-c", "feature");
  await write(directory, "branch.txt", "committed on branch\n");
  await commit(directory);
  const changed = [...lines];
  changed.splice(10, 1, "changed line");
  changed.splice(100, 1, "first inserted", "second inserted", "third inserted");
  changed.splice(200, 1, 'password = "hunter22" # host 10.0.0.1');
  await write(directory, "src/code.txt", `${changed.join("\n")}\n`);
  await write(directory, "src/doc.py", "x = 1  # new\n");
  await write(directory, "unsafe.txt", "<img src=x onerror=alert(1)>\n");
  await write(directory, "new.bin", Buffer.from([0, 1, 2]));
  await git(
    directory,
    "remote",
    "add",
    "origin",
    "https://github.com/owner/repo.git",
  );
  const repository = await DiffRepository.open(directory);
  progress("starting server");
  const server = createServer((request, response) => {
    void (async () => {
      let asset: { name: string; contentType: string } | undefined;
      switch (request.url) {
        case "/app.js":
          asset = { name: "app.js", contentType: "text/javascript" };
          break;
        case "/diff.js":
          asset = { name: "diff.js", contentType: "text/javascript" };
          break;
        case "/app.css":
          asset = { name: "app.css", contentType: "text/css" };
          break;
      }
      if (request.url === "/" || request.url === "/github") {
        response.setHeader("Content-Type", "text/html");
        response.end(
          renderHtml(
            {
              script: `${origin}/app.js`,
              style: `${origin}/app.css`,
              cspSource: origin,
            },
            request.url === "/github" ? "github" : "local",
          ),
        );
      } else if (request.url === "/pending") {
        response.writeHead(200, { "Content-Type": "text/html" });
        response.write("pending");
      } else if (asset) {
        response.setHeader("Content-Type", asset.contentType);
        response.end(
          await readFile(path.join(process.cwd(), "media", asset.name)),
        );
      } else {
        response.writeHead(404);
        response.end();
      }
    })().catch((error: unknown) => {
      response.writeHead(500);
      response.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  resources.server = server;
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  for (const [name, contentType] of [
    ["app.js", "text/javascript"],
    ["diff.js", "text/javascript"],
    ["app.css", "text/css"],
  ] as const) {
    const response = await fetch(`${origin}/${name}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), contentType);
    assert.equal(
      await response.text(),
      await readFile(path.join(process.cwd(), "media", name), "utf8"),
    );
  }
  for (const url of ["/package.json", "/%2e%2e%2fpackage.json"]) {
    assert.equal((await fetch(`${origin}${url}`)).status, 404);
  }
  progress("launching browser");
  const browser = await chromium.launch({ headless: true });
  resources.browser = browser;
  progress("creating page");
  const page = await browser.newPage({
    viewport: { width: 1400, height: 900 },
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  let snapshot: DiffSnapshot;
  let pullRequest: Awaited<ReturnType<typeof loadPullRequest>> | undefined;
  let selectedPullRequest = parsePullRequestUrl(
    "https://github.com/owner/repo/pull/9",
  );
  let nextPullRequest: PullRequest | undefined;
  let pickerRequests = 0;
  let pausePicker: Promise<void> | undefined;
  const opened: { path: string; line: number }[] = [];
  let shownFile: { path: string; requestId: number } | undefined;
  let nextSaveError: string | undefined;
  const openedPullRequests: string[] = [];
  const copied: string[] = [];
  const description = [
    "# Details",
    "",
    "Full description",
    "<img src=x onerror=alert(1)>",
    ...Array.from(
      { length: 100 },
      (_, index) => `Description line ${index + 1}`,
    ),
  ].join("\n");
  let expressionEdits = 0;
  let nextExpressions: { expression: string; regex: boolean }[] = [];
  await page.exposeFunction(
    "hostMessage",
    async (message: {
      type: string;
      requestId: number;
      mode: DiffMode;
      path: string;
      text: string;
      url: string;
      line: number;
      fileRequestId: number;
    }) => {
      let response: object;
      try {
        if (message.type === "list") {
          let currentSnapshot: DiffSnapshot | GitHubSnapshot;
          if (message.mode === "github") {
            pullRequest = await loadPullRequest(
              selectedPullRequest,
              undefined,
              async (input) => {
                const url = new URL(String(input));
                if (/\/pulls\/\d+$/.test(url.pathname))
                  return Response.json({
                    title: `Improve review #${selectedPullRequest.number}`,
                    body:
                      selectedPullRequest.number === "10" ? null : description,
                  });
                return Response.json(
                  url.pathname.endsWith("/files")
                    ? [
                        {
                          filename: "review.txt",
                          status: "modified",
                          patch: "@@ -30 +30 @@\n-before\n+after",
                        },
                        { filename: "no-patch.bin", status: "added" },
                      ]
                    : [
                        {
                          id: 1,
                          path: "review.txt",
                          line: 30,
                          side: "RIGHT",
                          user: { login: "reviewer" },
                          body: "<img src=x onerror=alert(1)>",
                        },
                        {
                          id: 2,
                          in_reply_to_id: 1,
                          user: { login: "author" },
                          body: "Fixed in the next commit",
                        },
                      ],
                );
              },
            );
            currentSnapshot = pullRequest.snapshot;
          } else {
            snapshot = await repository.snapshot(message.mode);
            pullRequest = undefined;
            currentSnapshot = snapshot;
          }
          response = {
            type: "list",
            requestId: message.requestId,
            snapshot: currentSnapshot,
          };
        } else if (message.type === "choosePullRequest") {
          pickerRequests++;
          await page.evaluate(
            (count) => Reflect.set(window, "pickerStarted", count),
            pickerRequests,
          );
          await pausePicker;
          const remote = (await repository.remoteUrls())
            .map(githubRepository)
            .find(Boolean);
          if (!remote)
            throw new Error(
              "The compared repository has no github.com remote.",
            );
          assert.equal(remote, "owner/repo");
          if (nextPullRequest) selectedPullRequest = nextPullRequest;
          response = {
            type: "pullRequest",
            requestId: message.requestId,
            pr: nextPullRequest
              ? `${nextPullRequest.repository}#${nextPullRequest.number}`
              : null,
          };
        } else if (message.type === "file") {
          const file = pullRequest
            ? await pullRequest.loadFile(message.path)
            : await repository.loadFile(snapshot, message.path);
          shownFile = { path: file.path, requestId: message.requestId };
          response = { type: "file", requestId: message.requestId, file };
        } else if (message.type === "saveFile") {
          assert.ok(shownFile);
          assert.equal(message.fileRequestId, shownFile.requestId);
          if (nextSaveError) {
            const error = nextSaveError;
            nextSaveError = undefined;
            throw new Error(error);
          }
          await write(directory, shownFile.path, message.text);
          response = { type: "fileSaved", requestId: message.requestId };
        } else if (message.type === "expressions") {
          expressionEdits++;
          repository.expressions = compileSearchExpressions(nextExpressions);
          response = { type: "refresh" };
        } else if (message.type === "copy") {
          copied.push(message.text);
          return;
        } else if (message.type === "openPullRequest") {
          openedPullRequests.push(message.url);
          await page.evaluate(
            (count) => Reflect.set(window, "openedPullRequests", count),
            openedPullRequests.length,
          );
          return;
        } else {
          opened.push({ path: message.path, line: message.line });
          return;
        }
      } catch (error) {
        response = {
          type: "error",
          requestId: message.requestId,
          error: String(error),
        };
      }
      await page.evaluate(
        ({ data, count, isPicker }) => {
          if (isPicker) Reflect.set(window, "pickerResponses", count);
          window.dispatchEvent(new MessageEvent("message", { data }));
        },
        {
          data: response,
          count: pickerRequests,
          isPicker: message.type === "choosePullRequest",
        },
      );
    },
  );
  await page.addInitScript(() => {
    Object.assign(window, {
      acquireVsCodeApi: () => ({
        getState: () => {
          const value = sessionStorage.getItem("test-state");
          return value ? JSON.parse(value) : undefined;
        },
        setState: (value: unknown) =>
          sessionStorage.setItem("test-state", JSON.stringify(value)),
        postMessage: (message: unknown) => {
          const host = Reflect.get(window, "hostMessage") as (
            message: unknown,
          ) => Promise<void>;
          void host(message);
        },
      }),
    });
  });
  progress("loading page");
  await page.goto(origin);
  progress("testing highlights and search");
  await page.locator('#tree button[data-path="src/code.txt"]').click();
  await page.waitForFunction(
    () => document.querySelectorAll("#new .line").length === 242,
  );
  assert.equal(await page.locator("#old .removed").count(), 3);
  assert.equal(await page.locator("#new .added").count(), 5);
  await page.waitForFunction(() => !!document.querySelector("#links path"));
  const hovered = page.locator("#new .added").first();
  const block = await hovered.getAttribute("data-change");
  await hovered.hover();
  await page.waitForFunction(() => !!document.querySelector("#links .hover"));
  assert.ok((await page.locator("#old .removed.hover").count()) > 0);
  assert.equal(
    await page.locator("#new .line.hover").count(),
    await page.locator(`#new .line[data-change="${block}"]`).count(),
  );
  await page.locator("#side-labels").hover();
  assert.equal(await page.locator(".line.hover").count(), 0);
  assert.ok((await page.locator("#old mark").count()) > 0);
  assert.ok(await page.locator("#added-marks").getAttribute("d"));
  assert.deepEqual(
    await page
      .locator("#new .sensitive")
      .evaluateAll((items) => items.map((item) => item.textContent)),
    ["hunter22", "10.0.0.1"],
  );
  assert.equal(
    await page.locator("#new .sensitive.reserved").textContent(),
    "10.0.0.1",
  );
  assert.equal(
    await page
      .locator("#new .sensitive.reserved")
      .evaluate((element) => getComputedStyle(element, "::after").content),
    '"!"',
  );
  assert.ok(await page.locator("#new-sensitive-marks").getAttribute("d"));
  assert.deepEqual(
    JSON.parse(
      (await page
        .locator("#new .sensitive")
        .first()
        .getAttribute("data-vscode-context"))!,
    ),
    {
      webviewSection: "sensitive",
      sensitiveValue: "hunter22",
      preventDefaultContextMenuItems: true,
    },
  );
  assert.equal(
    await page.locator("#old-sensitive-marks").getAttribute("d"),
    "",
  );
  assert.equal(
    await page.locator("#added-comment-marks").getAttribute("d"),
    "",
  );
  await page.keyboard.press("Control+f");
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "find-text",
  );
  await page.keyboard.type("INSERTED");
  assert.equal(
    await page.locator("#find-count").textContent(),
    "1 of 3 (working tree line 101)",
  );
  await page.keyboard.press("Enter");
  assert.equal(
    await page.locator("#find-count").textContent(),
    "2 of 3 (working tree line 102)",
  );
  assert.ok(
    (await page.locator("#new").evaluate((element) => element.scrollTop)) >
      1500,
  );
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.press("Shift+Enter");
  assert.match((await page.locator("#find-count").textContent())!, /^3 of 3/);
  assert.equal(
    await page.evaluate(
      () =>
        (CSS.highlights as unknown as Map<string, Set<Range>>).get("find")
          ?.size,
    ),
    3,
  );
  await page.locator("#find-text").fill("line 1");
  assert.match(
    (await page.locator("#find-count").textContent())!,
    /^1 of \d+ \(base line 1\)/,
  );
  await page.locator("#find-text").fill("e");
  for (let i = 0; i < 21; i++) await page.keyboard.press("Enter");
  const currentLeft = () =>
    page.evaluate(
      () =>
        [
          ...(CSS.highlights as unknown as Map<string, Set<Range>>).get(
            "find-current",
          )!,
        ][0]!.getBoundingClientRect().left,
    );
  assert.match(
    (await page.locator("#find-count").textContent())!,
    /^22 of \d+ \(working tree line 11\)/,
  );
  const firstLeft = await currentLeft();
  await page.keyboard.press("Enter");
  assert.match(
    (await page.locator("#find-count").textContent())!,
    /^23 of \d+ \(working tree line 11\)/,
  );
  assert.ok((await currentLeft()) > firstLeft);
  await page.locator("#find-text").fill("not in this file");
  assert.equal(await page.locator("#find-count").textContent(), "No matches");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#find").isHidden(), true);
  assert.equal(
    await page.evaluate(
      () => (CSS.highlights as unknown as Map<string, unknown>).size,
    ),
    0,
  );
  await page.locator("#new").evaluate((element) => (element.scrollTop = 0));
  progress("testing navigation and scrolling");
  await page.locator("#next").click();
  assert.equal(
    await page.locator("#file-status").textContent(),
    "Change 1 of 3",
  );
  await page.locator("#next").click();
  assert.equal(
    await page.locator("#file-status").textContent(),
    "Change 2 of 3",
  );
  await page.waitForFunction(
    () => document.getElementById("new")!.scrollTop > 1000,
  );
  const scrolled = await page
    .locator("#new")
    .evaluate((element) => element.scrollTop);
  await page.evaluate(() => {
    const flags = { emptied: false };
    Reflect.set(window, "flags", flags);
    new MutationObserver(() => {
      if (
        !document.querySelector("#new .line") ||
        !document.querySelector("#tree button")
      )
        flags.emptied = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
  nextExpressions = [{ expression: "third inserted", regex: false }];
  await page.locator("#expressions").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#new .sensitive")?.textContent ===
      "third inserted",
  );
  assert.equal(
    await page.locator("#new").evaluate((element) => element.scrollTop),
    scrolled,
  );
  assert.equal(
    await page.locator("#file-status").textContent(),
    "Change 2 of 3",
  );
  assert.equal(
    await page.evaluate(
      () => (Reflect.get(window, "flags") as { emptied: boolean }).emptied,
    ),
    false,
  );
  nextExpressions = [];
  await page.locator("#expressions").click();
  await page.waitForFunction(
    () =>
      !Array.from(document.querySelectorAll("#new .sensitive")).some(
        (item) => item.textContent === "third inserted",
      ),
  );
  await page.locator("#overview").focus();
  await page.keyboard.press("End");
  await page.waitForFunction(() => {
    const pane = document.getElementById("new")!;
    return pane.scrollTop >= pane.scrollHeight - pane.clientHeight - 1;
  });
  await page.keyboard.press("Home");
  await page.waitForFunction(
    () => document.getElementById("new")!.scrollTop === 0,
  );
  await page.locator("#new").evaluate((element) => {
    element.scrollTop = 500;
  });
  await page.waitForFunction(
    () => document.getElementById("old")!.scrollTop > 400,
  );
  await page.locator("#sync").uncheck();
  const oldTop = await page
    .locator("#old")
    .evaluate((element) => element.scrollTop);
  await page.locator("#new").evaluate((element) => {
    element.scrollTop += 200;
  });
  await page.waitForTimeout(100);
  assert.equal(
    await page.locator("#old").evaluate((element) => element.scrollTop),
    oldTop,
  );
  await page.locator("#divider").focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(
    await page.locator("#divider").getAttribute("aria-valuenow"),
    "53",
  );
  await page.locator("#tree-divider").focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(
    await page
      .locator("#sidebar")
      .evaluate((element) => element.getBoundingClientRect().width),
    240,
  );
  await page.locator("#new .sensitive.reserved").click();
  progress("testing notes");
  assert.match(
    (await page.locator("#secret-info").textContent())!,
    /Possible IP address10\.0\.0\.1! This is a private network address/,
  );
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#secret-info").isHidden(), true);
  assert.deepEqual(
    JSON.parse(
      (await page
        .locator('#tree button[data-path="src/code.txt"]')
        .getAttribute("data-vscode-context"))!,
    ),
    {
      webviewSection: "file",
      filePath: "src/code.txt",
      fileOpenable: true,
      preventDefaultContextMenuItems: true,
    },
  );
  assert.equal(await page.locator("#notes").isHidden(), true);
  await page.locator('#new .line[data-line="11"] .line-code').click();
  await page.keyboard.type("why this change?");
  await page.locator('#old .line[data-line="12"] .line-code').click();
  await page.keyboard.type("keep this");
  assert.equal(
    await page.locator("#notes-text").inputValue(),
    "src/code.txt:11 why this change?\nsrc/code.txt:12 (base) keep this",
  );
  const notesHeight = () =>
    page
      .locator("#notes-text")
      .evaluate((element) => element.getBoundingClientRect().height);
  assert.equal(await notesHeight(), 96);
  await page.locator("#notes-divider").focus();
  await page.keyboard.press("ArrowUp");
  assert.equal(await notesHeight(), 112);
  const handle = (await page.locator("#notes-divider").boundingBox())!;
  await page.mouse.move(handle.x + 20, handle.y + 3);
  await page.mouse.down();
  await page.mouse.move(handle.x + 20, handle.y - 47);
  await page.mouse.up();
  assert.equal(await notesHeight(), 162);
  await page.locator("#notes-copy").click();
  await page.waitForTimeout(100);
  assert.deepEqual(copied, [
    "src/code.txt:11 why this change?\nsrc/code.txt:12 (base) keep this",
  ]);
  await page.locator('#tree button[data-path="new.bin"]').click();
  await page.waitForFunction(
    () => document.getElementById("filename")!.textContent === "new.bin",
  );
  await page.locator("#notes-text").evaluate((element: HTMLTextAreaElement) => {
    const position = element.value.indexOf("(base)");
    element.setSelectionRange(position, position);
    element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  await page.locator('#old .line.goto[data-line="12"]').waitFor();
  assert.equal(await page.locator("#filename").textContent(), "src/code.txt");
  assert.equal(
    await page.locator("#old").evaluate((element) => element.scrollTop),
    8 * 22,
  );
  await page.locator("#new").evaluate((element) => (element.scrollTop = 0));
  await page.locator("#notes-text").dblclick({ position: { x: 30, y: 10 } });
  await page.locator('#new .line.goto[data-line="11"]').waitFor();
  assert.equal(
    await page.locator("#new").evaluate((element) => element.scrollTop),
    7 * 22,
  );
  await page.locator("#open").click();
  await page.waitForFunction(
    () => document.getElementById("filename")!.textContent === "src/code.txt",
  );
  assert.deepEqual(opened, [{ path: "src/code.txt", line: 11 }]);

  progress("testing in-place editing");
  const editContext = JSON.parse(
    (await page
      .locator('#new .line[data-line="101"]')
      .getAttribute("data-vscode-context"))!,
  );
  assert.equal(editContext.fileEditable, true);
  await page.evaluate(({ filePath, fileLine }) => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "editLine", path: filePath, line: fileLine },
      }),
    );
  }, editContext);
  const editor = page.locator("#edit-text");
  await editor.waitFor();
  assert.equal(
    await editor.evaluate((input) => document.activeElement === input),
    true,
  );
  assert.equal(
    await editor.evaluate(
      (input: HTMLTextAreaElement) =>
        input.value.slice(0, input.selectionStart).split("\n").length,
    ),
    101,
  );
  await page.keyboard.type("cancelled ");
  await page.keyboard.press("Escape");
  await editor.waitFor({ state: "hidden" });
  const original = `${changed.join("\n")}\n`;
  assert.equal(
    await readFile(path.join(directory, "src/code.txt"), "utf8"),
    original,
  );
  await page.locator("#edit-open").click();
  assert.equal(
    await editor.evaluate(
      (input: HTMLTextAreaElement) =>
        input.value.slice(0, input.selectionStart).split("\n").length,
    ),
    11,
  );
  const edited = original.replace(
    "changed line\n",
    "edited here\nanother line\n",
  );
  await editor.fill(edited);
  nextSaveError = "The file changed on disk.";
  await editor.press("Control+Enter");
  await page.locator("#error").waitFor();
  assert.match(
    (await page.locator("#error").textContent())!,
    /changed on disk/,
  );
  assert.equal(await editor.inputValue(), edited);
  await page.locator("#edit-save").click();
  await page.waitForFunction(
    () =>
      document.querySelector('#new .line[data-line="11"] .line-code')
        ?.textContent === "edited here",
  );
  assert.equal(
    await readFile(path.join(directory, "src/code.txt"), "utf8"),
    edited,
  );
  assert.equal(await editor.isHidden(), true);
  assert.equal(opened.length, 1);
  assert.equal(
    await page.locator("#notes-text").inputValue(),
    "src/code.txt:11 why this change?\nsrc/code.txt:12 (base) keep this",
  );

  await page.locator("#filter").fill("unsafe");
  progress("testing filtering and search expressions");
  assert.equal(await page.locator("#tree button").count(), 1);
  await page.locator("#filter").press("Enter");
  await page.waitForFunction(
    () =>
      document.querySelector("#new .line-code")?.textContent ===
      "<img src=x onerror=alert(1)>",
  );
  assert.equal(await page.locator("#new img").count(), 0);
  nextExpressions = [{ expression: "<img src=x", regex: false }];
  await page.locator("#expressions").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#new .sensitive")?.textContent === "<img src=x",
  );
  assert.equal(expressionEdits, 3);
  assert.equal(
    await page
      .locator('#tree button[data-path="unsafe.txt"] .sensitive-file')
      .count(),
    1,
  );
  await page.locator("#new .sensitive").click();
  assert.match(
    (await page.locator("#secret-info").textContent())!,
    /Search text: <img src=x/,
  );
  await page.waitForFunction(
    () => !!document.getElementById("new-sensitive-marks")!.getAttribute("d"),
  );
  assert.equal(await page.locator("#new img").count(), 0);
  nextExpressions = [];
  await page.locator("#expressions").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#new .line-code")?.textContent ===
        "<img src=x onerror=alert(1)>" &&
      !document.querySelector("#new .sensitive"),
  );
  assert.equal(expressionEdits, 4);
  await page.locator("#filter").fill("");
  await page.locator('#tree button[data-path="new.bin"]').click();
  await page.waitForFunction(() =>
    document.getElementById("file-status")!.textContent!.startsWith("Binary"),
  );
  assert.equal(await page.locator("#tree .comment-only").count(), 1);
  assert.deepEqual(
    await page
      .locator("#tree button:has(.sensitive-file)")
      .evaluateAll((items) => items.map((item) => item.dataset.path)),
    ["src/code.txt"],
  );
  await page.locator('#tree button[data-path="src/doc.py"]').click();
  await page.waitForFunction(() =>
    document
      .getElementById("file-status")!
      .textContent!.includes("Only comments changed"),
  );
  await page.waitForFunction(
    () => !!document.getElementById("added-comment-marks")!.getAttribute("d"),
  );
  assert.equal(await page.locator("#added-marks").getAttribute("d"), "");
  await page.locator("#mode").selectOption("main");
  progress("testing mode switching and errors");
  await page.locator('#tree button[data-path="branch.txt"]').waitFor();
  assert.match((await page.locator("#old-label").textContent())!, /merge-base/);
  await page.locator("#mode").selectOption("local");
  await page.waitForFunction(
    () => document.querySelectorAll("#tree button").length === 4,
  );
  await write(directory, "new.bin", Buffer.from([0xff]));
  await page.locator('#tree button[data-path="new.bin"]').click();
  await page.locator("#error").waitFor({ state: "visible" });
  assert.match((await page.locator("#error").textContent())!, /UTF-8/);
  await write(directory, "new.bin", Buffer.from([0, 1, 2]));

  progress("testing PR selection in Compare");
  await page.locator("#mode").selectOption("choose-github");
  await page.waitForFunction(
    () => Reflect.get(window, "pickerResponses") === 1,
  );
  assert.equal(await page.locator("#mode").inputValue(), "local");
  assert.equal(
    await page.locator('#tree button[data-path="src/doc.py"]').count(),
    1,
  );

  nextPullRequest = parsePullRequestUrl("https://github.com/owner/repo/pull/9");
  await page.locator("#mode").selectOption("choose-github");
  await page.waitForFunction(
    () => Reflect.get(window, "pickerResponses") === 2,
  );
  await page.locator('#tree button[data-path="review.txt"]').waitFor();
  await page.waitForFunction(
    () => document.querySelector('#new .line[data-line="30"]') !== null,
  );
  assert.equal(await page.locator("#mode").inputValue(), "github");
  assert.match(
    (await page.locator('#mode option[value="github"]').textContent())!,
    /owner\/repo#9: Improve review #9/,
  );
  assert.equal(
    await page.locator("#new-label").textContent(),
    "Pull request head",
  );
  assert.equal(await page.locator("#expressions").isHidden(), true);
  assert.equal(await page.locator("#open").isHidden(), true);
  assert.equal(await page.locator("#edit-open").isHidden(), true);
  assert.equal(
    await page
      .locator('#new .line[data-line="30"]')
      .getAttribute("data-vscode-context"),
    null,
  );
  assert.equal(
    JSON.parse(
      (await page
        .locator('#tree button[data-path="review.txt"]')
        .getAttribute("data-vscode-context"))!,
    ).fileOpenable,
    false,
  );
  assert.equal(
    await page.locator("#pr-link").getAttribute("href"),
    "https://github.com/owner/repo/pull/9",
  );
  await page.locator("#pr-description").click();
  await page.locator("#pr-details").waitFor({ state: "visible" });
  assert.equal(
    await page
      .locator("#new")
      .evaluate((element) => element.hasAttribute("inert")),
    true,
  );
  assert.equal(
    await page.locator("#pr-title").textContent(),
    "owner/repo#9: Improve review #9",
  );
  assert.equal(await page.locator("#pr-body").textContent(), description);
  assert.equal(await page.locator("#pr-details img").count(), 0);
  const detailsBounds = (await page.locator("#pr-details").boundingBox())!;
  const headBounds = (await page.locator("#new").boundingBox())!;
  assert.ok(Math.abs(detailsBounds.x - headBounds.x) < 1);
  assert.ok(Math.abs(detailsBounds.width - headBounds.width) < 1);
  assert.ok(Math.abs(detailsBounds.height - headBounds.height) < 1);
  assert.equal(
    await page
      .locator("#pr-details")
      .evaluate((element) => element.scrollHeight > element.clientHeight),
    true,
  );
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#pr-details").isHidden(), true);
  assert.equal(
    await page
      .locator("#new")
      .evaluate((element) => element.hasAttribute("inert")),
    false,
  );
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "pr-description",
  );
  await page.locator("#pr-link").click();
  await page.waitForFunction(
    () => Reflect.get(window, "openedPullRequests") === 1,
  );
  assert.deepEqual(openedPullRequests, [
    "https://github.com/owner/repo/pull/9",
  ]);
  await page.reload();
  await page.locator('#tree button[data-path="review.txt"]').waitFor();
  assert.equal(await page.locator("#mode").inputValue(), "github");
  assert.match(
    (await page.locator('#mode option[value="github"]').textContent())!,
    /owner\/repo#9: Improve review #9/,
  );

  await page.locator("#mode").selectOption("local");
  await page.locator('#tree button[data-path="src/doc.py"]').waitFor();
  assert.equal(await page.locator("#new-label").textContent(), "Working tree");
  assert.equal(await page.locator("#pr-description").isHidden(), true);
  assert.equal(await page.locator("#pr-link").isHidden(), true);
  assert.equal(await page.locator("#expressions").isHidden(), false);
  await page.locator("#mode").selectOption("github");
  await page.locator('#tree button[data-path="review.txt"]').waitFor();
  await page.locator("#pr-description").click();
  nextPullRequest = undefined;
  await page.locator("#mode").selectOption("choose-github");
  await page.waitForFunction(
    () => Reflect.get(window, "pickerResponses") === 3,
  );
  assert.equal(await page.locator("#mode").inputValue(), "github");
  assert.equal(await page.locator("#pr-details").isHidden(), false);

  nextPullRequest = parsePullRequestUrl(
    "https://github.com/owner/repo/pull/10",
  );
  await page.locator("#mode").selectOption("choose-github");
  await page.waitForFunction(
    () => Reflect.get(window, "pickerResponses") === 4,
  );
  await page.waitForFunction(() =>
    document.getElementById("status")!.textContent!.includes("owner/repo#10"),
  );
  assert.equal(await page.locator("#pr-details").isHidden(), true);
  assert.equal(
    await page.locator("#pr-link").getAttribute("href"),
    "https://github.com/owner/repo/pull/10",
  );
  await page.locator("#pr-description").click();
  assert.equal(
    await page.locator("#pr-body").textContent(),
    "No description provided.",
  );
  await page.locator("#pr-details-close").click();

  let releasePicker!: () => void;
  pausePicker = new Promise((resolve) => {
    releasePicker = resolve;
  });
  nextPullRequest = parsePullRequestUrl(
    "https://github.com/owner/repo/pull/11",
  );
  await page.locator("#mode").selectOption("choose-github");
  await page.waitForFunction(() => Reflect.get(window, "pickerStarted") === 5);
  await page.locator("#mode").selectOption("main");
  await page.locator('#tree button[data-path="branch.txt"]').waitFor();
  releasePicker();
  pausePicker = undefined;
  await page.waitForFunction(
    () => Reflect.get(window, "pickerResponses") === 5,
  );
  assert.equal(await page.locator("#mode").inputValue(), "main");
  assert.equal(await page.locator("#pr-description").isHidden(), true);

  await git(directory, "remote", "remove", "origin");
  await page.locator("#mode").selectOption("choose-github");
  await page.locator("#error").waitFor({ state: "visible" });
  assert.match(
    (await page.locator("#error").textContent())!,
    /no github.com remote/,
  );
  assert.equal(await page.locator("#mode").inputValue(), "main");

  progress("testing GitHub PR discussions");
  selectedPullRequest = parsePullRequestUrl(
    "https://github.com/owner/repo/pull/9",
  );
  await page.goto(`${origin}/github`);
  await page.locator('#tree button[data-path="review.txt"]').click();
  const marker = page.locator("#divider .discussion-marker");
  await marker.waitFor();
  const row = page.locator('#new .line[data-line="30"]');
  assert.equal(await row.locator(".line-code").textContent(), "after");
  assert.equal((await marker.boundingBox())?.y, (await row.boundingBox())?.y);
  const split = page.locator("#split");
  await split.evaluate((element) => {
    element.style.flex = "none";
    element.style.height = "14px";
  });
  await page.locator("#divider").focus();
  await page.keyboard.press("Tab");
  assert.equal(
    await marker.evaluate((element) => element === document.activeElement),
    true,
  );
  assert.equal((await marker.boundingBox())?.y, (await row.boundingBox())?.y);
  await split.evaluate((element) => {
    element.style.removeProperty("flex");
    element.style.removeProperty("height");
  });
  await marker.click();
  const dialog = page.getByRole("dialog", {
    name: "review.txt — Head line 30",
  });
  await dialog.waitFor();
  assert.deepEqual(await dialog.locator("strong").allTextContents(), [
    "reviewer",
    "author",
  ]);
  assert.deepEqual(await dialog.locator("p").allTextContents(), [
    "<img src=x onerror=alert(1)>",
    "Fixed in the next commit",
  ]);
  assert.equal(await dialog.locator("img").count(), 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#find-open").click();
  await page.locator("#find-text").fill("e");
  const findCount = await page.locator("#find-count").textContent();
  assert.match(findCount!, /1 of 3/);
  await marker.click();
  await dialog.waitFor();
  await page.keyboard.press("F3");
  assert.equal(await page.locator("#find-count").textContent(), findCount);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#find-close").click();
  await marker.click();
  await dialog.waitFor();
  await page.keyboard.press("Control+f");
  assert.equal(await page.locator("#find").isHidden(), true);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.locator('#tree button[data-path="no-patch.bin"]').click();
  await marker.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);

  const pendingPage = await browser.newPage();
  progress("testing pending connection");
  await pendingPage.goto(`${origin}/pending`, { waitUntil: "commit" });
  progress("test body complete");
});
