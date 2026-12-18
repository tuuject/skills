import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

export const SCRIPTS = resolve(import.meta.dirname, "../skills/tuu-create-feature/scripts");

const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_DIR/calls.log"
case "$1 $2" in
  "pr view") cat "$FAKE_GH_DIR/view.json" ;;
  "pr checks")
    if [ -f "$FAKE_GH_DIR/checks.json" ]; then cat "$FAKE_GH_DIR/checks.json"; exit "$(cat "$FAKE_GH_DIR/checks.exit" 2>/dev/null || echo 0)"; fi
    echo "no checks reported on the 'feature' branch" >&2; exit 1 ;;
  "pr merge") exit 0 ;;
  *) echo "fake gh: unexpected $*" >&2; exit 99 ;;
esac
`;

export interface ScriptResult {
  code: number;
  out: Record<string, any>;
  stderr: string;
}

export interface Fixture {
  root: string;
  origin: string;
  seed: string;
  repo: string;
  worktreesRoot: string;
  env: NodeJS.ProcessEnv;
  git(cwd: string, ...args: string[]): string;
  /** Commits a file on `branch` in the seed clone and pushes it to origin; returns the sha. */
  pushCommit(branch: string, file: string, content: string, options?: { from?: string; message?: string }): string;
  pushRef(sha: string, ref: string): void;
  run(script: string, args: string[], cwd?: string): ScriptResult;
  setPr(fields: Record<string, unknown>): void;
  setChecks(checks: Record<string, unknown>[] | null, exitCode?: number): void;
  ghCalls(): string[];
  cleanup(): void;
}

export function createFixture(options: { develop?: boolean } = {}): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tuu-feature-")));
  const gitconfig = join(root, "gitconfig");
  writeFileSync(
    gitconfig,
    "[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n",
  );
  const binDir = join(root, "bin");
  const ghDir = join(root, "gh");
  mkdirSync(binDir);
  mkdirSync(ghDir);
  writeFileSync(join(binDir, "gh"), FAKE_GH);
  chmodSync(join(binDir, "gh"), 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
    FAKE_GH_DIR: ghDir,
  };

  const git = (cwd: string, ...args: string[]): string => {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}:\n${result.stderr}`);
    return result.stdout.trim();
  };

  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const repo = join(root, "work", "myrepo");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "init", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "hello\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "initial");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "origin", "main");

  const pushCommit: Fixture["pushCommit"] = (branch, file, content, opts = {}) => {
    const exists = spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: seed, env }).status === 0;
    if (exists) git(seed, "switch", branch);
    else git(seed, "switch", "-c", branch, opts.from ?? "main");
    mkdirSync(dirname(join(seed, file)), { recursive: true });
    writeFileSync(join(seed, file), content);
    git(seed, "add", file);
    git(seed, "commit", "-m", opts.message ?? `update ${file}`);
    git(seed, "push", "origin", branch);
    return git(seed, "rev-parse", "HEAD");
  };

  if (options.develop) pushCommit("develop", "dev.txt", "dev\n");
  mkdirSync(join(root, "work"));
  git(root, "clone", origin, repo);

  const defaultPr = {
    number: 7,
    title: "Add thing",
    url: "https://example.invalid/pull/7",
    state: "OPEN",
    isDraft: false,
    author: { login: "alice" },
    baseRefName: "main",
    headRefName: "feature/thing",
    headRefOid: "",
    headRepository: { name: "myrepo" },
    headRepositoryOwner: { login: "tuuject" },
    isCrossRepository: false,
    maintainerCanModify: true,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "",
  };

  return {
    root,
    origin,
    seed,
    repo,
    worktreesRoot: join(root, "work", "myrepo.worktrees"),
    env,
    git,
    pushCommit,
    pushRef(sha, ref) {
      git(seed, "push", "origin", `${sha}:${ref}`);
    },
    run(script, args, cwd = repo) {
      const result = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { cwd, env, encoding: "utf8" });
      let out: Record<string, any>;
      try {
        out = JSON.parse(result.stdout) as Record<string, any>;
      } catch {
        throw new Error(`${script} printed no JSON (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
      }
      return { code: result.status ?? -1, out, stderr: result.stderr };
    },
    setPr(fields) {
      writeFileSync(join(ghDir, "view.json"), JSON.stringify({ ...defaultPr, ...fields }));
    },
    setChecks(checks, exitCode = 0) {
      const file = join(ghDir, "checks.json");
      if (checks === null) {
        rmSync(file, { force: true });
        return;
      }
      writeFileSync(file, JSON.stringify(checks));
      writeFileSync(join(ghDir, "checks.exit"), String(exitCode));
    },
    ghCalls() {
      const file = join(ghDir, "calls.log");
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
