# dsh-my-market（我的插件市场）

一个可发布的 DeepSeek Harness 插件：把「找插件 / 看详情 / 装插件 / 查更新」做成对话工具，
并在插件管理器里加一个可直接操作的「首页 / 发现 / 已安装」三页面板。

**跨机通用**：不写死任何本机路径、IP 或用户名。数据来源默认是公共 HTTP API（npm registry、
GitHub API、npm 搜索），不需要 `npx` / `npm` / `uvx`。可选的自建服务器只作为加速层，
挂掉时前端自动回退到公开源，不影响使用。

## 功能

### Agent 工具（Host，`lib/index.js`）

| 工具 | 作用 |
| --- | --- |
| `my_market_search(query, size, dshOnly, sort, verifiedOnly, category)` | 搜索 npm registry 上的真实 DSH 插件，默认过滤 DSH 生态，支持多维排序与组合筛选 |
| `my_market_detail(name)` | 查包的最新版本详情：许可证、主页、仓库、关键词、Node / DSH 版本要求（发布时间未获取，/latest 不含该字段）与生命周期标记；不返回 verified 字段（verified 徽章由 Client 面板展示） |
| `my_market_install(name, version?)` | 核验包、执行安装前安全审计并返回安全安装步骤（不静默安装，可选 `version` 精确锁定版本，给出确切包名、版本、pin 与回滚引导） |
| `my_market_github(query, limit)` | 在 GitHub 搜 DSH 相关仓库，按 star 排序 |

### Web 面板（Client，`lib/client.js`）

插件管理器中的三个标签页：

- **首页**：按真实周下载量排序的热门 DSH 插件，支持下载量 / 活跃热度 / 名称 / 更新时间多维排序与收藏（个人评分仅本地展示，不参与排序）。
- **发现**：按「4 大组 + 11 小类」两级分类浏览，合并服务器目录与 npm / 第三方索引结果，支持 `verifiedOnly`、生命周期与关键词组合筛选及翻页。
- **已安装**：列出当前 profile 的插件，支持关键词搜索、`dshOnly` 过滤、一键更新、批量卸载、启用 / 禁用；安装与更新结果如实显示 `application` 状态，失败时提示用 `dsh-undo-savepoint` 回退。

### 发现页两级分类（4 大组 + 11 小类）

分类体系以 `deploy-server/categories.json` 为单一来源，客户端与可选服务端共享同一套注入规则，发现页采用两级结构：

| 大组 | 11 个小类键 |
| --- | --- |
| `ai`（AI 与模型） | `model`、`mcp`、`skill` |
| `workspace`（工作区与会话） | `context`、`session`、`git` |
| `experience`（界面与效率） | `ui`、`productivity`、`chart` |
| `automation`（自动化与浏览） | `browser`、`other` |

- 顶部提供 **全部插件** 入口，合并目录中 featured / groups / categories 与 npm / 第三方索引的去重插件池，按多页全量归类展示，而不是只显示精选子集。
- 每个插件只归入一个语义小类：显式 `category` 优先，其余由客户端与服务端一致的加权语义规则判定；未命中任何规则时落入 `other` 兜底，不会被丢弃。
- 登记清单里的 `purpose` 是独立场景标签，仅作元数据标注，不参与发现页筛选；发现页筛选使用两级分类、`verifiedOnly`、生命周期与关键词。

### 本轮新增能力（15 项）

