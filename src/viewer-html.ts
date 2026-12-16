import { readFileSync, readdirSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

// ============================================================================
// 从 viewer.html 文件加载 HTML 模板
// 构建后 build/viewer.html 已是自包含单页（CSS/JS 内联）；
// 未构建直接运行 TS 时回退读取 src/ 下的 html + css + js 分片并现场内联。
// ============================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let _cachedHTML: string | null = null;

/** 按文件名顺序读取 src/viewer/ 下的 JS 分片（01-base.js → 07-boot.js） */
function readViewerJs(dir: string): string {
  const jsDir = join(dir, "viewer");
  return readdirSync(jsDir)
    .filter((f) => f.endsWith(".js"))
    .sort()
    .map((f) => readFileSync(join(jsDir, f), "utf-8"))
    .join("");
}

/** 把 src 下的拆分源（viewer.html + viewer.css + viewer/*.js）内联成单页 */
function inlineViewerParts(dir: string): string {
  const html = readFileSync(join(dir, "viewer.html"), "utf-8");
  const css = readFileSync(join(dir, "viewer.css"), "utf-8");
  const js = readViewerJs(dir);
  return html
    .replace("<!-- viewercss -->", () => `<style>\n${css}</style>`)
    .replace("<!-- viewerjs -->", () => `<script>\n${js}</script>`);
}

export function getViewerHTML(): string {
  if (_cachedHTML) return _cachedHTML;

  try {
    _cachedHTML = readFileSync(join(__dirname, "viewer.html"), "utf-8");
  } catch {
    // Fallback: 可能在 src 目录下运行（未编译），回退使用拆分布局现场内联
    try {
      _cachedHTML = inlineViewerParts(join(__dirname, "..", "src"));
    } catch {
      _cachedHTML = "<html><body><h1>串口实时终端</h1><p>HTML 模板加载失败</p></body></html>";
    }
  }

  return _cachedHTML;
}
