import path from "node:path";
import { fileURLToPath } from "node:url";

import { config } from "dotenv";

/**
 * 统一从项目根目录加载 .env。
 *
 * 使用 import.meta.url 而不是 process.cwd()：
 * - `npm run ui` / `tsx src/...` 从项目根目录启动时两者一致；
 * - 从 dist 或子目录启动时，cwd 可能不同，这里始终指向仓库根目录。
 *
 * 该模块只依赖 dotenv，不依赖其他业务模块，可安全地在入口或 LLM / 工具模块顶部
 * 作为 side-effect import 引入，不会产生循环依赖。
 */
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

config({ path: path.join(projectRoot, ".env"), quiet: true });