1. **verified 徽章**：依据构建期内置的同名精选清单（与 `registry/verified.json` 同步维护）、服务器目录与可信仓库来源标记插件，一眼区分已核验与未核验条目。
2. **安装前安全审计**：`my_market_install` 检查依赖脚本、元数据异常等风险，按 safe / caution / high 分级输出风险分与逐条依据，由用户自行决定是否继续。
3. **MCP 端点 `/mcp`**：可选服务器提供 JSON-RPC MCP 端点，供 MCP 客户端直接检索市场目录（含健康诊断与版本协商）。
4. **`llms.txt`**：面向 LLM 的精简目录索引入口，描述可用端点与用途。
5. **`llms-full.txt`**：面向 LLM 的分段完整目录文本，便于上下文检索与引用。
6. **`openapi.json`**：可选服务器的 OpenAPI 描述，便于自动生成客户端与接口文档。
7. **两级分类与用途标签**：发现页为 4 大组 + 11 小类（`model` / `context` / `git` / `ui` / `browser` / `mcp` / `session` / `productivity` / `skill` / `chart` / `other`），含「全部插件」入口、多页全量归类与 `other` 兜底；`purpose` 为独立场景标签，不参与发现页筛选。
8. **多维排序**：下载量、活跃热度、名称、更新时间；本地个人评分仅展示，不参与排序。
9. **组合筛选**：发现页支持两级分类、`verifiedOnly`、生命周期与关键词叠加过滤；已安装页支持搜索与 `dshOnly` 过滤。
10. **本地个人评分**：给插件打星并仅本地展示（不参与排序），保存在浏览器 localStorage，不上传。
11. **操作历史**：面板记录安装 / 更新 / 卸载 / 启用等操作结果与时间，便于回溯。
12. **诊断报告**：异常边界提供「复制诊断信息」，包含错误分类、来源与上下文，便于反馈问题。
13. **版本 pin 与回滚引导**：安装步骤给出确切包名与版本 pin，并在变更失败时引导 `dsh-undo-savepoint` 回退。
14. **生命周期标记**：区分活跃、废弃 / deprecated、git 源等状态，不把不可更新的插件伪装成可更新。
15. **增量刷新与快照**：服务端目录按增量刷新并保留上一版快照，刷新失败时回退旧数据，避免目录被清空。

其他内置能力：833 条中英译文（第二轮增补 418 条至 833 条，100% 覆盖目录描述；打包时注入，展示不依赖外部翻译服务）、本地缓存兜底（30 分钟 TTL，
断网或弱网时先显示缓存再后台刷新）、catalog schema 校验（缺字段不会静默丢失）、
git 源插件在更新计划中如实标注需在官方插件管理器手动更新。

## 安装

在对话中说「帮我装 dsh-my-market」并确认，或用插件管理器从市场索引安装（0.3.0 发布后）。
本地开发可直接把本目录作为 bundle 安装：

```
plugin_manager install_bundle  target=<本目录绝对路径>
```

安装会修改 profile 与锁文件；配置已由 `dsh-undo-savepoint` 自动快照，改错了随时可撤销 / 回退。

**当前发布状态**：0.3.0 在 `release/0.3.0` 分支（尚未提 PR），GitHub Release 与 npm 尚未发布；`v0.3.0` tag 已推送但指向较早提交，后续会在合并后迁移 tag；发布后可通过官方插件管理器安装。

**git clone 后的构建前提**：`lib/client.js` 被 `.gitignore` 忽略，仓库里没有该产物。
clone 后需先在仓库根目录执行 `node tools/build.mjs` 生成；发布后也可通过官方插件管理器安装 npm 包
（`prepack` 会在打包时自动生成产物）。注意 `npm install <git-url>` 不会触发 `prepack`，
同样需要先手动构建。

## 配置

插件设置（齿轮按钮）里可填两项，**都留空即可正常使用**：

- **服务器地址**：自建缓存 / 翻译服务器，格式 `http://IP:8080`。留空 = 只用公开源。
- **索引源**：第三方插件索引 URL，每行一个，需支持 CORS。不可达时自动跳过。

Host 工具（Agent 侧）另支持 3 个可选环境变量覆盖公共 API 端点，默认全部指向官方公开服务：

| 环境变量 | 默认值 |
| --- | --- |
| `DSH_MY_MARKET_SEARCH_API` | `https://registry.npmjs.org/-/v1/search` |
| `DSH_MY_MARKET_NPM_REGISTRY` | `https://registry.npmjs.org` |
| `DSH_MY_MARKET_GITHUB_API` | `https://api.github.com/search/repositories` |

