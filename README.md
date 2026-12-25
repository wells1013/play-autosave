# 播放自动入库（Songloft 插件）

把**播放过的插件来源网络歌曲**自动下载进 Songloft 本地音乐库。开启后，洛雪音源、网易云插件、音乐桥等任何插件导入的 `remote` 歌曲，在缓存完成后由宿主自动转存为本地文件（写入 ID3 标签），下次播放直接读本地文件。

配套管理页面提供：自动下载开关、ID3 开关、保存路径模板、自动下载历史与失败原因。历史记录持久化在插件存储里，服务重启后仍在。

## 工作原理

插件只调用 Songloft 官方 bridge API `songloft.songs.setAutoDownload()`，真正的下载由宿主完成：

- 播放网络歌曲时，宿主流式代理会把整首音频写入缓存（中途切歌也会在后台补全）；
- 缓存完成回调触发 `TryAutoDownload`，满足 `plugin_entry_path != ""` 且 `type=remote` 的歌曲会被下载入库（`type: remote → local`、写入 `file_path`）；
- 下载失败只记录日志，不影响播放，歌曲保持 `remote`，缓存不删除。

## 目录结构

```
.
├── plugin.json          # 插件清单（entryHash / zipHash 由 builder 生成）
├── package.json
├── tsconfig.json
├── src/main.ts          # 插件后端：配置读写 + 历史持久化 + HTTP 接口
├── static/
│   ├── index.html       # 管理页面（原生 HTML/CSS/JS，无构建依赖）
│   └── icon.svg
├── scripts/sync-repo.mjs # 生成 updateUrl / download_url / registry.json
├── build/               # 构建中间产物（git 忽略）
└── dist/                # 分发产物（git 忽略）
```

## 开发

要求 Node.js ≥ 18。

```bash
npm install
npm run dev     # 等价 songloft-plugin dev，按提示输入实例地址与账号
```

`dev` 会把账号信息写入 `.songloft-dev.json`（已加入 `.gitignore`），并在 `src/`、`static/`、`plugin.json` 变更时自动重建上传、热重载插件。

类型检查：

```bash
npm run typecheck
```

## 构建

```bash
npm run build
```

产物：

- `dist/play-autosave.jsplugin.zip` —— 安装包
- `dist/play-autosave.json` —— 远程更新元数据

构建会：esbuild 打包 `src/main.ts` → `build/main.js`、拷贝并哈希 `static/`、计算 `entryHash`/`zipHash`、写入 `build/plugin.json`、打 zip。

## 安装

任选其一：

- Songloft 客户端「设置 → 插件」上传 `dist/play-autosave.jsplugin.zip`；
- 放到服务器 `data/jsplugins/`，重启自动扫描；
- API：

```bash
curl -H "Authorization: Bearer $TOKEN" \
  -F "file=@dist/play-autosave.jsplugin.zip" \
  http://<host>:<port>/api/v1/jsplugins/upload
```

安装后页面地址：`/api/v1/jsplugin/play-autosave/`，导航入口为「播放自动入库」。

## HTTP 接口

需要 Bearer token（前端 `songloft-auth` 里的 `accessToken`）。

```bash
# 读取配置
curl -H "Authorization: Bearer $TOKEN" \
  http://<host>:<port>/api/v1/jsplugin/play-autosave/status

# 修改配置（字段均可选）
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"enabled":true,"embedMetadata":true,"pathTemplate":"downloads/{artist}-{album}/{title}"}' \
  http://<host>:<port>/api/v1/jsplugin/play-autosave/config

# 读取持久化历史（成功/失败计数 + 记录，最多 1000 条）
curl -H "Authorization: Bearer $TOKEN" \
  http://<host>:<port>/api/v1/jsplugin/play-autosave/history

# 增量写入历史（管理页面把日志解析结果回传，按 time+songId+结果 去重）
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"items":[{"ok":true,"time":"2026-12-24T17:02:11.500+08:00","songId":103,"title":"Better Days","path":"downloads/Neon/EP/Better Days.mp3"}]}' \
  http://<host>:<port>/api/v1/jsplugin/play-autosave/history
```

路径模板可用变量：`{artist}` `{album}` `{title}`，相对宿主 `music_path`。

## 发布到插件市场

1. 在 GitHub（或 Gitee）创建仓库并推送：

   ```bash
   git remote add origin git@github.com:<owner>/play-autosave.git
   git push -u origin main
   ```

2. 生成发布地址与订阅源（读取上面的 remote；也可 `npm run sync-repo -- <owner>/<repo>`）：

   ```bash
   npm run sync-repo
   ```

   会改写 `plugin.json` 的 `updateUrl`、`download_url`，并生成 / 合并 `registry.json`。

3. 构建并发布 Release：

   ```bash
   npm run build
   ```

   在 GitHub 新建 tag（与 `plugin.json` 的 `version` 一致），上传 `dist/play-autosave.jsplugin.zip` 作为 Release 资产。`download_url` 使用 `releases/latest/download/`，后续发版无需再改清单。

4. 提交插件源到市场：

   - 打开 <https://github.com/songloft-plugin/songloft-plugin-market/issues>，选择「提交插件源」模板；
   - 填写 `registry.json` 的 raw 地址（`npm run sync-repo` 最后一行会打印）；
   - 每位开发者只需提交一次，后续新增插件直接更新自己的 `registry.json` 即可；
   - 审核通过（`approved`）后，[songloft-store.lllh.de](https://songloft-store.lllh.de/) 会自动收录。

## 注意事项

- 只处理插件来源的在线歌曲；手动添加的直链网络歌（无 `plugin_entry_path`）、`bypass_cache` 歌曲、电台/直播不会自动下载。
- 安装插件之前已经缓存的歌不会补下载，可在对应插件页面批量下载补齐。
- 下载历史来自服务器日志 `/api/v1/logs/export`（最近 10 MiB）：管理页面把日志里的 `auto-download completed/failed` 记录增量同步进插件存储（最多 1000 条），服务重启或日志滚动都不会清空已经同步的记录；页面打开时每 20 秒自动同步一次。手动下载队列的历史不在此页面。

## 许可证

MIT
