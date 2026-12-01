import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { addToAllowlist, allowlistPath, loadAllowlist } from "../src/allowlist";
import { patchPath } from "../src/git";
import { compileSearchExpressions } from "../src/search-expressions";
import { findSensitive, reservedAddress } from "../src/sensitive";

test("custom searches support literal text, regexes, repeated matches and the allowlist", () => {
  const expressions = compileSearchExpressions([
    { expression: "a.b+[x]", regex: false },
    { expression: "TASK-\\d+", regex: true },
    { expression: "(?=.)", regex: true },
  ]);
  const text = "a.b+[x] TASK-12 TASK-34 a.b+[x] task-56";
  for (let run = 0; run < 2; run++) {
    const ranges = findSensitive(text, new Set(["TASK-12"]), expressions);
    assert.deepEqual(
      ranges.map((range) => text.slice(range.start, range.end)),
      ["a.b+[x]", "TASK-34", "a.b+[x]"],
    );
    assert.match(ranges[1]!.kind, /Search regex: TASK-/);
  }
  assert.deepEqual(findSensitive("axbxxx TASK-x", new Set(), expressions), []);
});

test("custom searches preserve built-in detections and merge overlapping matches", () => {
  const expressions = compileSearchExpressions([
    { expression: "8.8", regex: false },
    { expression: "label", regex: false },
    { expression: "label", regex: true },
  ]);
  assert.deepEqual(findSensitive("8.8.8.8 label", new Set(), expressions), [
    { start: 0, end: 7, kind: "IP address" },
    { start: 8, end: 13, kind: "Search text: label" },
  ]);
});

test("invalid search expressions report actionable configuration errors", () => {
  for (const value of [
    null,
    {},
    [null],
    [""],
    [{ expression: "", regex: false }],
    [{ expression: "test", regex: "false" }],
    [{ expression: "test" }],
  ])
    assert.throws(
      () => compileSearchExpressions(value),
      /[Ss]earch expression/,
    );
  assert.throws(
    () => compileSearchExpressions([{ expression: "[", regex: true }]),
    /Invalid search expression 1/,
  );
});

test("secrets and identifiers are detected without flagging ordinary code", () => {
  const kinds = [
    "token: ghp_" + "0123456789abcdefghijABCDEFGHIJ012345",
    "pat = github_pat_11ABCDEFG0123456789abcdefghij",
    "id = 123e4567-e89b-12d3-a456-426614174000",
    "server fe80::1ff:fe23:4567:890a",
    "mac 00:1a:2b:3c:4d:5e",
    "mail admin@example.com",
    "postgres://user:s3cret@db/app",
    "export API_KEY=abcd1234efgh",
    "key AKIAIOSFODNN7EXAMPLE",
    "version 1.2.3, std::vector, a::b, password = get_password(), pat_count = 3",
  ].map((line) =>
    findSensitive(line)
      .map((item) => item.kind)
      .join(),
  );
  assert.deepEqual(kinds, [
    "token",
    "token",
    "GUID",
    "IP address",
    "MAC address",
    "email",
    "credentials",
    "password",
    "access key",
    "",
  ]);
});

