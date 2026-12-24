# Changelog

All notable changes to dsh-my-market are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
Semantic Versioning. The version shown in the UI is injected at build time
from `package.json` (see `tools/build.mjs`).

## [0.3.0] - 2026-12-23

> 发布状态：0.3.0 在 `release/0.3.0` 分支（尚未提 PR），GitHub Release 与 npm 尚未发布；`v0.3.0` tag 已推送但指向较早提交，后续会在合并后迁移 tag；发布后可通过官方插件管理器安装。下方 0.1.0 / 0.2.0 段落为对应版本的历史记录。

### Added
- 两级发现分类（4 大组 + 11 小类）：分类体系由 `deploy-server/categories.json` 单一来源驱动，客户端与服务端共享；「全部插件」入口合并目录与 npm / 第三方索引的去重插件池，首页 / 发现 / 已安装多页全量归类，未命中语义规则的插件落入 `other` 兜底。
- 语义单分类：客户端与服务端共用同一套加权语义分类规则，每个插件只归入一个语义小类，显式 `category` 优先，避免同一插件在不同页面出现多个分类。
- 完整目录翻译：833 条中英译文（第二轮增补 418 条至 833 条，100% 覆盖目录描述与关键词），并能处理中英双语描述。
- 详情返回交互修复：从详情页返回时恢复来源标签页与滚动位置，返回按钮保持吸顶。
- verified 徽章：依据构建期内置的同名精选清单（与 `registry/verified.json` 同步维护）、服务器目录与可信仓库来源标记插件；verified 表示社区 / 维护者核验，并非官方认证。
- 安装前安全审计：`my_market_install` 输出 safe / caution / high 分级、风险分与逐条发现，由用户确认后再安装。
- 可选服务器 MCP 端点 `/mcp`：提供 JSON-RPC 检索能力、健康诊断与版本协商。
- 面向 LLM 的静态文档：`llms.txt`（精简索引）、`llms-full.txt`（分段完整目录）与 `openapi.json`（接口描述）。
- 分类筛选与组合筛选：发现页按两级分类（4 大组 / 11 小类）、`verifiedOnly` / 生命周期 / 关键词叠加过滤，已安装页支持搜索与 `dshOnly`；`purpose` 为独立场景标签，不参与发现页筛选；多维排序包含下载量、活跃热度、名称、更新时间（本地个人评分仅展示，不参与排序）。
- 本地个人评分、操作历史与诊断报告：评分与历史仅存浏览器 localStorage，评分仅本地展示、不参与排序；异常边界提供可复制的诊断信息。
- 版本 pin 与回滚引导：安装步骤给出确切包名与版本，变更失败时引导 `dsh-undo-savepoint` 回退。
- 社区登记与 CI：`registry/schema.json`（draft 2020-12）、`registry/verified.json`、与 11 个白名单 id 一一对应的 `registry/plugins/<id>/plugin.json` 清单、`tools/validate-registry.mjs` 与 `.github/workflows/validate-registry.yml`（PR / push 到 main 与手动触发，带 paths 过滤，以 Node 22 校验；已启用 main protection（Active + Validate Registry））；`registry/verified.json` 与 `registry/schema.json` 随 npm 包通过 `exports` 暴露。

### Changed
- 社区治理与校验同步两级分类：`registry/schema.json` 的 `category` 增加 11 小类 `enum` 并明确 `purpose` 为独立场景标签；`tools/validate-registry.mjs` 从 `deploy-server/categories.json` 读取小类键集合，校验清单 `category` 与 schema 约束一致，并对 `verified.json` 增加 `checkDangerousKeys` 与顶层字段白名单；工作流 `paths` 纳入 `deploy-server/categories.json` 并增加 `concurrency` 防重复运行。
- 生命周期标记：明确区分活跃、deprecated 与 git 源等状态，不再把 git 源插件伪装成可更新；更新计划如实提示在官方插件管理器手动处理。
- 增量刷新与快照：服务端目录按增量刷新并保留上一版快照，刷新失败时沿用旧数据，避免目录被清空。
- `README.md` 全面更新：补齐 15 项能力、环境变量与信任边界、社区登记与贡献流程、FAQ（git 源、verified 含义、个人评分仅本地）及目录结构。

### Security
- `MARKET_TRANSLATE_TOKEN`（常量时间比对，不写日志 / 缓存）与 `MARKET_TRANSLATE_RATE`（单 IP 每分钟滑动窗口限流，超限 429）保护 `/translate`。
- `NPM_SEARCH_MIRRORS` 等镜像与端点仅接受不含凭据的 `https://` URL；社区清单校验禁止 `scripts` / `install` / `command` 等额外危险字段及非 https 或带凭据的 URL。
- 已卸载的 `dsh-market-pro` / `dsh-xdpool` 明确排除在 verified 白名单之外。

