import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { StopError, UsageError, log, runMain } from "./lib/cli.ts";
import { git, gitOut } from "./lib/git.ts";
import { planInstall, runInstall } from "./lib/install.ts";
import type { InstallResult } from "./lib/install.ts";
import { branchExists, layerfs, layerfsMain, layerfsName } from "./lib/layerfs.ts";
import type { LayerfsMain, LayerfsMode } from "./lib/layerfs.ts";
import { baseRefspec, fetchFromOrigin, resolveBase } from "./lib/remote.ts";
import { describeWorktree, pathState, refExists, repoContext, samePath, statusLines } from "./lib/repo.ts";
import type { RepoContext } from "./lib/repo.ts";

const USAGE = `用法：node start-feature.ts <feature 名> [选项]

在 ../<仓库文件夹名>.worktrees/feature/<feature 名> 建好 feature worktree，已存在就复用。
主 checkout 是 LayerFS 挂载时，改为开一个 LayerFS Branch 挂到 ../<仓库文件夹名>.layerfs/feature/<feature 名>。
结果是 stdout 上的一个 JSON；进度在 stderr。

选项：
  --base <分支>      集成分支（AGENTS.md 指定时传入）；默认远端有 develop 用 develop，否则用远端默认分支
  --install <命令>   安装依赖的命令（AGENTS.md 指定时传入）；默认按锁文件选，锁文件不许改写
  --no-install       不安装依赖
  --repo <路径>      仓库里的任意目录（主 checkout 或任一 worktree），默认当前目录
  --caller <名字>    LayerFS 的 caller；不传时用环境变量 LAYERFS_CALLER
  --layerfs          主 checkout 必须是 LayerFS 挂载，不是就报错
  --no-layerfs       即使主 checkout 是 LayerFS 挂载，也建 git worktree`;

function tryResolveBase(cwd: string, override: string | undefined, warnings: string[]) {
  try {
    const info = resolveBase(cwd, override);
    return { base: info.base, baseSource: info.source };
  } catch (error) {
    if (!(error instanceof StopError)) throw error;
    warnings.push(`没能确定集成分支：${error.message}`);
    return { base: null, baseSource: null };
  }
}

type Install = InstallResult | { ran: false; skipped: string };

function warnLocalAhead(cwd: string, base: string, warnings: string[]): void {
  const localBase = `refs/heads/${base}`;
  if (!refExists(cwd, localBase)) return;
  const ahead = Number(gitOut(cwd, ["rev-list", "--count", `refs/remotes/origin/${base}..${localBase}`]));
  if (ahead > 0) {
    warnings.push(`本地 ${base} 比 origin/${base} 多 ${ahead} 个提交，这些提交不在新 worktree 里。`);
  }
}

interface LayerfsStart {
  name: string;
  branch: string;
  ref: string;
  repo: RepoContext;
  lfs: LayerfsMain;
  caller: string | undefined;
  base: string | undefined;
  install: string | undefined;
  noInstall: boolean;
  warnings: string[];
}

