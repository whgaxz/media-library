# 服务器部署手册（Debian）

适用：v4.0 代码包。目标机示例：新加坡 Debian 12、2 核 2G、30G 盘，**同机已有重要反代服务，不要动别人的端口与配置**。

---

## 一、前置检查（施工方先跑一遍）

```bash
node -v          # 需要 18+
ss -lntp | grep -E ':(80|443|8090)\b'   # 看端口占用，8090 被占就换
df -h /          # 至少留 5G
```

- 如果 80/443 已被现有反代占用：**不要改它**，给本库另开一个域名或子路径，反代到本机 `127.0.0.1:8090`。
- 内网没有域名时，可用 IP + 端口直连（但 HTTPS 需要域名/证书）。

## 二、建用户与目录

```bash
sudo useradd -r -m -d /opt/artdb -s /usr/sbin/nologin artdb
sudo mkdir -p /opt/artdb
sudo chown -R artdb:artdb /opt/artdb
# 把代码包解压到 /opt/artdb（data/、media/ 若已存在则保留，不要覆盖）
sudo -u artdb tar -xzf 图档资料库-代码包-v4.0.zip -C /opt/artdb --strip-components=1
```

确认目录：`/opt/artdb/{server.js,lib,public,cli.js,data,media,backups}`。

## 三、环境变量与密钥

```bash
# 密码哈希（交互输入密码，输出 AUTH_PASSWORD_HASH=...）
cd /opt/artdb && node scripts/hash-password.js '你的密码'

# 会话密钥与 API Token
openssl rand -hex 32   # 用作 SESSION_SECRET
openssl rand -hex 24   # 用作 API_TOKEN
```

写入 `/opt/artdb/artdb.env`（权限 600，属主 artdb）：

```ini
PORT=8090
HOST=127.0.0.1
AUTH_MODE=builtin
ADMIN_USER=admin
AUTH_PASSWORD_HASH=你的哈希
SESSION_SECRET=你的密钥
API_TOKEN=你的令牌
COOKIE_SECURE=true
MAX_UPLOAD_MB=500
BACKUP_KEEP=3
```

注意：`HOST=127.0.0.1` 必须，公网只经反代进入；`COOKIE_SECURE=true` 要求 HTTPS。

## 四、systemd

复制 `deploy/artdb.service` 到 `/etc/systemd/system/artdb.service`，确认 `WorkingDirectory=/opt/artdb`、`EnvironmentFile=/opt/artdb/artdb.env`、`User=artdb`。然后：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now artdb
sudo systemctl status artdb --no-pager
curl -s http://127.0.0.1:8090/api/health
```

`health` 应返回 `{"ok":true,"version":4,...}`。

## 五、Nginx 反代

参考 `deploy/nginx.conf.example`，要点：

- `client_max_body_size 550m;`（要大于上传上限）
- `proxy_pass http://127.0.0.1:8090;`，`proxy_set_header Host $host;`
- 媒体大文件/视频建议 `proxy_request_buffering off;` 与 `proxy_read_timeout 300s;`
- Range 透传：不要给 `/media/` 关闭 `Accept-Ranges`，用 `proxy_pass` 或 `alias` 均可
- HTTPS 用现有证书体系（certbot 或已有证书），确认 `COOKIE_SECURE=true` 生效

```bash
sudo nginx -t && sudo systemctl reload nginx
curl -I https://你的域名/
```

## 六、备份（cron）

```bash
sudo -u artdb crontab -e
# 每天 03:30 备份（带 Token），保留最近 3 份由服务端自动轮转
30 3 * * * curl -s -H "Authorization: Bearer 你的API_TOKEN" http://127.0.0.1:8090/api/backup -o /opt/artdb/backups/backup-$(date +\%Y\%m\%d).tar
```

恢复：

```bash
sudo systemctl stop artdb
cd /opt/artdb && tar -xf backups/backup-YYYYMMDD.tar
sudo chown -R artdb:artdb data media
sudo systemctl start artdb
```

## 七、升级与回滚

升级：备份 `data/`、`media/` → 用新代码包覆盖（**不要**覆盖 data/media）→ `systemctl restart artdb` → 首次启动自动迁移并生成 `db.json.bak-*`。

回滚：停服务 → 用 `data/db.json.bak-*` 覆盖 `data/db.json` → 代码退回旧包 → 启动。

## 八、上线验收清单

- [ ] `GET /api/health` → `ok:true`、`version:4`
- [ ] 浏览器打开首页 → 跳登录页，登录成功
- [ ] 未登录访问 `/api/state` → 401
- [ ] 上传一张 50MB 以上大图/视频 → 成功，进度正常
- [ ] 视频拖动进度条 → 206 正常播放
- [ ] 手机访问 → 侧栏收为顶部横条、卡片两列、批量勾选可用
- [ ] 备份文件能下载、能解包，包内 `db.json` 与 `media/` 完整
- [ ] `node cli.js check` → 无孤儿、无缺失
- [ ] 重启服务后数据与登录态正常

## 九、常见问题

- **登录后立刻掉线**：`SESSION_SECRET` 没配或每次重启变化；固定写在 env 里。
- **上传 413**：Nginx `client_max_body_size` 小于上传上限，调到 550m 以上。
- **视频不能拖**：反代把 Range 吃掉了，检查 `proxy_pass` 与 `Accept-Ranges`。
- **Cookie 不生效**：HTTPS 下必须 `COOKIE_SECURE=true`；HTTP 调试时设为 false。
- **端口冲突**：改 `PORT` 与 Nginx upstream，不要动同机其他服务。