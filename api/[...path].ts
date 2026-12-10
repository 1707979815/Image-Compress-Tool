import express, { type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import sharp from "sharp";
import { Jimp } from "jimp";
import cors from "cors";

// === 配置区域 ===
// Vercel 无服务器函数：不需要（也不能）监听端口，导出 handler 即可。
// 上传上限沿用 Web-node 的 20MB；注意 Vercel 平台对请求体本身有 4.5MB 硬限制，
// 超过该体积的请求在到达本函数之前就会被平台以 413 拒绝。

// Sharp 并发与缓存：无服务器环境下每次请求都是独立进程，保持轻量设置。
sharp.cache(true);
sharp.concurrency(1);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB 限制
});

interface MulterRequest extends Request {
  file?: Express.Multer.File;
}

/**
 * 压缩单张图片。原 Web-node 用 worker_threads 执行，Vercel 下改为同进程直接执行：
 * 无服务器函数本身已按请求隔离，且多开线程会挤占仅有的 vCPU。
 */
async function compressImage(
  engine: "sharp" | "jimp",
  buffer: Buffer,
  options: {
    quality: number;
    format: string;
    maxWidthOrHeight: string;
    width: string;
    height: string;
    resizeMode: string;
    progressive: boolean;
    lossless: boolean;
    losslessLevel: number;
  },
): Promise<{ buffer: Buffer; mime: string }> {
  const {
    quality,
    format,
    maxWidthOrHeight,
    width,
    height,
    resizeMode,
    progressive,
    lossless,
    losslessLevel,
  } = options;

  const q = Math.min(Math.max(Math.round(quality * 100) || 80, 1), 100);
  const maxSize = parseInt(maxWidthOrHeight) || 0;
  const targetWidth = parseInt(width) || 0;
  const targetHeight = parseInt(height) || 0;

  if (engine === "sharp") {
    let pipeline = sharp(Buffer.from(buffer)).rotate().withMetadata();
    const metadata = await pipeline.metadata();

    if (resizeMode === "width" && targetWidth > 0) {
      pipeline = pipeline.resize(targetWidth, null, {
        withoutEnlargement: true,
      });
    } else if (resizeMode === "height" && targetHeight > 0) {
      pipeline = pipeline.resize(null, targetHeight, {
        withoutEnlargement: true,
      });
    } else if (maxSize > 0) {
      pipeline = pipeline.resize(maxSize, maxSize, {
        fit: "inside",
        withoutEnlargement: true,
      });
    }

    let outputFormat = format;
    if (format === "original") {
      outputFormat = metadata.format || "jpeg";
    } else {
      outputFormat = format.replace("image/", "");
    }

    if (outputFormat === "jpg") outputFormat = "jpeg";

    if (outputFormat === "jpeg") {
      pipeline = pipeline.jpeg({
        quality: q,
        mozjpeg: true,
        progressive,
        chromaSubsampling: "4:4:4",
        trellisQuantisation: true,
        overshootDeringing: true,
        optimizeScans: true,
      });
    } else if (outputFormat === "png") {
      if (lossless) {
        pipeline = pipeline.png({
          compressionLevel: 9,
          adaptiveFiltering: true,
          palette: false,
          effort: Math.min(Math.max(losslessLevel ?? 6, 1), 10),
          progressive,
        });
      } else {
        // 有损 PNG 优化逻辑：
        // 用户反馈 85% 质量是消除渐变阴影/马赛克的关键门槛。
        // 过高的 effort (10) 对解决此类伪影帮助有限，调回 8 以平衡速度与质量。
        pipeline = pipeline.png({
          palette: true,
          quality: q,
          effort: 8,
          adaptiveFiltering: true,
          compressionLevel: 9,
          progressive,
        });
      }
    } else if (outputFormat === "webp") {
      // 注意：sharp 的 webp 选项不含 progressive（原 worker 里传了也被静默忽略），
      // 这里不再传，运行时行为与 Web-node 完全一致。
      pipeline = pipeline.webp({
        quality: q,
        lossless,
        effort: Math.min(Math.max(losslessLevel ?? 4, 0), 6), // WebP effort is 0-6
      });
    } else if (outputFormat === "avif") {
      pipeline = pipeline.avif({
        quality: q,
        effort: Math.min(Math.max(losslessLevel ?? 5, 0), 9),
        lossless,
      });
    } else {
      // outputFormat 来自 metadata.format 或请求参数，运行时可能是任意格式名；
      // 与 Web-node worker 一样直接交给 sharp 处理，非法值由 sharp 抛错。
      pipeline = pipeline.toFormat(
        outputFormat as keyof sharp.FormatEnum,
        { quality: q, progressive },
      );
    }

    const resultBuffer = await pipeline.toBuffer();
    return {
      buffer: resultBuffer,
      mime: `image/${outputFormat === "jpeg" ? "jpeg" : outputFormat}`,
    };
  }

  // === Jimp 引擎 ===
  let image;
  try {
    image = await Jimp.read(Buffer.from(buffer));
  } catch (e) {
    // Jimp's decoder (jpeg-js) is sensitive to trailing garbage data.
    // If it fails, we use sharp to "clean" the buffer and try again.
    const message = e instanceof Error ? e.message : String(e);
    if (
      message.includes("unrecognised content") ||
      message.includes("end of stream")
    ) {
      console.log("Jimp decoding failed, attempting to fix buffer with Sharp...");
      const cleanBuffer = await sharp(Buffer.from(buffer)).toBuffer();
      image = await Jimp.read(cleanBuffer);
    } else {
      // Jimp 无法解码 WebP/AVIF 等格式：按仓库约定抛中文错误并指明下一步，
      // 与 Node 版 image.ts 的提示保持一致。
      throw new Error(
        `Jimp 引擎无法解码该图片（可能是不支持的 WebP/AVIF 等格式）：${message}。请改用 sharp 引擎。`,
      );
    }
  }

  if (resizeMode === "width" && targetWidth > 0) {
    image.resize({ w: targetWidth });
  } else if (resizeMode === "height" && targetHeight > 0) {
    image.resize({ h: targetHeight });
  } else if (maxSize > 0) {
    image.scaleToFit({ w: maxSize, h: maxSize });
  }

  // Jimp v1 没有 quality() 方法，质量必须通过 getBuffer 的 options 传入，
  // 否则默认按质量 100 编码，滑块完全失效。
  // format=original 时按真实源格式输出，与 image.ts 的 outputNameFor 保持一致。
  let outputFormat: string;
  if (format === "original") {
    const metadata = await sharp(Buffer.from(buffer)).metadata();
    outputFormat = metadata.format || "jpeg";
  } else {
    outputFormat = format.replace("image/", "");
  }
  if (outputFormat === "jpg") outputFormat = "jpeg";
  if (
    outputFormat !== "jpeg" &&
    outputFormat !== "png" &&
    outputFormat !== "bmp" &&
    outputFormat !== "tiff" &&
    outputFormat !== "gif"
  ) {
    throw new Error(
      `Jimp 引擎不支持输出 ${outputFormat} 格式，请改用 sharp 或选择 jpeg/png。`,
    );
  }

  const mime = `image/${outputFormat}`;
  // Jimp 的 getBuffer 类型把「mime 与 options」绑定成联合泛型，运行时行为与原 worker 一致：
  // 只有 jpeg 才传 quality，其余格式不传 options。
  const getBuffer = image.getBuffer.bind(image) as (
    mime: string,
    options?: { quality?: number },
  ) => Promise<Buffer | Uint8Array>;
  const resultBuffer = await getBuffer(
    mime,
    outputFormat === "jpeg" ? { quality: q } : undefined,
  );

  return { buffer: Buffer.from(resultBuffer), mime };
}

