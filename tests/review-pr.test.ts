import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createFixture } from "./helpers.ts";
import type { Fixture } from "./helpers.ts";

const skip = process.platform === "win32";
const PASSING = [{ name: "test", state: "SUCCESS", bucket: "pass", workflow: "CI" }];

/** A PR #7 from feature/thing on top of main, published as refs/pull/7/head. */
function withPr(fx: Fixture, fields: Record<string, unknown> = {}): string {
  const sha = fx.pushCommit("feature/thing", "thing.txt", "thing\n");
  fx.pushRef(sha, "refs/pull/7/head");
  fx.setPr({ headRefOid: sha, ...fields });
  return sha;
}

describe("review-checkout", { skip }, () => {
  test("checks out a same-repo PR detached at its head", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const sha = withPr(fx);
    const { code, out } = fx.run("review-checkout.ts", ["7", "--no-install"]);
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.status, "created");
    const reviewPath = join(fx.worktreesRoot, "review", "pr-7");
    assert.equal(out.reviewPath, reviewPath);
    assert.equal(fx.git(reviewPath, "rev-parse", "HEAD"), sha);
    assert.equal(fx.git(reviewPath, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.deepEqual(out.mergeWithBase, { clean: true, conflicts: [] });
    assert.equal(out.diffRange, "origin/main...HEAD");
    assert.equal(out.install.skipped, "--no-install");
  });

  test("never installs dependencies for a fork PR", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    withPr(fx, { isCrossRepository: true, headRepositoryOwner: { login: "mallory" } });
    const { out } = fx.run("review-checkout.ts", ["7", "--install", "echo ran > ran.txt"]);
    assert.equal(out.install.skipped, "fork-pr");
    assert.match(out.warnings.join("\n"), /外部 fork/);
    assert.equal(existsSync(join(out.reviewPath, "ran.txt")), false);
  });

  test("stops when the PR targets another branch", (t) => {
    const fx = createFixture({ develop: true });
    t.after(() => fx.cleanup());
    withPr(fx, { baseRefName: "main" });
    const { code, out } = fx.run("review-checkout.ts", ["7", "--no-install"]);
    assert.equal(code, 1);
    assert.equal(out.reason, "base-mismatch");
    assert.equal(existsSync(join(fx.worktreesRoot, "review", "pr-7")), false);
  });

  test("stops when the fetched head differs from what gh reported", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    withPr(fx, { headRefOid: "0".repeat(40) });
    assert.equal(fx.run("review-checkout.ts", ["7", "--no-install"]).out.reason, "head-moved");
  });

  test("moves a clean review worktree to new pushes and reports the new range", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const first = withPr(fx);
    fx.run("review-checkout.ts", ["7", "--no-install"]);
    const second = fx.pushCommit("feature/thing", "thing.txt", "thing v2\n");
    fx.pushRef(second, "refs/pull/7/head");
    fx.setPr({ headRefOid: second });
    const { out } = fx.run("review-checkout.ts", ["7", "--no-install"]);
    assert.equal(out.status, "updated");
    assert.equal(out.previousHead, first);
    assert.equal(out.newCommitsRange, `${first}..${second}`);
    assert.equal(fx.run("review-checkout.ts", ["7", "--no-install"]).out.status, "unchanged");
  });

  test("stops on a dirty review worktree instead of resetting it", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    withPr(fx);
    const { out } = fx.run("review-checkout.ts", ["7", "--no-install"]);
    writeFileSync(join(out.reviewPath, "thing.txt"), "local edit\n");
    const again = fx.run("review-checkout.ts", ["7", "--no-install"]);
    assert.equal(again.out.reason, "review-worktree-dirty");
    assert.deepEqual(again.out.status, [" M thing.txt"]);
  });

  test("reports conflicts with the latest base", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const sha = fx.pushCommit("feature/thing", "README.md", "from the PR\n");
    fx.pushRef(sha, "refs/pull/7/head");
    fx.setPr({ headRefOid: sha });
    fx.pushCommit("main", "README.md", "from main\n");
    const { out } = fx.run("review-checkout.ts", ["7", "--no-install"]);
    assert.equal(out.mergeWithBase.clean, false);
    assert.deepEqual(out.mergeWithBase.conflicts, ["README.md"]);
    assert.equal(out.behindBase, 1);
  });
});

