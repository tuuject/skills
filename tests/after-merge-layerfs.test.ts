import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createFixture } from "./helpers.ts";
import type { FakeLayerfs, Fixture } from "./helpers.ts";

const skip = process.platform === "win32";

/** Starts a feature in a mount, commits and pushes one file there; returns the mount and its head. */
function startAndPush(fx: Fixture, name: string): { mount: string; sha: string } {
  const { out } = fx.run("start-feature.ts", [name, "--layerfs", "--no-install"]);
  assert.equal(out.ok, true, JSON.stringify(out));
  const mount = out.worktree as string;
  const file = `${name.replaceAll("/", "-")}.txt`;
  writeFileSync(join(mount, file), `${name}\n`);
  fx.git(mount, "add", file);
  fx.git(mount, "commit", "-m", `add ${name}`);
  fx.git(mount, "push", "-u", "origin", `feature/${name}`);
  return { mount, sha: fx.git(mount, "rev-parse", "HEAD") };
}

function pr(sha: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    url: "https://example.invalid/pull/7",
    state: "MERGED",
    headRefOid: sha,
    baseRefName: "main",
    isCrossRepository: false,
    ...fields,
  };
}

function mergedFeature(fx: Fixture, name: string): { mount: string; sha: string } {
  const started = startAndPush(fx, name);
  fx.git(fx.seed, "fetch", "origin", `feature/${name}`);
  fx.git(fx.seed, "switch", "main");
  fx.git(fx.seed, "merge", "--no-ff", "-m", `Merge pull request #7 from tuuject/feature/${name}`, started.sha);
  fx.git(fx.seed, "push", "origin", "main");
  fx.pushRef(started.sha, "refs/pull/7/head");
  fx.setBranchPrs("head", `feature/${name}`, [pr(started.sha)]);
  return started;
}

const changing = (lfs: FakeLayerfs) => lfs.calls().filter((line) => /^(workspace unmount|branch remove)/.test(line));

describe("update-main", { skip }, () => {
  test("fast-forwards the main checkout and saves it to its LayerFS Branch", (t) => {
    const fx = createFixture({ develop: true });
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    fx.git(fx.repo, "switch", "develop");
    const before = fx.git(fx.repo, "rev-parse", "HEAD");
    const sha = fx.pushCommit("develop", "new.txt", "new\n");
    const { code, out } = fx.run("update-main.ts", ["--install", "echo ran > installed.txt"]);
    assert.equal(code, 0, JSON.stringify(out));
    assert.deepEqual([out.base, out.before, out.after, out.pulled, out.saved], ["develop", before, sha, 1, true]);
    assert.equal(fx.git(fx.repo, "rev-parse", "HEAD"), sha);
    assert.equal(existsSync(join(fx.repo, "installed.txt")), true);
    assert.equal(lfs.calls().at(-1)?.startsWith("workspace commit host:myrepo -m"), true);
  });

  test("a feature started afterwards carries what the update installed", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.useLayerfs();
    fx.pushCommit("main", ".gitignore", "deps/\n");
    const install = "mkdir -p deps && echo v2 > deps/lib.txt";
    assert.equal(fx.run("update-main.ts", ["--install", install]).out.install.ran, true);
    const { out } = fx.run("start-feature.ts", ["next", "--layerfs", "--no-install"]);
    assert.equal(readFileSync(join(out.worktree, "deps", "lib.txt"), "utf8"), "v2\n");
  });

  test("installs only when something was pulled, and says so when a changed lockfile was skipped", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.useLayerfs();
    const idle = fx.run("update-main.ts", ["--install", "exit 3"]).out;
    assert.equal(idle.ok, true, JSON.stringify(idle));
    assert.equal(idle.pulled, 0);
    fx.pushCommit("main", "src.txt", "src\n");
    assert.equal(fx.run("update-main.ts", []).out.install.skipped, "dependencies-unchanged");
    fx.pushCommit("main", "app/pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    assert.match(fx.run("update-main.ts", ["--no-install"]).out.warnings.join("\n"), /锁文件有变化/);
  });

  test("a failing install is not saved", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    fx.pushCommit("main", "new.txt", "new\n");
    const { code, out } = fx.run("update-main.ts", ["--install", "exit 3"]);
    assert.equal(code, 1);
    assert.equal(out.reason, "install-failed");
    assert.equal(out.saved, false);
    assert.equal(lfs.calls().some((line) => line.startsWith("workspace commit")), false);
  });

  test("leaves the main checkout alone when it is dirty, elsewhere or diverged", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    fx.pushCommit("main", "README.md", "from origin\n");
    const head = fx.git(fx.repo, "rev-parse", "HEAD");

    writeFileSync(join(fx.repo, "README.md"), "mine\n");
    const dirty = fx.run("update-main.ts", []).out;
    assert.equal(dirty.reason, "main-dirty");
    assert.deepEqual(dirty.status, [" M README.md"]);
    assert.equal(readFileSync(join(fx.repo, "README.md"), "utf8"), "mine\n");
    fx.git(fx.repo, "restore", "README.md");

    fx.git(fx.repo, "switch", "-c", "side");
    assert.equal(fx.run("update-main.ts", []).out.reason, "main-not-on-base");
    fx.git(fx.repo, "switch", "main");
    assert.equal(fx.git(fx.repo, "rev-parse", "HEAD"), head);

    fx.git(fx.repo, "commit", "--allow-empty", "-m", "local only");
    assert.equal(fx.run("update-main.ts", []).out.reason, "not-fast-forward");
    assert.equal(lfs.calls().some((line) => line.startsWith("workspace commit")), false);
  });

  test("refuses a main checkout that LayerFS does not mount", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.useLayerfs().forget(fx.repo);
    assert.equal(fx.run("update-main.ts", []).out.reason, "not-a-layerfs-mount");
    assert.equal(fx.run("feature-cleanup.ts", []).out.reason, "not-a-layerfs-mount");
  });
});

