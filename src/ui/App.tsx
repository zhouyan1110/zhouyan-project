import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Box, Text, useInput, useStdout } from "ink";

import type { Agent } from "../core/agent.js";
import type { AgentEvents } from "../core/agent-loop.js";

export type ToolState = "running" | "done" | "error";

export interface ToolCall {
  name: string;
  /** 工具入参字段名，例如 web_search 的 query。 */
  argKey: string;
  input: string;
  state: ToolState;
  label?: string;
  durationMs?: number;
  /** 工具返回的一行摘要。 */
  preview?: string;
}

export type UiEntry =
  | { id: string; kind: "notice"; text: string; tone?: "info" | "error" }
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "tool"; call: ToolCall }
  | { id: string; kind: "answer"; text: string };

export interface AppProps {
  /** 已完成、进入历史区的记录（屏幕只显示最近放得下的部分）。 */
  entries: UiEntry[];
  /** 正在执行、每帧都会刷新的工具调用；完成后由调用方移入 entries。 */
  runningTool?: ToolCall | null;
  /** 模型思考中（尚未产生工具调用或最终回答）。 */
  thinking?: boolean;
  /** 一轮任务正在进行（包括报告整理等没有 spinner 的阶段）。 */
  processing?: boolean;
  /** 状态栏显示的任务状态文案；缺省时按 thinking/runningTool 推导。 */
  statusText?: string;
  pending?: number;
  model?: string;
  preset?: string;
  version?: string;
  placeholder?: string;
  onSubmit?: (text: string) => void;
  /** Esc 取消当前执行。 */
  onCancel?: () => void;
  onExit?: () => void;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** TUI 配色：低饱和标题 + 高对比强调色，避免终端里花成一片。 */
const THEME = {
  accent: "#22d3ee",
  accentSoft: "#67e8f9",
  violet: "#c084fc",
  text: "#e2e8f0",
  muted: "#94a3b8",
  faint: "#64748b",
  border: "#334155",
  success: "#4ade80",
  warning: "#fbbf24",
  danger: "#f87171",
} as const;

const MASCOT_TAIL_FRAMES = ["~", "~~", "~~~", "~~"];

/**
 * 固定全屏布局需要主动跟随终端尺寸：Ink 只会在渲染时读取
 * stdout.rows，组件自己不留尺寸的话，拉伸窗口后布局会卡在旧高度。
 */
function useTerminalSize(): { columns: number; rows: number } {
  const { stdout } = useStdout();
  const read = useCallback(
    () => ({
      columns: stdout.columns || 80,
      rows: stdout.rows || 24,
    }),
    [stdout],
  );
  const [size, setSize] = useState(read);

  useEffect(() => {
    const handleResize = (): void => setSize(read());
    stdout.on("resize", handleResize);
    return () => {
      stdout.off("resize", handleResize);
    };
  }, [stdout, read]);

  return size;
}

/** 猫尾巴摆动 + 偶尔眨眼；用较慢的帧率避免抢输入时的注意力。 */
function useMascotFrame(): { eyes: string; tail: string } {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setTick((current) => current + 1);
    }, 280);

    return () => clearInterval(timer);
  }, []);

  return {
    eyes: tick % 16 === 8 || tick % 16 === 9 ? "-.-" : "o.o",
    tail: MASCOT_TAIL_FRAMES[tick % MASCOT_TAIL_FRAMES.length],
  };
}

function charWidth(code: number): number {
  const wide =
    code >= 0x1100 &&
    (code <= 0x115f ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff) ||
      (code >= 0x20000 && code <= 0x3fffd));

  return wide ? 2 : 1;
}

function visualWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += charWidth(char.codePointAt(0) ?? 0);
  }
  return width;
}

function wrappedLineCount(text: string, width: number): number {
  const usable = Math.max(width, 8);
  return text
    .split("\n")
    .reduce(
      (total, line) => total + Math.max(1, Math.ceil(visualWidth(line) / usable)),
      0,
    );
}

