import path from "node:path";

export type CommentLanguage =
  | "c"
  | "csharp"
  | "java"
  | "javascript"
  | "python"
  | "shell"
  | "make"
  | "powershell";

export interface StrippedSource {
  code: string;
  comments: string[];
}

const extensions = new Map<string, CommentLanguage>([
  ...[".c", ".h", ".cc", ".cpp", ".cxx", ".c++", ".hh", ".hpp", ".hxx"].map(
    (extension) => [extension, "c"] as const,
  ),
  [".ipp", "c"],
  [".inl", "c"],
  [".cs", "csharp"],
  [".java", "java"],
  ...[".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"].map(
    (extension) => [extension, "javascript"] as const,
  ),
  [".py", "python"],
  [".pyi", "python"],
  [".pyw", "python"],
  [".sh", "shell"],
  [".bash", "shell"],
  [".mk", "make"],
  [".mak", "make"],
  [".ps1", "powershell"],
  [".psm1", "powershell"],
  [".psd1", "powershell"],
]);

export function commentLanguage(file: string): CommentLanguage | undefined {
  const name = path.posix.basename(file);
  if (name === "Makefile" || name === "makefile" || name === "GNUmakefile")
    return "make";
  return extensions.get(path.posix.extname(name).toLowerCase());
}

class Unsure extends Error {}

function unsure(): never {
  throw new Unsure();
}

/**
 * Collects code with whitespace normalized outside literals: indentation is
 * kept, other blank runs become one space and blank lines are dropped.
 */
class Output {
  private code = "";
  private line = "";
  private indent = "";
  private space = false;
  readonly comments: string[] = [];

  get hasCode(): boolean {
    return this.line.length > 0;
  }

  char(value: string): void {
    if (value === "\n") this.newline();
    else if (value === " " || value === "\t" || value === "\f") {
      if (this.line) this.space = true;
      else this.indent += value;
    } else this.literal(value);
  }

  text(value: string): void {
    for (const character of value) this.char(character);
  }

  literal(value: string): void {
    this.line = this.line
      ? this.line + (this.space ? " " : "") + value
      : this.indent + value;
    this.space = false;
  }

  comment(value: string): void {
    this.comments.push(value.replace(/\s+/g, " ").trim());
    if (value.includes("\n")) this.newline();
    else if (this.line) this.space = true;
  }

  newline(): void {
    if (this.line) this.code += `${this.line}\n`;
    this.line = this.indent = "";
    this.space = false;
  }

  finish(): StrippedSource {
    this.newline();
    return { code: this.code, comments: this.comments };
  }
}

function lineEnd(source: string, index: number): number {
  const end = source.indexOf("\n", index);
  return end < 0 ? source.length : end;
}

/** Characters matching `allowed` immediately before `end`, scanned backwards. */
function trailing(source: string, end: number, allowed: RegExp): string {
  let start = end;
  while (start > 0 && allowed.test(source[start - 1] ?? "")) start--;
  return source.slice(start, end);
}

function quoted(source: string, start: number, multiline: boolean): number {
  const quote = source[start];
  for (let index = start + 1; ; index++) {
    const character = source[index];
    if (character === undefined || (character === "\n" && !multiline)) unsure();
    if (character === "\\") index++;
    else if (character === quote) return index + 1;
  }
}

const regexKeywords = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

