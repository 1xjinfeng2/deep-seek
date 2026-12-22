# dsh-my-market 可选目录服务器

服务器只做**可选增强层**：前端取不到会自动降级回浏览器直连 npm/GitHub 的现有模式，
所以服务器挂了插件照常可用，符合"所有电脑通用"。

## 部署（在服务器上执行）

### 方式 A：一键部署包（推荐，无需手工分段贴 base64）

在本地插件根目录生成自包含脚本，把生成的 `deploy-server/deploy-bundle.sh`
上传到服务器后执行一条命令即可：

```bash
# 本地
node tools/build-deploy-bundle.mjs

# 服务器
bash deploy-bundle.sh /opt/dsh-market
```

脚本会把 4 个 Python 文件解包到目标目录、做语法编译并刷新一次目录数据。
之后仍按下方步骤配置 systemd 常驻与定时刷新。`deploy-bundle.sh` 是生成物，
修改服务端逻辑请改 `deploy-server/*.py` 后重新生成。

### 方式 B：手动放置

把 `deploy-server/` 整个目录放到 `/opt/dsh-market/`，然后：

```bash
# 1. 先生成一次目录数据
cd /opt/dsh-market && python3 refresh.py

# 2. 用 systemd 常驻静态服务（开机自启）
cat > /etc/systemd/system/dsh-market.service <<'EOF'
[Unit]
Description=dsh-my-market catalog server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/dsh-market
ExecStart=/usr/bin/python3 /opt/dsh-market/server.py
Environment=MARKET_PORT=8080
Restart=always

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now dsh-market
systemctl status dsh-market --no-pager

# 3. 每小时刷新一次目录数据
(crontab -l 2>/dev/null; echo "0 * * * * cd /opt/dsh-market && /usr/bin/python3 refresh.py >> /var/log/dsh-market-refresh.log 2>&1") | crontab -
```

## 验证

```bash
curl http://127.0.0.1:8080/health
curl http://127.0.0.1:8080/catalog.json | head -c 300
```

外网访问：`http://<公网IP>:8080/catalog.json`（需在腾讯云安全组放行 8080）。

## 前端接法

前端启动时会尝试 `GET <SERVER>/catalog.json`（带 3 秒超时）。
成功则用服务器数据渲染首页/发现；失败则静默回退到现有 npm 直连逻辑。
服务器地址通过插件 Config 配置（默认留空=纯公开 API 模式）。
