import { buildApp, mountCompress } from "../_lib/compress.js";

const app = buildApp((app) => {
  mountCompress(app, "sharp");
});

export default app;
