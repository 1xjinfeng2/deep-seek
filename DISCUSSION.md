> **历史讨论记录（2026-12-16）**：本文描述初期方案选型与演进；当前实现以 [README.md](README.md) / [CHANGELOG.md](CHANGELOG.md) 为准，当前版本见 [package.json](package.json)。
> 下文为当时记录，反映早期方案与工具数量，不代表当前实现。
>
> ---

# 我的插件市场 — 修改方向探讨

> 原型已完成并验证可用（两个在线工具、插件已激活）。本文不动插件行为，
> 只把「现状问题 + 可选改造方向 + 推荐」摆清楚，供拍板后再动手。

## 现状（原型已具备）

- Host-only bundle，注册两个 Agent 工具：
  - `my_market_search(query, size)` → 搜 npm registry
  - `my_market_detail(name)` → 查包详情
- 数据来自公共 HTTP API + 原生 `fetch`，免 npx/npm，跨机通用。
- 已在 desktop profile 安装、激活、工具进运行时注册表。

## 实测发现的真问题：搜索噪音大

对 npm registry 实测（2026-12-16）：

| 查询 | npm 返回 total | 前几条质量 |
|---|---|---|
| `dsh plugin` | 361,203 | 混杂：真插件 + 无关包 |
| `dsh-plugin` | 330,342 | 名字前缀过滤后质量明显提升 |
| `dsh context` | 214,959 | 有真插件，也有无关包 |

关键点：npm 的 `total` 是**全文匹配数**，绝大多数是噪音。
API 的 `keywords=dsh-plugin` 参数实测**不精准**（返回 `dsh` 本体、SDK 包）。
所以「精修数据源」不能靠 API 参数，要在工具里做**名称前缀 + 关键词白名单过滤**。

## 可选改造方向

### 1. 数据源精修（改动最小，推荐先做）
在 `my_market_search` 里加 `dshOnly` 开关（默认开）：
- 按包名前缀 `dsh-` / `@*/dsh-` / 关键词含 `dsh-plugin` 过滤；
- `total` 显示「过滤后命中数」而非 npm 的虚高数字；
- 结果按下载量/更新时间排序。
代码位置：`lib/index.js` 的 `searchTool.execute` / `compactPlugin`。

### 2. 装/卸集成（安全闭环）
搜索 → 用户确认 → 走官方 `plugin_manager install_bundle`。
涉及审批流程，必须保留用户确认步骤，不做静默安装。

### 3. Web 面板（工作量最大）
仿 market-pro 在插件管理器加市场标签页：React 组件 + slot 注册 + 主题 token。
需要 `client.js`、Client manifest、构建产物，调试成本最高。

### 4. 本地缓存 + 收藏（省 token）
搜索结果缓存到本地，加已装/收藏标记，减少重复请求。

### 5. 多源聚合
除 npm 再加 GitHub/Gitee 搜索，覆盖不在 npm 上的插件。

### 6. 改名 / 斜杠命令
改成用户自己的品牌名，或加 `/mymarket` 命令入口。

## 我的推荐

先做 **方向 1**（精修），再用 **方向 4**（缓存）省 token。
这两个都只改 Host 工具、风险低、见效快，且不碰 UI。
方向 2/3 等框架稳定后再上。

## 实施结果（2026-12-16，按用户指定 3→2→1→5 顺序完成）

用户拍板"按 3、2、1、5 的流程继续走"，已全部实现并验证：

### 3. Web 面板 ✅
- 新增 `lib/client.js`，注册到 `plugins.tab`（id `dsh-my-market`，order 90，label「发现/Discover」）。
- React 组件：搜索框 + 结果卡片 + 详情，前端直连 npm registry（CORS `*` 实测通过），免 Host 桥。
- 用 `--dsw-alias-*` 主题 token，明暗主题自适应；组件内联 `<style>`，卸载即清理。
- **关键坑**：client.js 必须放 `lib/client.js`（与 dsh-context 一致），放包根目录 DSH 不识别。
- 验证：`cordis_inspect` 的 `plugins.tab` occupants 已出现 `dsh-my-market` active。

### 2. 装卸集成 ✅
- 新增 `my_market_install` 工具：核验包存在/版本/许可证/DSH 要求，返回 4 步标准安装流程。
- 只给步骤、不静默安装，保留用户确认，走官方 `plugin_manager install_bundle`。

### 1. 数据源精修 ✅
- `my_market_search` 加 `dshOnly`（默认 true）：按包名 `dsh-` 前缀 / 关键词 `dsh-plugin,deepseek-harness,cordis` / 描述正则过滤。
- 多拉（size×10，上限 250）再过滤，按周下载量排序；`total` 显示过滤后命中数，`rawTotal` 保留 npm 原始数。
- 实测 "context"：从 18 万噪音筛出 5 个真 DSH 插件。

### 5. 多源聚合 ✅
- 新增 `my_market_github`：GitHub 公共搜索 API，按 star 排序，二次过滤只留含 dsh/deepseek-harness 的仓库（去掉 awesome-python 之类误匹配）。

### 验证汇总
- 4 个工具（search/detail/install/github）均已在 cordis_inspect 运行时注册表确认。
- 全部工具独立 Node 进程实测在线调用通过；插件 fiber active。
- Host 改动已 `set_plugin enabled:true` 重组合生效。
- Web 面板需在浏览器刷新后可见（本环境无浏览器工具、GUI 需 401 认证，渲染效果待用户确认）。