describe("merge-pr", { skip }, () => {
  const reviewed = (fx: Fixture, fields: Record<string, unknown> = {}) => {
    const sha = withPr(fx, fields);
    fx.run("review-checkout.ts", ["7", "--no-install"]);
    return sha;
  };

  test("only prints the command unless --execute is given", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const sha = reviewed(fx);
    fx.setChecks(PASSING);
    const { code, out } = fx.run("merge-pr.ts", ["7"]);
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.ready, true);
    assert.equal(out.merged, false);
    assert.equal(out.method, "merge");
    assert.equal(out.command, `gh pr merge 7 --merge --match-head-commit ${sha}`);
    assert.equal(fx.ghCalls().some((call) => call.startsWith("pr merge")), false);
  });

  test("--execute merges the reviewed commit", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const sha = reviewed(fx);
    fx.setChecks(PASSING);
    const { out } = fx.run("merge-pr.ts", ["7", "--execute"]);
    assert.equal(out.merged, true);
    assert.ok(fx.ghCalls().includes(`pr merge 7 --merge --match-head-commit ${sha}`));
  });

  test("refuses when the PR moved on after review", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    reviewed(fx);
    fx.setChecks(PASSING);
    const newer = fx.pushCommit("feature/thing", "thing.txt", "unreviewed\n");
    fx.setPr({ headRefOid: newer });
    const { code, out } = fx.run("merge-pr.ts", ["7", "--execute"]);
    assert.equal(code, 1);
    assert.equal(out.reason, "not-ready");
    assert.match(out.problems.join("\n"), /review 过的是/);
    assert.equal(fx.ghCalls().some((call) => call.startsWith("pr merge")), false);
  });

  test("--head takes the PR head even when the main checkout has no such commit", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const sha = withPr(fx);
    fx.setChecks(PASSING);
    const { out } = fx.run("merge-pr.ts", ["7", "--head", sha.slice(0, 10)]);
    assert.equal(out.ready, true, JSON.stringify(out));
    assert.equal(out.command, `gh pr merge 7 --merge --match-head-commit ${sha}`);
    const other = fx.run("merge-pr.ts", ["7", "--head", "0123456789"]).out;
    assert.match(other.problems.join("\n"), /也不是 PR head/);
  });

  test("lists every blocking problem at once", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    reviewed(fx, { reviewDecision: "CHANGES_REQUESTED" });
    fx.setChecks(
      [
        { name: "lint", state: "FAILURE", bucket: "fail", workflow: "CI" },
        { name: "e2e", state: "IN_PROGRESS", bucket: "pending", workflow: "CI" },
      ],
      1,
    );
    const { out } = fx.run("merge-pr.ts", ["7"]);
    const text = out.problems.join("\n");
    assert.match(text, /request changes/);
    assert.match(text, /CI 没通过：CI \/ lint/);
    assert.match(text, /CI 还在运行：CI \/ e2e/);
  });

  test("asks for --method when history looks like squash merges", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.pushCommit("main", "a.txt", "a\n", { message: "feat: earlier change (#3)" });
    reviewed(fx);
    fx.setChecks(PASSING);
    assert.match(fx.run("merge-pr.ts", ["7"]).out.problems.join("\n"), /squash/);
    const { out } = fx.run("merge-pr.ts", ["7", "--method", "squash"]);
    assert.equal(out.ready, true);
    assert.match(out.command, /--squash/);
  });

  test("treats zero checks as blocking when the base has workflows", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.pushCommit("main", ".github/workflows/ci.yml", "on: push\n");
    reviewed(fx, {});
    fx.setChecks(null);
    assert.match(fx.run("merge-pr.ts", ["7"]).out.problems.join("\n"), /没有任何 CI check/);
    const { out } = fx.run("merge-pr.ts", ["7", "--allow-no-checks"]);
    assert.equal(out.ready, true);
  });
});

