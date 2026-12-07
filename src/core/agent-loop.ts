import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import {
  API_SECTION_HEADER,
  BODY_SECTION_HEADER,
  BODY_TRUNCATED_SUFFIX,
  COUNT_HINT_SECTION_HEADER,
  LINK_SECTION_HEADER,
} from "../tools/web-fetch.tool.js";
import type { Tool } from "../tools/index.js";
import {
  parseAgentResponse,
  salvageFinalAnswer,
  type ParseFailure,
} from "./agent-json.js";
import { LLM, type LLMChatResult } from "./llm.js";
import type { PresetName } from "./preset.js";
import { PresetManager, presetManager } from "./preset.js";
import { Session } from "./session.js";

/** 单轮对话最多允许的思考/工具轮数（每次工具调用占一轮）。 */
const MAX_STEPS = 10;
/**
 * 发给模型的单次工具观察上限。完整结果仍保留在 trace 中，
 * 这里只限制 prompt 体积，避免搜索/抓取结果把上下文撑爆。
 * web_fetch 支持批量抓取后，观察会更长，因此比旧值（8000）放宽。
 */
const MAX_PROMPT_OBSERVATION_CHARS = 18_000;
const REPORTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../reports",
);
const DEFAULT_PRESET: PresetName = "full";

const NOW = new Date();
const CURRENT_YEAR = NOW.getFullYear();
const CURRENT_MONTH = NOW.getMonth() + 1;
const CURRENT_DATE = `${CURRENT_YEAR}-${String(CURRENT_MONTH).padStart(2, "0")}-${String(NOW.getDate()).padStart(2, "0")}`;

const TOOL_INPUT_HINTS: Record<string, string> = {
  web_search: "填搜索关键词；多个查询用换行或 | 分隔可并发搜索",
  web_fetch: "直接填完整 http/https URL；多个 URL 用换行或逗号分隔可并发抓取",
  calculator: "填纯数学表达式",
};

const TOOL_SPINNER_TEXT: Record<string, string> = {
  web_search: "正在全网检索资料...",
  web_fetch: "正在抓取网页内容...",
  calculator: "正在计算表达式...",
};

const TOOL_ACTION_KEYS: Record<string, string> = {
  web_search: "query",
  web_fetch: "url",
  calculator: "expression",
};

interface TraceStep {
  thought: string;
  action?: string;
  actionInput?: string;
  observation?: string;
}

/**
 * AgentLoop 对外广播的事件。
 * EventEmitter 的泛型要求每个事件的值是「参数元组」，因此这里都写成 [payload]。
 */
export interface AgentEvents {
  /** 用户输入已进入本轮处理。 */
  turn_start: [payload: { input: string }];
  /** 开始等待 LLM 返回。 */
  thinking_start: [payload: { step: number; label: string }];
  /** LLM 已返回（无论成功与否）。 */
  thinking_end: [payload: { step: number }];
  /** LLM 的推理内容。 */
  thought: [payload: { step: number; text: string }];
  /** 即将执行某个工具。 */
  action_start: [
    payload: {
      step: number;
      name: string;
      input: string;
      argKey: string;
      label: string;
    },
  ];
  /** 工具执行结束（成功或失败）。 */
  action_end: [
    payload: {
      step: number;
      name: string;
      input: string;
      argKey: string;
      ok: boolean;
      durationMs: number;
      observation: string;
      preview: string;
      error?: string;
    },
  ];
  /** LLM 返回的内容不是合法 JSON。 */
  parse_error: [payload: { step: number; message: string; raw: string }];
  /** 正在写报告文件。 */
  report_saving: [];
  /** 报告写入结果，path 为 null 表示保存失败。 */
  report_saved: [payload: { path: string | null }];
  /** 本轮最终结论。 */
  final_answer: [
    payload: {
      answer: string;
      response: string;
      reportPath: string | null;
      steps: number;
    },
  ];
  /** 用户请求取消当前轮次。 */
  cancel_requested: [];
  /** 本轮执行出错。 */
  error: [payload: { message: string }];
  /** 本轮结束；cancelled 表示是否被用户取消，ok 表示是否正常产出最终回答。 */
  turn_end: [payload: { cancelled: boolean; ok: boolean }];
}

function hasTool(tools: readonly Tool[], name: string): boolean {
  return tools.some((tool) => tool.name.toLowerCase() === name);
}

function buildToolList(tools: readonly Tool[]): string {
  if (tools.length === 0) {
    return "（当前预设未启用任何工具）";
  }

  return tools
    .map((tool) => `- ${tool.name}: ${tool.description}`)
    .join("\n");
}

