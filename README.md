# ProCompress · Vercel 部署产物

图片压缩工具的 **在线部署版本**：前端静态页 + 无服务器压缩 API，部署目标是 Vercel。

本目录是 `Image Compress Tool` 仓库 `Web/` 下前端与后端两个子工程的**打包产物**，不是源码仓库，
不要在这里改业务逻辑——改动请回到源码工程，重新构建后再同步过来。

- 源码：`Web/Web-h5`（Vue 3 + Vite 前端）、`Web/Web-node`（Express 后端）
- 创造者：DreamLife (zhou)

---

## 1. 目录结构

```text
GitHub/
├─ api/                 # 无服务器函数，按文件系统路由（一个文件 = 一个接口）
│  ├─ _lib/compress.ts  # 公共代码：压缩实现 + app 装配（下划线开头，不暴露为路由）
│  ├─ health.ts         # GET  /api/health
│  ├─ test.ts           # GET  /api/test
│  ├─ compress/sharp.ts # POST /api/compress/sharp
│  ├─ compress/jimp.ts  # POST /api/compress/jimp
│  └─ video/sequence.ts # POST /api/video/sequence
├─ dist/                # 前端构建产物（Web-h5 的输出）
│  ├─ index.html
│  └─ assets/{js,css}/
├─ package.json         # 函数侧依赖（express / multer / sharp / jimp / cors）
├─ vercel.json          # 静态目录 + 函数超时配置
├─ tsconfig.json        # 仅用于类型检查（noEmit）
└─ README.md
```

## 2. 提供的能力

| 接口 | 文件 | 说明 |
| --- | --- | --- |
| `GET /api/health` | `api/health.ts` | 健康检查，返回 `{ status, service, creator }` |
| `GET /api/test` | `api/test.ts` | 连通性测试 |
| `POST /api/compress/sharp` | `api/compress/sharp.ts` | sharp 压缩（jpeg / png / webp / avif / original） |
| `POST /api/compress/jimp` | `api/compress/jimp.ts` | jimp 压缩（jpeg / png / bmp / tiff / gif） |
| `POST /api/video/sequence` | `api/video/sequence.ts` | **固定返回 501** `VIDEO_NOT_SUPPORTED` |

参数与语义与 `Web/Web-node` 完全一致（`quality` 为 0–1 小数、`format` 为 mime、
`resizeMode` 为 `auto`/`width`/`height`，`progressive`/`lossless`/`losslessLevel` 仅 sharp 系生效）。

所有响应带 `X-Creator: DreamLife (zhou)`。

## 3. 与 Web-node 的差异（部署形态导致，不是功能退化）

1. **去掉 `worker_threads`**：无服务器函数本身按请求隔离，改为同进程直接压缩，
   sharp 并发设为 1，避免挤占函数仅有的 vCPU。
2. **去掉 ffmpeg / ffprobe**：Vercel 镜像不含 ffmpeg，二进制体积也远超函数限制。
   视频抽帧接口返回 501 而非 404，便于前端区分「环境不支持」与「接口不存在」。
3. **不监听端口**：每个函数文件导出一个 express app 作为 handler，由 Vercel 调用。
4. **前端 `VITE_API_URL` 为空**：页面与接口同源，请求相对路径 `/api/*`。
5. **按文件系统路由，不用 catch-all**：曾用 `api/[...path].ts` 单函数承载全部 `/api/*`，
   但线上只有单段路径能命中，`/api/compress/sharp` 等多段路径会被平台直接判 404。
   现改为一接口一文件，公共逻辑放在 `api/_lib/`（下划线开头不暴露为路由）。

## 4. 请求体积上限（重要）

两处限制同时存在，**实际生效的是更小的那个**：

- 本仓库函数内 multer 限制 **20MB**（与 Web-node 一致）
- **Vercel 平台对请求体有 4.5MB 硬限制**，超出会在进入函数前被平台以 413 拒绝

因此线上单次上传实际不能超过 4.5MB。处理大图/大视频请使用本机版 `Web-node` 或桌面版。

## 5. 本地开发

```bash
npm install
npx vercel dev        # 需要 Vercel CLI，会同时起静态页与函数
```

仅做类型检查：

```bash
npm run typecheck
```

## 6. 部署

Vercel 控制台 Import 本 GitHub 仓库，构建配置：

- Framework Preset：`Other`
- Build Command：**留空**（`dist/` 是已提交的构建产物，无需构建）
- Output Directory：`dist`

不设置任何环境变量。前端 API 地址在构建时已固化为同源。

## 7. 重新生成产物

前端（注意用独立 mode 与独立输出目录，不要覆盖源码工程的 `HL_ZHOU_Image/`，
也不要改动 `Web/Web-h5/.env.production`）：

```bash
cd Web/Web-h5
npx vite build --mode staging --outDir ../../GitHub/dist
```

后端：`api/_lib/compress.ts` 与 `api/` 下的路由文件是从 `Web/Web-node/server.ts` 与
`workers/compression-worker.js` 迁移而来，源码变更后需手工同步
（去掉 worker 与 ffmpeg 相关部分，其余压缩逻辑逐行对应）。
压缩实现集中在 `api/_lib/compress.ts` 的 `compressImage`，
sharp / jimp 两个路由共用 `mountCompress`，差异只在 engine 参数。

依赖版本应与 `Web/Web-node/package.json` 保持一致，避免两处行为分叉。

## 8. 已知限制

- 视频抽帧不可用（501），前端会提示改用本机版
- 单次上传 ≤ 4.5MB（Vercel 平台限制）
- 无鉴权、`cors()` 全开：任何拿到地址的人都能调用压缩接口，注意配额消耗
- 无状态：不落盘、不留存上传内容，符合「文件不上传第三方处理」的承诺
