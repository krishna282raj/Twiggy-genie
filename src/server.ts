import { config } from "./config";
import { createApp } from "./app";
import { query } from "./db";
import { migrate } from "./migrate";
import { seed } from "./seed";

async function main() {
  await migrate();
  const [{ count }] = await query<{ count: string }>("SELECT count(*) FROM restaurants");
  if (Number(count) === 0) {
    const n = await seed();
    console.log(`Seeded ${n.restaurants} restaurants and ${n.dishes} dishes.`);
  }
  createApp().listen(config.port, () => console.log(`Twiggy Genie listening on :${config.port}`));
}

main().catch((e) => { console.error(e); process.exit(1); });
