import { all, create } from "mathjs";

const MAX_EXPRESSION_LENGTH = 500;
const FORBIDDEN_PATTERN =
  /\b(import|createUnit|evaluate|parse|simplify|derivative|help|config|typed|reviver|chain)\b/i;

const math = create(all, { number: "number" });

/**
 * 计算数学表达式，返回「表达式 = 结果」的文本。
 */
export async function calculate(expression: string): Promise<string> {
  const expr = expression?.trim() ?? "";

  if (!expr) {
    return "计算失败：表达式为空。";
  }

  if (expr.length > MAX_EXPRESSION_LENGTH) {
    return `计算失败：表达式过长（最多 ${MAX_EXPRESSION_LENGTH} 个字符）。`;
  }

  if (FORBIDDEN_PATTERN.test(expr)) {
    return "计算失败：表达式包含不允许的函数名。";
  }

  try {
    const result = math.evaluate(expr);

    if (result === undefined) {
      return `计算失败：表达式「${expr}」没有返回值。`;
    }

    return `${expr} = ${math.format(result, { precision: 14 })}`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `计算失败：${reason}`;
  }
}