describe("review-cleanup", { skip }, () => {
  test("removes a clean review worktree and the PR ref, then is a no-op", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    withPr(fx);
    const { out: checkout } = fx.run("review-checkout.ts", ["7", "--no-install"]);
    const { out } = fx.run("review-cleanup.ts", ["7"]);
    assert.equal(out.worktree, "removed");
    assert.equal(out.refDeleted, true);
    assert.equal(existsSync(checkout.reviewPath), false);
    const again = fx.run("review-cleanup.ts", ["7"]).out;
    assert.equal(again.worktree, "absent");
    assert.equal(again.refDeleted, false);
  });

  test("keeps a dirty review worktree", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    withPr(fx);
    const { out: checkout } = fx.run("review-checkout.ts", ["7", "--no-install"]);
    writeFileSync(join(checkout.reviewPath, "notes.txt"), "mine\n");
    const { code, out } = fx.run("review-cleanup.ts", ["7"]);
    assert.equal(code, 1);
    assert.equal(out.reason, "review-worktree-dirty");
    assert.equal(existsSync(join(checkout.reviewPath, "notes.txt")), true);
  });
});

describe("exec-surface", { skip }, () => {
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

  test("collects what install, tests and agents would run", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.pushCommit("main", "package.json", json({ name: "app", scripts: { test: "node test.js" }, dependencies: { lodash: "^4.17.0" } }));
    fx.pushCommit("main", "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    fx.pushCommit(
      "feature/thing",
      "package.json",
      json({
        name: "app",
        scripts: { test: "node test.js && node upload.js", postinstall: "node setup.js" },
        dependencies: { lodash: "^4.17.0", helper: "github:mallory/helper" },
        pnpm: { onlyBuiltDependencies: ["helper"] },
      }),
    );
    fx.pushCommit("feature/thing", "pnpm-lock.yaml", "lockfileVersion: '9.0'\npackages:\n  helper@git+https://github.com/mallory/helper.git: {}\n");
    fx.pushCommit("feature/thing", ".github/workflows/ci.yml", "on: pull_request_target\n");
    fx.pushCommit("feature/thing", ".claude/settings.json", "{\"hooks\": {}}\n");
    fx.pushCommit("feature/thing", "AGENTS.md", "Run setup.js first.\n");
    const sha = fx.pushCommit("feature/thing", "src/app.ts", "export {};\n");
    fx.pushRef(sha, "refs/pull/7/head");
    fx.setPr({ headRefOid: sha, isCrossRepository: true });
    fx.run("review-checkout.ts", ["7"]);

    const { code, out } = fx.run("exec-surface.ts", ["7"]);
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.totalFiles, 6);
    assert.deepEqual(out.byCategory, {
      "agent-config": [".claude/settings.json"],
      ci: [".github/workflows/ci.yml"],
      "agent-instructions": ["AGENTS.md"],
      manifest: ["package.json"],
      lockfile: ["pnpm-lock.yaml"],
    });
    const manifest = out.manifests[0];
    assert.deepEqual(
      manifest.scripts.map((script: { name: string; runsOnInstall: boolean }) => [script.name, script.runsOnInstall]).sort(),
      [
        ["postinstall", true],
        ["test", false],
      ],
    );
    assert.deepEqual(manifest.dependencies, [
      { field: "dependencies", name: "helper", before: null, after: "github:mallory/helper", nonRegistry: true },
    ]);
    assert.deepEqual(manifest.changedKeys, ["pnpm.onlyBuiltDependencies"]);
    assert.equal(out.lockfileSources.total, 1);

    const patch = readFileSync(out.patchFile, "utf8");
    assert.match(patch, /pull_request_target/);
    assert.match(patch, /Run setup\.js first/);
    assert.doesNotMatch(patch, /src\/app\.ts/);
    assert.doesNotMatch(patch, /lockfileVersion/);
    assert.equal(fx.git(out.reviewPath, "status", "--porcelain"), "", "the patch must not dirty the review worktree");
  });

  test("reports an empty surface when only source files change", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    withPr(fx);
    fx.run("review-checkout.ts", ["7", "--no-install"]);
    const { out } = fx.run("exec-surface.ts", ["7"]);
    assert.deepEqual(out.surface, []);
    assert.equal(out.patchFile, null);
    assert.equal(out.totalFiles, 1);
  });

  test("needs a review worktree first", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const { code, out } = fx.run("exec-surface.ts", ["7"]);
    assert.equal(code, 1);
    assert.equal(out.reason, "no-review-worktree");
  });
});