/** 估算一条记录占用的终端行数，用于只渲染当前窗口放得下的最近记录。 */
function entryHeight(entry: UiEntry, columns: number): number {
  switch (entry.kind) {
    case "user":
    case "notice":
      return wrappedLineCount(entry.text, columns - 4) + 1;

    case "tool": {
      const preview =
        entry.call.preview
          ?.split("\n")
          .reduce(
            (total, line) => total + wrappedLineCount(line, columns - 6),
            0,
          ) ?? 0;

      return wrappedLineCount(`${entry.call.name} ${toolArgs(entry.call)}`, columns - 8) + 1 + preview;
    }

    case "answer":
      return wrappedLineCount(entry.text, columns - 6) + 5;
  }
}

interface EntryWindow {
  items: UiEntry[];
  /** 窗口上方还有多少条更早的记录。 */
  hiddenAbove: number;
  /** 上翻后，窗口下方还有多少条更新的记录。 */
  hiddenBelow: number;
  /** 实际生效的向上滚动行数；内容不足一屏时会被收敛到 0。 */
  skip: number;
}

function cropEntries(
  entries: UiEntry[],
  columns: number,
  budget: number,
  skipRows = 0,
): EntryWindow {
  if (entries.length === 0) {
    return { items: [], hiddenAbove: 0, hiddenBelow: 0, skip: 0 };
  }

  const heights = entries.map((entry) => entryHeight(entry, columns));
  const total = heights.reduce((sum, height) => sum + height, 0);
  const maxSkip = Math.max(total - budget, 0);
  const skip = Math.min(Math.max(skipRows, 0), maxSkip);
  const bottom = total - skip;

  // 先找到滚动后窗口底边落在哪条记录上，再从该条开始向上填满一屏。
  let cumulative = 0;
  let endExclusive = entries.length;

  for (let index = 0; index < entries.length; index += 1) {
    cumulative += heights[index];

    if (cumulative >= bottom) {
      endExclusive = index + 1;
      break;
    }
  }

  const items: UiEntry[] = [];
  let used = 0;
  let startIndex = endExclusive;

  for (let index = endExclusive - 1; index >= 0; index -= 1) {
    const height = heights[index];

    if (items.length > 0 && used + height > budget) {
      break;
    }

    items.unshift(entries[index]);
    used += height;
    startIndex = index;

    if (used >= budget) {
      break;
    }
  }

  if (items.length === 0) {
    // 极端窄屏下也至少让最新一条出现，宁可裁掉底部留白。
    items.push(entries[entries.length - 1]);
    startIndex = entries.length - 1;
  }

  return {
    items,
    hiddenAbove: startIndex,
    hiddenBelow: entries.length - endExclusive,
    skip,
  };
}

/**
 * 独立的小 hook：用 setInterval 驱动转圈动画。
 * 固定全屏布局下整块界面都由 Ink 逐帧重绘，动画可以直接放在任意位置。
 */
function useSpinnerFrame(active: boolean): string {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    if (!active) {
      setFrame(0);
      return;
    }

    const timer = setInterval(() => {
      setFrame((current) => (current + 1) % SPINNER_FRAMES.length);
    }, 90);

    return () => clearInterval(timer);
  }, [active]);

  return active ? SPINNER_FRAMES[frame] : "▶";
}