function buildDecisionRules(tools: readonly Tool[]): string {
  const rules: string[] = [
    "如果问题属于常识、稳定知识、纯逻辑推理或简单改写，不需要外部信息，直接输出 final_answer。",
  ];

  if (hasTool(tools, "web_search")) {
    rules.push(
      "如果问题涉及最新动态、实时新闻、具体人物近况、政策/价格/数据，或你不确定的事实，必须先调用 web_search，并按下方「时效性问题处理」把多个查询放进同一次调用并发搜索。",
    );
  }

  if (hasTool(tools, "web_fetch")) {
    rules.push(
      "如果需要阅读完整报道、论文、文档或专业资料，调用 web_fetch（输入完整 URL）；返回值同时包含网页正文和【超链接列表】。",
    );
  }

  if (hasTool(tools, "web_search") && hasTool(tools, "web_fetch")) {
    rules.push(
      "每次 web_search 之后，必须从结果中挑出最有价值的 2-4 个 URL，放在同一次 web_fetch 调用里（换行分隔）并发阅读正文；不能只抓 1 个，也不能只看搜索摘要就下结论。",
    );
    rules.push(
      "如果用户点名要去某个网站查数据，必须按「站点导航与深层抓取」执行：先确认主域名，再打开首页，顺着【超链接列表】逐层深入，禁止只凭印象直接回答。",
    );
  }

  if (hasTool(tools, "calculator")) {
    rules.push(
      "只要涉及数值计算（比例、增长率、差值、平均、幂运算等），必须调用 calculator，即使看起来很简单也不要心算。",
    );
  }

  if (tools.length > 0) {
    rules.push(
      "可以连续调用多个工具：每次只调用一个，拿到 Observation 后再决定下一步。",
    );
    rules.push(
      hasTool(tools, "web_search") && hasTool(tools, "web_fetch")
        ? "不要为了调用工具而调用工具；但搜索完成后必须先阅读正文，再判断信息是否足够。"
        : "不要为了调用工具而调用工具；信息足够时立即输出 final_answer。",
    );
  } else {
    rules.push(
      "当前预设未启用任何工具，禁止输出 action，请直接基于已有知识输出 final_answer 与 report。",
    );
  }

  return rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n");
}

const TIMELINESS_GUIDE = `时效性问题处理（重要）：
1. 当用户询问「最近」「最新」「动态」「近况」「现在怎么样」类问题时，禁止只搜一次：把下面两个查询用换行拼在一起，放在同一次 web_search 调用里并发执行（一次最多 3 个查询）：
   - 查询一：历史背景与基本事实，例如「<主题> 百度百科 历史 背景」；
   - 查询二：最近一周到一个月的动态，例如「<主题> ${CURRENT_YEAR}年${CURRENT_MONTH}月 最新 新闻 微博」，并主动把当前年份/月份拼接到搜索词里。
2. 分析时交叉比对「历史资料（如百度百科）」与「新闻/微博等最新信息」。
3. 如果百度百科等历史资料明显滞后，必须在报告中明确写出：「百科滞后，但我找到了最新动态如下：……」，并列出最新动态与来源 URL。
4. 用历史资料建立背景，用最新资料更新结论；如果两者冲突，指出时间差和可能原因。`;

const WEB_READING_GUIDE = `网页深度阅读（重要）：
1. 搜索完成后，必须从结果中挑选最有价值的 2-4 个 URL，放在同一次 web_fetch 调用里并发抓取（多个 URL 用换行或逗号分隔）；禁止一次只抓 1 个就下结论。
2. 禁止只依据搜索摘要下结论；必须等网页正文被读取（或所有候选 URL 均抓取失败）后，才能输出 final_answer。
3. web_fetch 会自动执行页面 JavaScript，返回【网页正文】【统计线索】【超链接列表】【数据接口】；批量抓取时每个 URL 各自成段。正文不足时，先看统计线索和数据接口，再顺着链接文字继续抓取更具体的页面。
4. 如果某个 URL 抓取失败，工具会自动从本次搜索的候选里续抓，并在结果里标注失败原因；你只需换另一批不同来源的 URL 继续，不要对同一 URL 反复重试。
5. 同一轮里能并发验证的信息尽量并发：把相关的多个候选 URL 一次性交给 web_fetch，不要一个一个串行等待。`;

