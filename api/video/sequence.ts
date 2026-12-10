import type { Request, Response } from "express";
import { buildApp } from "../_lib/compress.js";

const app = buildApp((app) => {
  // 视频抽帧 API：Vercel 无服务器函数不含 ffmpeg 二进制（平台镜像与 61MB 体积双重限制），
  // 明确返回 501 而不是 404，使前端能区分「版本不支持」与「接口不存在」。
  app.post("/api/video/sequence", (_req: Request, res: Response) => {
    res.status(501).json({
      error:
        "当前部署环境不支持视频抽帧（Vercel 无服务器函数不含 ffmpeg）。请改用本机运行 Web-node，或使用桌面版 / SKILL 内置网站。",
      code: "VIDEO_NOT_SUPPORTED",
    });
  });
});

export default app;