function Header({
  version,
  model,
  columns,
  compact,
}: {
  version: string;
  model: string;
  columns: number;
  compact: boolean;
}): ReactNode {
  const { eyes, tail } = useMascotFrame();
  const divider = "─".repeat(Math.max(columns - 2, 10));

  // 只保留猫头：尾巴从脑袋后面探出来，不单独占一行。
  const catLines = [
    <Text key="ears" color={THEME.accentSoft}>
      {"   /\\_/\\"}
    </Text>,
    <Text key="face">
      <Text color={THEME.accentSoft}>{"  ( "}</Text>
      <Text color={THEME.warning}>{eyes}</Text>
      <Text color={THEME.accentSoft}>{" )"}</Text>
    </Text>,
    <Text key="mouth">
      <Text color={THEME.accentSoft}>{"   > ^ <"}</Text>
      <Text color={THEME.violet}>{tail}</Text>
    </Text>,
  ];

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box flexDirection="row">
        <Box flexDirection="column" marginRight={2} width={12} flexShrink={0}>
          {catLines}
        </Box>
        <Box flexDirection="column" flexGrow={1}>
          <Box justifyContent="space-between" width="100%">
            <Text wrap="truncate">
              <Text bold color={THEME.accent}>
                ◈ AGENT-HUO
              </Text>
              <Text color={THEME.faint}> v{version}</Text>
            </Text>
            <Text color={THEME.faint} wrap="truncate">
              {model}
            </Text>
          </Box>
          <Text color={THEME.faint} wrap="truncate">
            AI 调查终端
          </Text>
          <Text color={THEME.faint} wrap="truncate">
            <Text color={THEME.accentSoft}>/help</Text> 帮助
            <Text color={THEME.border}> · </Text>
            <Text color={THEME.accentSoft}>Esc</Text> 取消
            <Text color={THEME.border}> · </Text>
            <Text color={THEME.accentSoft}>Ctrl+C</Text> 退出
          </Text>
        </Box>
      </Box>
      <Text color={THEME.border}>{divider}</Text>
      {compact ? null : <Text> </Text>}
    </Box>
  );
}

const MAX_ARG_LENGTH = 56;

function toolArgs(call: ToolCall): string {
  const input = call.input.replace(/\s+/g, " ").trim();
  const compact =
    input.length > MAX_ARG_LENGTH ? `${input.slice(0, MAX_ARG_LENGTH)}…` : input;

  return `${call.argKey} ${JSON.stringify(compact)}`;
}

function formatDuration(durationMs?: number): string {
  if (durationMs === undefined) {
    return "";
  }

  return durationMs < 1000
    ? `${durationMs}ms`
    : `${(durationMs / 1000).toFixed(1)}s`;
}

function ToolLine({ call }: { call: ToolCall }): ReactNode {
  const done = call.state === "done";
  const statusColor = done ? THEME.success : THEME.danger;

  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between" width="100%">
        <Text>
          <Text color={statusColor}>{done ? "✓ " : "✕ "}</Text>
          <Text bold color={THEME.text}>
            {call.name}
          </Text>
          <Text color={THEME.faint}> {toolArgs(call)}</Text>
        </Text>
        <Text color={THEME.faint}>{formatDuration(call.durationMs)}</Text>
      </Box>
      {call.preview
        ? call.preview.split("\n").map((line, index) => (
            <Text key={index} color={THEME.muted}>
              {"  "}
              {line}
            </Text>
          ))
        : null}
    </Box>
  );
}

function EntryView({ entry }: { entry: UiEntry }): ReactNode {
  switch (entry.kind) {
    case "user":
      return (
        <Box paddingLeft={1} marginTop={1}>
          <Text>
            <Text bold color={THEME.accentSoft}>
              ❯{" "}
            </Text>
            <Text color={THEME.text}>{entry.text}</Text>
          </Text>
        </Box>
      );

    case "tool":
      return (
        <Box paddingLeft={1} marginTop={1}>
          <ToolLine call={entry.call} />
        </Box>
      );

    case "answer":
      return (
        <Box flexDirection="column" paddingLeft={1} marginTop={1}>
          <Text>
            <Text color={THEME.success}>◆ </Text>
            <Text bold color={THEME.success}>
              结论
            </Text>
          </Text>
          <Box
            borderStyle="round"
            borderColor={THEME.border}
            paddingX={1}
            marginTop={1}
            flexDirection="column"
            width="100%"
          >
            {entry.text.split("\n").map((line, index) => (
              <Text key={index} color={THEME.text}>
                {line || " "}
              </Text>
            ))}
          </Box>
        </Box>
      );

    case "notice":
      return (
        <Box paddingLeft={2} marginTop={1}>
          <Text color={entry.tone === "error" ? THEME.danger : THEME.faint}>
            · {entry.text}
          </Text>
        </Box>
      );

    default:
      return null;
  }
}

