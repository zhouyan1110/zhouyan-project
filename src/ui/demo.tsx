import "../core/env.js";

import { createRequire } from "node:module";
import type { ReactElement } from "react";
import { useState } from "react";
import { render, useApp } from "ink";

import { Agent } from "../core/agent.js";
import { App, useAgentSession, type UiEntry } from "./App.js";

const require = createRequire(import.meta.url);
const pkg = require("../../package.json") as { version: string };

function presetFromArgv(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--preset" || arg === "-p") {
      return argv[index + 1];
    }

    if (arg.startsWith("--preset=")) {
      return arg.slice("--preset=".length);
    }
  }

  return undefined;
}

function UiApp({ agent }: { agent: Agent }): ReactElement {
  const { exit } = useApp();
  const session = useAgentSession(agent);

  return (
    <App
      entries={session.entries}
      thinking={session.thinking}
      processing={session.processing}
      runningTool={session.runningTool}
      statusText={session.statusText}
      pending={session.pending}
      preset={agent.presetName}
      version={pkg.version}
      onSubmit={session.submit}
      onCancel={session.cancel}
      onExit={() => exit()}
    />
  );
}

/**
 * Agent 启动失败（例如缺少 API Key、预设名错误）时的降级界面。
 * 仍然使用同一套 TUI 外壳，保证用户能看到明确的错误与操作提示。
 */
function ConfigErrorApp({ message }: { message: string }): ReactElement {
  const { exit } = useApp();
  const [entries, setEntries] = useState<UiEntry[]>([
    {
      id: "config-error",
      kind: "notice",
      tone: "error",
      text: message,
    },
    {
      id: "config-hint",
      kind: "notice",
      text: "请在项目根目录的 .env 中配置老师提供的平台 Key：TEACHER_API_KEY=sk-你的key，然后重新运行 npm run ui。",
    },
  ]);

  const appendHint = (): void => {
    setEntries((current) => [
      ...current,
      {
        id: `config-hint-${current.length}`,
        kind: "notice",
        text: "配置尚未生效：请修改 .env 后重新启动 npm run ui。",
      },
    ]);
  };

  return (
    <App
      entries={entries}
      preset={presetFromArgv(process.argv.slice(2)) ?? "full"}
      version={pkg.version}
      statusText="配置错误"
      placeholder="配置缺失 · 修改 .env 后重新启动"
      onSubmit={appendHint}
      onExit={() => exit()}
    />
  );
}

const preset = presetFromArgv(process.argv.slice(2));
let agent: Agent | null = null;
let startupError: string | null = null;

try {
  agent = new Agent({ preset, renderAnswer: () => {} });
} catch (error) {
  startupError = error instanceof Error ? error.message : String(error);
}

const useAltScreen = process.stdout.isTTY === true;
let screenRestored = false;

/** 固定全屏布局需要备用屏；退出时恢复用户原来的终端与滚动历史。 */
function restoreScreen(): void {
  if (!useAltScreen || screenRestored) {
    return;
  }

  screenRestored = true;
  process.stdout.write("\u001B[?1049l");
}

if (useAltScreen) {
  process.stdout.write("\u001B[?1049h\u001B[H\u001B[2J");
  process.once("exit", restoreScreen);

  const handleSignal = (): void => {
    restoreScreen();
    process.exit(0);
  };

  process.once("SIGTERM", handleSignal);
  process.once("SIGINT", handleSignal);
}

const app = render(
  agent ? <UiApp agent={agent} /> : <ConfigErrorApp message={startupError ?? "未知错误"} />,
  { exitOnCtrlC: false },
);

await app.waitUntilExit();
restoreScreen();
process.off("exit", restoreScreen);
process.stdout.write("\n已退出 Agent 交互界面。\n");