const app = express();

// Vercel 的 catch-all 函数（api/[...path].ts）在不同版本里传给 handler 的 req.url
// 可能是 "/api/xxx"，也可能已被剥成 "/xxx"。这里统一补回 /api 前缀，
// 保证下面的路由表在任何情况下都能匹配。
app.use((req: Request, _res: Response, next: NextFunction) => {
  const url = req.url || "/";
  if (!url.startsWith("/api")) {
    req.url = `/api${url.startsWith("/") ? "" : "/"}${url}`;
  }
  next();
});

app.use(cors());

// 创造者标识：所有响应都带上创造者信息
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Creator", "DreamLife (zhou)");
  next();
});
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// 请求日志中间件
app.use((req: Request, _res: Response, next: NextFunction) => {
  console.log(`${new Date().toISOString()} ${req.method} ${req.url}`);
  next();
});

// 健康检查
app.get("/api/health", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    service: "procompress-vercel",
    creator: "DreamLife (zhou)",
  });
});

// 测试 API
app.get("/api/test", (_req: Request, res: Response) => {
  res.json({ message: "API is working!" });
});

// Sharp 压缩 API
app.post(
  "/api/compress/sharp",
  (req: Request, res: Response, next: NextFunction) => {
    upload.single("image")(req, res, (err: any) => {
      if (err) return next(err);
      next();
    });
  },
  async (req: MulterRequest, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "未上传图片" });
      }

      const {
        quality = 0.8,
        format = "original",
        maxWidthOrHeight = 0,
        width = 0,
        height = 0,
        resizeMode = "auto",
        progressive = "false",
        lossless = "false",
        losslessLevel = "6",
      } = req.body;

      const { buffer, mime } = await compressImage("sharp", req.file.buffer, {
        quality: parseFloat(quality as string) || 0.8,
        format: format as string,
        maxWidthOrHeight: String(maxWidthOrHeight),
        width: String(width),
        height: String(height),
        resizeMode: resizeMode as string,
        progressive: progressive === "true",
        lossless: lossless === "true",
        losslessLevel: parseInt(losslessLevel as string),
      });

      res.set("Content-Type", mime);
      res.send(buffer);
    } catch (error) {
      console.error("Sharp 压缩错误:", error);
      res.status(500).json({
        error:
          "Sharp 压缩失败: " +
          (error instanceof Error ? error.message : String(error)),
      });
    }
  },
);

