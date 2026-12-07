import "./core/env.js";

import { createRequire } from "node:module";

import boxen from "boxen";
import chalk from "chalk";
import { Command } from "commander";
import ora from "ora";

import { Agent } from "./core/agent.js";
import { presetManager } from "./core/preset.js";

// package.json 位于项目根目录：src/index.ts 和 dist/index.js 都能通过 ../ 找到。
const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

const APP_NAME = "Cyber Detective Agent";

function printWelcome(presetName: string, version: string): void {
  const preset = presetManager.getPreset(presetName);
  const toolNames = presetManager
    .getToolsForPreset(presetName)
    .map((tool) => tool.name);
  const chatMode = preset.name === "chat" || toolNames.length === 0;

  const lines = [
    chalk.cyan.bold(APP_NAME),
    chalk.gray("AI 调查终端"),
    "",
    `${chalk.gray("版本")}  ${chalk.white(`v${version}`)}`,
    `${chalk.gray("预设")}  ${chalk.yellow(preset.name)} ${chalk.gray(`· ${preset.description}`)}`,
    `${chalk.gray("工具")}  ${
      toolNames.length > 0
        ? toolNames.map((name) => chalk.green(name)).join(chalk.gray(", "))
        : chalk.gray("未启用")
    }`,
    "",
    chatMode
      ? chalk.magenta("chat 模式：可以随意聊天，当前不会调用任何工具。")
      : chalk.magenta("输入你的问题，Agent 会按需调用工具并生成调查报告。"),
    chalk.gray("输入 exit 退出。"),
  ];

  console.log(
    boxen(lines.join("\n"), {
      padding: { top: 0, bottom: 0, left: 2, right: 2 },
      margin: { top: 1, bottom: 1, left: 1, right: 0 },
      borderStyle: "round",
      borderColor: "cyan",
      title: chalk.cyan(" agent-huo "),
      titleAlignment: "center",
    }),
  );
}

function highlightInline(line: string): string {
  const codeSpans: string[] = [];
  let result = line.replace(/`([^`]+)`/g, (_match, code: string) => {
    codeSpans.push(chalk.cyan(code));
    return `\u0000${codeSpans.length - 1}\u0000`;
  });

  result = result.replace(
    /^(#{1,6})\s+(.*)$/,
    (_match, hashes: string, title: string) =>
      `${chalk.magenta(hashes)} ${chalk.bold.cyan(title)}`,
  );

  result = result.replace(
    /^(\s*>\s?)(.*)$/,
    (_match, marker: string, quote: string) =>
      `${chalk.gray(marker)}${chalk.gray(quote)}`,
  );

  result = result.replace(
    /^(\s*)([-*+]|\d+\.)\s+/,
    (_match, indent: string, marker: string) =>
      `${indent}${chalk.yellow(marker)} `,
  );

  result = result.replace(
    /\*\*(.+?)\*\*/g,
    (_match, bold: string) => chalk.bold.yellow(bold),
  );

  result = result.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    (_match, label: string, url: string) =>
      `${chalk.blue.underline(label)} ${chalk.gray(url)}`,
  );

  return result.replace(
    /\u0000(\d+)\u0000/g,
    (_match, index: string) => codeSpans[Number(index)],
  );
}

/**
 * 对最终回答里的常见 Markdown 做轻量着色；代码块逐行处理，避免误伤块内符号。
 */
function highlightMarkdown(text: string): string {
  let inCodeBlock = false;

  return text
    .split("\n")
    .map((line) => {
      if (line.trimStart().startsWith("```")) {
        inCodeBlock = !inCodeBlock;
        return chalk.gray(line);
      }

      if (inCodeBlock) {
        return chalk.cyan(line);
      }

      if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
        return chalk.gray(line);
      }

      return highlightInline(line);
    })
    .join("\n");
}

function formatAnswer(answer: string): string {
  return boxen(highlightMarkdown(answer), {
    padding: { top: 0, bottom: 0, left: 1, right: 1 },
    margin: { top: 1, bottom: 1, left: 1, right: 0 },
    borderStyle: "round",
    borderColor: "green",
    title: chalk.green(" Agent 回答 "),
    titleAlignment: "left",
  });
}

function isDebugEnabled(): boolean {
  return process.env.DEBUG?.toLowerCase() === "true";
}

function debugLog(label: string, content: string): void {
  if (!isDebugEnabled()) {
    return;
  }

  const colorize = label.startsWith("🤔")
    ? chalk.cyan
    : label.startsWith("🔍")
      ? chalk.yellow
      : label.startsWith("📄")
        ? chalk.green
        : label.startsWith("⚠️")
          ? chalk.red
          : chalk.gray;

  const body = content
    .split("\n")
    .map((line) => `  ${chalk.gray("│")} ${line}`)
    .join("\n");

  console.error(`  ${colorize.bold(label)}`);
  console.error(body);
}

function formatActionInput(
  name: string,
  input: string,
  argKey: string,
): string {
  return `${name}({ ${argKey}: ${JSON.stringify(input)} })`;
}

function createSpinner(text: string) {
  // ora 默认 discardStdin: true，会额外创建 readline 接管 process.stdin；
  // stop() 关闭该实例时会把共享的 stdin pause 掉，导致交互模式下
  // rl.question() 再也收不到输入、进程提前退出。这里必须关闭该行为。
  return ora({
    text,
    spinner: "dots",
    color: "cyan",
    discardStdin: false,
  }).start();
}

