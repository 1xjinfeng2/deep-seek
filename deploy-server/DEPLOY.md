# dsh-my-market 可选目录服务器

服务器只做**可选增强层**：前端取不到会自动降级回浏览器直连 npm/GitHub 的现有模式，
所以服务器挂了插件照常可用，符合"所有电脑通用"。

下文 `<SERVER_DIR>` 为服务器上的部署目录（如 `/opt/dsh-market`），
`<PORT>` 为服务端口（如 `8080`），`<PUBLIC_IP>` 为服务器公网 IP 或域名。
`<PYTHON_BIN>` 用 `command -v python3` 查询得到（如 `/usr/bin/python3`），请按发行版调整。

**Python 版本**：建议 Python ≥3.8（推荐 ≥3.12）。3.8+ 的 `ThreadingMixIn._Threads.append`
会先 `reap()` 回收已结束线程并跳过 `daemon_threads=True` 的线程，因此不会累积
`Thread` 引用。代码中 `block_on_close = False` 是额外保险，让 `server_close()`
退出时不 join 在途守护线程、避免关停被拖住；总并发线程仍受 `_REQUEST_SLOTS` 限制。
代码仅用 Python 标准库，零第三方依赖。

## 部署（在服务器上执行）

### 方式 A：一键部署包（推荐，无需手工分段贴 base64）

在本地插件根目录生成自包含脚本，把生成的 `deploy-server/deploy-bundle.sh`
上传到服务器后执行一条命令即可：

```bash
# 本地
node tools/build-deploy-bundle.mjs

# 服务器
bash deploy-bundle.sh <SERVER_DIR>
```

脚本会把 4 个 Python 文件与 `categories.json`（以及从 `registry/verified.json` 读取、
通过校验时附带的可选 `verified.json.new`）解包到临时目录、`py_compile` 全部通过后逐文件原子替换目标文件，
随后刷新一次目录并打印结果。之后仍按下方步骤配置 systemd 常驻与定时任务。
`deploy-bundle.sh` 是生成物，修改服务端逻辑请改 `deploy-server/*.py` 后重新生成。

### 方式 B：手动放置

把 `deploy-server/` 整个目录放到 `<SERVER_DIR>/`，然后：

```bash
# 1. 先生成一次目录数据
cd <SERVER_DIR> && python3 refresh.py

# 2. 用 systemd 常驻静态服务（开机自启）
cat > /etc/systemd/system/dsh-market.service <<'EOF'
[Unit]
Description=dsh-my-market catalog server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=<SERVER_DIR>
ExecStart=<PYTHON_BIN> <SERVER_DIR>/server.py
Environment=MARKET_PORT=<PORT>
# 默认 MARKET_HOST=0.0.0.0；仅本机访问可改为 127.0.0.1
Environment=MARKET_HOST=0.0.0.0
# 启用 token 时使用 root:root 600 的 /etc/dsh-market.env；"-" 表示文件不存在时忽略
EnvironmentFile=-/etc/dsh-market.env
Restart=always

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now dsh-market
systemctl status dsh-market --no-pager

# 3. 定时刷新目录数据 + 预热翻译缓存（幂等：先 grep -Fq 去重再追加，可重复执行）
#    flock -n 防止上一轮刷新未结束时叠加执行（refresh.py 内部另有 .refresh.lock 非阻塞锁）
#    WARM_MAX 控制每次预热的新增条数（默认 70，可按上游免费配额调整）
CRON_REFRESH='0 * * * * flock -n /var/lock/dsh-market-refresh.lock -c "cd <SERVER_DIR> && <PYTHON_BIN> refresh.py >> /var/log/dsh-market-refresh.log 2>&1"'
# 若希望每小时刷新时减少 npm 429，可把上面的 refresh.py 改为 refresh.py --incremental
# （距上次推送 <1 小时则复用旧条目），同样用 flock -n 包裹。
CRON_WARMUP='20 * * * * cd <SERVER_DIR> && WARM_MAX=70 <PYTHON_BIN> warmup.py >> /var/log/dsh-market-warmup.log 2>&1'
(
  crontab -l 2>/dev/null | grep -Fq "$CRON_REFRESH" || echo "$CRON_REFRESH"
  crontab -l 2>/dev/null | grep -Fq "$CRON_WARMUP" || echo "$CRON_WARMUP"
) | crontab -
```

