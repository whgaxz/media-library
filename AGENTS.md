# 素材统一入库约定（AGENTS）

本文件面向在此工作区工作的 AI / 自动化脚本。目标：**生成即入库，目录不散放，临时件可清理**。
库代码与内容分离：代码走 Git（`whgaxz/media-library`，`data/` 与 `media/` 已在 `.gitignore`），内容只在本机 / 服务器磁盘。

---

## 一、库的位置与启动

- 库目录：`./`（相对工作区根；换机器时整目录搬走即迁移）
- 启动：`node server.js`，默认 `http://127.0.0.1:8090`
- 数据：`data/db.json`（唯一元数据）；媒体：`media/`（唯一存放处）；备份：`backups/`
- 健康检查：`GET /api/health`；全量数据：`GET /api/state`

## 二、目录职责（硬约束）

| 路径 | 用途 | 规则 |
|---|---|---|
| `media/` | 所有图片/视频/音频/文本文件 | 唯一存放处，文件名由服务端生成 |
| `data/db.json` | 分类与条目元数据 | 只经 API 修改，禁止手改 |
| `backups/` | tar 备份（保留 3 份） | 由 `/api/backup` 生成 |
| 工作区根、`ref/`、`uploads/`、`images/` | 临时工作区 | 生成物**不得长期停放**，入库后可清理 |

禁止：直接 `rm media/` 下文件（会留孤儿条目）；直接编辑 `db.json`；把工程文档（任务/交接/README/评估）塞进库。

## 三、生成素材后的默认动作（必做）

1. **算 hash 去重**：`sha256sum 文件`，与 `GET /api/state` 里已有 `hash` 比对；已存在则跳过或复用，不重复入库。
2. **上传文件**：`PUT /api/upload?name=<文件名>`，请求体为原始字节流（非 multipart），返回 `{file, hash, size, mediaType}`。上限 500MB，并发 2。
3. **建条目**：`POST /api/items`

```json
{
  "title": "中文可读标题",
  "categoryId": "cat_images",
  "project": "抽卡模拟器",
  "tags": ["素材", "截图", "临时"],
  "desc": "画面构成／来源／用途，便于以后检索",
  "source": "AI 生成，2026-12-14",
  "file": "/media/xxx.png",
  "mediaType": "image",
  "fileSize": 123456,
  "hash": "sha256…",
  "mediaDate": "2026-12",
  "thumb": "/media/xxx-thumb.jpg"
}
```

4. **缩略图**：图片建议宽 480 的 jpg（PIL：`thumbnail((480,480))` 后另存，再 `PUT /api/upload` 上传，路径写入 `thumb`）。前端上传会自动压缩，API 直传需自行生成或省略。
5. **年月**：`mediaDate` 取生成时间或文件 mtime，格式 `YYYY-MM`；批量导入可在界面统一设置。

## 四、分类规范（顶层为媒体类型）

```
图片 → 人物（男性/女性）｜景色（山水/建筑）｜参考图｜截图
视频 →（按时间浏览）
音频 →（按时间浏览）
文本 → 文档｜剧本点子｜文案灵感（可按需自建）
其他 →（非以上类型）
```

- 新增分类：`POST /api/categories {"name":"剧本点子","parentId":"cat_texts"}`，同级不可重名，名称 ≤30 字。
- 只选类型顶级（如图片）时，前端会按文件实际类型自动归位；选具体子类则不挪动。

## 五、临时件与清理

**哪些算临时件**：验收截图（`verify-*.png`、`check-*.png`）、调试录屏、中间稿文档、失败重试的重复文件。

**做法**：

1. 入库时 `tags` 必带 `"临时"`，一眼可辨；
2. 不再需要时删除条目：`DELETE /api/items/:id`——服务端会按引用计数清理 `media/` 里的文件与缩略图，不会误删被其他条目引用的文件；
3. 批量清理：界面勾选多条后用批量条「删除」，或 `node cli.js clean --tag 临时 --yes`；批量条还能统一改分类/项目/年月/追加标签；
4. 需要留档的截图改为 `tags: ["素材","截图"]`，移出临时范围。

**不要**用 `rm` 删 `media/` 文件，那会留下指向空文件的条目。

## 六、AI / 多沙箱接入

- 每个沙箱有独立磁盘，**不要各自维护一份库副本**；统一指向同一库（本机路径，或服务器地址）。
- 远程/共用部署时启用认证：`AUTH_MODE=builtin`，`API_TOKEN=...`，上传与写操作带 `Authorization: Bearer <token>`；媒体访问用 `?token=`。
- 读：`GET /api/state`（含分类、条目、统计）；写：`PUT /api/upload` + `POST /api/items`；备份：`GET /api/backup`。
- 服务器上再把 `HOST=127.0.0.1` + Nginx 反代（模板在 `deploy/`），`COOKIE_SECURE=true`。

## 七、会话收尾检查

- [ ] 本轮生成的图片/视频/音频/文本文档已入库（或确认与库内 hash 相同）
- [ ] 临时截图已打「临时」标签，或已删除
- [ ] 工作区根 / `ref/` / `uploads/` 没有遗留媒体文件
- [ ] 未手改 `db.json`、未直接删 `media/` 文件

---

约定版本：2026-12-14（随库 v3.9 起生效）
库代码仓库：https://github.com/whgaxz/media-library

## 八、命令行（无需起服务）

`node cli.js` 直接读写本地库，适合脚本与 AI 快速检索，不必先启动服务。

```
node cli.js list [--project X] [--type image|video|audio|text] [--month 2026-12]
                 [--cat cat_images] [--tag 临时] [--q 关键词] [--limit 20] [--json]
node cli.js get <id|序号>       # 单条完整字段（含 desc）
node cli.js path <id>           # 输出媒体绝对路径，便于直接引用/交付
node cli.js add --file <路径> --title <标题> [--cat cat_images] [--project X]
                 [--tags a,b] [--date 2026-12] [--source X] [--desc X] [--reuse]
node cli.js rm <id> [--yes]     # 默认只预览
node cli.js clean --tag 临时 [--project X] [--month YYYY-MM] [--yes]
node cli.js stats
node cli.js snapshot            # 重新生成 数据库快照.html
```

约定：`add` 走同一套 hash 去重与 fileSize 计算；`clean` 与 `rm` 默认只预览，必须 `--yes` 才执行；清理同样走引用计数，不会误删共用文件。CLI 不生成缩略图（网页端会用原图显示）。

改库后建议跑一次 `node cli.js snapshot`，让 `数据库快照.html` 与新数据一致。