// Jimp 压缩 API
app.post(
  "/api/compress/jimp",
  (req: Request, res: Response, next: NextFunction) => {
    upload.single("image")(req, res, (err: any) => {
      if (err) return next(err);
      next();
    });
  },
  async (req: MulterRequest, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "未上传图片" });
      }

      const {
        quality = 0.8,
        format = "original",
        maxWidthOrHeight = 0,
        width = 0,
        height = 0,
        resizeMode = "auto",
        progressive = "false",
        lossless = "false",
        losslessLevel = "6",
      } = req.body;

      const { buffer, mime } = await compressImage("jimp", req.file.buffer, {
        quality: parseFloat(quality as string) || 0.8,
        format: format as string,
        maxWidthOrHeight: String(maxWidthOrHeight),
        width: String(width),
        height: String(height),
        resizeMode: resizeMode as string,
        progressive: progressive === "true",
        lossless: lossless === "true",
        losslessLevel: parseInt(losslessLevel as string),
      });

      res.set("Content-Type", mime);
      res.send(buffer);
    } catch (error) {
      console.error("Jimp 压缩错误:", error);
      res.status(500).json({
        error:
          "Jimp 压缩失败: " +
          (error instanceof Error ? error.message : String(error)),
      });
    }
  },
);

// 视频抽帧 API：Vercel 无服务器函数不含 ffmpeg 二进制（平台镜像与 61MB 体积双重限制），
// 明确返回 501 而不是 404，使前端能区分「版本不支持」与「接口不存在」。
app.post("/api/video/sequence", (_req: Request, res: Response) => {
  res.status(501).json({
    error:
      "当前部署环境不支持视频抽帧（Vercel 无服务器函数不含 ffmpeg）。请改用本机运行 Web-node，或使用桌面版 / SKILL 内置网站。",
    code: "VIDEO_NOT_SUPPORTED",
  });
});

// 未匹配的 API 路由
app.use("/api", (_req: Request, res: Response) => {
  res.status(404).json({ error: "接口不存在" });
});

// 错误处理中间件
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error("Server Error:", err);
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "File too large (max 20MB)" });
    }
    return res.status(400).json({ error: err.message });
  }
  res.status(500).json({ error: err.message || "Internal Server Error" });
});

// Vercel Node 运行时入口：直接导出 express app 作为 handler
export default app;
