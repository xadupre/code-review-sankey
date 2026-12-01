import type { SensitivePattern } from "./sensitive-patterns";

export interface SearchExpression {
  expression: string;
  regex: boolean;
}

export function compileSearchExpressions(value: unknown): SensitivePattern[] {
  if (!Array.isArray(value))
    throw new Error("Search expressions must be an array.");
  return value.map((entry: unknown, index) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("expression" in entry) ||
      typeof entry.expression !== "string" ||
      !entry.expression.length ||
      !("regex" in entry) ||
      typeof entry.regex !== "boolean"
    )
      throw new Error(
        `Search expression ${index + 1} requires non-empty expression text and a boolean regex option.`,
      );
    const source = entry.regex
      ? entry.expression
      : entry.expression.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    try {
      return [
        `Search ${entry.regex ? "regex" : "text"}: ${entry.expression}`,
        new RegExp(source, "g"),
      ];
    } catch (error) {
      throw new Error(
        `Invalid search expression ${index + 1}: ${String(error)}`,
      );
    }
  });
}
