import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { layerfsName } from "../skills/tuu-create-feature/scripts/lib/layerfs.ts";
import { createFixture } from "./helpers.ts";

const skip = process.platform === "win32";

describe("start-feature on a LayerFS mount", { skip }, () => {
  test("forks a Branch of the main checkout's and mounts it under ../<repo>.layerfs/feature", (t) => {
    const fx = createFixture({ develop: true });
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const { code, out } = fx.run("start-feature.ts", ["add-login", "--layerfs", "--no-install"]);
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.status, "created");
    const mount = join(fx.root, "work", "myrepo.layerfs", "feature", "add-login");
    assert.equal(out.worktree, mount);
    assert.equal(out.mainCheckout, fx.repo);
    assert.deepEqual(out.layerfs, {
      project: lfs.project,
      branch: "feature-add-login",
      workspace: "host:myrepo-feature-add-login",
      from: "local",
    });
    assert.equal(out.base, "develop");
    assert.equal(fx.git(mount, "rev-parse", "--abbrev-ref", "HEAD"), "feature/add-login");
    assert.equal(fx.git(mount, "rev-parse", "HEAD"), fx.git(fx.origin, "rev-parse", "develop"));
    const upstream = spawnSync("git", ["rev-parse", "--abbrev-ref", "@{u}"], { cwd: mount, env: fx.env });
    assert.notEqual(upstream.status, 0, "feature branch must not track origin/develop");
    assert.equal(existsSync(join(fx.worktreesRoot, "feature", "add-login")), false, "no git worktree");
    const calls = lfs.calls().map((line) => line.split(" ").slice(0, 2).join(" "));
    assert.deepEqual(calls, ["workspace list", "branch get", "branch fork", "workspace mount", "workspace commit"]);
  });

  test("the main checkout keeps its branch and its changes", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.useLayerfs();
    writeFileSync(join(fx.repo, "README.md"), "edited in main\n");
    const { out } = fx.run("start-feature.ts", ["clean-start", "--layerfs", "--no-install"]);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(readFileSync(join(out.worktree, "README.md"), "utf8"), "hello\n");
    assert.equal(readFileSync(join(fx.repo, "README.md"), "utf8"), "edited in main\n");
    assert.equal(fx.git(fx.repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  });

  test("a second run reuses the mount, and mounts the Branch again after its mount ended", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const first = fx.run("start-feature.ts", ["reuse-me", "--layerfs", "--install", "echo done > installed.txt"]).out;
    assert.equal(first.install.ran, true);
    const again = fx.run("start-feature.ts", ["reuse-me", "--layerfs"]).out;
    assert.equal(again.status, "reused");
    assert.equal(again.remounted, false);
    assert.equal(again.worktree, first.worktree);

    lfs.unmount(first.worktree);
    const back = fx.run("start-feature.ts", ["reuse-me", "--layerfs"]).out;
    assert.equal(back.status, "reused");
    assert.equal(back.remounted, true);
    assert.equal(fx.git(first.worktree, "rev-parse", "--abbrev-ref", "HEAD"), "feature/reuse-me");
    assert.equal(existsSync(join(first.worktree, "installed.txt")), true, "what the start saved is still there");
    assert.equal(lfs.calls().filter((line) => line.startsWith("branch fork")).length, 1);
  });

  test("run from inside a feature mount, the next one still nests beside the main checkout", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    fx.useLayerfs();
    const first = fx.run("start-feature.ts", ["first", "--layerfs", "--no-install"]).out;
    const { out } = fx.run("start-feature.ts", ["second", "--layerfs", "--no-install"], first.worktree);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.mainCheckout, fx.repo);
    assert.equal(out.worktree, join(fx.root, "work", "myrepo.layerfs", "feature", "second"));
    assert.equal(out.layerfs.from, "local");
  });

  test("stops before forking when the path is occupied or the branch is on the remote", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const path = join(fx.root, "work", "myrepo.layerfs", "feature", "busy");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "mine.txt"), "keep\n");
    const busy = fx.run("start-feature.ts", ["busy", "--layerfs", "--no-install"]);
    assert.equal(busy.code, 1);
    assert.equal(busy.out.reason, "path-occupied");
    assert.equal(readFileSync(join(path, "mine.txt"), "utf8"), "keep\n");
    fx.pushCommit("feature/remote-only", "r.txt", "r\n");
    assert.equal(fx.run("start-feature.ts", ["remote-only", "--layerfs", "--no-install"]).out.reason, "branch-exists-on-remote");
    assert.equal(lfs.calls().some((line) => line.startsWith("branch fork")), false);
  });

  test("a failing install still saves the new Branch and reports where it is", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const bad = fx.run("start-feature.ts", ["bad-install", "--layerfs", "--install", "exit 3"]);
    assert.equal(bad.code, 1);
    assert.equal(bad.out.reason, "install-failed");
    assert.equal(bad.out.status, "created");
    assert.equal(bad.out.layerfs.branch, "feature-bad-install");
    assert.equal(lfs.calls().at(-1)?.startsWith("workspace commit host:myrepo-feature-bad-install"), true);
  });

  test("an ordinary folder gets a git worktree and LayerFS is never called", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const { out } = fx.run("start-feature.ts", ["plain", "--no-install"]);
    assert.equal(out.status, "created");
    assert.equal(out.worktree, join(fx.worktreesRoot, "feature", "plain"));
    assert.deepEqual(lfs.calls(), []);
  });

  test("--layerfs refuses a main checkout that LayerFS does not mount, and --no-layerfs overrides a mount", (t) => {
    const fx = createFixture();
    t.after(() => fx.cleanup());
    const lfs = fx.useLayerfs();
    const { out } = fx.run("start-feature.ts", ["forced-off", "--no-layerfs", "--no-install"]);
    assert.equal(out.worktree, join(fx.worktreesRoot, "feature", "forced-off"));
    lfs.forget(fx.repo);
    assert.equal(fx.run("start-feature.ts", ["x", "--layerfs", "--no-install"]).out.reason, "not-a-layerfs-mount");
    assert.equal(fx.run("start-feature.ts", ["x", "--layerfs", "--no-layerfs"]).code, 2);
  });
});

describe("layerfsName", () => {
  test("keeps a name LayerFS accepts as it is", () => {
    assert.equal(layerfsName("feature-add-login"), "feature-add-login");
    assert.equal(layerfsName("my.repo_2-feature-x"), "my.repo_2-feature-x");
  });

  test("a changed name stays valid and distinct from its neighbours", () => {
    const valid = /^[a-z0-9]([a-z0-9_.-]{0,61}[a-z0-9])?$/;
    const names = ["feature-Admin/Foo", "feature-admin/foo", "feature-admin-foo", `feature-${"x".repeat(80)}`, "-", "功能"];
    const made = names.map(layerfsName);
    for (const name of made) assert.match(name, valid);
    assert.equal(new Set(made).size, names.length);
  });
});