function RunningTool({ call }: { call: ToolCall }): ReactNode {
  const frame = useSpinnerFrame(true);

  return (
    <Box paddingLeft={1} marginTop={1} height={1} flexShrink={0}>
      <Text wrap="truncate">
        <Text color={THEME.warning}>{frame} </Text>
        <Text bold color={THEME.text}>
          {call.name}
        </Text>
        <Text color={THEME.muted}> {call.label ?? "执行中…"}</Text>
      </Text>
    </Box>
  );
}

function ThinkingLine(): ReactNode {
  const frame = useSpinnerFrame(true);

  return (
    <Box paddingLeft={1} marginTop={1} height={1} flexShrink={0}>
      <Text wrap="truncate">
        <Text color={THEME.accent}>{frame} </Text>
        <Text color={THEME.muted}>思考中…</Text>
      </Text>
    </Box>
  );
}

function HelpPanel(): ReactNode {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={THEME.border}
      paddingX={1}
      marginTop={1}
      height={5}
      flexShrink={0}
    >
      <Text bold color={THEME.accentSoft}>
        快捷键
      </Text>
      <Text wrap="truncate">
        <Text bold color={THEME.warning}>
          Enter
        </Text>
        <Text color={THEME.muted}> 发送</Text>
        <Text color={THEME.border}>   ·   </Text>
        <Text bold color={THEME.warning}>
          Esc
        </Text>
        <Text color={THEME.muted}> 取消执行</Text>
        <Text color={THEME.border}>   ·   </Text>
        <Text bold color={THEME.warning}>
          Ctrl+C
        </Text>
        <Text color={THEME.muted}> 退出</Text>
      </Text>
      <Text wrap="truncate">
        <Text bold color={THEME.accentSoft}>
          /help
        </Text>
        <Text color={THEME.muted}> 帮助</Text>
        <Text color={THEME.border}>   ·   </Text>
        <Text bold color={THEME.accentSoft}>
          /clear
        </Text>
        <Text color={THEME.muted}> 清空上下文</Text>
        <Text color={THEME.border}>   ·   </Text>
        <Text bold color={THEME.accentSoft}>
          /exit
        </Text>
        <Text color={THEME.muted}> 退出</Text>
      </Text>
      <Text wrap="truncate">
        <Text bold color={THEME.warning}>
          PgUp/PgDn
        </Text>
        <Text color={THEME.muted}> 翻看历史</Text>
        <Text color={THEME.border}>   ·   </Text>
        <Text bold color={THEME.warning}>
          End
        </Text>
        <Text color={THEME.muted}> 回到最新</Text>
      </Text>
    </Box>
  );
}

function InputBar({
  value,
  busy,
  placeholder,
}: {
  value: string;
  busy: boolean;
  placeholder: string;
}): ReactNode {
  return (
    <Box
      borderStyle="round"
      borderColor={busy ? THEME.accent : THEME.border}
      paddingX={1}
      marginTop={1}
      width="100%"
      height={3}
      flexShrink={0}
      overflow="hidden"
    >
      <Text>
        <Text bold color={THEME.accentSoft}>
          ❯{" "}
        </Text>
        <Text color={THEME.text}>{value}</Text>
        <Text inverse> </Text>
        {value ? null : <Text color={THEME.faint}>{placeholder}</Text>}
      </Text>
    </Box>
  );
}

function StatusBar({
  model,
  statusText,
  pending,
  busy,
  preset,
}: {
  model: string;
  statusText: string;
  pending: number;
  busy: boolean;
  preset: string;
}): ReactNode {
  return (
    <Box
      paddingX={1}
      width="100%"
      height={1}
      flexShrink={0}
      justifyContent="space-between"
    >
      <Text wrap="truncate">
        <Text color={busy ? THEME.warning : THEME.success}>●</Text>
        <Text color={THEME.muted}>
          {" "}
          {model}  ·  {statusText}
          {pending > 0 ? `  ·  待处理 ${pending}` : ""}
        </Text>
      </Text>
      <Text color={THEME.faint} wrap="truncate">
        {preset}
      </Text>
    </Box>
  );
}