function cLike(
  source: string,
  language: "c" | "csharp" | "java" | "javascript",
): StrippedSource {
  const out = new Output();
  const holes: number[] = [];
  let braces = 0;
  let last = "";
  let afterLiteral = false;
  const emit = (value: string): void => {
    out.char(value);
    last = (last + (value.trim() ? value : " ")).slice(-32);
    if (value.trim()) afterLiteral = false;
  };
  const regexAllowed = (): boolean => {
    const previous = last.trimEnd();
    const word = /[\w$]+$/.exec(previous)?.[0];
    if (afterLiteral) return false;
    if (word) return regexKeywords.has(word);
    if (previous.endsWith("}")) unsure();
    return !/[)\]]$/.test(previous);
  };
  const literal = (value: string): void => {
    out.literal(value);
    last = "";
    afterLiteral = true;
  };
  const template = (start: number): number => {
    for (let index = start; ; index++) {
      const character = source[index];
      if (character === undefined) unsure();
      if (character === "\\") index++;
      else if (character === "`") {
        literal(source.slice(start - 1, index + 1));
        return index + 1;
      } else if (character === "$" && source[index + 1] === "{") {
        literal(source.slice(start - 1, index + 2));
        holes.push(braces);
        braces = 0;
        last = "(";
        afterLiteral = false;
        return index + 2;
      }
    }
  };
  const interpolated = (start: number, verbatim: boolean): number => {
    for (let index = start; ; index++) {
      const character = source[index];
      if (character === undefined || (character === "\n" && !verbatim))
        unsure();
      if (character === "\\" && !verbatim) index++;
      else if (character === "{" && source[index + 1] === "{") index++;
      else if (character === "{") {
        for (index++; source[index] !== "}"; index++)
          if (
            source[index] === undefined ||
            "\"'/@$\n{".includes(source[index] ?? "")
          )
            unsure();
      } else if (character === '"') {
        if (verbatim && source[index + 1] === '"') index++;
        else return index + 1;
      }
    }
  };
  let index = 0;
  while (index < source.length) {
    const character = source[index] ?? "";
    const next = source[index + 1];
    if (character === "/" && next === "/") {
      const end = lineEnd(source, index);
      const text = source.slice(index + 2, end);
      if (language === "c" && /\\\s*$/.test(text)) unsure();
      out.comment(text);
      index = end;
    } else if (character === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) unsure();
      out.comment(source.slice(index + 2, end));
      index = end + 2;
    } else if (language === "javascript" && character === "`") {
      index = template(index + 1);
    } else if (
      language === "javascript" &&
      character === "}" &&
      braces === 0 &&
      holes.length
    ) {
      braces = holes.pop() ?? 0;
      index = template(index + 1);
    } else if (
      language === "javascript" &&
      character === "/" &&
      regexAllowed()
    ) {
      let inClass = false;
      let end = index + 1;
      for (; ; end++) {
        const value = source[end];
        if (value === undefined || value === "\n") unsure();
        if (value === "\\") end++;
        else if (value === "[") inClass = true;
        else if (value === "]") inClass = false;
        else if (value === "/" && !inClass) break;
      }
      end++;
      while (/[a-z]/i.test(source[end] ?? "")) end++;
      literal(source.slice(index, end));
      index = end;
    } else if (character === '"' || character === "'") {
      const word = trailing(source, index, /[\w$]/);
      if (
        language === "c" &&
        character === "'" &&
        /^\.?\d/.test(trailing(source, index, /[\w'.]/))
      ) {
        emit(character);
        index++;
        continue;
      }
      let end: number;
      if (
        language === "c" &&
        character === '"' &&
        /^(u8|[uUL])?R$/.test(word)
      ) {
        const open = source.indexOf("(", index);
        const delimiter = source.slice(index + 1, open);
        if (open < 0 || !/^[^\s()\\]{0,16}$/.test(delimiter)) unsure();
        const close = source.indexOf(`)${delimiter}"`, open);
        if (close < 0) unsure();
        end = close + delimiter.length + 2;
      } else if (language === "csharp" && character === '"') {
        const prefix = trailing(source, index, /[@$]/);
        const quotes = /^"*/.exec(source.slice(index))?.[0].length ?? 1;
        if (quotes >= 3) {
          if (prefix.includes("$")) unsure();
          const close = source.indexOf('"'.repeat(quotes), index + quotes);
          if (close < 0) unsure();
          end = close + quotes;
        } else if (prefix.includes("$"))
          end = interpolated(index + 1, prefix.includes("@"));
        else if (prefix.includes("@")) {
          for (end = index + 1; ; end++) {
            if (source[end] === undefined) unsure();
            if (source[end] === '"') {
              if (source[end + 1] !== '"') break;
              end++;
            }
          }
          end++;
        } else end = quoted(source, index, false);
      } else if (language === "java" && source.startsWith('"""', index)) {
        end = index + 3;
        while (!source.startsWith('"""', end)) {
          if (source[end] === undefined) unsure();
          end += source[end] === "\\" ? 2 : 1;
        }
        end += 3;
      } else end = quoted(source, index, false);
      literal(source.slice(index, end));
      index = end;
    } else {
      if (character === "{") braces++;
      else if (character === "}") braces--;
      emit(character);
      index++;
    }
  }
  if (holes.length) unsure();
  return out.finish();
}

const pythonPrefixes = new Set(["r", "u", "b", "f", "br", "rb", "fr", "rf"]);

function python(source: string): StrippedSource {
  const out = new Output();
  let depth = 0;
  let continued = false;
  let index = 0;
  while (index < source.length) {
    const character = source[index] ?? "";
    if (character === "#") {
      const end = lineEnd(source, index);
      const text = source.slice(index, end);
      if (
        (index === 0 && text.startsWith("#!")) ||
        (/coding[:=]/.test(text) &&
          source.slice(0, index).split("\n").length <= 2)
      )
        out.literal(text);
      else out.comment(text.slice(1));
      index = end;
    } else if (character === "\\" && source[index + 1] === "\n") {
      out.literal("\\");
      out.newline();
      continued = true;
      index += 2;
    } else if (character === "\n") {
      out.newline();
      if (!depth) continued = false;
      index++;
    } else if (/[A-Za-z_'"]/.test(character)) {
      const word = /^[A-Za-z_]\w*/.exec(source.slice(index))?.[0] ?? "";
      const quote = source[index + word.length];
      if (
        (quote !== '"' && quote !== "'") ||
        (word && !pythonPrefixes.has(word.toLowerCase()))
      ) {
        out.text(word);
        index += word.length;
        continue;
      }
      const atStart = !out.hasCode && !depth && !continued;
      const format = word.toLowerCase().includes("f");
      const start = index + word.length;
      const triple = source.startsWith(quote.repeat(3), start);
      let end = start + (triple ? 3 : 1);
      for (;;) {
        const value = source[end];
        if (value === undefined || (value === "\n" && !triple)) unsure();
        if (value === "\\") end += 2;
        else if (triple && source.startsWith(quote.repeat(3), end)) {
          end += 3;
          break;
        } else if (!triple && value === quote) {
          end++;
          break;
        } else if (format && value === "{" && source[end + 1] === "{") end += 2;
        else if (format && value === "{") {
          let nested = 0;
          for (end++; ; end++) {
            const inner = source[end];
            if (
              inner === undefined ||
              inner === quote ||
              inner === "#" ||
              (inner === "\n" && !triple)
            )
              unsure();
            if (inner === '"' || inner === "'")
              end = quoted(source, end, false) - 1;
            else if ("([{".includes(inner)) nested++;
            else if (inner === "}" && !nested) break;
            else if (")]}".includes(inner)) nested--;
          }
          end++;
        } else end++;
      }
      const after = /^[ \t]*/.exec(source.slice(end))?.[0].length ?? 0;
      const following = source[end + after];
      if (
        atStart &&
        !/[fb]/i.test(word) &&
        (following === undefined || following === "\n" || following === "#")
      )
        out.comment(source.slice(start, end));
      else out.literal(source.slice(index, end));
      index = end;
    } else {
      if ("([{".includes(character)) depth++;
      else if (")]}".includes(character) && --depth < 0) unsure();
      out.char(character);
      index++;
    }
  }
  return out.finish();
}

function shellWordStart(source: string, index: number): boolean {
  return index === 0 || /[\s;&|()]/.test(source[index - 1] ?? "");
}

function backtick(source: string, start: number): number {
  for (let index = start + 1; ; index++) {
    const character = source[index];
    if (character === undefined) unsure();
    if (character === "\\") index++;
    else if (character === "`") return index + 1;
  }
}

function single(source: string, start: number): number {
  const end = source.indexOf("'", start + 1);
  if (end < 0) unsure();
  return end + 1;
}

function substitution(source: string, start: number): number {
  let depth = 1;
  for (let index = start; ;) {
    const character = source[index];
    if (character === undefined) unsure();
    if (character === "\\") index += 2;
    else if (character === "(") {
      depth++;
      index++;
    } else if (character === ")") {
      if (!--depth) return index + 1;
      index++;
    } else if (character === '"') index = doubleQuoted(source, index);
    else if (character === "'") index = single(source, index);
    else if (character === "`") index = backtick(source, index);
    else if (
      (character === "#" && shellWordStart(source, index)) ||
      source.startsWith("<<", index)
    )
      unsure();
    else index++;
  }
}

function doubleQuoted(source: string, start: number): number {
  for (let index = start + 1; ;) {
    const character = source[index];
    if (character === undefined) unsure();
    if (character === "\\") index += 2;
    else if (character === '"') return index + 1;
    else if (character === "`") index = backtick(source, index);
    else if (character === "$" && source[index + 1] === "(")
      index = substitution(source, index + 2);
    else index++;
  }
}

function shell(source: string): StrippedSource {
  const out = new Output();
  const heredocs: { word: string; strip: boolean }[] = [];
  let index = 0;
  while (index < source.length) {
    const character = source[index] ?? "";
    let end = index + 1;
    if (character === "\n") {
      out.newline();
      index++;
      for (const { word, strip } of heredocs.splice(0)) {
        const start = index;
        for (;;) {
          if (index >= source.length) unsure();
          const stop = lineEnd(source, index);
          const line = source.slice(index, stop);
          index = Math.min(stop + 1, source.length);
          if ((strip ? line.replace(/^\t+/, "") : line) === word) break;
        }
        out.literal(source.slice(start, index));
        out.newline();
      }
      continue;
    }
    if (character === "#" && shellWordStart(source, index)) {
      end = lineEnd(source, index);
      if (index === 0 && source.startsWith("#!"))
        out.literal(source.slice(0, end));
      else out.comment(source.slice(index + 1, end));
      index = end;
      continue;
    }
    if (character === "\\") end = index + 2;
    else if (character === "'" && source[index - 1] === "$") {
      end = quoted(source, index, true);
    } else if (character === "'") end = single(source, index);
    else if (character === '"') end = doubleQuoted(source, index);
    else if (character === "`") end = backtick(source, index);
    else if (source.startsWith("<<", index) && source[index + 2] !== "<") {
      const match =
        /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/.exec(
          source.slice(index),
        );
      if (!match) unsure();
      heredocs.push({
        word: match[2] ?? match[3] ?? match[4] ?? "",
        strip: match[1] === "-",
      });
      end = index + match[0].length;
    } else {
      out.char(character);
      index++;
      continue;
    }
    if (end > source.length) unsure();
    out.literal(source.slice(index, end));
    index = end;
  }
  if (heredocs.length) unsure();
  return out.finish();
}

function logicalLineEnd(source: string, index: number): number {
  let end = lineEnd(source, index);
  while (
    /(^|[^\\])(\\\\)*\\$/.test(source.slice(index, end)) &&
    end < source.length
  )
    end = lineEnd(source, end + 1);
  return end;
}

function make(source: string): StrippedSource {
  const out = new Output();
  let define = false;
  let index = 0;
  while (index < source.length) {
    const end = logicalLineEnd(source, index);
    const line = source.slice(index, end);
    if (define || line.startsWith("\t")) {
      out.literal(line);
      if (define && /^\s*endef\b/.test(line)) define = false;
    } else {
      if (/^\s*((override|export|private)\s+)*define\b/.test(line))
        define = true;
      let references = 0;
      for (let position = 0; position < line.length; position++) {
        const character = line[position] ?? "";
        if (character === "\\") {
          out.literal(line.slice(position, position + 2));
          position++;
        } else if (character === "#" && !references) {
          const comment = line.slice(position + 1);
          if (comment.includes("\n")) unsure();
          out.comment(comment);
          break;
        } else if (character === "$" && line[position + 1] === "$") {
          out.literal("$$");
          position++;
        } else {
          if (character === "$" && "({".includes(line[position + 1] ?? "")) {
            out.literal(line.slice(position, position + 2));
            position++;
            references++;
            continue;
          }
          if (references && "({".includes(character)) references++;
          else if (references && ")}".includes(character)) references--;
          out.char(character);
        }
      }
    }
    out.newline();
    index = end + 1;
  }
  return out.finish();
}

function psDoubleQuoted(source: string, start: number): number {
  for (let index = start + 1; ;) {
    const character = source[index];
    if (character === undefined) unsure();
    if (character === "`") index += 2;
    else if (character === '"') {
      if (source[index + 1] !== '"') return index + 1;
      index += 2;
    } else if (character === "$" && source[index + 1] === "(") {
      let depth = 1;
      for (index += 2; depth;) {
        const inner = source[index];
        if (
          inner === undefined ||
          inner === "#" ||
          inner === "@" ||
          inner === "'"
        )
          unsure();
        if (inner === "`") index += 2;
        else if (inner === '"') index = psDoubleQuoted(source, index);
        else {
          if (inner === "(") depth++;
          else if (inner === ")") depth--;
          index++;
        }
      }
    } else index++;
  }
}

function powershell(source: string): StrippedSource {
  if (/[\u2018-\u201e]/.test(source)) unsure();
  const out = new Output();
  let index = 0;
  while (index < source.length) {
    const character = source[index] ?? "";
    let end: number;
    if (source.startsWith("<#", index)) {
      end = source.indexOf("#>", index + 2);
      if (end < 0) unsure();
      out.comment(source.slice(index + 2, end));
      index = end + 2;
      continue;
    }
    if (
      character === "#" &&
      (index === 0 || /[\s;|(){}]/.test(source[index - 1] ?? ""))
    ) {
      end = lineEnd(source, index);
      const text = source.slice(index, end);
      if (/^#requires\b/i.test(text) || (index === 0 && text.startsWith("#!")))
        out.literal(text);
      else out.comment(text.slice(1));
      index = end;
      continue;
    }
    if (character === "`") end = index + 2;
    else if (
      character === "@" &&
      (source[index + 1] === '"' || source[index + 1] === "'")
    ) {
      const quote = source[index + 1] ?? "";
      if (!/^[ \t]*\r?\n/.test(source.slice(index + 2))) unsure();
      const close = source.indexOf(`\n${quote}@`, index);
      if (close < 0) unsure();
      end = close + 3;
    } else if (character === "'") {
      for (end = index + 1; ; end++) {
        if (source[end] === undefined) unsure();
        if (source[end] === "'") {
          if (source[end + 1] !== "'") break;
          end++;
        }
      }
      end++;
    } else if (character === '"') end = psDoubleQuoted(source, index);
    else {
      out.char(character);
      index++;
      continue;
    }
    if (end > source.length) unsure();
    out.literal(source.slice(index, end));
    index = end;
  }
  return out.finish();
}

/**
 * Removes comments (and Python docstrings) from source text. Returns
 * undefined when the lexer cannot be sure where comments are.
 */
export function stripComments(
  text: string,
  language: CommentLanguage,
): StrippedSource | undefined {
  const source = text.replace(/\r\n?/g, "\n");
  try {
    switch (language) {
      case "python":
        return python(source);
      case "shell":
        return shell(source);
      case "make":
        return make(source);
      case "powershell":
        return powershell(source);
      default:
        return cLike(source, language);
    }
  } catch (error) {
    if (error instanceof Unsure) return undefined;
    throw error;
  }
}

export function commentOnlyChange(
  oldText: string,
  newText: string,
  language: CommentLanguage,
): boolean {
  const before = stripComments(oldText, language);
  const after = stripComments(newText, language);
  return Boolean(
    before &&
    after &&
    before.code === after.code &&
    JSON.stringify(before.comments) !== JSON.stringify(after.comments),
  );
}
