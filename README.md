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
| `my_market_search(query, size, dshOnly)` | 搜索 npm registry 上的真实 DSH 插件，默认过滤 DSH 生态、按周下载量排序 |
| `my_market_detail(name)` | 查包的最新版本详情：许可证、主页、仓库、关键词、Node / DSH 版本要求（发布时间未获取，/latest 不含该字段） |
| `my_market_install(name)` | 核验包并返回安全安装步骤（不静默安装，给出确切包名与版本） |
| `my_market_github(query, limit)` | 在 GitHub 搜 DSH 相关仓库，按 star 排序 |

### Web 面板（Client，`lib/client.js`）

插件管理器中的三个标签页：

- **首页**：按真实周下载量排序的热门 DSH 插件，可按活跃热度 / 名称 / 更新时间排序，支持收藏。
- **发现**：按用途分类浏览，合并服务器目录与 npm / 第三方索引结果，支持翻页与关键词过滤。
- **已安装**：列出当前 profile 的插件，支持一键更新、批量卸载、启用 / 禁用；安装与更新结果如实显示 `application` 状态，失败时提示用 `dsh-undo-savepoint` 回退。

其他内置能力：225 条中英译文（打包时注入，展示不依赖外部翻译服务）、本地缓存兜底（30 分钟 TTL，
断网或弱网时先显示缓存再后台刷新）、catalog schema 校验（缺字段不会静默丢失）、
git 源插件在更新计划中如实标注需在官方插件管理器手动更新。

## 安装

在对话中说「帮我装 dsh-my-market」并确认，或用插件管理器从市场索引安装。
本地开发可直接把本目录作为 bundle 安装：

```
plugin_manager install_bundle  target=<本目录绝对路径>
```

安装会修改 profile 与锁文件；配置已由 `dsh-undo-savepoint` 自动快照，改错了随时可撤销 / 回退。

**git clone 后的构建前提**：`lib/client.js` 被 `.gitignore` 忽略，仓库里没有该产物。
clone 后需先在仓库根目录执行 `node tools/build.mjs` 生成，或直接安装 npm 包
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

**信任边界**：仅接受 `https://` URL（不允许凭据或其他协议），避免误配导致 SSRF 一类风险；
这些变量只影响 Host 工具的出站查询，不影响 Web 面板。只有当你信任该镜像 / 代理时才配置它们，
因为此后查询会发往该自配端点而非公共 API；面板的服务器地址与索引源同样只应使用你信任的地址。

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

## 常见问题

- **装了之后界面没变化？** 本地目录是 Junction，改完源码对该插件执行一次
  `set_plugin enabled:true` 触发重组合即可，无需重启 DSH。
- **服务器连不上？** `loadCatalog` 3 秒超时，其余请求按各自超时（例如翻译请求 8 秒）
  后静默回退到 npm 直连；检查安全组是否放行 8080。
- **看到 `application=failed`？** 这表示远端调用成功但变更未生效，安装 / 更新失败时
  面板会提示用 `dsh-undo-savepoint` 回退。
- **更新计划里 git 源插件显示「需单独处理」？** git 源没有 registry 版本可比，
  插件不会假装有版本可更新，需在官方插件管理器手动更新或自行到源仓库确认。

## 隐私

本插件**默认不上传用户数据**。所有查询由你的机器直接发往公共 API（npm registry、GitHub API）
或你自行配置的索引源 / 自建服务器；服务器地址与索引源默认留空且完全可配置。
收藏、缓存、服务器配置只存在浏览器 localStorage 中。

**翻译例外**：中文界面优先使用内置 225 条译文；当英文描述未命中内置译文时，
该英文文本会发往你自配的服务器 `/translate`，若未配置服务器或翻译失败，则发往公共
MyMemory 翻译服务（`api.mymemory.translated.net`）。如果自建服务器的 `/translate`
启用，服务端在 MyMemory 失败时还会回退到 Google 非官方翻译端点
（`translate.googleapis.com`）。若你不希望任何描述文本离开本机，请不要启用相关翻译请求，
或在自配可信代理上提供翻译服务。

## 目录结构

```
dsh-my-market/
├── package.json          # bundle 清单 + dsh.bundle / dsh.client / engines.dsh
├── cordis.patch.yml      # 插入 dsh-my-market 插件行
├── lib/index.js          # Host 入口：注册 4 个工具（不参与构建）
├── lib/client.js         # Client 入口：构建产物
├── src/client.js         # Client 源码
├── src/pure.js           # 纯函数单一来源
├── i18n/translations.json# 225 条译文数据
├── tools/                # 构建器、单测、部署打包器
├── deploy-server/        # 可选服务器 Python 源码与部署文档
├── locale/{zh,en}.json   # 展示元数据
├── docs/                 # 详情页与预览图
├── CHANGELOG.md
├── DISCUSSION.md         # 改造方向与实施记录
└── README.md
```

## 源码与反馈

仓库：<https://github.com/1xjinfeng2/deep-seek> · 问题反馈：<https://github.com/1xjinfeng2/deep-seek/issues>

许可证：MIT。版本与构建信息见 [CHANGELOG.md](CHANGELOG.md)。
