import { AgentLoop } from "./agent-loop.js";
import { LLM } from "./llm.js";
import type { PresetName } from "./preset.js";
import { Session } from "./session.js";

export interface AgentOptions {
  llm?: LLM;
  session?: Session;
  /** 工具预设：chat（无工具）、search（仅 web_search）、full（全部工具）。 */
  preset?: PresetName | string;
  /** 交互模式下渲染最终回答，默认输出「Agent: ...」。 */
  renderAnswer?: (answer: string) => void;
}

export class Agent {
  readonly llm: LLM;
  readonly session: Session;
  private readonly loop: AgentLoop;

  constructor(options: AgentOptions = {}) {
    this.llm = options.llm ?? new LLM();
    this.session = options.session ?? new Session();
    this.loop = new AgentLoop(this.llm, this.session, {
      preset: options.preset,
      renderAnswer: options.renderAnswer,
    });
  }

  get presetName(): string {
    return this.loop.presetName;
  }

  /** AgentLoop 事件源，供 TUI / CLI 订阅。 */
  get events(): AgentLoop {
    return this.loop;
  }

  /** 请求取消当前轮次（工具 / LLM 调用无法中途打断，会在下一次检查点停止）。 */
  cancel(): void {
    this.loop.cancel();
  }

  /** 清空会话历史；不会影响已经产生的终端 UI 记录。 */
  clearSession(): void {
    this.session.clear();
  }

  async send(input: string): Promise<string | null> {
    return this.loop.handleInput(input);
  }

  async run(): Promise<void> {
    await this.loop.runInteractive();
  }
}

export interface StartAgentOptions {
  interactive?: boolean;
  input?: string;
  preset?: PresetName | string;
}

/**
 * 启动 Agent。默认进入交互模式；传入 interactive: false 可执行一次模拟对话。
 */
export async function startAgent(options: StartAgentOptions = {}): Promise<Agent> {
  const agent = new Agent({ preset: options.preset });

  if (options.interactive ?? true) {
    await agent.run();
    return agent;
  }

  const input = options.input ?? "你好";
  console.log(`用户: ${input}`);

  const reply = await agent.send(input);
  if (reply) {
    console.log(`Agent: ${reply}`);
  }

  return agent;
}