可选服务端（见 `deploy-server/DEPLOY.md`）的安全与镜像环境变量：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MARKET_TRANSLATE_TOKEN` | 空（不启用） | 设置后 `/translate` 必须携带 `Authorization: Bearer <token>` 或 `token=<token>`，否则 401；仅从环境变量读取，不写入缓存或日志 |
| `MARKET_TRANSLATE_RATE` | `30` | `/translate` 单 IP 每分钟滑动窗口上限，超限 429 并带 `Retry-After`；`0` 关闭限流 |
| `NPM_SEARCH_MIRRORS`（MIRRORS） | npm 官方 + npmmirror | 逗号分隔的 npm 搜索镜像地址，刷新目录时按序回退，无需改源码 |
| `MARKET_HOST` / `MARKET_PORT` | `0.0.0.0` / `8080` | 监听地址与端口；只供本机使用时把 `MARKET_HOST` 设为 `127.0.0.1` |

**信任边界**：端点与镜像配置仅接受 `https://` URL（不允许凭据或其他协议），避免误配导致 SSRF 一类风险；
`DSH_MY_MARKET_*` 只影响 Host 工具的出站查询，不影响 Web 面板；`NPM_SEARCH_MIRRORS` 只影响可选服务端刷新。
只有当你信任该镜像 / 代理时才配置它们，因为此后查询会发往该自配端点而非公共 API；
面板的服务器地址与索引源同样只应使用你信任的地址。启用 `MARKET_TRANSLATE_TOKEN` 时，
不要把 token 明文写进 0644 的 systemd unit，优先使用 600 权限的 `EnvironmentFile`，且不要提交到仓库。

## 从仓库源码构建

`lib/client.js` 是构建产物，直接改它会在下次构建时被覆盖。改源码请走：

```
node tools/build.mjs          # 把 src/pure.js + i18n/translations.json + src/client.js 合成 lib/client.js
node --test tools/test-logic.mjs tools/test-host.mjs   # 纯逻辑 / Host 单测与构建产物契约测试（等价于 npm test）
npm run smoke                 # 无头渲染冒烟测试（等价于 node tools/smoke.mjs）
node --check lib/client.js
node --check lib/index.js     # Host 层不参与构建，直接编辑
```

**从仓库源码构建**：npm 包仅包含 `lib/`、locale 等运行时产物，**不含 `src/` 与 `tools/`**；
要重新构建必须检出仓库源码，在仓库根目录执行上述命令。
仓库不跟踪构建产物 `lib/client.js`（构建前提见「安装」节）；`npm install <git-url>`
不触发 `prepack`，同样需先手动构建。

构建会把 `package.json` 的版本号、git commit 与构建日期（UTC）注入产物，界面标题显示真实的
`v<version> · <build> UTC · <commit>`，不再出现写死的 `v2`。

## 可选服务器

服务器是**可选增强层**，部署方法见 [deploy-server/DEPLOY.md](deploy-server/DEPLOY.md)。
本地生成一键部署包（仅仓库源码可用，npm 发布包不含 `tools/`）：

```
node tools/build-deploy-bundle.mjs   # 仅仓库源码可用，npm 发布包不含 tools/
```

把生成的 `deploy-server/deploy-bundle.sh` 传到服务器执行一条命令即可解包 Python 文件、
编译、刷新目录数据。服务端逻辑改动请改 `deploy-server/*.py` 后重新生成部署包。

## 社区登记与贡献

`registry/` 是社区维护的声明式插件登记目录，**只含元数据，不执行任何脚本或安装逻辑**：

