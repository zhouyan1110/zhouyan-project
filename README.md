# agent-huo

基于 **Ink** 的终端（TUI）通用智能体，采用 DSH 分层骨架与 ReAct 循环：模型可以自主调用搜索、网页抓取和计算工具，完成联网调查并输出结论。

- **TUI 交互**：基于 Ink + React，终端内实时展示思考、工具调用和最终回答
- **Agent2API 接入**：通过 OpenAI 兼容协议连接统一模型网关
- **多工具协作**：Tavily 搜索、Playwright 网页渲染、数学计算
- **自动归档**：每轮调查生成一份精简的 `reports/*.md` 简报

## 功能特性

| 能力 | 说明 |
| --- | --- |
| 并发搜索 | `web_search` 支持一次传入多个查询（换行或 `\|` 分隔，最多 3 个），并发执行 |
| 并发抓取 | `web_fetch` 支持一次抓取多个 URL（最多 4 个），共用浏览器并发渲染 |
| 失败续抓 | 抓取失败时自动从最近搜索结果中续抓其他候选 |
| 动态页面 | Playwright 执行页面 JavaScript，并捕获页面内 JSON 数据接口 |
| 工具预设 | `chat`（无工具）、`search`（仅搜索）、`full`（全部工具） |
| 精简报告 | 报告只保留结论、要点和来源，不堆砌抓取原文 |

## 技术栈

- **运行时**：Node.js 20+、TypeScript（ESM）
- **TUI**：Ink 6、React 19
- **模型接入**：OpenAI SDK（OpenAI 兼容协议，对接 Agent2API 网关）
- **搜索**：Tavily Search API
- **网页抓取**：Axios + Cheerio，动态渲染使用 Playwright Chromium
- **计算**：mathjs

## 架构概览

```text
用户输入
   │
   ▼
Ink TUI (src/ui) / CLI (src/index.ts)
   │
   ▼
Agent → AgentLoop（ReAct：Thought → Action → Observation）
   ├── LLM（Agent2API，OpenAI 兼容协议）
   └── ToolRegistry
        ├── web_search   Tavily 并发搜索
        ├── web_fetch    静态抓取 + Playwright 渲染 + 失败续抓
        └── calculator   mathjs 数值计算
   │
   ▼
reports/*.md（结论 + 要点 + 来源）
```

主要目录：

```text
src/
├── index.ts            CLI 入口（单次提问 / 交互模式）
├── core/
│   ├── agent.ts        Agent 门面
│   ├── agent-loop.ts   ReAct 循环、系统提示词、报告生成
│   ├── agent-json.ts   模型 JSON 输出解析与容错
│   ├── llm.ts          Agent2API / OpenAI 兼容客户端
│   ├── preset.ts       工具预设管理
│   ├── session.ts      会话历史
│   └── env.ts          .env 加载
├── tools/
│   ├── index.ts        工具注册表
│   ├── search.tool.ts  web_search
│   ├── web-fetch.tool.ts web_fetch
│   ├── search-cache.ts 搜索结果 URL 缓存（用于失败续抓）
│   └── calculator.tool.ts
└── ui/
    ├── demo.tsx        TUI 入口（npm run ui）
    └── App.tsx         Ink 界面组件
```

## 环境要求

- Node.js **20 或更高版本**
- npm
- 可选：Playwright Chromium（用于 JavaScript 渲染页面）

## 安装

```bash
git clone <your-repo-url> agent-huo
cd agent-huo
npm install
```

安装无头浏览器（推荐，`web_fetch` 才能渲染动态页面）：

```bash
npm run setup:browser
```

## 配置

复制环境变量模板并填入自己的密钥：

```bash
cp .env.example .env
```

`.env` 中至少需要：

```dotenv
TEACHER_API_KEY=你的密钥
TAVILY_API_KEY=你的密钥
```

可选变量：

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `TEACHER_MODEL` / `LLM_MODEL_NAME` | 模型名 | `deepseek-v4.1-flash` |
| `LLM_BASE_URL` | Agent2API 网关地址 | `http://192.168.89.1:3065/v1` |
| `TAVILY_SEARCH_DEPTH` | `basic` 或 `advanced` | `basic` |
| `DEBUG` | 输出抓取阶段耗时日志 | `false` |

> `.env` 已被 `.gitignore` 忽略，请勿提交真实密钥。

## 运行

### TUI 模式（推荐）

```bash
npm run ui
```

可指定工具预设：

```bash
npm run ui -- --preset search
```

### 命令行交互模式

```bash
npm run chat
```

### 单次提问

```bash
npm run ask -- "最近 OpenAI 有什么新动态？"
```

指定预设：

```bash
npm run ask -- --preset search "2026 年诺贝尔物理学奖得主是谁？"
```

### 构建与生产运行

```bash
npm run build
npm start
```

## 工具预设

| 预设 | 可用工具 | 用途 |
| --- | --- | --- |
| `chat` | 无 | 纯模型对话，不联网 |
| `search` | `web_search` | 只做联网搜索 |
| `full` | 全部工具 | 搜索 + 抓取 + 计算（默认） |

## 常用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run ui` | 启动 Ink TUI |
| `npm run chat` | 启动命令行交互模式 |
| `npm run ask -- "问题"` | 单次提问 |
| `npm run dev -- "问题"` | 同 `ask`，开发模式 |
| `npm run typecheck` | TypeScript 类型检查 |
| `npm run build` | 编译到 `dist/` |
| `npm start` | 运行编译产物 |
| `npm run setup:browser` | 安装 Playwright Chromium |

## 报告输出

每轮调查结束后，简报会写入 `reports/`：

- `## 结论`：面向读者的核心结论
- `## 要点`：2-4 条关键依据
- `## 来源`：搜索查询与抓取的 URL

`reports/` 已在 `.gitignore` 中忽略，不会进入版本库。

## 安全说明

仓库中**不应包含**以下内容：

- `.env`：真实 API Key
- `.claude/`：本地 Claude Code 配置，可能包含访问令牌
- `reports/`：包含抓取到的网页内容

这些路径已写入 `.gitignore`。提交前仍建议执行：

```bash
git status
```

确认没有密钥文件被加入暂存区。

## License

ISC
