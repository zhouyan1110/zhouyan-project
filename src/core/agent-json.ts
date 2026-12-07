/**
 * 模型输出协议的解析与容错。
 *
 * 模型被要求每一步只返回一个 JSON 对象，但实际回复里经常出现：
 * - JSON 前后夹带推理文字；
 * - 推理或报告里引用了网页返回的小 JSON；
 * - 字符串里直接写换行、英文双引号、Windows 路径 / LaTeX 反斜杠；
 * - 输出达到 token 上限被截断。
 *
 * 这里把「提取候选对象 → 逐级修复 → 挑选带 action/final_answer 的对象」
 * 集中在一个模块里，避免解析规则散落在主循环中。
 */

/** 模型每一步返回的结构。 */
export interface AgentResponse {
  thought: string;
  action?: string;
  action_input?: string;
  final_answer?: string;
  report?: string;
}

export type ParseFailure =
  /** 模型什么都没返回。 */
  | "empty"
  /** 输出达到 token 上限，JSON 不完整。 */
  | "truncated"
  /** 回复里完全没有 JSON 对象。 */
  | "not-json"
  /** 找到候选对象，但语法错误且修复失败。 */
  | "invalid-json"
  /** JSON 合法，但既没有 action 也没有 final_answer。 */
  | "missing-fields";

export interface ParseResult {
  response: AgentResponse | null;
  failure?: ParseFailure;
}

/**
 * 收集回复中所有成对的 `{...}` 片段（按闭合顺序，嵌套对象在前）。
 *
 * 不能简单取第一个 `{`：模型可能先输出一段推理，推理里又引用了网页上的
 * 小 JSON（例如 {"total": 12}），真正的回复排在后面。调用方会从后往前
 * 挑选带 action / final_answer 的对象。
 */
function extractJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  const starts: number[] = [];
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      starts.push(index);
    } else if (char === "}") {
      const start = starts.pop();

      if (start !== undefined) {
        candidates.push(text.slice(start, index + 1));
      }
    }
  }

  return candidates;
}

function nextNonWhitespaceIndex(text: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    if (!/\s/.test(text[index])) {
      return index;
    }
  }

  return -1;
}

/**
 * 只修复字符串内部的裸换行 / 制表符等控制字符。
 * 这是最安全的一档修复：合法的 JSON 经过它不会改变。
 */
function escapeControlCharsInStrings(json: string): string {
  let inString = false;
  let escaped = false;
  let result = "";

  for (const char of json) {
    if (inString) {
      if (escaped) {
        result += char;
        escaped = false;
        continue;
      }

      if (char === "\\") {
        result += char;
        escaped = true;
        continue;
      }

      if (char === '"') {
        inString = false;
        result += char;
        continue;
      }

      if (char === "\n") {
        result += "\\n";
        continue;
      }

      if (char === "\r") {
        result += "\\r";
        continue;
      }

      if (char === "\t") {
        result += "\\t";
        continue;
      }

      const code = char.charCodeAt(0);
      if (code < 0x20) {
        result += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }

      result += char;
      continue;
    }

    if (char === '"') {
      inString = true;
    }

    result += char;
  }

  return result;
}

/**
 * 更强的修复：在控制字符之外，再处理
 * - 非法转义（C:\Users、\alpha 这类反斜杠）；
 * - 字符串内部未转义的英文双引号（报告里贴 JSON 片段时最常见）。
 *
 * 只在「严格解析失败」之后才使用，因此不会改动合法 JSON。
 * 判断双引号是否收尾时利用当前所处的结构：
 * - 对象的 key 后面必须跟冒号；
 * - value 后面只能跟逗号、右括号或文本结尾。
 * 不满足这些条件的引号视为正文里的引号，转义后继续。
 */