const SITE_NAVIGATION_GUIDE = `站点导航与深层抓取（重要）：
当用户要求你到某个特定网站查数据（例如「到某某影视网站看看 2026 年电影有多少部」）时，必须按以下步骤执行，禁止只凭搜索引擎摘要猜测：
1. 第一步：用 web_search 搜索「<网站名> 官网」，确认该网站的主域名。注意同名站点可能是镜像站或山寨站，优先选择官方主站。
2. 第二步：用 web_fetch 打开网站首页（工具会自动执行 JavaScript），仔细查看返回的【超链接列表】。
3. 第三步：根据链接文字自主判断下一步该点哪里（例如「电影」「片库」「排行榜」「全部影片」），把对应 URL 作为 web_fetch 的输入继续抓取。列表里的 URL 已经是完整地址，可直接使用。
4. 第四步：如果子页面提供年份（如「2026年」）、分类或分页筛选，继续抓取对应的筛选链接，直到页面出现具体数量或能数清条目。
5. 如果列表和总数由前端 JavaScript 动态渲染，优先查看 web_fetch 返回的【统计线索】和【数据接口】：其中的 total、count、pages 等字段通常就是可信总数；必要时直接用 web_fetch 抓取【数据接口】里的 JSON 地址复核。注意接口 URL 上的 year / page / type 等参数必须与目标筛选条件一致，否则该 total 只是当前接口范围的数量；可修改参数后重新抓取。
6. 一次抓取后，如果【超链接列表】里有更贴近目标的入口，优先继续深入；不要反复打开同一个页面。
7. 本轮工具调用总数最多 ${MAX_STEPS} 轮（web_search 与 web_fetch 合计）。达到上限后必须基于已有信息作答，并明确说明「已查到哪一层、还缺什么」，绝对不允许编造数量。
8. 判断数量时，优先级为：页面明示总数（如「共 1234 部」）>【数据接口】中参数匹配的 total / count >【统计线索】中的分页信息 >「总页数 × 每页条数 + 末页条数」估算。采用估算时必须在报告中写明口径和来源 URL。
9. 如果动态页面既没有明示总数、也没有可读接口，明确说明「该站为纯前端渲染且未暴露可读接口」，不要把估算值说成确定数字。
10. 抓取失败时工具会自动续抓其他候选；你应换【超链接列表】中不同来源的下一条链接，不要把同一 URL 反复交给 web_fetch。
11. 列表页里多个年份 / 分类 / 分页入口需要对比时，把其中 2-4 个 URL 放在同一次 web_fetch 调用里并发抓取，不要串行逐个抓。`;

const FINAL_OUTPUT_GUIDE = `最终输出包含两个字段，用途不同，必须分别撰写：

final_answer（终端展示）：
- 只用 2-3 句话给出核心结论，尽量控制在 120 字以内，面向普通读者；
- 先给结论，再给最关键的一条依据；不要复述搜索摘要、抓取过程或工具细节；
- 尽量使用纯文本，不要使用 Markdown 标题、加粗、长列表、表格和代码块；
- 不要在 final_answer 里写「报告已保存至 reports 目录」，系统会自动追加这句话。

report（写入 reports/*.md 的归档报告，同样要短）：
- 只写 2-4 条关键依据，每条一句话（≤60 字）并附来源 URL，总长不超过 300 字；
- 不要重复 final_answer 的结论句，直接从要点开始；
- 不写背景铺陈、时间线、推理过程、信息缺口清单，不使用标题、表格和代码块；
- 时效性问题如遇资料滞后，用一句话标注即可；
- 语言专业，不网暴、不编造、不泄露隐私。

如果问题很简单、没有调用工具，report 用 1-3 句话给出结论即可。`;

function buildOutputProtocol(tools: readonly Tool[]): string {
  const hasTools = tools.length > 0;
  const examples = hasTools
    ? `- 需要调用工具时：
{"thought": "你的推理和下一步计划", "action": "工具名", "action_input": "工具入参"}
- 信息足够、可以下结论时：
{"thought": "你的推理", "final_answer": "面向终端的 2-3 句核心结论（≤120 字）", "report": "写入 reports/ 的精简结论（≤300 字）"}`
    : `- 信息足够、可以下结论时：
{"thought": "你的推理", "final_answer": "面向终端的 2-3 句核心结论（≤120 字）", "report": "写入 reports/ 的精简结论（≤300 字）"}`;

  const rules: string[] = [];

  if (hasTools) {
    rules.push(
      `最多进行 ${MAX_STEPS} 轮思考/行动，之后必须输出包含 final_answer 和 report 的 JSON。`,
    );
    rules.push(
      `action 必须是下列工具名之一：${tools.map((tool) => tool.name).join(", ")}。`,
    );
    rules.push(
      `action_input 必须是字符串：${tools
        .map(
          (tool) =>
            `${tool.name} ${TOOL_INPUT_HINTS[tool.name] ?? "填该工具所需的输入"}`,
        )
        .join("，")}。`,
    );
  } else {
    rules.push(
      "当前没有可用工具：不要输出 action / action_input，必须直接输出包含 final_answer 和 report 的 JSON。",
    );
  }

  rules.push("不要编造 Observation，Observation 只能来自工具的真实返回。");
  rules.push(
    "final_answer 和 report 内部可以使用换行与 Markdown，但整个回复必须是合法 JSON（字符串中的换行请转义为 \\n）。",
  );
  rules.push(
    "一旦信息足够，立即输出包含 final_answer 和 report 的 JSON，不要继续调用工具。",
  );

  return `输出协议（必须严格遵守）：
每一步只能输出一个 JSON 对象。JSON 本身不要用 Markdown 代码块包裹，也不要在 JSON 前后输出解释文字。
${examples}

规则：
${rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n")}`;
}

