// ============================================================================
// 构建期资源处理（由 `npm run build` 在 tsc 之后调用）：
//   · build/index.js 设为可执行
//   · 复制 xterm 本地资源到 build/vendor/（离线可用）
//   · 把 src/viewer.html + viewer.css + viewer.js 组装成自包含的 build/viewer.html
// ============================================================================
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p) => join(root, "src", p);
const build = (p) => join(root, "build", p);

// 1. 可执行权限
if (existsSync(build("index.js"))) chmodSync(build("index.js"), 0o755);

// 2. xterm 本地资源
mkdirSync(build("vendor"), { recursive: true });
for (const [from, to] of [
  ["node_modules/@xterm/xterm/lib/xterm.js", "build/vendor/xterm.js"],
  ["node_modules/@xterm/xterm/css/xterm.css", "build/vendor/xterm.css"],
]) {
  if (existsSync(join(root, from))) copyFileSync(join(root, from), join(root, to));
}

// 3. 组装 viewer.html（CSS/JS 内联，保持最终页面自包含、离线可用）
//    JS 源按 src/viewer/ 下的文件名顺序（01-* → 07-*）拼接为同一段脚本，共享全局作用域
const html = readFileSync(src("viewer.html"), "utf8");
const css = readFileSync(src("viewer.css"), "utf8");
const jsDir = src("viewer");
const js = readdirSync(jsDir)
  .filter((f) => f.endsWith(".js"))
  .sort()
  .map((f) => readFileSync(join(jsDir, f), "utf8"))
  .join("");
const out = html
  .replace("<!-- viewercss -->", () => `<style>\n${css}</style>`)
  .replace("<!-- viewerjs -->", () => `<script>\n${js}</script>`);
if (out === html) throw new Error("viewer.html 组装失败：未找到 <!-- viewercss --> / <!-- viewerjs --> 占位符");
writeFileSync(build("viewer.html"), out, "utf8");
