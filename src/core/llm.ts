import "./env.js";

import OpenAI from "openai";

const DEFAULT_BASE_URL = "http://192.168.89.1:3065/v1";
const DEFAULT_MODEL = "deepseek-v4.1-flash";
const PLACEHOLDER_API_KEY = "sk-你的key";
const MAX_OUTPUT_TOKENS = 8_000;
const REQUEST_TIMEOUT_MS = 120_000;

const DEFAULT_SYSTEM_PROMPT = `你是「互联网吃瓜与赛博断案」Agent。
用户会给你一个网络事件，以及联网搜索到的资料，请按下面的结构回应：
1. 案情摘要：用几句话复述你理解到的事实；
2. 事实与传闻：区分「已确认的信息」和「未经证实的说法」；
3. 赛博断案：给出你的判断、推理依据，以及仍缺失的关键信息；
4. 吃瓜提醒：语气像资深吃瓜群众，理性克制，不网暴、不编造、不泄露隐私。
如果信息不足以判断，直接说明还缺什么，不要硬下结论。`;

export interface LLMOptions {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  systemPrompt?: string;
}

export interface LLMChatResult {
  /** 模型返回的正文；被截断时可能是空字符串。 */
  content: string;
  /** "stop" 表示正常结束，"length" 表示达到 max_tokens 上限。 */
  finishReason: string | null;
}

/**
 * 通过 OpenAI 兼容协议调用本地 Agent2API 网关（默认 http://192.168.89.1:3065/v1）。
 * 网关再按模型名路由到 deepseek / glm / kimi 等后端模型。
 */
export class LLM {
  private readonly client: OpenAI;
  private readonly model: string;
  private readonly systemPrompt: string;

  constructor(options: LLMOptions = {}) {
    const apiKey = options.apiKey ?? process.env.TEACHER_API_KEY?.trim();

    if (!apiKey || apiKey === PLACEHOLDER_API_KEY) {
      throw new Error(
        "未检测到有效的 TEACHER_API_KEY。请在项目根目录的 .env 文件中写入网关 Key：TEACHER_API_KEY=sk-你的key",
      );
    }

    this.client = new OpenAI({
      apiKey,
      baseURL:
        options.baseURL ??
        (process.env.LLM_BASE_URL?.trim() || DEFAULT_BASE_URL),
      timeout: REQUEST_TIMEOUT_MS,
    });
    this.model =
      options.model?.trim() ||
      process.env.LLM_MODEL_NAME?.trim() ||
      process.env.TEACHER_MODEL?.trim() ||
      DEFAULT_MODEL;
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  }

  /**
   * 调用网关上的模型，返回正文与结束原因。
   *
   * 使用 OpenAI Chat Completions 协议：
   * - system 提示词作为 messages 中的一条 system 消息；
   * - jsonMode 为 true 时额外传 response_format，进一步约束输出为 JSON；
   * - 返回内容位于 choices[0].message.content。
   *
   * 注意：带思考的模型会把隐藏推理也算进 max_tokens。思考耗尽额度时
   * content 可能为空、finish_reason 为 "length"，这里原样返回给上层，
   * 由 agent-loop 决定是提示模型缩短报告还是重试，而不是直接抛错。
   */
  async chat(
    prompt: string,
    systemPrompt: string = this.systemPrompt,
    jsonMode = false,
  ): Promise<LLMChatResult> {
    // 除 response_format 外，再在 system 里强约束一次，兼容个别忽略该参数的网关。
    const system = jsonMode
      ? `${systemPrompt}\n\n再次强调：本次回复必须只输出一个合法 JSON 对象，不要使用 Markdown 代码块，也不要在 JSON 前后输出任何解释文字。`
      : systemPrompt;

    try {
      const completion = await this.client.chat.completions.create({
        model: this.model,
        max_tokens: MAX_OUTPUT_TOKENS,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        ...(jsonMode ? { response_format: { type: "json_object" as const } } : {}),
      });

      const choice = completion.choices[0];
      const finishReason = choice?.finish_reason ?? null;
      const content = choice?.message?.content?.trim() ?? "";

      if (!content && finishReason !== "length") {
        throw new Error("模型返回了空回复");
      }

      return { content, finishReason };
    } catch (error) {
      if (error instanceof OpenAI.AuthenticationError) {
        throw new Error(
          "API key 无效，请检查 .env 中的 TEACHER_API_KEY 是否填写正确",
        );
      }

      if (error instanceof OpenAI.APIConnectionError) {
        throw new Error(
          `无法连接模型网关（${this.client.baseURL}），请确认 Windows 网关已启动且端口 3065 可达：${error.message}`,
        );
      }

      if (error instanceof OpenAI.APIError) {
        throw new Error(
          `模型接口调用失败（HTTP ${error.status ?? "未知"}）：${error.message}`,
        );
      }

      throw error;
    }
  }
}