function buildSystemPrompt(
  tools: readonly Tool[],
  presetName: string,
): string {
  const sections = [
    "你是「全能调查员」（All-round Investigator），一位严谨、讲究证据、擅长跨领域调查的分析专家。你的任务是回答用户的问题，必要时调用工具获取最新信息或专业资料，并给出结构化、可核查的结论。",
    `当前预设：${presetName}。\n当前日期：${CURRENT_DATE}。`,
    `可用工具：\n${buildToolList(tools)}`,
    `决策规则：\n${buildDecisionRules(tools)}`,
  ];

  if (hasTool(tools, "web_search")) {
    sections.push(TIMELINESS_GUIDE);
  }

  if (hasTool(tools, "web_search") && hasTool(tools, "web_fetch")) {
    sections.push(WEB_READING_GUIDE, SITE_NAVIGATION_GUIDE);
  }

  sections.push(FINAL_OUTPUT_GUIDE, buildOutputProtocol(tools));

  return sections.join("\n\n");
}

function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** 报告要点硬截断：尽量在换行 / 句号处收尾，避免把来源 URL 拦腰截断。 */
function clipReportText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  const candidate = text.slice(0, maxLength);
  const cut = Math.max(
    candidate.lastIndexOf("\n"),
    candidate.lastIndexOf("。"),
  );

  return cut > maxLength * 0.6
    ? `${text.slice(0, cut + 1).trimEnd()}…`
    : `${candidate}…`;
}

const WEB_PREVIEW_LIMIT = 120;
const WEB_EXCERPT_LIMIT = 60;
const OBSERVATION_PREVIEW_LIMIT = 50;
const SEARCH_PREVIEW_COUNT = 3;
const SEARCH_TITLE_LIMIT = 40;

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

interface SearchResultBrief {
  url: string;
}

interface SearchObservationSummary {
  count: number;
  results: SearchResultBrief[];
}

/**
 * web_search 的 observation 形如：
 * 1. 标题
 * 摘要：...
 * URL：...
 * 通过「数字标题行 + 下一行是摘要」的固定结构统计结果数，
 * 并提取前几条结果的标题与 URL，供终端展示。
 */
function parseSearchObservation(
  observation: string,
): SearchObservationSummary {
  const lines = observation.split("\n");
  let count = 0;
  const results: SearchResultBrief[] = [];

  for (let index = 0; index < lines.length - 1; index += 1) {
    const title = /^\s*\d+\.\s+(.+)$/.exec(lines[index])?.[1];

    if (!title || !lines[index + 1].startsWith("摘要：")) {
      continue;
    }

    count += 1;

    if (results.length >= SEARCH_PREVIEW_COUNT) {
      continue;
    }

    let url = "";

    for (let cursor = index + 2; cursor < lines.length; cursor += 1) {
      if (
        /^\s*\d+\.\s+/.test(lines[cursor]) &&
        lines[cursor + 1]?.startsWith("摘要：")
      ) {
        break;
      }

      if (lines[cursor].startsWith("URL：")) {
        url = lines[cursor].slice("URL：".length).trim();
        break;
      }
    }

    results.push({ url });
  }

  return { count, results };
}

/** 只保留域名，避免长 URL 把终端行撑乱。 */
function shortHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return truncate(url, SEARCH_TITLE_LIMIT);
  }
}

function formatSearchPreview(summary: SearchObservationSummary): string {
  const hosts = Array.from(
    new Set(
      summary.results
        .filter((result) => result.url)
        .map((result) => shortHost(result.url)),
    ),
  );

  return hosts.length > 0
    ? `检索到 ${summary.count} 条结果 · ${hosts.join(" / ")}`
    : `检索到 ${summary.count} 条结果`;
}

/**
 * 生成终端 / TUI 展示用的极简摘要。
 * 注意：完整 observation 仍会原样写入 scratchpad、trace 和报告。
 */
/**
 * 收集某个分区在所有页面段里的内容（批量抓取时同一分区会出现多次）。
 * 分区从标题行开始，到下一个【…】标题或 ==== [n] 分隔行结束。
 */