/**
 * CLI 模式的事件消费者：把 AgentLoop 的事件还原成 ora 进度和 DEBUG 日志。
 * TUI 模式不会加载这个函数，避免两套渲染互相干扰。
 */
function attachCliProgress(agent: Agent): () => void {
  let spinner: ReturnType<typeof ora> | null = null;

  const stop = (): void => {
    if (spinner) {
      spinner.stop();
      spinner = null;
    }
  };

  const start = (text: string): void => {
    stop();
    spinner = createSpinner(text);
  };

  const handleThinkingStart = (payload: { label: string }): void => {
    start(payload.label);
  };

  const handleThinkingEnd = (): void => {
    stop();
  };

  const handleThought = (payload: { text: string }): void => {
    debugLog("🤔 [Thought]", payload.text);
  };

  const handleActionStart = (payload: {
    name: string;
    input: string;
    argKey: string;
    label: string;
  }): void => {
    debugLog(
      "🔍 [Action]",
      formatActionInput(payload.name, payload.input, payload.argKey),
    );
    start(payload.label);
  };

  const handleActionEnd = (payload: {
    name: string;
    ok: boolean;
    durationMs: number;
    preview: string;
  }): void => {
    if (spinner) {
      const label = payload.ok
        ? chalk.green(`${payload.name} 完成`)
        : chalk.red(`${payload.name} 执行失败`);
      const text = `${label} ${chalk.gray(`(${payload.durationMs}ms)`)}`;

      if (payload.ok) {
        spinner.succeed(text);
      } else {
        spinner.fail(text);
      }
      spinner = null;
    }

    debugLog("📄 [Observation]", payload.preview);
  };

  const handleParseError = (payload: { message: string }): void => {
    debugLog("⚠️ [Parse]", payload.message);
  };

  const handleReportSaved = (payload: { path: string | null }): void => {
    if (payload.path) {
      debugLog("📝 [Report]", payload.path);
    }
  };

  const handleStop = (): void => {
    stop();
  };

  agent.events.on("thinking_start", handleThinkingStart);
  agent.events.on("thinking_end", handleThinkingEnd);
  agent.events.on("thought", handleThought);
  agent.events.on("action_start", handleActionStart);
  agent.events.on("action_end", handleActionEnd);
  agent.events.on("parse_error", handleParseError);
  agent.events.on("report_saved", handleReportSaved);
  agent.events.on("error", handleStop);
  agent.events.on("turn_end", handleStop);

  return () => {
    agent.events.off("thinking_start", handleThinkingStart);
    agent.events.off("thinking_end", handleThinkingEnd);
    agent.events.off("thought", handleThought);
    agent.events.off("action_start", handleActionStart);
    agent.events.off("action_end", handleActionEnd);
    agent.events.off("parse_error", handleParseError);
    agent.events.off("report_saved", handleReportSaved);
    agent.events.off("error", handleStop);
    agent.events.off("turn_end", handleStop);
    stop();
  };
}

async function askOnce(question: string, preset?: string): Promise<void> {
  const agent = new Agent({ preset });
  printWelcome(agent.presetName, pkg.version);

  const detach = attachCliProgress(agent);

  try {
    const answer = await agent.send(question);

    if (answer) {
      console.log(formatAnswer(answer));
    }
  } finally {
    detach();
  }
}

async function runInteractive(preset?: string): Promise<void> {
  const agent = new Agent({
    preset,
    renderAnswer: (answer) => console.log(formatAnswer(answer)),
  });

  printWelcome(agent.presetName, pkg.version);

  const detach = attachCliProgress(agent);

  try {
    await agent.run();
  } finally {
    detach();
  }

  console.log(chalk.gray("对话已结束。"));
}

async function main(): Promise<void> {
  const program = new Command();

  program
    .name("agent-huo")
    .description(
      "全能调查员 Agent：搜索、抓取、计算、自动归档调查简报",
    )
    .version(pkg.version)
    .argument("[question]", "单次提问并输出结果（等价于 -q）")
    .option("-q, --question <text>", "单次提问并输出结果")
    .option("-i, --interactive", "进入持续对话模式")
    .option(
      "-p, --preset <name>",
      "工具预设：chat（无工具）| search（仅 web_search）| full（全部工具）",
      "full",
    );

  program.parse(process.argv);

  const options = program.opts() as {
    question?: string;
    interactive?: boolean;
    preset?: string;
  };
  const positionalQuestion: string | undefined =
    program.args.length > 0 ? program.args[0] : undefined;

  if (options.question !== undefined && positionalQuestion !== undefined) {
    console.error("请只使用一种提问方式：位置参数或 -q，不要同时使用。");
    program.outputHelp();
    process.exitCode = 1;
    return;
  }

  const question = options.question ?? positionalQuestion;

  if (question !== undefined && options.interactive) {
    console.error("不能同时使用提问参数和 -i。");
    program.outputHelp();
    process.exitCode = 1;
    return;
  }

  if (question !== undefined) {
    await askOnce(question, options.preset);
    return;
  }

  if (options.interactive) {
    await runInteractive(options.preset);
    return;
  }

  program.outputHelp();
  process.exitCode = 1;
}

void main().catch((error: unknown) => {
  console.error(
    chalk.red("Agent 运行出错:"),
    error instanceof Error ? error.message : error,
  );
  process.exitCode = 1;
});
