import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commentLanguage,
  commentOnlyChange,
  type CommentLanguage,
} from "../src/comments";

const cases: [CommentLanguage, string, string, boolean][] = [
  // Comment-only edits.
  ["python", "x = 1  # old\n", "x = 1  # new\n", true],
  [
    "python",
    'def f():\n    """Old."""\n    return 1\n',
    'def f():\n    """New\n    text."""\n    return 1\n',
    true,
  ],
  ["python", "if a:\n    b()\n", "if a:\n    # why\n    b()\n", true],
  ["c", "int a; // old\n", "int a; /* new */\n", true],
  ["c", "int a; /* a\n b */\nint b;\n", "int a;\n// c\nint b;\n", true],
  ["csharp", "var a = 1; // x\n", "var a = 1; // y\n", true],
  ["java", "int a = 1; // x\n", "int a = 1; // y\n", true],
  ["javascript", "const a = `${b}`; // x\n", "const a = `${b}`; // y\n", true],
  ["shell", "echo hi # old\n", "echo hi # new\n", true],
  ["make", "all: x # old\n\tcc x\n", "all: x # new\n\tcc x\n", true],
  ["powershell", "Get-Item a # x\n", "<# y #>\nGet-Item a\n", true],
  // Code changes or whitespace-only changes are not flagged.
  ["python", "x = 1  # c\n", "x = 2  # d\n", false],
  ["python", "if a:\n    b()\n", "if a:\nb()\n", false],
  ["python", "x = 1\n", "x  =  1\n", false],
  ["python", 'x = f"""a"""\n', 'x = f"""b"""\n', false],
  ["python", 'x = (\n    "a"\n)\n', 'x = (\n    "b"\n)\n', false],
  ["python", 'x = \\\n"a"\n', 'x = \\\n"b"\n', false],
  // Comment markers inside literals are code.
  ["python", 'u = "http://a#b"\n', 'u = "http://a#c"\n', false],
  ["python", "u = f\"{d['#']}\"\n", "u = f\"{d['#a']}\"\n", false],
  ["c", 's = "a // b";\n', 's = "a // c";\n', false],
  ["c", 's = R"(a // b)";\n', 's = R"(a // c)";\n', false],
  ["c", 'x = 1\'000; s = "//a";\n', 'x = 1\'000; s = "//b";\n', false],
  ["csharp", 's = @"a\\" // b";\n', 's = @"a\\" // c";\n', true],
  ["csharp", 's = @"a"" // b";\n', 's = @"a"" // c";\n', false],
  ["csharp", 's = """a // b""";\n', 's = """a // c""";\n', false],
  ["csharp", 's = $"{d["//"]}"; // x\n', 's = $"{d["//"]}"; // y\n', false],
  ["java", 's = """\n  a // b\n  """;\n', 's = """\n  a // c\n  """;\n', false],
  ["javascript", "r = /a\\/\\/b/; // x\n", "r = /a\\/\\/c/; // x\n", false],
  ["javascript", "r = /[/]* x/;\n", "r = /[/]* y/;\n", false],
  [
    "javascript",
    "s = `${a /* b */}// c`;\n",
    "s = `${a /* b */}// d`;\n",
    false,
  ],
  ["shell", "echo a#b\n", "echo a#c\n", false],
  ["shell", 'echo "$(f "#")" ${#x} # y\n', 'echo "$(f "#")" ${#x} # z\n', true],
  ["shell", "cat <<EOF\n# a\nEOF\n", "cat <<EOF\n# b\nEOF\n", false],
  ["make", "all:\n\techo '# a'\n", "all:\n\techo '# b'\n", false],
  ["make", "x = $(subst #,a,b)\n", "x = $(subst #,c,b)\n", false],
  ["powershell", "$s = @'\n# a\n'@\n", "$s = @'\n# b\n'@\n", false],
  ["powershell", "#Requires -Version 5\n", "#Requires -Version 7\n", false],
  ["powershell", 'Write-Host "a#b"\n', 'Write-Host "a#c"\n', false],
  // Unterminated or unsupported constructs are not flagged.
  ["c", "/* x", "/* y", false],
  ["python", "'''x", "'''y", false],
];

test("comment-only changes are detected without false positives in literals", () => {
  for (const [language, before, after, expected] of cases)
    assert.equal(
      commentOnlyChange(before, after, language),
      expected,
      `${language}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
    );
});

test("languages are selected by file name", () => {
  assert.equal(commentLanguage("src/a.PY"), "python");
  assert.equal(commentLanguage("dir/Makefile"), "make");
  assert.equal(commentLanguage("a.tsx"), undefined);
  assert.equal(commentLanguage("README.md"), undefined);
});

test("files with many string literals are scanned in linear time", () => {
  const before = 'const a = "x";\n'.repeat(40_000);
  const start = performance.now();
  assert.equal(
    commentOnlyChange(before, `${before}// c\n`, "javascript"),
    true,
  );
  assert.ok(performance.now() - start < 2_000);
});
