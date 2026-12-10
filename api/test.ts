import type { Request, Response } from "express";
import { buildApp } from "./_lib/compress.js";

const app = buildApp((app) => {
  app.get("/api/test", (_req: Request, res: Response) => {
    res.json({ message: "API is working!" });
  });
});

export default app;
