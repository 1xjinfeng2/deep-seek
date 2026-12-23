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

脚本会把 4 个 Python 文件解包到临时目录、`py_compile` 全部通过后逐文件原子替换目标文件，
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

# 3. 定时刷新目录数据 + 预热翻译缓存
#    WARM_MAX 控制每次预热的新增条数（默认 70，可按上游免费配额调整）
(
  crontab -l 2>/dev/null
  echo "0 * * * * cd <SERVER_DIR> && <PYTHON_BIN> refresh.py >> /var/log/dsh-market-refresh.log 2>&1"
  echo "20 * * * * cd <SERVER_DIR> && WARM_MAX=70 <PYTHON_BIN> warmup.py >> /var/log/dsh-market-warmup.log 2>&1"
) | crontab -
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MARKET_PORT` | `8080` | HTTP 监听端口 |
| `MARKET_HOST` | `0.0.0.0` | 监听地址；只供本机使用时设 `127.0.0.1` |
| `MARKET_TRANSLATE_TOKEN` | 空（不启用） | 设置后 `/translate` 必须带 `Authorization: Bearer <token>`（scheme 大小写不敏感）或 query `token=<token>`，不匹配返回 401；代码仅从环境变量读取，不写入缓存/日志 |
| `MARKET_TRANSLATE_RATE` | `30` | `/translate` 单 IP 每分钟滑动窗口上限，超限返回 429 并带 `Retry-After`；`0` 表示关闭限流；`/health`、`/catalog.json` 不限 |
| `REFRESH_TIMEOUT` | `180` | 单轮刷新总时限（秒），超时后未完成的分类沿用旧数据 |
| `NPM_SEARCH_MIRRORS` | npm 官方 + npmmirror | 逗号分隔的 npm 搜索镜像地址，无需改源码 |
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

## 验证

```bash
curl http://127.0.0.1:<PORT>/health
curl http://127.0.0.1:<PORT>/catalog.json | head -c 300
curl 'http://127.0.0.1:<PORT>/translate?q=context%20memory'
# 启用 MARKET_TRANSLATE_TOKEN 后：
curl -H "Authorization: Bearer <token>" 'http://127.0.0.1:<PORT>/translate?q=context%20memory'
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
- 服务已内置在途 `/translate` 上限（16）与总线程上限（64），超限返回 503，但仍不能替代鉴权。
