import type { Tool, ToolRegistry } from "../tools/index.js";
import { toolRegistry } from "../tools/index.js";

/**
 * 内置预设名称。预设决定当前 Agent 能使用哪些工具。
 */
export type PresetName = "chat" | "search" | "full";

export interface PresetDefinition {
  name: string;
  description: string;
  /** 该预设允许使用的工具名，必须已存在于 ToolRegistry 中。 */
  toolNames: readonly string[];
}

function normalize(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * 内置预设：
 * - chat：仅基础模型，不启用任何工具；
 * - search：仅启用 web_search；
 * - full：启用注册表中的全部工具。
 */
export const DEFAULT_PRESETS: readonly PresetDefinition[] = [
  {
    name: "chat",
    description: "仅使用基础模型，不调用任何工具",
    toolNames: [],
  },
  {
    name: "search",
    description: "仅启用 web_search 联网搜索",
    toolNames: ["web_search"],
  },
  {
    name: "full",
    description: "启用全部已注册工具（搜索、抓取、计算）",
    toolNames: Array.from(toolRegistry.keys()),
  },
];

export class PresetManager {
  private readonly presets = new Map<string, PresetDefinition>();

  constructor(
    private readonly registry: ToolRegistry = toolRegistry,
    presets: readonly PresetDefinition[] = DEFAULT_PRESETS,
  ) {
    for (const preset of presets) {
      this.register(preset);
    }
  }

  /**
   * 注册或覆盖一个预设，便于在默认预设之外扩展。
   */
  register(preset: PresetDefinition): void {
    const key = normalize(preset.name);

    if (!key) {
      throw new Error("预设注册失败：缺少合法的 name");
    }

    this.presets.set(key, { ...preset, toolNames: [...preset.toolNames] });
  }

  hasPreset(presetName: string): boolean {
    return this.presets.has(normalize(presetName));
  }

  listPresets(): PresetDefinition[] {
    return Array.from(this.presets.values(), (preset) => ({
      ...preset,
      toolNames: [...preset.toolNames],
    }));
  }

  getPresetNames(): string[] {
    return Array.from(this.presets.keys());
  }

  getPreset(presetName: string): PresetDefinition {
    const preset = this.presets.get(normalize(presetName));

    if (!preset) {
      throw new Error(
        `未知预设「${presetName}」。可用预设：${this.getPresetNames().join(", ")}`,
      );
    }

    return preset;
  }

  /**
   * 返回该预设对应的工具数组。未知预设或引用了未注册工具都会抛错，
   * 以便在 Agent 启动阶段就暴露配置问题。
   */
  getToolsForPreset(presetName: string): Tool[] {
    const preset = this.getPreset(presetName);

    return preset.toolNames.map((toolName) => {
      const tool = this.registry.get(normalize(toolName));

      if (!tool) {
        throw new Error(
          `预设「${preset.name}」引用了未注册的工具「${toolName}」`,
        );
      }

      return tool;
    });
  }
}

export const presetManager = new PresetManager();