## HTTP 端点

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/health` | GET | 健康检查，返回 `{"ok": true, ...}` |
| `/catalog.json` | GET | 完整目录 JSON（featured + 11 小类 `categories` + 4 大分类 `groups`，含 `verified` 等字段） |
| `/translate?q=...` | GET | 英文描述翻译，受 `MARKET_TRANSLATE_TOKEN` 与 `MARKET_TRANSLATE_RATE` 约束 |
| `/mcp` | POST（GET 返回 405） | Streamable-HTTP MCP 端点（JSON-RPC 2.0，协议 2025-03-26），供 Agent 查询插件 |
| `/llms.txt` | GET | 精简 Markdown 目录（插件名 + 一句话描述 + 分类） |
| `/llms-full.txt` | GET | 完整 Markdown 目录（下载量/更新时间/verified 标记，分段不超长） |
| `/openapi.json` | GET | OpenAPI 3.0 描述，覆盖上述全部端点 |

所有端点均带 `Access-Control-Allow-Origin: *` 和 `Cache-Control: no-cache`；
`/mcp` 的 `Access-Control-Allow-Headers` 为
`Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID`，
`OPTIONS` 预检返回 204；`/llms.txt`、`/llms-full.txt`、`/openapi.json` 每次请求从 `catalog.json` 动态生成。

### MCP 端点（POST /mcp）

仅接受 POST，无会话状态，不引入任何第三方依赖；不受 `MARKET_TRANSLATE_RATE`
与翻译 token 约束，但仍受总线程上限 `_REQUEST_SLOTS`（64）、请求体 1 MiB 上限
和 15 秒读超时（读取 body 超时返回 HTTP 408 并释放线程槽）约束。
支持的 JSON-RPC 2.0 方法：`initialize`、`notifications/initialized`（纯通知，
按 MCP 2025-03-26 Streamable HTTP 返回 **HTTP 202 Accepted 且无 body**）、
`ping`、`tools/list`、`tools/call`；非法 JSON / 请求 / 方法 / 参数分别返回
`-32700` / `-32600` / `-32601` / `-32602`。JSON-RPC `id` 仅允许字符串、
有限数字或 `null`（非法返回 `-32600` 且 `id: null`）。
**不支持 JSON-RPC batch 数组**：收到数组时返回 `-32600` 并附明确说明，请逐条发送单个请求对象。
`GET /mcp` 返回 `405 Method Not Allowed` 并带 `Allow: POST, OPTIONS`（不再是 404）。

暴露 3 个工具（`tools/call` 的 `content[0].type = "text"`，`text` 为 JSON 字符串）：

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `search_plugins` | `query`（可选，空格分词全部匹配名称/描述/关键词/分类）、`limit`（默认 20，1–100）、`category`（小类 key/中英文标签，或大分类 key/中英文标签如 `ai`/`workspace`）、`verified_only`（默认 false） | `{query, total, count, plugins}` |
| `get_plugin` | `name`（必填，包名，大小写不敏感） | 单个插件完整详情（含 `verified`、`curated`、`rating` 等字段）；未找到返回 `-32602` |
| `get_stats` | 无 | `{featured, categories, groups, groupItems, updatedAt, pushed_at, verified, stale, staleItems, catalogStale, sources}` |

```bash
# initialize
curl -X POST http://127.0.0.1:<PORT>/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"probe","version":"1.0"}}}'

# tools/list
curl -X POST http://127.0.0.1:<PORT>/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# tools/call: search_plugins
curl -X POST http://127.0.0.1:<PORT>/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_plugins","arguments":{"query":"context","limit":5,"verified_only":false}}}'

# tools/call: get_plugin / get_stats
curl -X POST http://127.0.0.1:<PORT>/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_plugin","arguments":{"name":"dsh-context"}}}'
curl -X POST http://127.0.0.1:<PORT>/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"get_stats","arguments":{}}}'

# notifications/initialized：HTTP 202 Accepted，无 body
curl -i -X POST http://127.0.0.1:<PORT>/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

