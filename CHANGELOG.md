# Changelog

All notable changes to dsh-my-market are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
Semantic Versioning. The version shown in the UI is injected at build time
from `package.json` (see `tools/build.mjs`).

## [Unreleased] (0.2.1 候选)

### Fixed
- 全面审查修复：构建链、Client / Host / 服务端逻辑与文档一致性。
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
