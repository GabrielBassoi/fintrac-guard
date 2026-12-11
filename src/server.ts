import "dotenv/config";
import path from "node:path";
import express, { NextFunction, Request, Response } from "express";
import { PrismaClient } from "@prisma/client";
import { createDashboardRouter } from "./routes/dashboardRoutes";

const prisma = new PrismaClient();
const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

app.use("/", createDashboardRouter(prisma));

app.use((_req: Request, res: Response) => {
  res.status(404).send("404 — Route not found.");
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error("[FINTRAC-Guard Server Error]:", err);
  res
    .status(500)
    .send("500 — Internal compliance server error. Check server logs for details.");
});

const server = app.listen(PORT, () => {
  console.log("======================================================================");
  console.log("  FINTRAC-Guard | Compliance Officer Triage Dashboard");
  console.log("======================================================================");
  console.log(`Dashboard URL : http://localhost:${PORT}`);
  console.log(`CSV Export    : http://localhost:${PORT}/export/csv`);
  console.log(`Health Check  : http://localhost:${PORT}/health`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`\nReceived ${signal}. Shutting down FINTRAC-Guard server...`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