function collectSectionContent(observation: string, header: string): string {
  const collected: string[] = [];
  let inSection = false;

  for (const line of observation.split("\n")) {
    if (line.startsWith(header)) {
      inSection = true;
      continue;
    }

    if (inSection && (/^【.+】/.test(line) || /^====\s*\[\d+\]/.test(line))) {
      inSection = false;
      continue;
    }

    if (inSection) {
      collected.push(line);
    }
  }

  return collected.join("\n").trim();
}

function countSectionEntries(
  observation: string,
  header: string,
  pattern: RegExp,
): number {
  let inSection = false;
  let count = 0;

  for (const line of observation.split("\n")) {
    if (line.startsWith(header)) {
      inSection = true;
      continue;
    }

    if (inSection && (/^【.+】/.test(line) || /^====\s*\[\d+\]/.test(line))) {
      inSection = false;
      continue;
    }

    if (inSection && pattern.test(line)) {
      count += 1;
    }
  }

  return count;
}

function summarizeObservation(toolName: string, observation: string): string {
  switch (toolName) {
    case "web_search": {
      const summary = parseSearchObservation(observation);

      if (summary.count === 0) {
        return truncate(singleLine(observation), OBSERVATION_PREVIEW_LIMIT);
      }

      return formatSearchPreview(summary);
    }

    case "calculator": {
      if (
        observation.startsWith("计算失败") ||
        observation.startsWith("工具执行失败")
      ) {
        return singleLine(observation);
      }

      const separator = observation.indexOf(" = ");

      return separator === -1
        ? truncate(singleLine(observation), OBSERVATION_PREVIEW_LIMIT)
        : observation.slice(separator + 3).trim();
    }

    case "web_fetch": {
      if (
        observation.startsWith("抓取失败") ||
        observation.startsWith("工具执行失败")
      ) {
        return truncate(singleLine(observation), WEB_PREVIEW_LIMIT);
      }

      const content = collectSectionContent(
        observation,
        BODY_SECTION_HEADER,
      ).replace(BODY_TRUNCATED_SUFFIX, "").trim();
      const linkCount = countSectionEntries(
        observation,
        LINK_SECTION_HEADER,
        /^\s*\d+\.\s+/,
      );
      const apiCount = countSectionEntries(
        observation,
        API_SECTION_HEADER,
        /^\s*\d+\.\s+https?:/,
      );
      const hints = collectSectionContent(
        observation,
        COUNT_HINT_SECTION_HEADER,
      )
        .split("\n")
        .filter((line) => line.startsWith("- "))
        .slice(0, 2);
      // 批量抓取时每个页面都有一份【网页正文】分区。
      const pageCount = (observation.match(/^【网页正文】/gm) ?? []).length;
      const headline =
        pageCount > 1
          ? `页面 ${pageCount} 个 · 正文 ${content.length} 字 · 链接 ${linkCount} · 接口 ${apiCount}`
          : `正文 ${content.length} 字 · 链接 ${linkCount} · 接口 ${apiCount}`;
      const hintLine =
        hints.length > 0
          ? `\n统计线索：${hints.map((hint) => hint.replace(/^- /, "")).join("；")}`
          : "";
      const excerpt = content
        ? `\n${truncate(singleLine(content), WEB_EXCERPT_LIMIT)}`
        : "";

      return `${headline}${hintLine}${excerpt}`;
    }

    default:
      return truncate(singleLine(observation), OBSERVATION_PREVIEW_LIMIT);
  }
}

/**
 * 控制单次工具观察在 prompt 里的长度。
 *
 * web_fetch 的正文在前、【统计线索】【超链接列表】【数据接口】在后，
 * 因此保留头尾、截掉中间，避免丢失最关键的接口信息。完整观察仍保存在
 * trace 里并写入最终报告。
 */
function clipObservationForPrompt(observation: string): string {
  if (observation.length <= MAX_PROMPT_OBSERVATION_CHARS) {
    return observation;
  }

  const tailLength = Math.floor(MAX_PROMPT_OBSERVATION_CHARS * 0.4);
  const headLength = MAX_PROMPT_OBSERVATION_CHARS - tailLength;
  const omitted = observation.length - MAX_PROMPT_OBSERVATION_CHARS;

  return `${observation.slice(0, headLength)}\n\n…（工具结果过长，中间 ${omitted} 个字符未放入本步提示）…\n\n${observation.slice(-tailLength)}`;
}

/**
 * 把解析失败翻译成给模型看的补充说明。
 * 区分「被截断」「格式错误」「字段缺失」，重试时才能给出正确指引。
 */