### Fixed
- 全面审查修复：构建链、Client / Host / 服务端逻辑与文档一致性。
- 社区治理与校验加固：`tools/validate-registry.mjs` 增加白名单 ⇔ 已审核清单双向校验、硬编码危险字段递归黑名单、schema 关键约束防篡改、符号链接与空目录拒绝、`checkDate` 时间范围与 `BANNED_VERIFIED` 应用于清单 id，并支持 `--help` 与未知参数报错；`registry/schema.json` 收紧 URL / id / `verifiedBy` 约束并自洽；`README.md` 与 `CHANGELOG.md` 消除评分排序、Host verified 徽章等夸大描述，补齐端点暴露与第三方信号隐私说明；`package.json` 补 `registry/verified.json` 与 `registry/schema.json` 的 `exports`。
- 构建链 `tools/build.mjs`：从 `src/pure.js` 的 export 清单自动推导去重列表；替换 / 去重失败或括号不闭合立即抛错，不再静默写出损坏产物；注入锚点校验唯一性；产物末尾执行 `node --check`；构建时间标注 UTC。
- 构建链审查修复：`removeFunction` 注释剥离改为逐行向前扫描且 `j` 严格递减，并把 client 全文 EOL 规范化为 `\n`，消除 LF-only clone / CI 下 prepack 挂死；`removeConst` 标量分支保留上一行换行，避免 LF-only 下把紧邻的 `EmptyState` 定义并入注释行；LF-only 与 CRLF 均通过构建、`node --check` 与 `EmptyState` 保留检查。
- 测试 `tools/test-logic.mjs` / `tools/test-host.mjs` / `tools/smoke.mjs`：补齐纯函数分支覆盖与构建产物契约测试；新增 25 项 Host 单测；smoke 遍历三个标签页并注入非空 mock 数据，覆盖 HomeView / DiscoverView / InstalledView 与卡片组件，effect 异常计入 failed 并打印，补齐 `document.getElementById` stub，将 `dsmm-instcard` 列为必需 marker。
- 本轮 10 项改进：版本号去重、`ClampText` ref 兜底、`sameVersion` 规范化、Host 工具 `timeoutMs` 显式声明、Host 25 项单测、跨进程锁加固、翻译端点限流与可选 token、`prepack` + `.gitignore` 构建产物不入库、`DISCUSSION.md` 历史标注、Host 环境变量校验与重试预算对齐。
- 文档与元数据：`README.md`（clone 后构建前提、测试与 smoke 命令）、`CHANGELOG.md`、`DISCUSSION.md`、`locale/{zh,en}.json` 与 0.2.0 实际行为对齐，补充 Host 环境变量、信任边界与翻译隐私说明。

## [0.2.0] - 2026-12-22

### Added
- Catalog schema validation: 服务端 `refresh.py` 独立校验 `q` / `avatar` / `keywords` / `updated` 并在部分失败时沿用旧数据；客户端 `loadCatalog` 用 `validateCatalog` 检查 `q` / `avatar` / `keywords`、过滤无名条目、按本地分类表回填缺 `q` 的分类。
- Offline-first cache (30 min TTL) for home, discover and search results: cached items paint immediately, then refresh in the background; failures keep showing cached data.
- git 源插件如实标注需在官方插件管理器手动更新（不提供伪造的 commit 更新），不再被静默跳过。
- One-click server deployment bundle (`tools/build-deploy-bundle.mjs` → `deploy-server/deploy-bundle.sh`); no more hand-pasted base64 chunks.
- Install failures (including `application=failed` and pending build scripts) surface a rollback hint for `dsh-undo-savepoint`.
- Build info (version / commit / date) injected into the UI, replacing the hard-coded `v2` label.
- 16 pure functions + LOGO_COLORS（当前 15 个单测）in `src/pure.js` as the single source of truth, inlined at build time; duplicate helper definitions removed.

### Changed
- Package metadata prepared for publication: `0.2.0`, `private: false`, MIT, keywords, trimmed `files` list (runtime caches and one-off ops scripts excluded).
- README rewritten for the released product (real features, build / config / FAQ / privacy).

### Fixed
- 更新计划对 git 源插件如实标注需在官方插件管理器手动更新，不再宣称 pinned commit 或由 `confirmInstall` 展示 commit。

## [0.1.0] - 2026-12-22

### Added
- Host agent tools: `my_market_search`, `my_market_detail`, `my_market_install`, `my_market_github` (public npm/GitHub APIs, no npx/npm/uvx).
- Web panel with three tabs: Home (top-100 curated plugins), Discover (10 purpose categories), Installed (list / enable-disable / one-click update / batch uninstall).
- Direct install, favorites (cross-tab sync), sort (downloads / active heat / name / updated), pagination with ARIA.
- Chinese UI with 225 built-in translations (data-driven from `i18n/translations.json`, inlined at build).
- Optional catalog server: curated JSON + translation proxy, with automatic fallback to public APIs.
- Multi-source indexes (user-configurable third-party JSON feeds, merged with npm results).
- Build system: `src/pure.js` + `src/client.js` + `i18n/translations.json` -> single `lib/client.js` via `tools/build.mjs`.
- Unit tests for pure logic (`tools/test-logic.mjs`, 11 cases).

### Fixed
- Install/update/uninstall/enable results are judged by `ChangeResult.application`, not `r.ok` (avoids "fake success").
- Update candidates strictly newer than installed version; retry preserves registry.
- Installed cards no longer offer a second install; cache cross-checks avoid false "updatable" badges.
- Detail view back restores the origin tab and scroll position.
- Error normalization, timeout guards, and CORS/URL safety on the optional server.

### Notes
- The optional server is a pure enhancement: the plugin is fully usable on any machine without it.
- git-sourced plugins may not be updatable if their `dshReleases` compatibility table lacks the running DSH version.