/** The LayerFS counterpart of a worktree: a Branch of the main checkout's project, mounted next to it. */
function startInLayerfs(input: LayerfsStart): Record<string, unknown> {
  const { name, branch, ref, repo, lfs, caller, warnings } = input;
  const main = repo.mainCheckout;
  const project = lfs.main.project;
  const worktree = join(repo.layerfsRoot, "feature", name);
  const layerfsBranch = layerfsName(`feature-${name}`);
  const workspace = `host:${layerfsName(`${repo.name}-feature-${name}`)}`;
  const mount = { project, branch: layerfsBranch, workspace, from: lfs.main.branch };
  const where = { branch, worktree, mainCheckout: main, layerfs: mount };
  const reused = (remounted: boolean) => {
    const checkedOut = gitOut(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (checkedOut !== branch) {
      warnings.push(`${worktree} 签出的是 ${checkedOut}，不是 ${branch}。`);
    }
    return {
      status: "reused",
      ...where,
      remounted,
      ...tryResolveBase(main, input.base, warnings),
      head: gitOut(worktree, ["rev-parse", "--short", "HEAD"]),
      worktreesRoot: repo.layerfsRoot,
      warnings,
    };
  };

  const mounted = lfs.workspaces.find((entry) => entry.path !== "" && samePath(entry.path, worktree));
  if (mounted) {
    if (mounted.project !== project || mounted.branch !== layerfsBranch) {
      throw new StopError(
        "path-is-another-workspace",
        `${worktree} 上挂着另一个 Workspace（${mounted.workspace}：${mounted.project} 的 ${mounted.branch}）。报告给用户；不要卸载它。`,
        where,
      );
    }
    return reused(false);
  }
  const elsewhere = lfs.workspaces.find((entry) => entry.project === project && entry.branch === layerfsBranch);
  if (elsewhere) {
    throw new StopError(
      "branch-mounted-elsewhere",
      `LayerFS Branch ${layerfsBranch} 已挂在 ${elsewhere.path}（${elsewhere.workspace}）。让用户决定继续用那里，还是换一个 feature 名；不要抢占。`,
      { ...where, holder: elsewhere.path },
    );
  }
  if (pathState(worktree, []).kind === "occupied") {
    throw new StopError(
      "path-occupied",
      `${worktree} 已存在且不是空目录。报告给用户；不要删除目录，也不要 --force。`,
      where,
    );
  }
  const doMount = () => {
    mkdirSync(worktree, { recursive: true });
    log(`挂载 LayerFS Branch ${layerfsBranch}：${worktree}`);
    layerfs(["workspace", "mount", project, layerfsBranch, "--host", "--path", worktree, "--name", workspace.slice(5)], caller, "挂载");
  };

  // The Branch outlives its mount (a restart closes every mount): mount it again where it was.
  if (branchExists(project, layerfsBranch, caller)) {
    doMount();
    return reused(true);
  }

  if (refExists(main, ref)) {
    throw new StopError(
      "branch-exists",
      `主 checkout 里已有 git 分支 ${branch}。让用户决定沿用它（可能已过时），还是换一个 feature 名。`,
      where,
    );
  }
  const { base, source, remote } = resolveBase(main, input.base, [ref]);
  if (remote.heads.has(ref)) {
    throw new StopError(
      "branch-exists-on-remote",
      `远端已有分支 ${branch}（可能是在别处开的同名 feature）。让用户决定检出它继续，还是换一个 feature 名。`,
      { ...where, base },
    );
  }

  log(`从 ${lfs.main.branch} 开 LayerFS Branch：${layerfsBranch}`);
  layerfs(["branch", "fork", project, layerfsBranch, lfs.main.branch], caller, "开 Branch");
  doMount();
  const save = (message: string) => {
    layerfs(["workspace", "commit", workspace, "-m", message], caller, "保存到 LayerFS Branch");
  };

  fetchFromOrigin(worktree, [baseRefspec(base)], `origin ${base}`);
  warnLocalAhead(worktree, base, warnings);
  // The fork starts as a copy of the main checkout; discarding its tracked changes here leaves the main checkout alone.
  gitOut(
    worktree,
    ["switch", "--discard-changes", "--no-track", "-c", branch, `refs/remotes/origin/${base}`],
    "switch-failed",
    `在 ${worktree} 里建分支 ${branch} 失败。报告给用户。`,
  );
  const leftover = statusLines(worktree);
  if (leftover.length > 0) {
    warnings.push(`新挂载里有从主 checkout 带来的未跟踪文件（${leftover.length} 项），提交时不要带上。`);
  }
  const baseCommit = gitOut(worktree, ["rev-parse", "--short", "HEAD"]);
  const result = {
    status: "created",
    ...where,
    base,
    baseSource: source,
    baseCommit,
    worktreesRoot: repo.layerfsRoot,
  };

  let install: Install;
  if (input.noInstall) {
    install = { ran: false, skipped: "--no-install" };
  } else {
    try {
      install = runInstall(worktree, planInstall(worktree, input.install, warnings), warnings);
    } catch (error) {
      if (error instanceof StopError) Object.assign(error.details, result, { warnings });
      save(`start ${branch}`);
      throw error;
    }
  }
  save(`start ${branch}`);
  return { ...result, install, warnings };
}

runMain(USAGE, () => {
  const { values, positionals } = parseArgs({
    options: {
      base: { type: "string" },
      install: { type: "string" },
      "no-install": { type: "boolean" },
      repo: { type: "string" },
      caller: { type: "string" },
      layerfs: { type: "boolean" },
      "no-layerfs": { type: "boolean" },
    },
    allowPositionals: true,
  });
  if (positionals.length !== 1) throw new UsageError("需要且只需要一个 feature 名。");
  if (values.install !== undefined && values["no-install"]) {
    throw new UsageError("--install 与 --no-install 不能同时使用。");
  }
  if (values.layerfs && values["no-layerfs"]) {
    throw new UsageError("--layerfs 与 --no-layerfs 不能同时使用。");
  }
  const mode: LayerfsMode = values.layerfs ? "on" : values["no-layerfs"] ? "off" : "auto";
  const name = positionals[0]!.trim().replace(/^feature\//, "");
  const branch = `feature/${name}`;
  const ref = `refs/heads/${branch}`;
  if (name === "" || git(process.cwd(), ["check-ref-format", ref]).code !== 0) {
    throw new UsageError(`不是合法的分支名：${branch}`);
  }

  const warnings: string[] = [];
  const repo = repoContext(values.repo ?? process.cwd());
  const main = repo.mainCheckout;
  const lfs = layerfsMain(main, mode, values.caller);
  if (lfs) {
    return startInLayerfs({
      name,
      branch,
      ref,
      repo,
      lfs,
      caller: values.caller,
      base: values.base,
      install: values.install,
      noInstall: values["no-install"] === true,
      warnings,
    });
  }
  const worktree = join(repo.worktreesRoot, "feature", name);
  const where = { branch, worktree, mainCheckout: main };

  // Re-running during development is normal: reuse the worktree, never re-fetch or reset it.
  const holder = repo.worktrees.find((entry) => entry.branch === ref);
  if (holder?.prunable) {
    throw new StopError(
      "branch-in-missing-worktree",
      `分支 ${branch} 登记在一个目录已不存在的 worktree（${holder.path}）上。经用户同意运行 git worktree prune 后再重试。`,
      { ...where, holder: holder.path },
    );
  }
  if (holder && samePath(holder.path, worktree)) {
    const head = gitOut(holder.path, ["rev-parse", "--short", "HEAD"]);
    return {
      status: "reused",
      ...where,
      worktree: holder.path,
      ...tryResolveBase(main, values.base, warnings),
      head,
      worktreesRoot: repo.worktreesRoot,
      warnings,
    };
  }
  if (holder) {
    throw new StopError(
      "branch-checked-out-elsewhere",
      `分支 ${branch} 已在 ${holder.path} 签出。让用户决定继续用那里，还是换一个 feature 名；不要抢占。`,
      { ...where, holder: holder.path, holderIsMainCheckout: samePath(holder.path, main) },
    );
  }

  const state = pathState(worktree, repo.worktrees);
  if (state.kind === "worktree") {
    throw new StopError(
      "path-is-another-worktree",
      `${worktree} 已经是另一个 worktree（${describeWorktree(state.worktree)}）。报告给用户；不要删除，也不要 --force。`,
      where,
    );
  }
  if (state.kind === "occupied") {
    throw new StopError(
      "path-occupied",
      `${worktree} 已存在且不是空目录。报告给用户；不要删除目录，也不要 --force。`,
      where,
    );
  }
  if (refExists(main, ref)) {
    throw new StopError(
      "branch-exists",
      `本地已有分支 ${branch}，但没有签出到任何 worktree。让用户决定沿用它（可能已过时），还是换一个 feature 名。`,
      where,
    );
  }

  const { base, source, remote } = resolveBase(main, values.base, [ref]);
  if (remote.heads.has(ref)) {
    throw new StopError(
      "branch-exists-on-remote",
      `远端已有分支 ${branch}（可能是在别处开的同名 feature）。让用户决定检出它继续，还是换一个 feature 名。`,
      { ...where, base },
    );
  }

  fetchFromOrigin(main, [baseRefspec(base)], `origin ${base}`);
  warnLocalAhead(main, base, warnings);

  log(`创建 worktree：${worktree}`);
  // --no-track: the feature branch must not track origin/<base>; push -u sets its own upstream later.
  gitOut(
    main,
    ["worktree", "add", "--no-track", "-b", branch, worktree, `refs/remotes/origin/${base}`],
    "worktree-add-failed",
    `git worktree add 失败。报告给用户；不要 --force，也不要换路径重建。`,
  );
  const checkedOut = gitOut(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (checkedOut !== branch) {
    throw new StopError("unexpected-branch", `新 worktree 签出的是 ${checkedOut}，不是 ${branch}。`, where);
  }
  const baseCommit = gitOut(worktree, ["rev-parse", "--short", "HEAD"]);
  const result = {
    status: "created",
    ...where,
    base,
    baseSource: source,
    baseCommit,
    worktreesRoot: repo.worktreesRoot,
  };

  let install: Install;
  if (values["no-install"]) {
    install = { ran: false, skipped: "--no-install" };
  } else {
    try {
      install = runInstall(worktree, planInstall(worktree, values.install, warnings), warnings);
    } catch (error) {
      if (error instanceof StopError) Object.assign(error.details, result, { warnings });
      throw error;
    }
  }
  return { ...result, install, warnings };
});