# GET /mcp：405 Method Not Allowed + Allow: POST, OPTIONS
curl -i http://127.0.0.1:<PORT>/mcp
```

### verified.json 与人工/社区字段

`<SERVER_DIR>/verified.json` 为可选文件，格式：

```json
{"version": 1, "updatedAt": "2026-12-23T00:00:00Z", "verified": ["dsh-context", "dsh-mnemon"], "sources": {"curated": "https://github.com/1xjinfeng2/deep-seek/tree/main/registry"}}
```

`refresh.py` 每次运行都会读取它：**仅当文件存在且解析出非空 `verified` 名单时**，
才把 `verified` 布尔字段按名单覆盖进 `featured` 与 `categories[].items` 的每个条目
（不在名单中的为 `false`）。文件缺失、JSON 损坏、`verified` 数组缺失或为空时，
**保留原有 `item.verified`（不把人工/社区核验批量重置为 `false`）**，且不报错。
可通过 `MARKET_VERIFIED` 指定其它路径。
`/mcp` 的 `get_stats` 与 `/llms-full.txt` 会反映 verified 数量。
本地构建部署包时从 `registry/verified.json` 读取白名单并校验 JSON 结构，
以 `verified.json.new` 随包附带；`deploy-bundle.sh` 仅在本机没有
`$DIR/verified.json` 时才写入该副本，不会覆盖服务器上已维护的登记数据。

### refresh.py 刷新参数与快照轮转

#### 两层分类与全量取数

分类规则来自 `<SERVER_DIR>/categories.json`（`MARKET_CATEGORIES` 可覆盖），新增
`groups` 大分类数组（4 组：`ai` / `workspace` / `experience` / `automation`），每组含
`{key, zh, en, q, subcategories, items}`；`items` 是其 `subcategories` 所列小类
`items` 的并集，按 `name` 去重并按 `weekly` 降序排列（不截断）。
同时保留原有 `categories`（11 个小类，含 `other` 兜底）与 `featured`，兼容旧客户端。

- **多页抓取**：`fetch("keywords:dsh-plugin", 250, from_=offset, ...)` 按每页 250 条分页，
  默认最多 4 页（1000 条），覆盖所有可搜索到的 DSH 插件；以 `name` 去重合并为
  `fetched_all` 后按 `weekly` 降序。遵守 `REFRESH_TIMEOUT` 总时限与每页 ≥0.6s 限速；
  某一页失败时保留已抓页并继续完成本轮刷新（不会因单页故障整体中断）。
- **全量归类、不截断**：去掉原有每类 `[:30]` 截断；`classify_item(x)` 命中的插件归入
  对应小类并写 `entry["category"] = key`。`other` 的 `strong`/`mid` 均为空，永远不会被
  `classify_item` 命中，因此**未命中任何语义小类的插件由 `else` 分支显式归入 `other`**
  （`entry["category"] = "other"`），确保扫描到的每个 DSH 插件都有归属、绝不丢弃。
- **groups 聚合与自检**：`groups` 从最终 `categories`（含 upsert 保留的人工字段、
  `verified` 与 stale 条目）聚合；`--incremental` 跳过分支同样从旧 `categories` 重建 `groups`。
  刷新日志在 `groups` 缺失或为空、`groups[].subcategories` / `groups[].items` 与 11 小类
  覆盖不一致、`other` 占比过高（≥90%）或非空小类 ≤1 时告警，并打印每个大分类与每个小类的条目数便于核对。
  `categories.json` 缺失或损坏时，默认优先读取脚本同目录的 `categories.json`，回退到
  `catalog.json` 同目录并强告警；两者都不可用时内置与 `categories.json` 同源的完整
  `strong`/`mid` 词表继续分类，绝不退化为空词表。若仍检测到几乎全部插件塌缩到 `other`，
  则沿用旧 `catalog.json` 的小类归属，绝不写出全 `other` 目录。
- **人工字段跨类保留**：分桶前按 `name`（去空格、小写）从全部旧 `categories[].items` 与
  `featured` 建立 `verified`/`curated`/`rating`/`pinned`/`manual`/`notes`/`tags`/`community`
  全局索引并回填到新小类条目；`groups` 同名去重时也合并人工字段而非二选一。

```bash
# 默认：全量抓取 + upsert-only 合并（保留已有条目与人工字段，不删除）
<PYTHON_BIN> refresh.py

# 增量：按 pushed_at 与最新快照比较，距上次刷新 <1 小时则复用旧条目，减少 npm 429
<PYTHON_BIN> refresh.py --incremental

# 全量重建：允许移除外网已不存在的条目（仍沿用失败分段的旧数据兜底）
<PYTHON_BIN> refresh.py --full

