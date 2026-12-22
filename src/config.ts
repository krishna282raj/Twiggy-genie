import "dotenv/config";

export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? "",
  // Order simulator speed-up: 10 = a 30-minute order completes in 3 real minutes.
  simSpeed: Math.max(1, Number(process.env.SIM_SPEED ?? 10)),
  // How long a preview_order confirmation id stays valid.
  confirmationTtlSeconds: Math.max(1, Number(process.env.CONFIRMATION_TTL_SECONDS ?? 300)),
  databaseSsl: (process.env.DATABASE_SSL ?? "true") !== "false",
};

if (!config.databaseUrl) {
  console.error("DATABASE_URL is not set. Copy .env.example to .env and fill it in.");
  process.exit(1);
}