export function App({
  entries,
  runningTool = null,
  thinking = false,
  processing = false,
  statusText,
  pending = 0,
  model = "deepseek-v4.1-flash",
  preset = "full",
  version = "1.0.0",
  placeholder = "输入你的问题，Enter 发送…",
  onSubmit,
  onCancel,
  onExit,
}: AppProps): ReactNode {
  const [input, setInput] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  /** 历史区向上滚动的行数；0 表示贴在最新记录底部。 */
  const [scrollOffset, setScrollOffset] = useState(0);
  const busy = processing || thinking || runningTool !== null;
  const currentStatus =
    statusText ??
    (runningTool
      ? "执行中"
      : thinking
        ? "思考中"
        : processing
          ? "处理中"
          : "空闲");

  const { columns, rows } = useTerminalSize();
  const compact = rows < 20;
  const headerHeight = compact ? 4 : 5;
  const dynamicHeight =
    (thinking || runningTool ? 2 : 0) + (helpOpen ? 6 : 0);
  const budget = Math.max(rows - headerHeight - 4 - 1 - dynamicHeight, 3);

  const totalHeight = entries.reduce(
    (sum, entry) => sum + entryHeight(entry, columns),
    0,
  );
  const maxScroll = Math.max(totalHeight - Math.max(budget - 2, 1), 0);
  const scroll = Math.min(scrollOffset, maxScroll);
  const maxScrollRef = useRef(maxScroll);
  maxScrollRef.current = maxScroll;

  // 折叠提示与上翻提示各占一行；多算一轮，让窗口高度和提示行数稳定下来。
  let reserve = 0;
  let window = cropEntries(entries, columns, budget, scroll);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const wanted =
      (window.hiddenAbove > 0 ? 1 : 0) + (window.skip > 0 ? 1 : 0);

    if (wanted === reserve) {
      break;
    }

    reserve = wanted;
    window = cropEntries(
      entries,
      columns,
      Math.max(budget - reserve, 1),
      scroll,
    );
  }

  const scrollBy = (delta: number): void => {
    setScrollOffset((current) =>
      Math.max(0, Math.min(current + delta, maxScrollRef.current)),
    );
  };

  const pageStep = Math.max(3, budget - 2);
  const halfPageStep = Math.max(1, Math.floor(budget / 2));

  useInput((character, key) => {
    if (key.ctrl && character === "c") {
      onExit?.();
      return;
    }

    if (key.pageUp) {
      scrollBy(pageStep);
      return;
    }

    if (key.pageDown) {
      scrollBy(-pageStep);
      return;
    }

    if (key.home) {
      scrollBy(maxScrollRef.current);
      return;
    }

    if (key.end) {
      setScrollOffset(0);
      return;
    }

    if (key.ctrl && character === "u") {
      scrollBy(halfPageStep);
      return;
    }

    if (key.ctrl && character === "d") {
      scrollBy(-halfPageStep);
      return;
    }

    if (key.escape) {
      if (helpOpen) {
        setHelpOpen(false);
        return;
      }

      if (busy) {
        onCancel?.();
        return;
      }

      setInput("");
      return;
    }

    if (key.return) {
      const text = input.trim();
      setInput("");

      if (!text) {
        return;
      }

      if (text === "/help") {
        setHelpOpen((open) => !open);
        return;
      }

      if (text === "/exit" || text.toLowerCase() === "exit") {
        onExit?.();
        return;
      }

      setScrollOffset(0);
      onSubmit?.(text);
      return;
    }

    if (key.backspace || key.delete) {
      setInput((current) => Array.from(current).slice(0, -1).join(""));
      return;
    }

    if (key.ctrl || key.meta) {
      return;
    }

    if (character) {
      setInput((current) => current + character);
    }
  });

  return (
    <Box
      flexDirection="column"
      width="100%"
      height={rows}
      overflow="hidden"
    >
      <Header
        version={version}
        model={model}
        columns={columns}
        compact={compact}
      />

      <Box
        flexDirection="column"
        width="100%"
        height={budget}
        overflow="hidden"
      >
        {window.hiddenAbove > 0 ? (
          <Text color={THEME.faint} wrap="truncate">
            {"  "}↑ 更早的 {window.hiddenAbove} 条记录
            {window.skip > 0 ? " · 可用 PgUp 继续上翻" : "已折叠 · PgUp 上翻"}
          </Text>
        ) : null}
        {window.items.map((entry) => (
          <EntryView key={entry.id} entry={entry} />
        ))}
        {window.skip > 0 ? (
          <Text color={THEME.accentSoft} wrap="truncate">
            {"  "}↓ PgDn 下翻 · End 回到最新
            {window.hiddenBelow > 0 ? ` · 下方还有 ${window.hiddenBelow} 条` : ""}
          </Text>
        ) : null}
      </Box>

      {runningTool ? (
        <RunningTool call={runningTool} />
      ) : thinking ? (
        <ThinkingLine />
      ) : null}
      {helpOpen ? <HelpPanel /> : null}

      <InputBar value={input} busy={busy} placeholder={placeholder} />
      <StatusBar
        model={model}
        statusText={currentStatus}
        pending={pending}
        busy={busy}
        preset={preset}
      />
    </Box>
  );
}

