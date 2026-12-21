import fs from "node:fs";
import path from "node:path";
import { pool } from "./db";

export async function migrate() {
  // Works from src/ (tsx) and from dist/ (compiled), without a copy step.
  const file = [path.join(__dirname, "schema.sql"), path.join(__dirname, "..", "src", "schema.sql")]
    .find((f) => fs.existsSync(f));
  if (!file) throw new Error("schema.sql not found");
  const sql = fs.readFileSync(file, "utf8");
  await pool.query(sql);
}

if (require.main === module) {
  migrate()
    .then(() => { console.log("Migration complete."); return pool.end(); })
    .catch((e) => { console.error(e); process.exit(1); });
}
