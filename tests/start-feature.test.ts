import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { planInstall } from "../skills/tuu-create-feature/scripts/lib/install.ts";
import { createFixture } from "./helpers.ts";

const skip = process.platform === "win32";

describe("start-feature", { skip }, () => {
  test("creates the worktree from origin/develop without tracking it", (t) => {
    const fx = createFixture({ develop: true });
    t.after(() => fx.cleanup());
    const { code, out } = fx.run("start-feature.ts", ["add-login", "--no-install"]);
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.status, "created");
    assert.equal(out.base, "develop");
    assert.equal(out.baseSource, "develop");
    assert.equal(out.branch, "feature/add-login");
    const worktree = join(fx.worktreesRoot, "feature", "add-login");
    assert.equal(out.worktree, worktree);
    assert.equal(fx.git(worktree, "rev-parse", "HEAD"), fx.git(fx.origin, "rev-parse", "develop"));
    const upstream = spawnSync("git", ["rev-parse", "--abbrev-ref", "@{u}"], { cwd: worktree, env: fx.env });
    assert.notEqual(upstream.status, 0, "feature branch must not track origin/develop");
  });

  test("falls back to the remote default branch and strips a feature/ prefix", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const { out } = fx.run("start-feature.ts", ["feature/fix-typo", "--no-install"]);
    assert.equal(out.ok, true);
    assert.equal(out.base, "main");
    assert.equal(out.baseSource, "remote-default");
    assert.equal(out.branch, "feature/fix-typo");
    assert.equal(out.worktree, join(fx.worktreesRoot, "feature", "fix-typo"));
  });

  test("a second run reuses the worktree and does not fetch", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.run("start-feature.ts", ["reuse-me", "--no-install"]);
    const before = fx.git(fx.repo, "rev-parse", "refs/remotes/origin/main");
    fx.pushCommit("main", "later.txt", "later\n");
    const { out } = fx.run("start-feature.ts", ["reuse-me", "--no-install"]);
    assert.equal(out.status, "reused");
    assert.equal(out.base, "main");
    assert.equal(fx.git(fx.repo, "rev-parse", "refs/remotes/origin/main"), before);
  });

  test("run from inside another worktree, it still nests under the main checkout's sibling", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const first = fx.run("start-feature.ts", ["first", "--no-install"]).out;
    const { out } = fx.run("start-feature.ts", ["second", "--no-install"], first.worktree);
    assert.equal(out.worktree, join(fx.worktreesRoot, "feature", "second"));
    assert.equal(out.mainCheckout, fx.repo);
  });

  test("stops when the path is occupied and leaves it alone", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const path = join(fx.worktreesRoot, "feature", "busy");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "mine.txt"), "keep\n");
    const { code, out } = fx.run("start-feature.ts", ["busy", "--no-install"]);
    assert.equal(code, 1);
    assert.equal(out.reason, "path-occupied");
    assert.equal(readFileSync(join(path, "mine.txt"), "utf8"), "keep\n");
  });

  test("stops when the branch is checked out in the main checkout", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.git(fx.repo, "switch", "-c", "feature/taken");
    const { out } = fx.run("start-feature.ts", ["taken", "--no-install"]);
    assert.equal(out.reason, "branch-checked-out-elsewhere");
    assert.equal(out.holderIsMainCheckout, true);
  });

  test("stops when the branch exists locally or on the remote", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.git(fx.repo, "branch", "feature/local-only");
    assert.equal(fx.run("start-feature.ts", ["local-only", "--no-install"]).out.reason, "branch-exists");
    fx.pushCommit("feature/remote-only", "r.txt", "r\n");
    assert.equal(fx.run("start-feature.ts", ["remote-only", "--no-install"]).out.reason, "branch-exists-on-remote");
  });

  test("warns when the local base has commits origin does not", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    writeFileSync(join(fx.repo, "local.txt"), "x\n");
    fx.git(fx.repo, "add", "local.txt");
    fx.git(fx.repo, "commit", "-m", "local only");
    const { out } = fx.run("start-feature.ts", ["after-local", "--no-install"]);
    assert.equal(out.ok, true);
    assert.match(out.warnings.join("\n"), /本地 main 比 origin\/main 多 1 个提交/);
  });

  test("aborts without creating anything when origin is unreachable", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.git(fx.repo, "remote", "set-url", "origin", join(fx.root, "missing.git"));
    const { code, out } = fx.run("start-feature.ts", ["offline", "--no-install"]);
    assert.equal(code, 1);
    assert.equal(out.reason, "remote-unreachable");
    assert.equal(existsSync(join(fx.worktreesRoot, "feature", "offline")), false);
  });

  test("rejects a --base the remote does not have", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const { out } = fx.run("start-feature.ts", ["x", "--base", "release", "--no-install"]);
    assert.equal(out.reason, "base-not-on-remote");
  });

  test("runs the --install command inside the new worktree and reports a failing one", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const ok = fx.run("start-feature.ts", ["with-install", "--install", "echo done > installed.txt"]).out;
    assert.equal(ok.install.ran, true);
    assert.equal(existsSync(join(ok.worktree, "installed.txt")), true);
    const bad = fx.run("start-feature.ts", ["bad-install", "--install", "exit 3"]);
    assert.equal(bad.code, 1);
    assert.equal(bad.out.reason, "install-failed");
    assert.equal(bad.out.status, "created");
    assert.equal(bad.out.worktree, join(fx.worktreesRoot, "feature", "bad-install"));
  });

  test("rejects bad arguments with exit code 2", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    assert.equal(fx.run("start-feature.ts", []).code, 2);
    assert.equal(fx.run("start-feature.ts", ["bad..name"]).code, 2);
    assert.equal(fx.run("start-feature.ts", ["x", "--install", "a", "--no-install"]).code, 2);
  });
});

describe("planInstall", () => {
  const withFiles = (files: Record<string, string>) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tuu-install-")));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return dir;
  };

  test("maps lockfiles to frozen install commands", (t) => {
    const cases: [Record<string, string>, string | null][] = [
      [{ "pnpm-lock.yaml": "" }, "pnpm install --frozen-lockfile"],
      [{ "bun.lock": "" }, "bun install --frozen-lockfile"],
      [{ "package-lock.json": "{}" }, "npm ci"],
      [{ "yarn.lock": "# THIS IS AN AUTOGENERATED FILE.\n# yarn lockfile v1\n" }, "yarn install --frozen-lockfile"],
      [{ "yarn.lock": "__metadata:\n  version: 8\n" }, "yarn install --immutable"],
      [{ "package.json": "{}" }, null],
    ];
    for (const [files, expected] of cases) {
      const dir = withFiles(files);
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      assert.equal(planInstall(dir, undefined, []).command, expected, JSON.stringify(files));
    }
  });

  test("prefers packageManager when several lockfiles exist, and warns", (t) => {
    const dir = withFiles({
      "package.json": JSON.stringify({ packageManager: "npm@11.0.0" }),
      "pnpm-lock.yaml": "",
      "package-lock.json": "{}",
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const warnings: string[] = [];
    assert.equal(planInstall(dir, undefined, warnings).command, "npm ci");
    assert.equal(warnings.length, 1);
  });

  test("uses the AGENTS.md override as given", () => {
    assert.equal(planInstall(tmpdir(), "make deps", []).command, "make deps");
  });
});