- `registry/schema.json`：JSON Schema（draft 2020-12），定义单个登记清单字段与 `additionalProperties: false`；`category` 以 `enum` 限定为 `deploy-server/categories.json` 的 11 个小类键；`repository` / `homepage` 必须为不含凭据与控制字符且含合法主机名的 `https://` URL；URL 语义以 `tools/validate-registry.mjs` 的 `checkHttpsUrl` 为准，`verified=true` 时 `verifiedBy` 必填且不得为空白。
- `registry/verified.json`：已核验插件白名单，只允许 `version` / `updatedAt` / `sources` / `verified` 四个顶层字段，随 npm 包通过 `exports` 暴露，是社区登记与 CI 校验的双向一致性来源；**Web 面板不在运行时读取该文件**。
- `deploy-server/categories.json`：4 大组与 11 小类分类体系的单一来源；`tools/validate-registry.mjs` 从这里读取合法小类键集合，校验每个 `plugin.json` 的 `category` 及 schema 的 `category.enum` 一致。
- `registry/plugins/<id>/plugin.json`：每个插件一个登记清单；当前 11 个白名单 id 均有对应清单，目录名须与 `id` 一致。校验要求「白名单 ⇔ `verified=true` 清单」双向一致，并禁止符号链接（含 junction）与空目录。

**面板 verified 来源**：Web 面板使用构建期内置的同名精选清单（与 `registry/verified.json` 同步维护）、可选服务器的目录数据以及可信仓库来源显示 verified 徽章，不会在运行时读取 `registry/`。Host 工具 `my_market_detail` 不返回 verified 字段，verified 是 Client 面板能力。

`plugin.json` 字段：`id`（npm 包名）、`name`、`description`、`category`（11 小类键之一）、`purpose`（独立场景标签，不参与发现页筛选）、
`verified`（bool）、`verifiedBy`（谁 / 什么依据，`verified=true` 时必填）、`repository`、`homepage`、
`tags`、`addedAt`（`YYYY-MM-DD`）、`maintainers`。禁止 `scripts`、`install`、`command` 等额外危险字段。

提交新插件的 PR 流程：

1. 在 `registry/plugins/<npm包名>/plugin.json` 新建清单，按 `registry/schema.json` 填写；`category` 须取自 `deploy-server/categories.json` 的 11 个小类键之一；目录名须与 `id` 一致。
2. 如需 verified 徽章，附带可复核的来源 / 核验依据，并把 `id` 同步加入 `registry/verified.json` 的 `verified` 数组；白名单中每个 id 都必须有 `verified=true` 的对应清单，`verified=false` 的条目不得出现在该数组中。
3. 本地先运行 `node tools/validate-registry.mjs`（`--json` 查看汇总，`--help` 查看用法，未知参数会报错退出）。
4. 发起 PR：`.github/workflows/validate-registry.yml` 在 PR、push 到 `main` 与手动触发时以 Node 22 执行同一校验，通过 `paths` 过滤仅在 registry、`deploy-server/categories.json`、校验脚本、工作流与 `package.json` 变更时触发，并用 `concurrency` 防止同一分支重复运行。已启用 main protection（Active + Validate Registry）。

verified 仅表示社区 / 维护者核验过来源与元数据，**不是 DSH 官方认证或安全背书**；安装前仍请阅读安全审计结果并自行判断。

## 常见问题

- **装了之后界面没变化？** 本地目录是 Junction，改完源码对该插件执行一次
  `set_plugin enabled:true` 触发重组合即可，无需重启 DSH。
- **服务器连不上？** `loadCatalog` 3 秒超时，其余请求按各自超时（例如翻译请求 8 秒）
  后静默回退到 npm 直连；检查安全组是否放行 8080。
- **看到 `application=failed`？** 这表示远端调用成功但变更未生效，安装 / 更新失败时
  面板会提示用 `dsh-undo-savepoint` 回退。
- **更新计划里 git 源插件显示「需单独处理」？** git 源没有 registry 版本可比，
  插件不会假装有版本可更新，需在官方插件管理器手动更新或自行到源仓库确认；安装 git 源后
  也请用官方插件管理器执行更新，不要期望本市场伪造 commit 更新。
- **verified 徽章代表什么？** 表示构建期内置的精选清单（与 `registry/verified.json` 同步维护）包含该插件，
   或来自服务器目录 / 可信仓库托管主机且未被标记 deprecated；这是社区 / 维护者核验（含社区 PR 登记），
   **不是 DSH 官方认证，也不等于安全保证**，安装前请仍看安全审计与包详情。
