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

注意 `lib/client.js` 由构建生成、不纳入 git 跟踪；clone 后需先执行 `node tools/build.mjs`，或直接安装 npm 包（`prepack` 会自动生成）。

## 提交代码 PR

1.  fork 仓库并创建分支，改动保持最小、聚焦单一问题。
2.  修改 `src/client.js` / `src/pure.js` 后需重新 `node tools/build.mjs`（不要直接改 `lib/client.js`）。
3.  上述全部校验命令通过后再提交；涉及 Host `output.schema` 的改动务必在真实 DSH 中重组合确认 `application=applied`（DSH 的 JSON Schema 不支持 type 数组）。
4.  PR 描述说明动机、改法与验证结果。

## 登记社区插件

社区白名单与清单在 `registry/`：

- `registry/verified.json`：已核验的插件白名单与依据来源。
- `registry/schema.json`：单条 `plugin.json` 的字段约束（禁止危险字段、URL 必须为无凭据的 https）。
- `registry/plugins/<id>/plugin.json`：每个白名单条目必须有一条 `verified: true` 的清单，双向一致。

提交流程：

1. 在 `registry/plugins/<id>/plugin.json` 新建清单，填写 `id`、`name`、`description`、`category`、`purpose`、`verified: true`、`verifiedBy`（核验依据）与 `repository`（https、无凭据）。
2. 将 `<id>` 加入 `registry/verified.json` 的 `verified` 数组。
3. 运行 `node tools/validate-registry.mjs` 确认通过。CI（`Validate Registry`）会在 PR 上自动执行同样的校验；需在仓库分支保护中将其设为必需检查才能阻止不合规合并。

`verified` 仅表示社区/维护者核验，**不是官方认证**；个人评分仅存本地，不代表社区评分。

## 安全报告

如发现安全问题，请通过 GitHub private vulnerability reporting 私下反馈，不要在公开 Issue 中披露凭据或攻击细节。

## 许可证

提交即表示同意你的贡献以 [MIT License](LICENSE) 发布。
