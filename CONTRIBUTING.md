# 贡献指南

欢迎为 dsh-my-market 提交 Issue、Pull Request 与插件登记清单。本项目以 MIT 协议开源。

## 行为约定

- 以「扩展 AI 能力、让 DSH 更好用」的工具型插件为收录重点，不收录娱乐/趣味类。
- 不写死任何本机路径、IP、用户名；所有端点、目录、端口应可配置。
- 不掩盖问题：结果判定看真实状态（如 `ChangeResult.application`），不伪造成功、不伪造评分或 commit。
- 不提交密码、token、私钥或运行期缓存到仓库。

## 开发环境

```bash
node tools/build.mjs                       # 从 src/ 生成 lib/client.js
node --test tools/test-logic.mjs tools/test-host.mjs   # 纯函数 + Host 单测
node tools/smoke.mjs                       # Client 渲染冒烟
node tools/validate-registry.mjs           # 社区登记清单校验
```

注意 `lib/client.js` 由构建生成、不纳入 git 跟踪；clone 后需先执行 `node tools/build.mjs`，或待 0.3.0 发布后通过官方插件管理器安装 npm 包（`prepack` 会自动生成）。0.3.0 在 `release/0.3.0` 分支（尚未提 PR），GitHub Release 与 npm 尚未发布；`v0.3.0` tag 已推送但指向较早提交，后续会在合并后迁移 tag。

## 提交代码 PR

1.  fork 仓库并创建分支，改动保持最小、聚焦单一问题。
2.  修改 `src/client.js` / `src/pure.js` 后需重新 `node tools/build.mjs`（不要直接改 `lib/client.js`）。
3.  上述全部校验命令通过后再提交；涉及 Host `output.schema` 的改动务必在真实 DSH 中重组合确认 `application=applied`（DSH 的 JSON Schema 不支持 type 数组）。
4.  PR 描述说明动机、改法与验证结果。

## 登记社区插件

社区白名单与清单在 `registry/`：

- `registry/verified.json`：已核验的插件白名单与依据来源。
- `registry/schema.json`：单条 `plugin.json` 的字段约束（禁止危险字段、URL 必须为无凭据的 https，`category` 以 `enum` 限定为 11 小类键）。
- `deploy-server/categories.json`：4 大组 + 11 小类分类体系的单一来源，也是合法 `category` 取值的依据。
- `registry/plugins/<id>/plugin.json`：每个白名单条目必须有一条 `verified: true` 的清单，双向一致。

`category` 的合法取值来自 `deploy-server/categories.json` 的 `categories[].key`（共 11 个小类）：
`model`、`context`、`git`、`ui`、`browser`、`mcp`、`session`、`productivity`、`skill`、`chart`、`other`。
这 11 个小类分别归属于 4 个大组（`groups[].subcategories`）：`ai`（model / mcp / skill）、
`workspace`（context / session / git）、`experience`（ui / productivity / chart）、
`automation`（browser / other）。`purpose` 为独立场景标签（kebab-case），仅作元数据标注，不参与发现页筛选。

提交流程：

1. 在 `registry/plugins/<id>/plugin.json` 新建清单，填写 `id`、`name`、`description`、`category`（须为上述 11 小类键之一）、`purpose`（独立场景标签）、`verified: true`、`verifiedBy`（核验依据）与 `repository`（https、无凭据）。
2. 将 `<id>` 加入 `registry/verified.json` 的 `verified` 数组。
3. 运行 `node tools/validate-registry.mjs` 确认通过。CI（`Validate Registry`）会在 PR 上自动执行同样的校验，触发路径包含 `registry/**` 与 `deploy-server/categories.json`，并用 `concurrency` 防止同一分支重复运行；已启用 main protection（Active + Validate Registry）。

`verified` 仅表示社区/维护者核验，**不是官方认证**；个人评分仅存本地，不代表社区评分。

## 安全报告

如发现安全问题，请通过 GitHub private vulnerability reporting 私下反馈，不要在公开 Issue 中披露凭据或攻击细节。

## 许可证

提交即表示同意你的贡献以 [MIT License](LICENSE) 发布。