test("cloud and SaaS credentials are detected", () => {
  // Built by concatenation so repository secret scanners ignore the fixtures.
  const x = (count: number, char = "a") => char.repeat(count);
  const lines: [string, string][] = [
    [`url?sv=2022&${"si"}g=${x(43, "Z")}%3D`, "SAS signature"],
    [`secret ${"abc"}8Q~${x(34, "b")}`, "Azure client secret"],
    [`/api/run?${"co"}de=${x(40, "k")}==`, "function key"],
    [`aws_region = "${x(40, "A")}"`, "AWS secret key"],
    [`arn:aws:iam::${"1234"}56789012:role/admin`, "AWS account ID"],
    [`id ${"AR"}OA${x(16, "Q")}`, "access key"],
    [`client ${"GOC"}SPX-${x(28, "c")}`, "GCP token"],
    [`access ${"ya"}29.${x(30, "d")}`, "GCP token"],
    [`refresh ${"1/"}/0${x(30, "e")}`, "GCP token"],
    ['"type": "service_account",', "service account"],
    [`Authorization: ${"Bea"}rer ${x(30, "f")}`, "authorization"],
    [`k = ${"sk"}_live_${x(24, "g")}`, "token"],
    [`k = ${"S"}G.${x(22, "h")}.${x(43, "i")}`, "token"],
    [`k = ${"h"}f_${x(34, "j")}`, "token"],
    [`k = ${"dckr"}_pat_${x(27, "k")}`, "token"],
    [`k = ${"shp"}at_${x(32, "a")}`, "token"],
    [`sid ${"A"}C${x(32, "b")}`, "Twilio account SID"],
    [`https://${"hooks"}.slack.com/services/T0/B0/${x(24, "l")}`, "webhook"],
    [`https://${"discord"}.com/api/webhooks/123/${x(30, "m")}`, "webhook"],
    [
      `https://acme.${"webhook"}.office.com/webhookb2/x@y/IncomingWebhook/z`,
      "webhook",
    ],
    [`  ${"client"}-key-data: ${x(40, "L")}=`, "kubeconfig key"],
  ];
  for (const [line, kind] of lines)
    assert.deepEqual(
      findSensitive(line).map((item) => item.kind),
      [kind],
      line,
    );
  assert.deepEqual(
    findSensitive("const code = 1; return Bearer; client-certificate-data: x"),
    [],
  );
});

test("reserved IP addresses are still reported with an explanatory note", () => {
  assert.deepEqual(
    findSensitive("a 127.0.0.1 b 8.8.8.8 c 10.1.2.3 d ::1").map(
      (range) => range.note,
    ),
    [
      "loopback address",
      undefined,
      "private network address",
      "loopback address",
    ],
  );
  for (const [ip, note] of [
    ["0.0.0.0", "unspecified address"],
    ["172.16.0.1", "private network address"],
    ["172.32.0.1", undefined],
    ["192.168.1.1", "private network address"],
    ["169.254.0.1", "link-local address"],
    ["192.0.2.10", "documentation address"],
    ["fe80::1", "link-local address"],
    ["fd00::1", "private network address"],
    ["2001:db8::1", "documentation address"],
    ["2001:4860::8888", undefined],
  ] as const)
    assert.equal(reservedAddress(ip), note, ip);
});

test("patch header paths are unquoted", () => {
  assert.equal(patchPath("b/plain name.txt", "b/"), "plain name.txt");
  assert.equal(
    patchPath('"b/caf\\303\\251\\t\\"x\\".txt"', "b/"),
    'café\t"x".txt',
  );
  assert.equal(patchPath("/dev/null", "b/"), undefined);
});

test("long adversarial lines are scanned in linear time", () => {
  const start = performance.now();
  for (const unit of ["a", "a.", "1.", "a-", "a@", "ab="])
    findSensitive(unit.repeat(Math.floor(9999 / unit.length)));
  assert.ok(performance.now() - start < 500);
});

test("allowlisted values are stored in the configured file and no longer reported", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "allowlist-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal(
    allowlistPath(),
    path.join(homedir(), ".cache", "code-review-sankey", "allowlist.json"),
  );
  assert.equal(allowlistPath("~/a.json"), path.join(homedir(), "a.json"));
  assert.throws(() => allowlistPath("relative.json"), /absolute/);
  const file = allowlistPath(path.join(directory, "sub", "allowlist.json"));
  assert.deepEqual(await loadAllowlist(file), new Set());
  await addToAllowlist("10.0.0.1", file);
  await addToAllowlist("10.0.0.1", file);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
    values: ["10.0.0.1"],
  });
  const line = "hosts 10.0.0.1 10.0.0.2";
  assert.deepEqual(
    findSensitive(line, await loadAllowlist(file)).map((range) =>
      line.slice(range.start, range.end),
    ),
    ["10.0.0.2"],
  );
});
