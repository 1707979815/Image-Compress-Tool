import { buildApp, mountCompress } from "../_lib/compress";

const app = buildApp((app) => {
  mountCompress(app, "jimp");
});

export default app;
