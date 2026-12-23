import { config } from "./config";
import { createApp } from "./app";
import { query } from "./db";
import { migrate } from "./migrate";
import { seed } from "./seed";

// One bad request must not take the server down for everyone.
process.on("unhandledRejection", (e) => console.error("unhandled rejection:", e));

async function main() {
  await migrate();
  const [{ count }] = await query<{ count: string }>("SELECT count(*) FROM restaurants");
  if (Number(count) === 0) {
    const n = await seed();
    console.log(`Seeded ${n.restaurants} restaurants and ${n.dishes} dishes.`);
  }
  const server = createApp().listen(config.port, () => console.log(`Twiggy Genie listening on :${config.port}`));

  // The host sends SIGTERM on every deploy: finish open requests, then leave.
  process.on("SIGTERM", () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref(); });
}

main().catch((e) => { console.error(e); process.exit(1); });
