import { existsSync, readFileSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { StopError, UsageError, log, runMain } from "./lib/cli.ts";
import { branchPrs } from "./lib/gh.ts";
import type { BranchPullRequest } from "./lib/gh.ts";
import { git, gitOk, gitOut, shortSha } from "./lib/git.ts";
import { layerfs, layerfsMain, listBranches } from "./lib/layerfs.ts";
import type { Workspace } from "./lib/layerfs.ts";
import { fetchFromOrigin, resolveBase } from "./lib/remote.ts";
import { canonical, refExists, repoContext, statusLines } from "./lib/repo.ts";

const USAGE = `用法：node feature-cleanup.ts [feature 名…] [选项]

主 checkout 是 LayerFS 挂载时，找出 PR 已合并的 feature 挂载，检查里面还有没有别处没有的东西。
默认只检查；加 --execute 才清理点名的 feature：卸载挂载、删 LayerFS Branch、删远端分支。
有一个 feature 不能清理就全部不动。结果是 stdout 上的一个 JSON；进度在 stderr。

选项：
  --execute          清理点名的 feature（只在用户同意清理它们之后使用）
  --base <分支>      集成分支（AGENTS.md 指定时传入）
  --repo <路径>      仓库里的任意目录（主 checkout 或任一挂载），默认当前目录
  --caller <名字>    LayerFS 的 caller；不传时用环境变量 LAYERFS_CALLER`;

const LIST_LIMIT = 50;

interface Feature {
  name: string;
  path: string;
  workspace: string;
  layerfsBranch: string;
  /** The git branch it has checked out; null when detached or unreadable. */
  branch: string | null;
  head: string | null;
  pr: Pick<BranchPullRequest, "number" | "url" | "state" | "headRefOid"> | null;
  /** Its PR is merged into the integration branch and none is open. */
  merged: boolean;
  /** Merged, and removing it loses nothing that was found. */
  removable: boolean;
  blockers: string[];
  /** Ignored files the main checkout lacks or has with other content; a folder is only looked up by name. */
  ignoredOnlyHere: string[];
}

/** Runs `check`; what stops it becomes a blocker of this feature instead of ending the script. */
function guarded(feature: Feature, check: () => void): void {
  try {
    check();
  } catch (error) {
    if (!(error instanceof StopError)) throw error;
    feature.blockers.push(error.message);
  }
}

function identify(workspace: Workspace, name: string): Feature {
  const feature: Feature = {
    name,
    path: workspace.path,
    workspace: workspace.workspace,
    layerfsBranch: workspace.branch,
    branch: null,
    head: null,
    pr: null,
    merged: false,
    removable: false,
    blockers: [],
    ignoredOnlyHere: [],
  };
  guarded(feature, () => {
    feature.head = gitOut(workspace.path, ["rev-parse", "HEAD"]);
    feature.branch = git(workspace.path, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim() || null;
    if (feature.branch !== `feature/${name}`) {
      feature.blockers.push(`签出的是 ${feature.branch ?? "一个 detached 提交"}，不是 feature/${name}。`);
    }
  });
  return feature;
}

/** Branches and stashes of the mount whose commits are neither pushed nor in the main checkout. */
function unsavedRefs(path: string, main: string, own: string, prHead: string): string[] {
  const refs = gitOut(path, ["for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads"]).split("\n");
  const stashes = gitOut(path, ["stash", "list", "--format=%H %gd"]).split("\n");
  return [...refs, ...stashes]
    .filter(Boolean)
    .map((line) => ({ sha: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1) }))
    .filter(({ sha, name }) => {
      if (name === own) return false;
      if (gitOut(path, ["rev-list", "--max-count=1", sha, "--not", prHead, "--remotes"]) === "") return false;
      // The mount began as a copy of the main checkout, with its branches and stashes.
      return !gitOk(main, ["cat-file", "-e", `${sha}^{commit}`]);
    })
    .map(({ name }) => name);
}

function ignoredOnlyHere(path: string, main: string): string[] {
  const listed = gitOut(path, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  return listed.split("\0").filter((entry) => {
    if (entry === "") return false;
    const here = join(path, entry);
    const there = join(main, entry);
    if (!existsSync(there)) return true;
    if (entry.endsWith("/") || !existsSync(here)) return false;
    const [a, b] = [statSync(here), statSync(there)];
    if (!a.isFile() || !b.isFile()) return false;
    return a.size !== b.size || !readFileSync(here).equals(readFileSync(there));
  });
}

function inspectMerged(feature: Feature, main: string, pr: BranchPullRequest, remoteHead: string | undefined): void {
  const { path, blockers } = feature;
  const branch = feature.branch!;
  const head = feature.head!;
  guarded(feature, () => {
    if (head !== pr.headRefOid) {
      // Someone may have updated the PR elsewhere, so the mount being behind it is fine.
      fetchFromOrigin(path, [`refs/pull/${pr.number}/head`], `PR #${pr.number}`);
      if (!gitOk(path, ["merge-base", "--is-ancestor", head, pr.headRefOid])) {
        blockers.push(`HEAD ${shortSha(head)} 有 PR #${pr.number} 之外的提交。`);
      }
    }
    const dirty = statusLines(path);
    if (dirty.length > 0) {
      blockers.push(`有 ${dirty.length} 项没提交的改动：${dirty.slice(0, 5).map((line) => line.slice(3)).join("、")}`);
    }
    const unsaved = unsavedRefs(path, main, branch, pr.headRefOid);
    if (unsaved.length > 0) blockers.push(`只在这个挂载里的提交：${unsaved.join("、")}`);
    feature.ignoredOnlyHere = ignoredOnlyHere(path, main).slice(0, LIST_LIMIT);
  });
  if (remoteHead !== undefined && remoteHead !== pr.headRefOid) {
    blockers.push(`远端分支 ${branch} 在 ${shortSha(remoteHead)}，不是合并的 ${shortSha(pr.headRefOid)}：合并后又有推送。`);
  }
  const stacked = branchPrs(main, "base", branch, "open");
  if (stacked.length > 0) {
    blockers.push(`还有以它为目标分支的 PR：${stacked.map((entry) => `#${entry.number}`).join("、")}`);
  }
}

/** Removes the mount folder and the folders above it up to `root`, as long as they are empty. */
function removeEmptyFolders(path: string, root: string): void {
  const top = canonical(root);
  for (let dir = canonical(path); dir === top || dir.startsWith(top + sep); dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

interface Removal {
  main: string;
  project: string;
  layerfsRoot: string;
  caller: string | undefined;
  remote: Map<string, string>;
  warnings: string[];
}

function remove(feature: Feature, input: Removal): Record<string, unknown> {
  const { main, project, caller, warnings } = input;
  const ref = `refs/heads/${feature.branch}`;
  log(`清理 ${feature.name}：卸载 ${feature.workspace}`);
  // Never --force: a refusal here means something still uses the mount, and nothing is lost yet.
  layerfs(["workspace", "unmount", feature.workspace, "--discard"], caller, "卸载");
  removeEmptyFolders(feature.path, input.layerfsRoot);
  layerfs(["branch", "remove", project, feature.layerfsBranch], caller, "删 LayerFS Branch");

  let remoteBranch: "removed" | "absent" | "failed" = "absent";
  const sha = input.remote.get(ref);
  if (sha !== undefined) {
    const pushed = git(main, ["push", `--force-with-lease=${ref}:${sha}`, "origin", `:${ref}`]);
    remoteBranch = pushed.code === 0 ? "removed" : "failed";
    if (pushed.code !== 0) warnings.push(`远端分支 ${feature.branch} 没删掉：${pushed.stderr.trim()}`);
  }
  const tracking = `refs/remotes/origin/${feature.branch}`;
  if (remoteBranch !== "failed" && refExists(main, tracking)) gitOut(main, ["update-ref", "-d", tracking]);
  return { name: feature.name, path: feature.path, layerfsBranch: feature.layerfsBranch, branch: feature.branch, head: feature.head, remoteBranch };
}

runMain(USAGE, () => {
  const { values, positionals } = parseArgs({
    options: {
      execute: { type: "boolean" },
      base: { type: "string" },
      repo: { type: "string" },
      caller: { type: "string" },
    },
    allowPositionals: true,
  });
  const names = [...new Set(positionals.map((name) => name.trim().replace(/^feature\//, "")))];
  if (values.execute && names.length === 0) throw new UsageError("--execute 要点名清理哪些 feature。");

  const warnings: string[] = [];
  const repo = repoContext(values.repo ?? process.cwd());
  const main = repo.mainCheckout;
  const lfs = layerfsMain(main, "on", values.caller)!;
  const project = lfs.main.project;
  const featureRoot = canonical(join(repo.layerfsRoot, "feature"));

  const all = lfs.workspaces
    .filter((entry) => entry.project === project && entry.path !== "" && canonical(entry.path).startsWith(featureRoot + sep))
    .map((entry) => ({ entry, name: relative(featureRoot, canonical(entry.path)).split(sep).join("/") }));
  const unknown = names.filter((name) => !all.some((item) => item.name === name));
  if (unknown.length > 0) {
    throw new StopError("no-such-feature", `没有挂载着的 feature：${unknown.join("、")}。`, { mounted: all.map((item) => item.name) });
  }
  const features = all
    .filter((item) => names.length === 0 || names.includes(item.name))
    .map((item) => identify(item.entry, item.name));

  if (values.execute) {
    const cwd = canonical(process.cwd());
    const inside = features.find((entry) => cwd === canonical(entry.path) || cwd.startsWith(canonical(entry.path) + sep));
    if (inside) {
      throw new StopError("cwd-in-mount", `当前目录在要卸载的挂载里。先 cd ${main}，再运行。`, { path: inside.path, mainCheckout: main });
    }
  }

  const refs = features.flatMap((entry) => (entry.branch ? [`refs/heads/${entry.branch}`] : []));
  const { base, remote } = resolveBase(main, values.base, refs);
  for (const feature of features) {
    if (feature.blockers.length > 0) continue;
    log(`检查 ${feature.name}…`);
    const prs = branchPrs(main, "head", feature.branch!, "all");
    const open = prs.find((entry) => entry.state === "OPEN");
    const merged = open ? undefined : prs.find((entry) => entry.state === "MERGED" && entry.baseRefName === base);
    const pr = open ?? merged ?? prs[0];
    if (pr) feature.pr = { number: pr.number, url: pr.url, state: pr.state, headRefOid: pr.headRefOid };
    if (!merged) continue;
    feature.merged = true;
    inspectMerged(feature, main, merged, remote.heads.get(`refs/heads/${feature.branch}`));
    feature.removable = feature.blockers.length === 0;
  }

  const mounted = new Set(lfs.workspaces.filter((entry) => entry.project === project).map((entry) => entry.branch));
  const where = { mainCheckout: main, base, project };
  if (!values.execute) {
    const unmountedBranches = listBranches(project, "feature-", values.caller).filter((name) => !mounted.has(name));
    return { ...where, features, unmountedBranches, warnings };
  }

  const refused = features.filter((entry) => !entry.removable);
  for (const feature of refused) {
    if (!feature.merged && feature.blockers.length === 0) feature.blockers.push(`没有已合并到 ${base} 的 PR，或还有打开的 PR。`);
  }
  if (refused.length > 0) {
    throw new StopError(
      "not-removable",
      `不能清理：${refused.map((entry) => entry.name).join("、")}。什么都没动。把原因报告给用户；不要手动卸载或删分支绕过。`,
      { ...where, features: refused, warnings },
    );
  }
  const removed: Record<string, unknown>[] = [];
  for (const feature of features) {
    try {
      removed.push(remove(feature, { main, project, layerfsRoot: repo.layerfsRoot, caller: values.caller, remote: remote.heads, warnings }));
    } catch (error) {
      if (error instanceof StopError) Object.assign(error.details, { failed: feature.name, removed, warnings });
      throw error;
    }
  }
  return { ...where, removed, warnings };
});
