import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import multer from "multer";
import sharp from "sharp";
import { Jimp } from "jimp";
import cors from "cors";

// === 公共区域（被 api/ 下的各函数共享） ===
// Vercel 会把 api/ 下每个文件当成一个独立函数；以 `_` 开头的目录不会成为路由，
// 因此这里只放「被 import 的公共代码」，不导出 handler。
// 上传上限沿用 Web-node 的 20MB；注意 Vercel 平台对请求体本身有 4.5MB 硬限制，
// 超过该体积的请求在到达函数之前就会被平台以 413 拒绝。

export const CREATOR = "DreamLife (zhou)";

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

interface CompressOptions {
  quality: number;
  format: string;
  maxWidthOrHeight: string;
  width: string;
  height: string;
  resizeMode: string;
  progressive: boolean;
  lossless: boolean;
  losslessLevel: number;
}

/**
 * 压缩单张图片。原 Web-node 用 worker_threads 执行，Vercel 下改为同进程直接执行：
 * 无服务器函数本身已按请求隔离，且多开线程会挤占仅有的 vCPU。
 */
export async function compressImage(
  engine: "sharp" | "jimp",
  buffer: Buffer,
  options: CompressOptions,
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

/**
 * 每个函数文件各自建立一个 express app：公共中间件 + 本函数的路由 + 404/错误处理。
 * 因为 Vercel 用文件系统路由，函数内只需要精确匹配自己那一条路径，
 * 不再需要旧实现里「补回 /api 前缀」的中间件。
 */
export function buildApp(mount: (app: Express) => void): Express {
  const app = express();

  app.use(cors());

  // 创造者标识：所有响应都带上创造者信息
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Creator", CREATOR);
    next();
  });

  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ extended: true, limit: "50mb" }));

  // 请求日志中间件
  app.use((req: Request, _res: Response, next: NextFunction) => {
    console.log(`${new Date().toISOString()} ${req.method} ${req.url}`);
    next();
  });

  mount(app);

  // 未匹配的路由
  app.use((_req: Request, res: Response) => {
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

  return app;
}

/** 压缩路由的公共实现：sharp / jimp 两个函数文件只在 engine 上不同。 */
export function mountCompress(app: Express, engine: "sharp" | "jimp"): void {
  app.post(
    `/api/compress/${engine}`,
    (req: Request, res: Response, next: NextFunction) => {
      upload.single("image")(req, res, (err: any) => {
        if (err) return next(err);
        next();
      });
    },
    async (req: MulterRequest, res: Response) => {
      const label = engine === "sharp" ? "Sharp" : "Jimp";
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

        const { buffer, mime } = await compressImage(engine, req.file.buffer, {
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
        console.error(`${label} 压缩错误:`, error);
        res.status(500).json({
          error:
            `${label} 压缩失败: ` +
            (error instanceof Error ? error.message : String(error)),
        });
      }
    },
  );
}
