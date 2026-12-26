import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { StopError } from "./cli.ts";
import { samePath } from "./repo.ts";

/** A mounted Workspace, as `layerfs workspace list --detail` reports it. */
export interface Workspace {
  /** `<sandbox>:<name>`, e.g. host:myrepo. */
  workspace: string;
  /** `<store>/<name>`. */
  project: string;
  /** The LayerFS Branch it mounts, not the git branch. */
  branch: string;
  path: string;
}

export type LayerfsMode = "auto" | "on" | "off";

interface Answer {
  code: number;
  /** Parsed stdout; null when it was not one JSON object. */
  data: Record<string, unknown> | null;
  stderr: string;
}

/** Runs one `layerfs` call with `--json`; null when the command is not installed. */
function call(args: readonly string[], caller: string | undefined): Answer | null {
  const full = [...args, "--json", ...(caller ? ["--caller", caller] : [])];
  const result = spawnSync("layerfs", full, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new StopError("layerfs-failed", `无法运行 layerfs：${result.error.message}`);
  }
  const code = result.status ?? 1;
  // An answer is one JSON object on stdout; a refusal is one on stderr.
  const data = parseObject(code === 0 ? result.stdout : result.stderr);
  return { code, data, stderr: result.stderr.trim() };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // A call refused before it started prints usage text, not JSON.
  }
  return null;
}

function refusal(answer: Answer): string {
  const message = answer.data?.message;
  return typeof message === "string" ? message : answer.stderr;
}

/** Runs a call that must succeed; a refusal stops the script and is reported as it came. */
export function layerfs(args: readonly string[], caller: string | undefined, what: string): Record<string, unknown> {
  const answer = call(args, caller);
  if (!answer) throw new StopError("command-not-found", "找不到命令 layerfs，确认它已安装并在 PATH 里。");
  if (answer.code !== 0) {
    throw new StopError("layerfs-failed", `${what}被 LayerFS 拒绝：${refusal(answer)}。报告给用户，不要改用 git worktree 绕过。`, {
      command: `layerfs ${args.join(" ")}`,
      error: answer.data?.error ?? null,
    });
  }
  return answer.data ?? {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function rows(data: Record<string, unknown> | null): Record<string, unknown>[] {
  return Array.isArray(data?.items) ? (data.items as Record<string, unknown>[]) : [];
}

/** Every mounted Workspace; null when `layerfs` is not installed. */
export function listWorkspaces(caller: string | undefined): Workspace[] | null {
  const items: Workspace[] = [];
  let cursor: string | null = null;
  do {
    const args = ["workspace", "list", "--detail", "--limit", "1000", ...(cursor ? ["--cursor", cursor] : [])];
    const answer = call(args, caller);
    if (!answer) return null;
    if (answer.code !== 0) {
      throw new StopError(
        "layerfs-failed",
        `读不到 LayerFS 的 Workspace 列表：${refusal(answer)}。LayerFS 的 caller 用 --caller 传入；确认不用 LayerFS 时加 --no-layerfs。`,
        { error: answer.data?.error ?? null },
      );
    }
    for (const item of rows(answer.data)) {
      items.push({
        workspace: str(item.workspace),
        project: str(item.project),
        branch: str(item.branch),
        path: str(item.path),
      });
    }
    cursor = str(answer.data?.next_cursor) || null;
  } while (cursor);
  return items;
}

/** True when `path` is the root of a mounted filesystem, which every LayerFS mount is. */
function isMountPoint(path: string): boolean {
  try {
    return statSync(path).dev !== statSync(dirname(path)).dev;
  } catch {
    return false;
  }
}

export interface LayerfsMain {
  main: Workspace;
  workspaces: Workspace[];
}

/**
 * The Workspace mounted at the main checkout, or null when the repository is an ordinary folder.
 * `auto` asks LayerFS only when the main checkout is a mount point, so other repositories never call it.
 */
export function layerfsMain(mainCheckout: string, mode: LayerfsMode, caller: string | undefined): LayerfsMain | null {
  if (mode === "off") return null;
  if (mode === "auto" && !isMountPoint(mainCheckout)) return null;
  const workspaces = listWorkspaces(caller);
  if (!workspaces) {
    if (mode === "on") throw new StopError("command-not-found", "找不到命令 layerfs，确认它已安装并在 PATH 里。");
    return null;
  }
  const main = workspaces.find((entry) => entry.path !== "" && samePath(entry.path, mainCheckout));
  if (!main) {
    if (mode === "on") {
      throw new StopError("not-a-layerfs-mount", `${mainCheckout} 不是 LayerFS 挂载的 Workspace。`, { mainCheckout });
    }
    return null;
  }
  return { main, workspaces };
}

/** Names of the project's Branches that start with `prefix`. */
export function listBranches(project: string, prefix: string, caller: string | undefined): string[] {
  const names: string[] = [];
  let cursor: string | null = null;
  do {
    const args = ["branch", "list", project, "--prefix", prefix, ...(cursor ? ["--cursor", cursor] : [])];
    const data = layerfs(args, caller, "读取 Branch 列表");
    names.push(...rows(data).map((item) => str(item.branch)));
    cursor = str(data.next_cursor) || null;
  } while (cursor);
  return names;
}

export function branchExists(project: string, branch: string, caller: string | undefined): boolean {
  const answer = call(["branch", "get", project, branch], caller);
  if (!answer) throw new StopError("command-not-found", "找不到命令 layerfs，确认它已安装并在 PATH 里。");
  if (answer.code === 0) return true;
  if (answer.data?.error === "NotFound") return false;
  throw new StopError("layerfs-failed", `读不到 LayerFS Branch ${branch}：${refusal(answer)}`, {
    error: answer.data?.error ?? null,
  });
}

const NAME_LIMIT = 63;

/**
 * A LayerFS Branch or Workspace name: 1-63 of lowercase letters, digits, `_ . -`, starting and
 * ending with a letter or digit. A name that had to change gets a hash of the original, so two
 * different inputs never share one.
 */
export function layerfsName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  if (cleaned === raw && cleaned.length <= NAME_LIMIT) return cleaned;
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  const head = cleaned.slice(0, NAME_LIMIT - hash.length - 1).replace(/[^a-z0-9]+$/, "");
  return head === "" ? hash : `${head}-${hash}`;
}