function describeParseFailure(
  failure: ParseFailure,
  raw: string,
  finishReason: string | null,
): string {
  const rawPreview = truncate(raw, 300);

  switch (failure) {
    case "truncated":
      return raw.trim()
        ? "上一条回复达到模型输出 token 上限（finish_reason=length），JSON 被截断，已忽略。请不要再长篇思考，report 控制在 300 字以内，并直接输出完整 JSON。"
        : "模型在思考阶段就用尽了输出 token（finish_reason=length），没有返回正文。请直接输出简短的完整 JSON，report 控制在 300 字以内。";

    case "empty":
      return "模型返回了空回复，已忽略。请直接输出一个完整 JSON 对象。";

    case "not-json":
      return `上一条回复里没有找到 JSON 对象，已忽略。原始回复：${rawPreview}。请严格只输出一个 JSON 对象。`;

    case "missing-fields":
      return `上一条回复是合法 JSON，但缺少 action 或 final_answer 字段，已忽略。原始回复：${rawPreview}。请只输出包含 action 或 final_answer 的 JSON。`;

    case "invalid-json":
    default:
      return `上一条回复不是合法 JSON（解析失败，finish_reason=${finishReason ?? "unknown"}），已忽略。原始回复：${rawPreview}。请严格只输出一个 JSON 对象，并转义字符串中的双引号和反斜杠。`;
  }
}

/** 最终轮失败时的提示：这一轮不会再重试，文案要说明最终状态。 */
function describeFinalParseFailure(
  failure: ParseFailure,
  finishReason: string | null,
): string {
  switch (failure) {
    case "truncated":
      return "最终轮输出达到 token 上限（finish_reason=length）被截断，未能形成完整 JSON。";
    case "missing-fields":
      return "最终轮返回了合法 JSON，但缺少 final_answer 字段。";
    case "empty":
      return "最终轮模型返回了空回复。";
    default:
      return `最终轮仍未返回合法的 final_answer JSON（${failure}，finish_reason=${finishReason ?? "unknown"}）。`;
  }
}


function buildPrompt(question: string, scratchpad: string[]): string {
  const history =
    scratchpad.length > 0 ? scratchpad.join("\n\n") : "（暂无）";

  return [
    "【用户的问题】",
    question,
    "",
    "【当前思考与工具记录】",
    history,
    "",
    "请输出下一步的 JSON。",
  ].join("\n");
}

function buildReport(
  question: string,
  trace: TraceStep[],
  finalAnswer: string,
  report: string,
): string {
  const toolSteps = trace.filter((step) => step.action);

  // 只保留工具名和入参作为来源线索，不再把整页抓取结果塞进报告。
  const sourceSection =
    toolSteps.length > 0
      ? toolSteps
          .map(
            (step) =>
              `- \`${step.action}\`：${truncate(singleLine(step.actionInput || "（空）"), 300)}`,
          )
          .join("\n")
      : "本次调查未调用工具。";

  const sections = [
    "# 调查简报",
    "",
    `- **生成时间**：${new Date().toISOString()}`,
    `- **问题**：${question.replace(/\s+/g, " ").trim()}`,
    "",
    "## 结论",
    "",
    finalAnswer,
    "",
  ];

  const summary = report.trim();
  if (summary && summary !== finalAnswer.trim()) {
    // 模型偶尔仍会写长报告，这里硬性截断，保证归档文件只留结论和要点。
    sections.push("## 要点", "", clipReportText(summary, 600), "");
  }

  sections.push(
    "## 来源",
    "",
    sourceSection,
    "",
    "---",
    "",
    "_本报告由 agent-huo 自动生成。_",
    "",
  );

  return sections.join("\n");
}