- **我打的星标 / 个人评分会同步给别人吗？** 不会。收藏与个人评分只保存在当前浏览器的 localStorage，
   评分仅本地展示、不参与排序，仅本机可见，不上传服务器，也不写入 `registry/`。
- **社区 PR 校验失败怎么排查？** 本地运行 `node tools/validate-registry.mjs`，按提示检查 `id` 与目录名一致、
   `category` 为 `deploy-server/categories.json` 定义的 11 小类键之一、`verified` 与白名单双向一致、
   `verified.json` 只含允许的顶层字段、URL 为不含凭据 / 控制字符且含合法主机名的 `https://`、
   没有危险字段（如 `scripts` / `install` / `command` / `url`），以及没有符号链接或空目录。

## 隐私

本插件**默认不上传用户数据**。所有查询由你的机器直接发往公共 API（npm registry、GitHub API）
或你自行配置的索引源 / 自建服务器；服务器地址与索引源默认留空且完全可配置。
收藏、个人评分、操作历史、缓存与服务器配置只存在浏览器 localStorage 中。

**翻译例外**：中文界面优先使用内置 833 条译文；当英文描述未命中内置译文时，
该英文文本会发往你自配的服务器 `/translate`，若未配置服务器或翻译失败，则发往公共
MyMemory 翻译服务（`api.mymemory.translated.net`）。如果自建服务器的 `/translate`
启用，服务端在 MyMemory 失败时还会回退到 Google 非官方翻译端点
（`translate.googleapis.com`）。若你不希望任何描述文本离开本机，请不要启用相关翻译请求，
或在自配可信代理上提供翻译服务。

**端点暴露与第三方信号**：可选服务器提供的 `/mcp`、`/llms.txt`、`/llms-full.txt`、
`/openapi.json`、`/catalog.json`、`/health` 默认无鉴权且返回 `CORS: *`，
`MARKET_HOST` 默认 `0.0.0.0`（监听所有网卡）；公网部署应把 `MARKET_HOST` 设为
`127.0.0.1` 或在反向代理层增加鉴权，避免目录与检索接口被任意访问。
客户端与可选服务端还会向 `api.npmjs.org`、`unpkg.com`、`api.github.com`、
`avatars.githubusercontent.com`、`github.com` 发出请求，其中可能包含所查包名、
搜索关键词或仓库所有者。本插件没有分析、埋点或遥测上报。

## 目录结构

```
dsh-my-market/
├── package.json          # bundle 清单 + dsh.bundle / dsh.client / engines.dsh
├── cordis.patch.yml      # 插入 dsh-my-market 插件行
├── lib/index.js          # Host 入口：注册 4 个工具（不参与构建）
├── lib/client.js         # Client 入口：构建产物
├── src/client.js         # Client 源码
├── src/pure.js           # 纯函数单一来源
├── i18n/translations.json# 833 条译文数据
├── deploy-server/categories.json # 4 大组 + 11 小类分类体系单一来源
├── registry/             # 社区登记：schema.json、verified.json、plugins/*/plugin.json
├── tools/                # 构建器、单测、部署打包器、validate-registry.mjs
├── .github/workflows/    # PR / push 时的社区清单校验 CI
├── deploy-server/        # 可选服务器 Python 源码与部署文档
├── locale/{zh,en}.json   # 展示元数据
├── docs/                 # 详情页与预览图
├── CHANGELOG.md
├── DISCUSSION.md         # 改造方向与实施记录
└── README.md
```

## 源码与反馈

仓库：<https://github.com/1xjinfeng2/deep-seek> · 问题反馈：<https://github.com/1xjinfeng2/deep-seek/issues>

许可证：[MIT](LICENSE)。欢迎社区贡献，见 [CONTRIBUTING.md](CONTRIBUTING.md)；版本与构建信息见 [CHANGELOG.md](CHANGELOG.md)。