function repairJsonText(json: string): string {
  let result = "";
  let inString = false;
  let stringIsKey = false;
  const containers: Array<"object" | "array"> = [];
  let expectingKey = false;

  for (let index = 0; index < json.length; index += 1) {
    const char = json[index];

    if (inString) {
      if (char === "\\") {
        const next = json[index + 1];

        if (next === undefined) {
          result += "\\\\";
          continue;
        }

        if (next === "u") {
          const hex = json.slice(index + 2, index + 6);

          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            result += `\\u${hex}`;
            index += 5;
          } else {
            // \u 后面不是四位十六进制，按普通反斜杠处理。
            result += "\\\\";
          }
          continue;
        }

        if ('"\\/bfnrt'.includes(next)) {
          result += `\\${next}`;
          index += 1;
          continue;
        }

        // 非法转义（如 C:\Users、\alpha）：补一个反斜杠，保留原字符。
        result += "\\\\";
        continue;
      }

      if (char === '"') {
        const closeAt = nextNonWhitespaceIndex(json, index + 1);
        const next = closeAt === -1 ? "" : json[closeAt];
        const validClose = stringIsKey
          ? next === ":"
          : next === "" || next === "," || next === "}" || next === "]";

        if (validClose) {
          inString = false;
          result += '"';
        } else {
          // 字符串内部的英文双引号（例如报告里的 "total": 12），需要转义。
          result += '\\"';
        }
        continue;
      }

      if (char === "\n") {
        result += "\\n";
        continue;
      }

      if (char === "\r") {
        result += "\\r";
        continue;
      }

      if (char === "\t") {
        result += "\\t";
        continue;
      }

      const code = char.charCodeAt(0);
      if (code < 0x20) {
        result += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }

      result += char;
      continue;
    }

    if (char === '"') {
      stringIsKey =
        containers[containers.length - 1] === "object" && expectingKey;
      inString = true;
      result += char;
      continue;
    }

    if (char === "{") {
      containers.push("object");
      expectingKey = true;
      result += char;
      continue;
    }

    if (char === "[") {
      containers.push("array");
      expectingKey = false;
      result += char;
      continue;
    }

    if (char === "}" || char === "]") {
      containers.pop();
      expectingKey = false;
      result += char;
      continue;
    }

    if (char === ",") {
      expectingKey = containers[containers.length - 1] === "object";
      result += char;
      continue;
    }

    if (char === ":") {
      expectingKey = false;
      result += char;
      continue;
    }

    result += char;
  }

  return result;
}

function toAgentResponse(value: unknown): AgentResponse | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  const thought = typeof record.thought === "string" ? record.thought : "";
  const action =
    typeof record.action === "string" ? record.action.trim() : undefined;
  const actionInput =
    typeof record.action_input === "string"
      ? record.action_input.trim()
      : typeof record.action_input === "number" ||
          typeof record.action_input === "boolean"
        ? String(record.action_input)
        : undefined;
  const finalAnswer =
    typeof record.final_answer === "string"
      ? record.final_answer.trim()
      : undefined;
  const report =
    typeof record.report === "string" ? record.report.trim() : undefined;

  if (!action && !finalAnswer) {
    return null;
  }

  return {
    thought,
    action: action || undefined,
    action_input: actionInput,
    final_answer: finalAnswer || undefined,
    report: report || undefined,
  };
}

/**
 * 解析模型回复。`finishReason === "length"` 表示这次回复被 token 上限截断，
 * 用于把「被截断」和「模型写错了格式」区分开。
 */
export function parseAgentResponse(
  raw: string,
  finishReason: string | null,
): ParseResult {
  if (!raw.trim()) {
    return {
      response: null,
      failure: finishReason === "length" ? "truncated" : "empty",
    };
  }

  // 从后往前：真正的回复通常在推理文字之后。
  const candidates = extractJsonCandidates(raw);
  // 额外兜底：字符串里的裸引号可能让括号扫描误判，直接取首个 { 到末个 } 再试一次。
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");

  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(raw.slice(firstBrace, lastBrace + 1));
  }

  candidates.reverse();
  let sawObject = false;

  for (const candidate of candidates) {
    // 依次尝试：原样 → 只修控制字符 → 完整容错修复。
    const variants = [
      candidate,
      escapeControlCharsInStrings(candidate),
      repairJsonText(candidate),
    ];

    for (const variant of variants) {
      try {
        const value: unknown = JSON.parse(variant);

        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          continue;
        }

        sawObject = true;
        const response = toAgentResponse(value);

        if (response) {
          return { response };
        }
      } catch {
        // 尝试下一种修复方式。
      }
    }
  }

  if (finishReason === "length") {
    return { response: null, failure: "truncated" };
  }

  if (candidates.length === 0) {
    return {
      response: null,
      failure: raw.includes("{") ? "invalid-json" : "not-json",
    };
  }

  return {
    response: null,
    failure: sawObject ? "missing-fields" : "invalid-json",
  };
}

/**
 * 输出被截断时，final_answer 通常排在 report 前面且已经完整。
 * 单独把它捞出来，避免整轮任务因为报告被截断而失败。
 */
export function salvageFinalAnswer(raw: string): string | null {
  const match = /"final_answer"\s*:\s*"((?:[^"\\]|\\.)*)"/s.exec(raw);

  if (!match) {
    return null;
  }

  try {
    const value: unknown = JSON.parse(`"${match[1]}"`);
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}
