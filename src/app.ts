import cors from "cors";
import express, { NextFunction, Request, Response } from "express";
import { query } from "./db";
import { authRouter } from "./routes/auth";
import path from "node:path";
import { genieRouter } from "./routes/genie";
import { commerceRouter } from "./routes/commerce";
import { mcpRouter } from "./mcp/router";
import { ApiError } from "./lib/errors";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(cors());
  app.use(express.json({ limit: "100kb" }));

  // Cheap liveness check for uptime monitors: does not wake the database.
  app.get("/healthz", (_req, res) => { res.json({ status: "ok" }); });

  app.get("/health", async (_req, res, next) => {
    try {
    const [r] = await query<{ restaurants: string; dishes: string }>(
      "SELECT (SELECT count(*) FROM restaurants) AS restaurants, (SELECT count(*) FROM dishes) AS dishes");
    res.json({ status: "ok", restaurants: Number(r.restaurants), dishes: Number(r.dishes) });
    } catch (e) { next(e); } // Express 4 does not catch async errors by itself
  });

  app.use("/api", authRouter);
  app.use("/api", genieRouter); // before commerceRouter: it has its own auth on /genie only
  app.use("/api", commerceRouter);
  app.use("/mcp", mcpRouter);
  app.use(express.static(path.join(__dirname, "..", "public"))); // the Genie web app

  app.use((_req, res) => res.status(404).json({ error: "not_found" }));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
    }
    console.error(err);
    res.status(500).json({ error: "internal_error" });
  });
  return app;
}
