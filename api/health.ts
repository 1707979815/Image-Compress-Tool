import type { Request, Response } from "express";
import { buildApp } from "./_lib/compress.js";

const app = buildApp((app) => {
  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      service: "procompress-vercel",
      creator: "DreamLife (zhou)",
    });
  });
});

export default app;
