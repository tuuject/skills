# tuuject/skills

tuuject 各项目共用的 Coding Agent Skill。这里放跨项目一致的流程骨架；每个项目自己的命令、分支和约定写在该项目的 `AGENTS.md`，skill 运行时去读。

## Skills

| Skill | 用途 |
| --- | --- |
| [`tuu-create-feature`](skills/tuu-create-feature/SKILL.md) | 新 feature 先建 worktree（主 checkout 是 LayerFS 挂载时改开 LayerFS Branch）；实现需求后验证、界面改动附改前改后截图或录屏、提交、写 devlog、push、开 PR；PR 在 review worktree 审阅、修改与合并 |
| [`tuu-review-design-prd`](skills/tuu-review-design-prd/SKILL.md) | 审阅或新建 `doc/design/` 下的 PRD，意见写进待定区等用户裁决 |

## 安装到项目

推荐写进项目 `package.json` 的 `skills` 字段，由 [`skills`](https://www.npmjs.com/package/skills) CLI 安装到 `.agents/skills/`、`.claude/skills/`，并把内容哈希记进 `skills-lock.json`：

```jsonc
{
  "skills": [
    {
      "source": "tuuject/skills",
      "ref": "v0.2.0",
      "skills": ["tuu-create-feature", "tuu-review-design-prd"]
    }
  ]
}
```

部分 skill 带 `scripts/*.ts` 脚本，需要使用方环境里有 Node 24+（直接执行 TypeScript，无需安装依赖）。

项目的主 checkout 是 [LayerFS](https://github.com/Ephemeral-AI-Lab/layerfs) host 挂载时，`tuu-create-feature` 把每个 feature 开成一个 LayerFS Branch，挂到 `../<仓库文件夹名>.layerfs/feature/<feature 名>`，不建 git worktree；PR 合并后更新主 checkout 并存进它的 LayerFS Branch，再建议清理已合并的 feature。这需要 `layerfs` 在 PATH 里；LayerFS 本身怎么用由它自带的 skill 负责。

`ref` 填本仓库的 tag。CLI 用 `git clone --branch` 拉取，只认 tag 或分支名，不认 commit hash；省略时跟随默认分支。一次性安装也可以直接：

```sh
npx skills add tuuject/skills --skill tuu-create-feature --skill tuu-review-design-prd
```

## 项目需要在 AGENTS.md 写清的事

skill 只定流程，下面这些按项目读 `AGENTS.md`，没写时用括号里的默认：

- 集成分支（远端有 `develop` 用 `develop`，否则用远端默认分支）。
- 装依赖、lint、类型检查、测试、e2e、文档构建等验证命令，以及哪些改动要追加哪些检查（按锁文件装依赖；lint、类型检查与受影响测试）。
- 提交信息格式、不入库的文件、PR 说明必须列出的条目（跟随 git 历史与最近合并的 PR）。
- devlog 目录（仓库里有 `agent-doc/devlogs/` 才写）。
- 界面截图 / 录屏的脚本命令、场景文件位置、产物目录，以及 PR 里贴图的方式，例如上传图片用的 CLI 或 MCP server（没有脚本时由 agent 新建并登记到 `AGENTS.md`；产物不入库；用户和 `AGENTS.md` 都没指定上传工具时，PR 只列场景与本地路径）。
- 可以直接在集成分支提交的例外（只改 `doc/design/` PRD）。
- PR 合并方式（跟随 git 历史，默认 merge commit）。

## 维护

见 [AGENTS.md](AGENTS.md)。
