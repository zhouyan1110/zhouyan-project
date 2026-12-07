import { calculate } from "./calculator.tool.js";
import { webFetchPage } from "./web-fetch.tool.js";
import { searchWeb } from "./search.tool.js";

/**
 * 所有工具都必须严格实现该接口：
 * - name：工具在 ReAct 协议中的唯一标识；
 * - description：注入 System Prompt，供模型判断何时使用；
 * - execute：接收字符串入参，返回可读的 Observation 文本。
 */
export interface Tool {
  name: string;
  description: string;
  execute(input: string): Promise<string>;
}

export type ToolRegistry = ReadonlyMap<string, Tool>;

export const searchTool: Tool = {
  name: "web_search",
  description:
    "使用 Tavily 搜索最新信息，返回每条结果（最多 10 条）的标题、摘要和 URL。输入为搜索关键词；多个查询用换行或 | 分隔，会在同一次调用里并发执行（最多 3 个），适合同时搜历史背景和最新动态。",
  execute: searchWeb,
};

export const webFetchTool: Tool = {
  name: "web_fetch",
  description:
    "抓取一个或多个 URL 并自动执行页面 JavaScript（无头浏览器渲染），返回正文、数量线索（如「共 X 部」）、超链接列表，以及捕获到的数据接口（含 total / pages 等字段）。多个 URL 用换行或逗号分隔即可并发抓取；某个 URL 失败会自动尝试下一个候选。适合阅读动态渲染的列表页、栏目页和详情页。输入直接写完整 http/https URL（不要包成 JSON）。",
  execute: webFetchPage,
};

export const calculatorTool: Tool = {
  name: "calculator",
  description:
    "计算数学表达式，支持四则运算、乘方、括号、取模及 sqrt/sin/log 等函数。输入应为纯数学表达式，例如 (120-95)/95*100。",
  execute: calculate,
};

/**
 * 全部工具的有序列表，顺序即 System Prompt 中的展示顺序。
 */
export const tools: readonly Tool[] = [
  searchTool,
  webFetchTool,
  calculatorTool,
];

function assertValidTool(tool: Tool): void {
  if (typeof tool.name !== "string" || tool.name.trim() === "") {
    throw new Error("工具注册失败：缺少合法的 name");
  }

  if (
    typeof tool.description !== "string" ||
    tool.description.trim() === ""
  ) {
    throw new Error(`工具「${tool.name}」注册失败：缺少合法的 description`);
  }

  if (typeof tool.execute !== "function") {
    throw new Error(`工具「${tool.name}」注册失败：缺少 execute 方法`);
  }
}

/**
 * 依据 Tool 接口校验并构建不可变注册表；工具名统一按小写索引。
 * 重复工具名会直接抛错，避免预设静默拿到错误的工具。
 */
export function createToolRegistry(
  toolList: readonly Tool[] = tools,
): ToolRegistry {
  const registry = new Map<string, Tool>();

  for (const tool of toolList) {
    assertValidTool(tool);

    const key = tool.name.trim().toLowerCase();

    if (registry.has(key)) {
      throw new Error(`工具注册失败：工具名「${tool.name}」重复`);
    }

    registry.set(key, tool);
  }

  return registry;
}

/**
 * 全局工具注册表。PresetManager 按名字从这里取工具。
 */
export const toolRegistry: ToolRegistry = createToolRegistry();

export { calculate, searchWeb, webFetchPage };
