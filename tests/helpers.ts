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
  "pr list")
    list="$FAKE_GH_DIR/list$3-$(echo "$4" | tr / _).json"
    if [ -f "$list" ]; then cat "$list"; else echo "[]"; fi ;;
  "pr merge") exit 0 ;;
  *) echo "fake gh: unexpected $*" >&2; exit 99 ;;
esac
`;

// Stands in for LayerFS: a Branch is a saved copy of a folder, a mount copies it to the path.
const FAKE_LAYERFS = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FAKE_LAYERFS_DIR;
const stateFile = path.join(dir, "state.json");
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "calls.log"), argv.join(" ") + "\\n");
const flags = {};
const args = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--json" || arg === "--detail" || arg === "--host") continue;
  if (arg === "--discard") { flags[arg] = true; continue; }
  if (arg.startsWith("-")) flags[arg] = argv[++i];
  else args.push(arg);
}
const answer = (data) => { fs.writeFileSync(stateFile, JSON.stringify(state)); console.log(JSON.stringify(data)); process.exit(0); };
const refuse = (error, message) => { console.error(JSON.stringify({ error, message })); process.exit(125); };
if (!flags["--caller"] && !process.env.LAYERFS_CALLER) refuse("InvalidInput", "no caller");
const snapshot = (project, branch) => path.join(dir, "branches", project.replace("/", "__"), branch);
const copy = (from, to) => { fs.rmSync(to, { recursive: true, force: true }); fs.cpSync(from, to, { recursive: true }); };
const [family, verb, ...rest] = args;
if (family === "workspace" && verb === "list") answer({ items: state.workspaces });
if (family === "branch" && verb === "get") {
  if (fs.existsSync(snapshot(rest[0], rest[1]))) answer({ commit: "c0ffee" });
  refuse("NotFound", "no Branch " + rest[1]);
}
if (family === "branch" && verb === "list") {
  const folder = path.dirname(snapshot(rest[0], "x"));
  const names = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  answer({ items: names.filter((name) => name.startsWith(flags["--prefix"] ?? "")).map((branch) => ({ branch })) });
}
if (family === "branch" && verb === "remove") {
  const mounted = state.workspaces.some((entry) => entry.project === rest[0] && entry.branch === rest[1]);
  if (mounted) refuse("Busy", "Branch " + rest[1] + " is mounted");
  fs.rmSync(snapshot(rest[0], rest[1]), { recursive: true });
  answer({ ok: true });
}
if (family === "branch" && verb === "fork") {
  const [project, name, from] = rest;
  if (!/^[a-z0-9]([a-z0-9_.-]{0,61}[a-z0-9])?$/.test(name)) refuse("InvalidInput", name + " is not a valid name");
  if (fs.existsSync(snapshot(project, name))) refuse("Conflict", "Branch " + name + " exists");
  const source = state.workspaces.find((entry) => entry.project === project && entry.branch === from);
  if (!source) refuse("NotFound", "no Branch " + from);
  copy(source.path, snapshot(project, name));
  answer({ commit: "c0ffee" });
}
if (family === "workspace" && verb === "mount") {
  const [project, branch] = rest;
  const target = flags["--path"];
  if (!fs.existsSync(target)) refuse("InvalidInput", "--path cannot be resolved");
  if (fs.readdirSync(target).length > 0) refuse("InvalidInput", "--path is not empty");
  if (!fs.existsSync(snapshot(project, branch))) refuse("NotFound", "no Branch " + branch);
  copy(snapshot(project, branch), target);
  const workspace = "host:" + flags["--name"];
  state.workspaces.push({ workspace, project, branch, path: target });
  answer({ workspace, path: target });
}
if (family === "workspace" && verb === "commit") {
  const entry = state.workspaces.find((item) => item.workspace === rest[0]);
  if (!entry) refuse("NotFound", "no Workspace " + rest[0]);
  copy(entry.path, snapshot(entry.project, entry.branch));
  answer({ commit: "c0ffee" });
}
if (family === "workspace" && verb === "unmount") {
  const entry = state.workspaces.find((item) => item.workspace === rest[0]);
  if (!entry) refuse("NotFound", "no Workspace " + rest[0]);
  if (fs.existsSync(path.join(dir, "busy"))) refuse("Busy", "a process holds the mount");
  if (!flags["--discard"]) refuse("Conflict", "uncommitted changes");
  state.workspaces = state.workspaces.filter((item) => item !== entry);
  fs.rmSync(entry.path, { recursive: true, force: true });
  fs.mkdirSync(entry.path);
  answer({ ok: true });
}
refuse("InvalidInput", "fake layerfs: unexpected " + argv.join(" "));
`;

export interface FakeLayerfs {
  project: string;
  /** Every call so far, one line of arguments each. */
  calls(): string[];
  /** Ends the mount at `path` the way a restart does: the folder stays, empty. */
  unmount(path: string): void;
  /** Drops the Workspace at `path` from the list and leaves the folder as it is. */
  forget(path: string): void;
  /** Makes every unmount be refused, as while a process still uses the mount. */
  holdMounts(): void;
}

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
  /** What `gh pr list --head|--base <branch>` answers; no PRs unless set. */
  setBranchPrs(side: "head" | "base", branch: string, prs: Record<string, unknown>[]): void;
  ghCalls(): string[];
  /** Makes the main checkout look like a LayerFS mount of Branch `local`. */
  useLayerfs(): FakeLayerfs;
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
    setBranchPrs(side, branch, prs) {
      writeFileSync(join(ghDir, `list--${side}-${branch.replaceAll("/", "_")}.json`), JSON.stringify(prs));
    },
    ghCalls() {
      const file = join(ghDir, "calls.log");
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    },
    useLayerfs() {
      const dir = join(root, "layerfs");
      const stateFile = join(dir, "state.json");
      const project = "store/myrepo";
      mkdirSync(dir);
      writeFileSync(join(binDir, "layerfs"), FAKE_LAYERFS);
      chmodSync(join(binDir, "layerfs"), 0o755);
      writeFileSync(
        stateFile,
        JSON.stringify({ workspaces: [{ workspace: "host:myrepo", project, branch: "local", path: repo }] }),
      );
      env.FAKE_LAYERFS_DIR = dir;
      env.LAYERFS_CALLER = "test_caller";
      return {
        project,
        calls() {
          const file = join(dir, "calls.log");
          return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
        },
        unmount(path) {
          this.forget(path);
          rmSync(path, { recursive: true, force: true });
          mkdirSync(path);
        },
        holdMounts() {
          writeFileSync(join(dir, "busy"), "");
        },
        forget(path) {
          const state = JSON.parse(readFileSync(stateFile, "utf8")) as { workspaces: { path: string }[] };
          state.workspaces = state.workspaces.filter((entry) => entry.path !== path);
          writeFileSync(stateFile, JSON.stringify(state));
        },
      };
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
