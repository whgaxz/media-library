# 图档资料库 · Media Library

自用素材库：分类存放与浏览图片 / 视频 / 音频 / 文本资料，支持多个 AI 通过 API 上传入库。
A self-hosted media library for images, videos, audio and text, with an API for AI agents to upload and organize assets.

**零第三方依赖**：Node 18+ 内置模块实现，无 npm 包、无构建步骤。克隆下来 `node server.js` 即可运行，数据存在本地 `data/db.json` + `media/` 目录（本仓库不包含任何数据内容，首次启动自动建空库）。

## 快速开始

```bash
git clone https://github.com/whgaxz/media-library.git
cd media-library
node server.js          # 默认 http://localhost:8090
# 或 ./start.sh（Windows: start.bat）
```

首次启动自动创建 `data/db.json`（含图片/视频/音频/文本/其他五个顶级分类）和 `media/` 目录。

## 功能

- 分类树（顶层按媒体类型，题材分类下沉）+ 按时间（年月）浏览
- 图片 / 视频 / 音频 / 文本：上传、封面、播放（HTTP Range 拖动进度）、详情
- 大文件 raw PUT 流式上传（默认上限 500MB，边写边算 sha256 去重）
- 批量导入、前端图片压缩（WebP）、生成参数字段（model/prompt/seed 等）
- 来源标记与筛选（区分不同 AI / 手动上传）
- 项目维度（`project` 字段 + 筛选）、批量导入与批量处理（改分类/项目/年月/标签、删除）
- 命令行工具 `cli.js`（list/get/path/add/rm/clean/stats/snapshot/import-dir 文件夹批量导入/check 数据校验/tags 标签管理）与离线快照、移动端适配
- 服务端去重（`DEDUP_MODE=reuse/block/warn/off`，默认 reuse：同 hash 复用已有条目并删重复上传）
- 本地↔服务器同步 `sync.js`（按项目 push/pull、sha256 去重、分类按名字路径对齐）与 HTTP 客户端 `client/artdb-cli.js`
- 图片缩略图/视频海报异步生成（ffmpeg，可选，失败不影响入库）
- 存储统计与磁盘告警、tar 备份导出（保留 3 份轮转）
- 三态认证：`off`（本地免登录）/ `builtin`（密码登录 + Bearer Token）/ `nginx`（信任反代）

## 给 AI / 脚本的接口

所有响应 JSON，成功 `{ ok: true, ... }`，失败 `{ ok: false, error }`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/state` | 分类、资料、统计 |
| GET | `/api/health` | 版本、条目数、媒体字节、磁盘剩余（免认证） |
| PUT | `/api/upload?name=xx.mp4` | 原始字节流上传，返回路径/sha256/大小/类型/重复提示 |
| POST | `/api/items` | 新增资料，引用已上传文件：`{title, categoryId, tags, desc, source, file, mediaType, fileSize, hash, mediaDate, project, model, prompt, seed}` |
| PUT / DELETE | `/api/items/:id` | 修改 / 删除（媒体按引用清理） |
| POST / DELETE | `/api/categories` | 新建 / 删除空分类 |
| GET | `/api/backup` | 生成 tar 备份并下载 |
| POST | `/api/login` | builtin 模式登录（限速 3 次/分） |

上传示例：

```bash
curl -X PUT --data-binary @clip.mp4 'http://localhost:8090/api/upload?name=clip.mp4'
# 认证开启时加：-H 'Authorization: Bearer <API_TOKEN>'
```

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `HOST` | 8090 / 0.0.0.0 | 公网反代时 HOST 设 127.0.0.1 |
| `MAX_UPLOAD_MB` | 500 | 单文件上限 |
| `MAX_CONCURRENT_UPLOADS` / `MAX_UPLOAD_QUEUE` | 2 / 5 | 上传并发与排队 |
| `AUTH_MODE` | off | off / builtin / nginx |
| `ADMIN_USER` / `AUTH_PASSWORD_HASH` | admin / 空 | `node scripts/hash-password.js` 生成哈希 |
| `SESSION_SECRET` / `API_TOKEN` | 空 | builtin 模式必填随机长串 |
| `COOKIE_SECURE` | false | HTTPS 反代后设 true |
| `MEDIA_SERVE` | node | node / nginx（媒体直出） |
| `BACKUP_KEEP` / `DISK_GUARD_RATIO` | 3 / 0.1 | 备份保留份数 / 磁盘警戒线 |

样例见 `deploy/config.example.env`，systemd 与 Nginx 模板见 `deploy/`，逐步部署手册见 [DEPLOY.md](DEPLOY.md)。

## 数据模型

`data/db.json`：`{ version, categories: [{id,name,parentId}], items: [{id,title,categoryId,tags,desc,source,mediaType,file,poster,thumb,fileSize,duration,hash,mediaDate,model,prompt,negativePrompt,seed,sampler,steps,createdAt,updatedAt}] }`。写库为临时文件 + rename 原子写；迁移前自动备份 `db.json.bak-<时间戳>`。

## 部署提示

- 服务器部署：整目录拷贝 → 设环境变量（`HOST=127.0.0.1`、`AUTH_MODE=builtin`）→ systemd 拉起 → Nginx 反代 + HTTPS。模板在 `deploy/`。
- 恢复备份：停服后把 tar 里的 `db.json` 与 `media/` 覆盖回去再起服（不提供自动导入，避免解包路径穿越）。
- 单用户单进程设计，适合个人/小团队；条目上万或多用户并发写时再考虑换 SQLite（存储层已收口在 `lib/store.js`）。

## 给 AI 的入库约定

见 [AGENTS.md](AGENTS.md)：生成即入库、hash 去重、临时件打标签可清理、禁止手改 db.json 与直删 media 文件。

## License

MIT