# 只校验不写任何文件（不写 catalog、不轮转快照）
<PYTHON_BIN> refresh.py --dry-run
```

`refresh.py` 入口通过 `.refresh.lock` 非阻塞跨进程锁（POSIX `fcntl.flock` /
Windows `msvcrt`）防止并发刷新：锁被占用时直接跳过本轮并打印提示，不等待也不叠加写盘。

每次成功写入前，旧 `catalog.json` 会被复制为 `catalog.snapshot-<N>.json`（`<N>` 递增），
只保留最近 3 份；目录文件损坏或写入失败时可用最新快照回退：

```bash
ls -1 <SERVER_DIR>/catalog.snapshot-*.json | sort -V | tail -n 1
cp "$(ls -1 <SERVER_DIR>/catalog.snapshot-*.json | sort -V | tail -n 1)" <SERVER_DIR>/catalog.json
```

`MARKET_CATALOG` 可覆盖 `catalog.json` 路径（快照与默认 `verified.json` 随其所在目录）。
失败分段只标记分段级 `stale`（`categories[].stale` / 顶层 `stale`），旧条目原样保留，
不逐条打 `stale` 也不按 weekly 重排；合并时 `pinned` / `manual` 条目保持原有相对顺序。
`--incremental` 在 1 小时跳过窗口内若仅因 `verified.json` 或等价格式差异而写盘，
不刷新 `pushed_at`，避免重置跳过窗口。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MARKET_PORT` | `8080` | HTTP 监听端口 |
| `MARKET_HOST` | `0.0.0.0` | 监听地址；只供本机使用时设 `127.0.0.1` |
| `MARKET_TRANSLATE_TOKEN` | 空（不启用） | 设置后 `/translate` 必须带 `Authorization: Bearer <token>`（scheme 大小写不敏感）或 query `token=<token>`，不匹配返回 401；代码仅从环境变量读取，不写入缓存/日志 |
| `MARKET_TRANSLATE_RATE` | `30` | `/translate` 单 IP 每分钟滑动窗口上限，超限返回 429 并带 `Retry-After`；`0` 表示关闭限流；`/health`、`/catalog.json` 不限 |
| `MARKET_CATALOG` | `<SERVER_DIR>/catalog.json` | 目录 JSON 路径；快照与默认 `verified.json` 位于同目录 |
| `MARKET_VERIFIED` | `<catalog 所在目录>/verified.json` | 人工/社区 verified 名单路径 |
| `MARKET_CATEGORIES` | `<SERVER_DIR>/categories.json` | 两层分类规则（`groups` + `categories` + `threshold`/`weights`）路径；默认优先脚本所在目录，缺失时回退 `<catalog 所在目录>/categories.json` 并强告警，内置完整词表兜底 |
| `MARKET_MAX_PAGES` | `4` | `refresh.py` 搜索分页上限（1–20，每页 250 条，默认最多 1000 条；超出自动钳制） |
| `REFRESH_TIMEOUT` | `180` | 单轮刷新总时限（秒），超时后停止后续分页/分段并沿用旧数据 |
| `NPM_SEARCH_MIRRORS` | npm 官方 + npmmirror | 逗号分隔的 npm 搜索镜像地址，仅接受不含凭据的 `https://`（含用户名/密码、控制字符或非法主机名的条目告警并跳过），无需改源码 |
| `WARM_MAX` | `70` | `warmup.py` 每轮最多新翻译的字符串数 |

systemd 中不要把 token 明文写进默认 0644 的 unit 文件（`systemctl cat` 会显示
unit 中的环境变量），改用 root 属主、600 权限的 `EnvironmentFile`（上面的
`EnvironmentFile=-/etc/dsh-market.env` 已预留，`-` 表示文件不存在时忽略）：

```bash
umask 077
printf 'MARKET_TRANSLATE_TOKEN=%s\nMARKET_TRANSLATE_RATE=30\n' "$(openssl rand -hex 24)" > /etc/dsh-market.env
chown root:root /etc/dsh-market.env
chmod 600 /etc/dsh-market.env
systemctl daemon-reload && systemctl restart dsh-market
```

注意：`/etc/dsh-market.env` 仍是磁盘上的明文，本机 root 可通过 `systemctl show`
或 `/proc/<pid>/environ` 读取；token 切勿提交到仓库或复制到公开位置。

## 翻译缓存说明

