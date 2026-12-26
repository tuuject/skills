import { parseArgs } from "node:util";
import { StopError, UsageError, log, runMain } from "./lib/cli.ts";
import { git, gitOut } from "./lib/git.ts";
import { planInstall, runInstall, touchesLockfile } from "./lib/install.ts";
import type { InstallResult } from "./lib/install.ts";
import { layerfs, layerfsMain } from "./lib/layerfs.ts";
import { baseRefspec, fetchFromOrigin, resolveBase } from "./lib/remote.ts";
import { repoContext, statusLines } from "./lib/repo.ts";

const USAGE = `用法：node update-main.ts [选项]

主 checkout 是 LayerFS 挂载时，在 PR 合并后更新它：把集成分支快进到远端最新提交，锁文件有变化就装依赖，
再存进主 checkout 的 LayerFS Branch。之后的 feature 都从这个 Branch 开出。
主 checkout 不在集成分支上、有改动或不能快进时停下，不切分支、不 stash。
结果是 stdout 上的一个 JSON；进度在 stderr。

选项：
  --base <分支>      集成分支（AGENTS.md 指定时传入）
  --install <命令>   安装依赖的命令（AGENTS.md 指定时传入）；拉到新提交就运行
  --no-install       不安装依赖
  --repo <路径>      仓库里的任意目录（主 checkout 或任一挂载），默认当前目录
  --caller <名字>    LayerFS 的 caller；不传时用环境变量 LAYERFS_CALLER`;

runMain(USAGE, () => {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      install: { type: "string" },
      "no-install": { type: "boolean" },
      repo: { type: "string" },
      caller: { type: "string" },
    },
  });
  if (values.install !== undefined && values["no-install"]) {
    throw new UsageError("--install 与 --no-install 不能同时使用。");
  }
  const warnings: string[] = [];
  const main = repoContext(values.repo ?? process.cwd()).mainCheckout;
  const mount = layerfsMain(main, "on", values.caller)!.main;
  const { base } = resolveBase(main, values.base);

  const current = git(main, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim();
  if (current !== base) {
    throw new StopError(
      "main-not-on-base",
      `主 checkout 签出的是 ${current || "一个 detached 提交"}，不是 ${base}。报告给用户；不要替用户切分支。`,
      { mainCheckout: main, base },
    );
  }
  // Untracked files may stay: git itself refuses a fast-forward that would overwrite one.
  const dirty = statusLines(main).filter((line) => !line.startsWith("??"));
  if (dirty.length > 0) {
    throw new StopError("main-dirty", "主 checkout 有未提交的改动。报告给用户；不要 stash，也不要丢弃。", {
      mainCheckout: main,
      status: dirty.slice(0, 20),
    });
  }

  fetchFromOrigin(main, [baseRefspec(base)], `origin ${base}`);
  const before = gitOut(main, ["rev-parse", "HEAD"]);
  gitOut(
    main,
    ["merge", "--ff-only", `refs/remotes/origin/${base}`],
    "not-fast-forward",
    `主 checkout 的 ${base} 不能快进到 origin/${base}（本地有别的提交，或未跟踪文件挡路）。报告给用户；不要 reset。`,
  );
  const after = gitOut(main, ["rev-parse", "HEAD"]);
  const pulled = Number(gitOut(main, ["rev-list", "--count", `${before}..${after}`]));
  const ahead = Number(gitOut(main, ["rev-list", "--count", `refs/remotes/origin/${base}..${after}`]));
  if (ahead > 0) warnings.push(`主 checkout 的 ${base} 比 origin/${base} 多 ${ahead} 个提交。`);
  const result = {
    mainCheckout: main,
    base,
    before,
    after,
    pulled,
    layerfs: { project: mount.project, branch: mount.branch, workspace: mount.workspace },
  };

  let install: InstallResult | { ran: false; skipped: string };
  const lockfileChanged = pulled > 0 && touchesLockfile(gitOut(main, ["diff", "--name-only", before, after]).split("\n"));
  if (values["no-install"]) {
    install = { ran: false, skipped: "--no-install" };
    if (lockfileChanged) warnings.push("锁文件有变化，但按 --no-install 没有装依赖。");
  } else if (values.install !== undefined ? pulled > 0 : lockfileChanged) {
    try {
      install = runInstall(main, planInstall(main, values.install, warnings), warnings);
    } catch (error) {
      // Not saved: the next feature would start from new sources with old dependencies.
      if (error instanceof StopError) Object.assign(error.details, result, { saved: false, warnings });
      throw error;
    }
  } else {
    install = { ran: false, skipped: "dependencies-unchanged" };
  }

  log(`存进 LayerFS Branch ${mount.branch}…`);
  const message = `update ${base} to ${after.slice(0, 10)}`;
  const saved = layerfs(["workspace", "commit", mount.workspace, "-m", message], values.caller, "保存到 LayerFS Branch");
  return { ...result, install, saved: true, unchanged: saved.unchanged === true, warnings };
});
