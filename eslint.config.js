// ============================================================================
// ESLint 扁平配置
//  · JS / MJS / 测试 / 脚本：js.configs.recommended
//  · TypeScript（src/**/*.ts）：typescript-eslint recommended
//  · viewer 前端分片（src/viewer/*.js）：构建时按文件名顺序拼成同一段脚本并共享全局作用域，
//    因此逐文件关闭 no-undef（跨分片符号无法单文件解析）
// ============================================================================
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const unusedVars = ["warn", {
  argsIgnorePattern: "^_",
  varsIgnorePattern: "^_",
  caughtErrorsIgnorePattern: "^_",
}];

const tsRecommended = (Array.isArray(tseslint.configs.recommended)
  ? tseslint.configs.recommended
  : [tseslint.configs.recommended]
).map((c) => ({ ...c, files: ["src/**/*.ts"] }));

export default [
  {
    ignores: [
      "build/**",
      "node_modules/**",
      "test-results/**",
      "playwright-report/**",
      "test/ui/.fixtures/**",
    ],
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    ...js.configs.recommended,
  },
  ...tsRecommended,
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": unusedVars,
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    files: ["test/**/*.js", "test/**/*.mjs", "scripts/**/*.mjs", "eslint.config.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      "no-unused-vars": unusedVars,
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    files: ["src/viewer/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: { ...globals.browser, Terminal: "readonly" },
    },
    rules: {
      // 分片之间互相引用、且大量函数由 HTML 内联事件调用，逐文件无法判定未定义/未使用
      "no-undef": "off",
      "no-unused-vars": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    // UI 测试脚本里的 page.evaluate / 页面内联代码会在浏览器上下文执行，引用 viewer 全局符号
    files: ["test/ui/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      "no-undef": "off",
    },
  },
];