`/translate?q=...` 把英文描述翻译成中文，结果按原文 md5 存入 `<SERVER_DIR>/translations.json`，
同一字符串只消耗一次上游翻译配额。`warmup.py` 会按 `catalog.json` 逐步预热缓存，
并清理错误提示、HTML 与多数英文回显（单词级技术词在读取时再按源文复核，非全部删除）。
`server.py` 与 `warmup.py` 通过 `.translations.lock` 跨进程互斥，避免并发写丢数据；
锁文件只在同一 inode 上等待，不删除/重建锁文件，避免 POSIX 上陈旧锁处理导致的 inode 分叉与互斥失效；
若缓存文件损坏，会自动备份为 `translations.corrupt-*.json` 并中止本次写入，不会用空缓存覆盖。

### 一次性合并遗留文件（可清理）

`<SERVER_DIR>` 下的 `extra.b64`、`translations_extra.json`、`pending_translate.json`、
`missing_now.json` 以及 `MERGE_*.sh` 均为早期一次性合并翻译缓存的遗留文件；
运行期（`server.py` / `refresh.py` / `warmup.py`）**不引用**它们，可安全清理。
`MERGE_*.sh` 已统一加 `# DEPRECATED` 与 `exit 1` 防止误执行：这些脚本直接覆写
`translations.json`，绕过 `.translations.lock` 跨进程锁与原子写，有损坏缓存的风险。

## 验证

```bash
curl http://127.0.0.1:<PORT>/health
curl http://127.0.0.1:<PORT>/catalog.json | head -c 300
curl http://127.0.0.1:<PORT>/llms.txt | head -n 20
curl http://127.0.0.1:<PORT>/llms-full.txt | head -n 20
curl http://127.0.0.1:<PORT>/openapi.json | head -c 300
curl 'http://127.0.0.1:<PORT>/translate?q=context%20memory'
# 启用 MARKET_TRANSLATE_TOKEN 后：
curl -H "Authorization: Bearer <token>" 'http://127.0.0.1:<PORT>/translate?q=context%20memory'
# MCP initialize（必须带 JSON body，否则 400；完整示例见上文）
curl -s -X POST http://127.0.0.1:<PORT>/mcp -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"probe","version":"1.0"}}}'
```

公网访问：`http://<PUBLIC_IP>:<PORT>/catalog.json`（需在云安全组放行 `<PORT>`）。

## 前端接法

前端启动时会尝试 `GET <SERVER>/catalog.json`（带 3 秒超时）。
成功则用服务器数据渲染首页/发现；失败则静默回退到现有 npm 直连逻辑。
服务器地址通过 **Web 前端 ⚙ 弹窗写入 `localStorage` 键 `dsh-my-market:server`**
（例如 `http://<PUBLIC_IP>:<PORT>`；默认留空 = 纯公开 API 模式）。

## 安全提示

`/translate` 会按需调用上游翻译接口。一旦把 `<PORT>` 对公网开放，默认无 token、按 IP 每分钟 30 次限流，
任何人仍可构造不同 `q=` 消耗服务器流量与上游翻译免费配额。公网开放强烈建议：

- 仅在内网 / 可信网络中部署，或设置 `MARKET_HOST=127.0.0.1` 只监听本机；
- 必须公网开放时，设置 `MARKET_TRANSLATE_TOKEN`（用足够长的随机字符串，仅通过环境变量注入，
  并在前端请求头带 `Authorization: Bearer <token>` 或 query `token=`；query 参数在日志中会被脱敏），
  同时按需收紧 `MARKET_TRANSLATE_RATE`；`0` 仅关闭内置限流，不应在无其它限流时用于公网；
- 反向代理层再加 HTTPS、鉴权、限流与请求大小限制；经反向代理时内置按 IP 限流看到的是代理 IP，
  需在代理层做真实客户端限流；
- 服务已内置在途 `/translate` 上限（16）与总线程上限（64），超限返回 503，但仍不能替代鉴权；
- `/mcp`、`/llms.txt`、`/llms-full.txt`、`/openapi.json`、`/health`、`/catalog.json` 均不受
  `MARKET_TRANSLATE_TOKEN` 与 `MARKET_TRANSLATE_RATE` 约束（仅受总线程上限 64、
  `/mcp` 请求体 1 MiB 与 15 秒读超时约束），
  公网开放时请在反向代理层统一做鉴权与限流（MCP 客户端需支持在 POST 中携带相应请求头）。
