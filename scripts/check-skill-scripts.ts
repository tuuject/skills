// Enforces the rules for TypeScript inside skills/, which consumers run with plain `node file.ts`:
// - imports are `node:` built-ins or relative `.ts` paths inside the same skill (no deps, no cross-skill);
// - every script sits under a package.json in its skill with "type": "module" and no dependencies.
// Non-erasable syntax is caught by tsc (`erasableSyntaxOnly`).

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const skillsDir = join(root, "skills");
const errors: string[] = [];

const IMPORT_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];
const DEPENDENCY_KEYS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

function checkImports(file: string, skillRoot: string): void {
  const text = readFileSync(file, "utf8");
  const where = (index: number) => `${relative(root, file)}:${lineOf(text, index)}`;
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const spec = match[1] ?? "";
      if (spec.startsWith("node:")) continue;
      if (!spec.startsWith("./") && !spec.startsWith("../")) {
        errors.push(`${where(match.index)}: "${spec}" 不是 node: 内置模块，也不是相对路径；skill 脚本不能用外部依赖。`);
        continue;
      }
      if (!spec.endsWith(".ts")) {
        errors.push(`${where(match.index)}: "${spec}" 要写 .ts 扩展名（Node 直接执行时不会补全）。`);
      }
      const target = resolve(dirname(file), spec);
      if (!target.startsWith(skillRoot + sep)) {
        errors.push(`${where(match.index)}: "${spec}" 指向本 skill 目录之外；skill 之间不能互相 import。`);
      } else if (!existsSync(target)) {
        errors.push(`${where(match.index)}: "${spec}" 不存在。`);
      }
    }
  }
}

function checkPackageJson(file: string, skillRoot: string): void {
  for (let dir = dirname(file); dir.startsWith(skillRoot); dir = dirname(dir)) {
    const pkgFile = join(dir, "package.json");
    if (!existsSync(pkgFile)) continue;
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as Record<string, unknown>;
    const name = relative(root, pkgFile);
    if (pkg.type !== "module") errors.push(`${name}: 要写 "type": "module"。`);
    for (const key of DEPENDENCY_KEYS) {
      const deps = pkg[key];
      if (deps && typeof deps === "object" && Object.keys(deps).length > 0) {
        errors.push(`${name}: skill 脚本不能有 ${key}。`);
      }
    }
    return;
  }
  errors.push(`${relative(root, file)}: 所在 skill 目录里没有 package.json；在脚本目录放一个 {"type": "module"}。`);
}

let count = 0;
for (const skill of readdirSync(skillsDir, { withFileTypes: true })) {
  if (!skill.isDirectory()) continue;
  const skillRoot = join(skillsDir, skill.name);
  for (const entry of readdirSync(skillRoot, { recursive: true, encoding: "utf8" })) {
    if (!entry.endsWith(".ts") || entry.split(sep).includes("node_modules")) continue;
    const file = join(skillRoot, entry);
    checkImports(file, skillRoot);
    checkPackageJson(file, skillRoot);
    count += 1;
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  console.error(`FAILED: ${errors.length} 个问题`);
  process.exitCode = 1;
} else {
  console.log(`PASSED: 检查了 ${count} 个 skill 脚本`);
}
