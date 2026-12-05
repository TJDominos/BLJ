import fs from "node:fs";
import type http from "node:http";
import path from "path";
import express from "express";
import { LOCAL_PREVIEW_GAME_ID } from "./localAuthHelpers";
import { installLocalMockLedgerPersistence } from "./localDiskPersistence";
import { installLocalMockPaymentsHandler } from "./localPaymentsMock";
import { startLocalRoomBackgroundTickLoop } from "./localRoomCoordinator";
import { mountLocalMockHttpRoutes } from "./localRoomHttpRoutes";
import { attachLocalMockRoomWsUpgrade } from "./localRoomWsServer";

/**
 * Mounts the Local Preview Mock Host Gateway & SPA serving.
 * Strictly isolated from production RandSeed Room containers (`build/room-server.mjs`
 * or `RANDSEED_PURE_ENGINE=1`), preventing mock/platform cross-contamination.
 */
export async function mountLocalPreviewEnvironment(
  app: express.Express,
  httpServer: http.Server
): Promise<void> {
  installLocalMockLedgerPersistence();
  installLocalMockPaymentsHandler();
  mountLocalMockHttpRoutes(app);
  attachLocalMockRoomWsUpgrade(httpServer);
  startLocalRoomBackgroundTickLoop();

  const guardScriptPath = path.join(process.cwd(), "public", "extension-guard.js");
  const cachedGuardInlineScript = fs.existsSync(guardScriptPath)
    ? fs.readFileSync(guardScriptPath, "utf8")
    : "";

  app.get(/\/extension-guard\.js$/, (_req, res) => {
    res.type("application/javascript; charset=utf-8").sendFile(guardScriptPath);
  });

  const injectPreviewGameIdMeta = (html: string): string => {
    let output = html;
    const guardInlineScript =
      process.env.NODE_ENV !== "production" && fs.existsSync(guardScriptPath)
        ? fs.readFileSync(guardScriptPath, "utf8")
        : cachedGuardInlineScript;
    if (guardInlineScript && !output.includes("__EXTENSION_ERROR_GUARD_INSTALLED__")) {
      output = output.replace(
        /<head\b[^>]*>/i,
        (headTag) => `${headTag}\n    <script>${guardInlineScript}</script>`
      );
    }
    if (!/<meta\s+name=["']randseed-game-id["']/i.test(output)) {
      output = output.replace(
        /<head\b[^>]*>/i,
        (headTag) =>
          `${headTag}\n    <meta name="randseed-game-id" content="${LOCAL_PREVIEW_GAME_ID}" />`
      );
    }
    return output;
  };

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(async (req, res, next) => {
      if (
        req.method === "GET" &&
        !req.path.startsWith("/api") &&
        !req.path.startsWith("/@") &&
        !req.path.startsWith("/src/") &&
        !req.path.startsWith("/node_modules/") &&
        (req.path === "/" || req.path === "/index.html" || !path.extname(req.path)) &&
        String(req.headers.accept || "").includes("text/html")
      ) {
        try {
          const rawHtml = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf8");
          const transformed = await vite.transformIndexHtml(
            req.originalUrl,
            injectPreviewGameIdMeta(rawHtml)
          );
          res
            .status(200)
            .setHeader("Content-Type", "text/html; charset=utf-8")
            .end(transformed);
          return;
        } catch (err) {
          next(err);
          return;
        }
      }
      next();
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath, { index: false }));
    app.get("*", (_req, res) => {
      try {
        const rawHtml = fs.readFileSync(path.join(distPath, "index.html"), "utf8");
        res
          .status(200)
          .setHeader("Content-Type", "text/html; charset=utf-8")
          .end(injectPreviewGameIdMeta(rawHtml));
      } catch {
        res.sendFile(path.join(distPath, "index.html"));
      }
    });
  }
}