describe("feature-cleanup", { skip }, () => {
  test("lists merged features apart from open and just started ones, and changes nothing", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const done = mergedFeature(fx, "done");
    const open = startAndPush(fx, "open");
    fx.setBranchPrs("head", "feature/open", [pr(open.sha, { number: 8, state: "OPEN" })]);
    // No commit yet, so its HEAD is already in origin/main: that alone must not count as merged.
    fx.run("start-feature.ts", ["fresh", "--layerfs", "--no-install"]);
    const gone = fx.run("start-feature.ts", ["restarted", "--layerfs", "--no-install"]).out;
    lfs.unmount(gone.worktree);

    const { code, out } = fx.run("feature-cleanup.ts", [], done.mount);
    assert.equal(code, 0, JSON.stringify(out));
    const seen = out.features.map((entry: Record<string, any>) => [entry.name, entry.merged, entry.removable, entry.pr?.number ?? null]);
    assert.deepEqual(seen.sort(), [
      ["done", true, true, 7],
      ["fresh", false, false, null],
      ["open", false, false, 8],
    ]);
    assert.deepEqual(out.unmountedBranches, ["feature-restarted"]);
    assert.deepEqual(changing(lfs), []);
    assert.equal(existsSync(join(done.mount, "done.txt")), true);
  });

  test("--execute removes the mount, its LayerFS Branch and the remote branch of the named feature only", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const nested = mergedFeature(fx, "admin/done");
    const other = startAndPush(fx, "other");
    const { code, out } = fx.run("feature-cleanup.ts", ["feature/admin/done", "--execute"]);
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.removed[0].remoteBranch, "removed");
    assert.equal(existsSync(join(nested.mount, "..")), false, "the empty folder above it goes too");
    assert.equal(existsSync(join(other.mount, "other.txt")), true);
    assert.equal(changing(lfs).length, 2);
    assert.equal(fx.git(fx.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads/feature"), "feature/other");
  });

  test("a remote branch GitHub already deleted is fine", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.useLayerfs();
    mergedFeature(fx, "done");
    fx.git(fx.repo, "fetch", "origin", "+refs/heads/feature/done:refs/remotes/origin/feature/done");
    fx.git(fx.origin, "update-ref", "-d", "refs/heads/feature/done");
    const { out } = fx.run("feature-cleanup.ts", ["done", "--execute"]);
    assert.equal(out.removed[0].remoteBranch, "absent");
    assert.equal(fx.git(fx.repo, "for-each-ref", "refs/remotes/origin/feature"), "");
    assert.equal(existsSync(join(fx.root, "work", "myrepo.layerfs")), false);
  });

  test("a feature with work found nowhere else is refused, and so are the ones named with it", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    // Copied into the mount with the rest of the main checkout, so losing the copy loses nothing.
    fx.git(fx.repo, "branch", "main-only");
    const lfs = fx.useLayerfs();
    fx.git(fx.repo, "switch", "main-only");
    fx.git(fx.repo, "commit", "--allow-empty", "-m", "in main too");
    fx.git(fx.repo, "switch", "main");
    const clean = mergedFeature(fx, "clean");
    const busy = mergedFeature(fx, "busy");

    const blockers = (): string => {
      const { out } = fx.run("feature-cleanup.ts", ["busy"]);
      return out.features[0].blockers.join("\n");
    };
    assert.equal(blockers(), "");
    fx.git(busy.mount, "switch", "-c", "experiment");
    fx.git(busy.mount, "commit", "--allow-empty", "-m", "try");
    fx.git(busy.mount, "switch", "feature/busy");
    writeFileSync(join(busy.mount, "README.md"), "stashed\n");
    fx.git(busy.mount, "stash");
    assert.match(blockers(), /只在这个挂载里的提交：experiment、stash@\{0\}/);
    assert.doesNotMatch(blockers(), /main-only/);
    writeFileSync(join(busy.mount, "README.md"), "edited\n");
    assert.match(blockers(), /1 项没提交的改动：README\.md/);
    fx.git(busy.mount, "commit", "-am", "after the merge");
    assert.match(blockers(), /PR #7 之外的提交/);

    const { code, out } = fx.run("feature-cleanup.ts", ["clean", "busy", "--execute"]);
    assert.equal(code, 1);
    assert.equal(out.reason, "not-removable");
    assert.deepEqual(changing(lfs), []);
    assert.equal(existsSync(join(clean.mount, "clean.txt")), true);
  });

  test("a mount behind the merged PR head is fine; a push after the merge or a stacked PR is not", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.useLayerfs();
    const { sha } = startAndPush(fx, "done");
    fx.git(fx.seed, "fetch", "origin", "feature/done:feature/done");
    const updated = fx.pushCommit("feature/done", "more.txt", "more\n");
    fx.pushRef(updated, "refs/pull/7/head");
    fx.setBranchPrs("head", "feature/done", [pr(updated)]);
    const behind = fx.run("feature-cleanup.ts", ["done"]).out.features[0];
    assert.equal(behind.head, sha);
    assert.equal(behind.removable, true, JSON.stringify(behind));

    fx.pushCommit("feature/done", "late.txt", "late\n");
    fx.setBranchPrs("base", "feature/done", [pr("0".repeat(40), { number: 9, state: "OPEN", baseRefName: "feature/done" })]);
    const text = fx.run("feature-cleanup.ts", ["done"]).out.features[0].blockers.join("\n");
    assert.match(text, /合并后又有推送/);
    assert.match(text, /#9/);
  });

  test("only a PR merged into the integration branch from this repository counts", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const { sha } = startAndPush(fx, "thing");
    fx.setBranchPrs("head", "feature/thing", [pr(sha, { isCrossRepository: true }), pr(sha, { baseRefName: "feature/parent" })]);
    assert.equal(fx.run("feature-cleanup.ts", ["thing"]).out.features[0].merged, false);
    const { out } = fx.run("feature-cleanup.ts", ["thing", "--execute"]);
    assert.equal(out.reason, "not-removable");
    assert.match(out.features[0].blockers.join("\n"), /没有已合并到 main 的 PR/);
    assert.deepEqual(changing(lfs), []);
  });

  test("reports ignored files the main checkout does not have", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.pushCommit("main", ".gitignore", "*.local\ndeps/\ndata/\n");
    fx.git(fx.repo, "pull", "--ff-only");
    writeFileSync(join(fx.repo, "same.local"), "same\n");
    writeFileSync(join(fx.repo, "env.local"), "A=1\n");
    mkdirSync(join(fx.repo, "deps"));
    writeFileSync(join(fx.repo, "deps", "lib.txt"), "lib\n");
    fx.useLayerfs();
    const { mount } = mergedFeature(fx, "done");
    writeFileSync(join(mount, "env.local"), "A=2\n");
    mkdirSync(join(mount, "data"));
    writeFileSync(join(mount, "data", "app.sqlite"), "rows\n");
    const feature = fx.run("feature-cleanup.ts", ["done"]).out.features[0];
    assert.deepEqual(feature.ignoredOnlyHere.sort(), ["data/", "env.local"]);
    assert.equal(feature.removable, true, "reported for the user to decide");
  });

  test("stops before anything is lost when run inside the mount or while something holds it", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const { mount } = mergedFeature(fx, "done");
    assert.equal(fx.run("feature-cleanup.ts", ["done", "--execute"], mount).out.reason, "cwd-in-mount");
    assert.deepEqual(changing(lfs), []);
    lfs.holdMounts();
    const { out } = fx.run("feature-cleanup.ts", ["done", "--execute"]);
    assert.equal(out.reason, "layerfs-failed");
    assert.equal(out.failed, "done");
    assert.equal(existsSync(join(mount, "done.txt")), true);
    assert.equal(changing(lfs).some((line) => line.startsWith("branch remove") || line.includes("--force")), false);
    assert.notEqual(fx.git(fx.origin, "for-each-ref", "refs/heads/feature/done"), "");
  });

  test("--execute needs names, and a name that is not mounted is refused", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.useLayerfs();
    assert.equal(fx.run("feature-cleanup.ts", ["--execute"]).code, 2);
    assert.equal(fx.run("feature-cleanup.ts", ["nope", "--execute"]).out.reason, "no-such-feature");
  });
});