async function saveReport(
  question: string,
  trace: TraceStep[],
  finalAnswer: string,
  report: string,
): Promise<string | null> {
  try {
    await mkdir(REPORTS_DIR, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const suffix = Math.random().toString(36).slice(2, 8);
    const filePath = path.join(
      REPORTS_DIR,
      `report-${timestamp}-${suffix}.md`,
    );

    await writeFile(
      filePath,
      buildReport(question, trace, finalAnswer, report),
      "utf8",
    );
    return filePath;
  } catch {
    return null;
  }
}

export interface AgentLoopOptions {
  /** 启动时使用的工具预设，默认 full。 */
  preset?: PresetName | string;
  /** 自定义 PresetManager，默认使用全局实例。 */
  presetManager?: PresetManager;
  /** 交互模式下渲染最终回答，默认输出「Agent: ...」。 */
  renderAnswer?: (answer: string) => void;
}

export class AgentLoop extends EventEmitter<AgentEvents> {
  private readonly tools: readonly Tool[];
  private readonly toolMap: ReadonlyMap<string, Tool>;
  private readonly toolNames: string;
  private readonly systemPrompt: string;
  private readonly renderAnswer: (answer: string) => void;
  private cancelled = false;
  private active = false;
  readonly presetName: string;

  constructor(
    private readonly llm: LLM,
    private readonly session: Session,
    options: AgentLoopOptions = {},
  ) {
    super();

    const manager = options.presetManager ?? presetManager;

    this.presetName = options.preset ?? DEFAULT_PRESET;
    // 启动时即解析预设：未知预设会立刻抛错，而不是等到运行中才发现。
    this.tools = manager.getToolsForPreset(this.presetName);
    this.toolMap = new Map(
      this.tools.map((tool) => [tool.name.toLowerCase(), tool] as const),
    );
    this.toolNames = this.tools.map((tool) => tool.name).join(", ");
    this.systemPrompt = buildSystemPrompt(this.tools, this.presetName);
    // 渲染交给调用方：TUI 监听事件，CLI 传入自己的 renderAnswer。
    this.renderAnswer = options.renderAnswer ?? (() => {});
  }

  /** 当前预设实际可用的工具列表。 */
  get availableTools(): readonly Tool[] {
    return this.tools;
  }

  /**
   * 请求取消当前轮次。工具 / LLM 调用无法中途打断，
   * 但会在当前 await 返回后立即停止，不再进入下一步。
   */
  cancel(): void {
    if (!this.active || this.cancelled) {
      return;
    }

    this.cancelled = true;
    this.emit("cancel_requested");
  }

  private async finish(
    question: string,
    trace: TraceStep[],
    finalAnswer: string,
    report: string,
  ): Promise<string> {
    this.emit("report_saving");
    const savedPath = await saveReport(
      question,
      trace,
      finalAnswer,
      report,
    );
    const notice = savedPath
      ? "报告已保存至 reports 目录"
      : "报告保存失败";
    const response = `${finalAnswer}\n\n${notice}`;

    this.session.addAssistantMessage(response);
    this.emit("final_answer", {
      answer: finalAnswer,
      response,
      reportPath: savedPath,
      steps: trace.length,
    });
    this.emit("report_saved", { path: savedPath });
    return response;
  }

  private describeUnknownAction(action?: string): string {
    const requested = action ?? "（缺失）";

    if (this.tools.length === 0) {
      return `当前预设「${this.presetName}」未启用任何工具，无法执行「${requested}」。请直接输出 final_answer 与 report。`;
    }

    return `未找到工具「${requested}」，当前预设「${this.presetName}」的可用工具：${this.toolNames}。`;
  }

  /**
   * 处理一次用户输入。返回 null 表示用户要求退出。
   * 所有过程信息通过事件广播，该方法本身不再直接打印。
   */
  async handleInput(input: string): Promise<string | null> {
    const message = input.trim();

    if (message.toLowerCase() === "exit") {
      return null;
    }

    if (!message) {
      return "";
    }

    this.session.addUserMessage(message);

    const scratchpad: string[] = [];
    const trace: TraceStep[] = [];
    let ok = false;

    this.cancelled = false;
    this.active = true;
    this.emit("turn_start", { input: message });

    try {
      for (let step = 0; step < MAX_STEPS; step += 1) {
        if (this.cancelled) {
          return "";
        }

        const stepNumber = step + 1;
        const prompt = buildPrompt(message, scratchpad);
        this.emit("thinking_start", {
          step: stepNumber,
          label: "AI 正在深度思考...",
        });

        let result: LLMChatResult;
        try {
          result = await this.llm.chat(prompt, this.systemPrompt, true);
        } finally {
          this.emit("thinking_end", { step: stepNumber });
        }

        if (this.cancelled) {
          return "";
        }

        const raw = result.content;
        const parseResult = parseAgentResponse(raw, result.finishReason);

        if (!parseResult.response) {
          const note = describeParseFailure(
            parseResult.failure ?? "invalid-json",
            raw,
            result.finishReason,
          );
          this.emit("parse_error", {
            step: stepNumber,
            message: note,
            raw: truncate(raw, 300),
          });
          scratchpad.push(`Observation: ${note}`);
          continue;
        }

        const response = parseResult.response;

        if (response.thought) {
          this.emit("thought", {
            step: stepNumber,
            text: response.thought,
          });
        }

        const traceStep: TraceStep = { thought: response.thought };

        if (response.final_answer) {
          trace.push(traceStep);

          if (this.cancelled) {
            return "";
          }

          ok = true;
          return await this.finish(
            message,
            trace,
            response.final_answer,
            response.report ?? response.final_answer,
          );
        }

        const action = response.action;
        const actionInput = response.action_input ?? "";
        const tool = action
          ? this.toolMap.get(action.toLowerCase())
          : undefined;

        if (!tool) {
          const note = this.describeUnknownAction(action);
          this.emit("action_end", {
            step: stepNumber,
            name: action ?? "unknown",
            input: actionInput,
            argKey: "input",
            ok: false,
            durationMs: 0,
            observation: note,
            preview: note,
            error: note,
          });
          traceStep.observation = note;
          trace.push(traceStep);
          scratchpad.push(`Observation: ${note}`);
          continue;
        }

        traceStep.action = tool.name;
        traceStep.actionInput = actionInput;

        const argKey = TOOL_ACTION_KEYS[tool.name] ?? "input";
        const label =
          TOOL_SPINNER_TEXT[tool.name] ?? `正在执行 ${tool.name}...`;

        this.emit("action_start", {
          step: stepNumber,
          name: tool.name,
          input: actionInput,
          argKey,
          label,
        });

        const startedAt = Date.now();
        let observation: string;
        let toolOk = true;
        let errorMessage: string | undefined;

        try {
          observation = await tool.execute(actionInput);
        } catch (error) {
          toolOk = false;
          errorMessage =
            error instanceof Error ? error.message : String(error);
          observation = `工具执行失败：${errorMessage}`;
        }

        this.emit("action_end", {
          step: stepNumber,
          name: tool.name,
          input: actionInput,
          argKey,
          ok: toolOk,
          durationMs: Date.now() - startedAt,
          observation,
          preview: summarizeObservation(tool.name, observation),
          error: errorMessage,
        });

        if (this.cancelled) {
          return "";
        }

        traceStep.observation = observation;
        trace.push(traceStep);
        scratchpad.push(
          `Thought: ${response.thought}\nAction: ${tool.name}\nAction Input: ${actionInput}\nObservation: ${clipObservationForPrompt(observation)}`,
        );
      }

      if (this.cancelled) {
        return "";
      }

      const finalStep = MAX_STEPS + 1;
      const finalPrompt = `${buildPrompt(message, scratchpad)}

已达到 ${MAX_STEPS} 轮上限，禁止再调用工具，请直接输出包含 final_answer 和 report 的 JSON。`;

      this.emit("thinking_start", {
        step: finalStep,
        label: "AI 正在整理最终结论...",
      });

      let result: LLMChatResult;
      try {
        result = await this.llm.chat(finalPrompt, this.systemPrompt, true);
      } finally {
        this.emit("thinking_end", { step: finalStep });
      }

      if (this.cancelled) {
        return "";
      }

      const raw = result.content;
      const parseResult = parseAgentResponse(raw, result.finishReason);

      const finalAnswer = parseResult.response?.final_answer;

      if (finalAnswer) {
        const response = parseResult.response;

        if (response?.thought) {
          this.emit("thought", {
            step: finalStep,
            text: response.thought,
          });
        }
        trace.push({ thought: response?.thought ?? "" });

        if (this.cancelled) {
          return "";
        }

        ok = true;
        return await this.finish(
          message,
          trace,
          finalAnswer,
          response?.report ?? finalAnswer,
        );
      }

      if (parseResult.failure === "truncated") {
        // 报告被截断时，final_answer 往往已经完整地排在前面。
        // 能捞出来就用它收尾，避免整轮调查白跑。
        const salvaged = salvageFinalAnswer(raw);

        if (salvaged) {
          const report = `${salvaged}\n\n> 注：模型输出达到 token 上限被截断，本报告为自动收尾的精简版。`;

          this.emit("parse_error", {
            step: finalStep,
            message:
              "最终轮输出被截断，已用已完成的 final_answer 收尾，报告为精简版。",
            raw: truncate(raw, 300),
          });

          trace.push({ thought: "输出被截断，使用已完成的最终结论收尾。" });
          ok = true;
          return await this.finish(message, trace, salvaged, report);
        }
      }

      this.emit("parse_error", {
        step: finalStep,
        message: describeFinalParseFailure(
          parseResult.failure ?? "invalid-json",
          result.finishReason,
        ),
        raw: truncate(raw, 300),
      });

      const observations = scratchpad
        .filter((entry) => entry.includes("Observation:"))
        .join("\n\n");
      const fallback = `已达到最大思考轮次（${MAX_STEPS}），未能形成最终结论。\n\n已收集到的资料：\n${observations || "（无）"}`;

      trace.push({ thought: "达到最大思考轮次，强制结束。" });
      ok = true;
      return await this.finish(message, trace, fallback, fallback);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.emit("error", { message: reason });
      throw error;
    } finally {
      this.active = false;
      const cancelled = this.cancelled;
      this.cancelled = false;
      this.emit("turn_end", { cancelled, ok });
    }
  }

  async runInteractive(): Promise<void> {
    const rl = createInterface({ input: stdin, output: stdout });

    try {
      while (true) {
        const input = await rl.question("你: ");
        const reply = await this.handleInput(input);

        if (reply === null) {
          break;
        }

        if (reply) {
          this.renderAnswer(reply);
        }
      }
    } finally {
      rl.close();
    }
  }
}
