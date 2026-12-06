import http from "node:http";
import cors from "cors";
import express from "express";
import { mountPlatformEngineRoutes } from "./src/backend/platform/protocolRoutes";

const PORT = Number(process.env.PORT || 3000);
const IS_PURE_PLATFORM_ENGINE = process.env.RANDSEED_PURE_ENGINE === "1";

async function startServer() {
  const app = express();

  app.use(
    cors({
      exposedHeaders: [
        "X-RandSeed-Join-Attempt",
        "X-RandSeed-Stream-Protocol",
        "X-RandSeed-Input-Conflict",
      ],
    })
  );
  app.use(express.json({ limit: "1mb" }));

  const httpServer = http.createServer(app);

  // 1. Always mount pure RandSeed Platform Room Engine routes (room-host-v1 + /stream)
  mountPlatformEngineRoutes(app, httpServer);

  // 2. Mount Local Preview Mock Gateway & SPA ONLY outside pure platform engine mode
  if (!IS_PURE_PLATFORM_ENGINE) {
    const { mountLocalPreviewEnvironment } = await import(
      "./src/backend/localMock/localPreviewSpa"
    );
    await mountLocalPreviewEnvironment(app, httpServer);
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    const modeLabel = IS_PURE_PLATFORM_ENGINE ? "Pure Platform Engine" : "Local Preview Host";
    console.log(`Royal BlackJack Server [${modeLabel}] running on http://localhost:${PORT}`);
  });
}

void startServer();