type EventPayload<K extends keyof AgentEvents> =
  AgentEvents[K] extends [infer Payload] ? Payload : never;

export interface AgentSession {
  entries: UiEntry[];
  runningTool: ToolCall | null;
  thinking: boolean;
  processing: boolean;
  statusText?: string;
  pending: number;
  submit: (text: string) => void;
  cancel: () => void;
}

/**
 * 把 AgentLoop 的事件流翻译成 Ink 需要的 UI 状态。
 *
 * - 事件负责「追加历史」：turn_start / action_end / final_answer；
 * - 模型思考内容只留在内部 trace 与报告中，终端不展示；
 * - 正在变化的状态单独存放：runningTool / thinking / processing / statusText，
 *   由 App 在固定全屏布局里逐帧刷新。
 */
export function useAgentSession(agent: Agent): AgentSession {
  const [entries, setEntries] = useState<UiEntry[]>(() => [
    {
      id: "welcome",
      kind: "notice",
      text: "Agent 已就绪 · 输入问题开始调查",
    },
  ]);
  const [runningTool, setRunningTool] = useState<ToolCall | null>(null);
  const [thinking, setThinking] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [statusText, setStatusText] = useState<string | undefined>();
  const idRef = useRef(0);
  const busyRef = useRef(false);

  const append = useCallback((entry: UiEntry) => {
    setEntries((current) => [...current, entry]);
  }, []);

  const nextId = useCallback((prefix: string) => {
    idRef.current += 1;
    return `${prefix}-${idRef.current}`;
  }, []);

  useEffect(() => {
    const handleTurnStart = (payload: EventPayload<"turn_start">) => {
      busyRef.current = true;
      setProcessing(true);
      setThinking(true);
      setStatusText(undefined);
      setRunningTool(null);
      append({
        id: nextId("user"),
        kind: "user",
        text: payload.input,
      });
    };

    const handleThinkingStart = () => {
      setThinking(true);
      setStatusText(undefined);
    };

    const handleThinkingEnd = () => {
      setThinking(false);
    };

    const handleActionStart = (payload: EventPayload<"action_start">) => {
      setThinking(false);
      setRunningTool({
        name: payload.name,
        argKey: payload.argKey,
        input: payload.input,
        state: "running",
        label: payload.label,
      });
    };

    const handleActionEnd = (payload: EventPayload<"action_end">) => {
      setRunningTool(null);
      append({
        id: nextId("tool"),
        kind: "tool",
        call: {
          name: payload.name,
          argKey: payload.argKey,
          input: payload.input,
          state: payload.ok ? "done" : "error",
          durationMs: payload.durationMs,
          preview: payload.preview,
        },
      });
    };

    const handleFinalAnswer = (payload: EventPayload<"final_answer">) => {
      append({
        id: nextId("answer"),
        kind: "answer",
        text: payload.answer,
      });
    };

    const handleReportSaved = (payload: EventPayload<"report_saved">) => {
      if (payload.path) {
        const shortPath = payload.path.split(/[\\/]/).slice(-2).join("/");
        append({
          id: nextId("notice"),
          kind: "notice",
          text: `报告已保存：${shortPath}`,
        });
        return;
      }

      append({
        id: nextId("notice"),
        kind: "notice",
        tone: "error",
        text: "报告保存失败。",
      });
    };

    const handleParseError = (payload: EventPayload<"parse_error">) => {
      append({
        id: nextId("notice"),
        kind: "notice",
        tone: "error",
        text: payload.message,
      });
    };

    const handleError = (payload: EventPayload<"error">) => {
      setThinking(false);
      setRunningTool(null);
      append({
        id: nextId("notice"),
        kind: "notice",
        tone: "error",
        text: payload.message,
      });
    };

    const handleCancelRequested = () => {
      setStatusText("正在取消…");
    };

    const handleReportSaving = () => {
      setStatusText("整理报告…");
    };

    const handleTurnEnd = (payload: EventPayload<"turn_end">) => {
      busyRef.current = false;
      setProcessing(false);
      setThinking(false);
      setRunningTool(null);
      setStatusText(undefined);

      if (payload.cancelled) {
        append({
          id: nextId("notice"),
          kind: "notice",
          text: "已取消当前任务。",
        });
      }
    };

    agent.events.on("turn_start", handleTurnStart);
    agent.events.on("thinking_start", handleThinkingStart);
    agent.events.on("thinking_end", handleThinkingEnd);
    agent.events.on("action_start", handleActionStart);
    agent.events.on("action_end", handleActionEnd);
    agent.events.on("final_answer", handleFinalAnswer);
    agent.events.on("report_saved", handleReportSaved);
    agent.events.on("parse_error", handleParseError);
    agent.events.on("error", handleError);
    agent.events.on("cancel_requested", handleCancelRequested);
    agent.events.on("report_saving", handleReportSaving);
    agent.events.on("turn_end", handleTurnEnd);

    return () => {
      agent.events.off("turn_start", handleTurnStart);
      agent.events.off("thinking_start", handleThinkingStart);
      agent.events.off("thinking_end", handleThinkingEnd);
      agent.events.off("action_start", handleActionStart);
      agent.events.off("action_end", handleActionEnd);
      agent.events.off("final_answer", handleFinalAnswer);
      agent.events.off("report_saved", handleReportSaved);
      agent.events.off("parse_error", handleParseError);
      agent.events.off("error", handleError);
      agent.events.off("cancel_requested", handleCancelRequested);
      agent.events.off("report_saving", handleReportSaving);
      agent.events.off("turn_end", handleTurnEnd);
    };
  }, [agent, append, nextId]);

  const submit = useCallback(
    (raw: string) => {
      const text = raw.trim();

      if (!text) {
        return;
      }

      if (text === "/clear") {
        if (busyRef.current) {
          append({
            id: nextId("notice"),
            kind: "notice",
            tone: "error",
            text: "当前任务执行中，请稍候…",
          });
          return;
        }

        agent.clearSession();
        append({
          id: nextId("notice"),
          kind: "notice",
          text: "已清空上下文（屏幕上的历史记录会保留）。",
        });
        return;
      }

      if (busyRef.current) {
        append({
          id: nextId("notice"),
          kind: "notice",
          tone: "error",
          text: "当前任务执行中，请稍候…",
        });
        return;
      }

      busyRef.current = true;
      setProcessing(true);
      setThinking(true);
      setStatusText(undefined);

      void agent
        .send(text)
        .catch(() => {
          // 具体错误已由 AgentLoop 的 error 事件写入 entries。
        })
        .finally(() => {
          busyRef.current = false;
          setProcessing(false);
          setThinking(false);
        });
    },
    [agent, append, nextId],
  );

  const cancel = useCallback(() => {
    if (!busyRef.current) {
      return;
    }

    setStatusText("正在取消…");
    agent.cancel();
  }, [agent]);

  return {
    entries,
    runningTool,
    thinking,
    processing,
    statusText,
    pending: 0,
    submit,
    cancel,
  };
}
