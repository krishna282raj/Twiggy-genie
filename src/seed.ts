import fs from "node:fs";
import path from "node:path";
import { pool, tx } from "./db";
import { migrate } from "./migrate";

interface RestaurantRow {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
interface DishRow {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

const dataDir = [path.join(process.cwd(), "data"), path.join(__dirname, "..", "data")]
  .find((d) => fs.existsSync(path.join(d, "restaurants.json")))!;
const load = <T>(f: string): T => JSON.parse(fs.readFileSync(path.join(dataDir, f), "utf8"));

/** Idempotent: upserts by id, so ids (R001.., D0001..) stay exactly as the organisers' tests expect. */
export async function seed() {
  const restaurants = load<RestaurantRow[]>("restaurants.json");
  const dishes = load<DishRow[]>("dishes.json");

  await tx(async (c) => {
    await c.query(
      `INSERT INTO restaurants (id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band)
       SELECT * FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::text[],$6::float8[],$7::float8[],
                            $8::real[],$9::text[],$10::boolean[],$11::smallint[])
       ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, city=EXCLUDED.city, cuisine=EXCLUDED.cuisine,
         description=EXCLUDED.description, lat=EXCLUDED.lat, lng=EXCLUDED.lng, rating=EXCLUDED.rating,
         open_hours=EXCLUDED.open_hours, is_open=EXCLUDED.is_open, price_band=EXCLUDED.price_band`,
      [
        restaurants.map((r) => r.id), restaurants.map((r) => r.name), restaurants.map((r) => r.city),
        restaurants.map((r) => r.cuisine), restaurants.map((r) => r.description),
        restaurants.map((r) => r.lat), restaurants.map((r) => r.lng), restaurants.map((r) => r.rating),
        restaurants.map((r) => r.open_hours), restaurants.map((r) => r.is_open),
        restaurants.map((r) => r.price_band),
      ],
    );

    // Dishes in chunks; allergens passed as ';'-joined text to keep unnest() one-dimensional.
    const CHUNK = 500;
    for (let i = 0; i < dishes.length; i += CHUNK) {
      const d = dishes.slice(i, i + CHUNK);
      await c.query(
        `INSERT INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
         SELECT id,restaurant_id,name,veg_type,jain_friendly,spice_level,
                CASE WHEN al = '' THEN '{}'::text[] ELSE string_to_array(al, ';') END,
                price,prep_minutes,rating
           FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::boolean[],$6::smallint[],$7::text[],
                       $8::int[],$9::int[],$10::real[])
                AS t(id,restaurant_id,name,veg_type,jain_friendly,spice_level,al,price,prep_minutes,rating)
         ON CONFLICT (id) DO UPDATE SET restaurant_id=EXCLUDED.restaurant_id, name=EXCLUDED.name,
           veg_type=EXCLUDED.veg_type, jain_friendly=EXCLUDED.jain_friendly, spice_level=EXCLUDED.spice_level,
           allergens=EXCLUDED.allergens, price=EXCLUDED.price, prep_minutes=EXCLUDED.prep_minutes,
           rating=EXCLUDED.rating`,
        [
          d.map((x) => x.id), d.map((x) => x.restaurant_id), d.map((x) => x.name), d.map((x) => x.veg_type),
          d.map((x) => x.jain_friendly), d.map((x) => x.spice_level), d.map((x) => x.allergens.join(";")),
          d.map((x) => x.price), d.map((x) => x.prep_minutes), d.map((x) => x.rating),
        ],
      );
    }
  });
  return { restaurants: restaurants.length, dishes: dishes.length };
}

if (require.main === module) {
  migrate()
    .then(seed)
    .then((n) => { console.log(`Seeded ${n.restaurants} restaurants and ${n.dishes} dishes.`); return pool.end(); })
    .catch((e) => { console.error(e); process.exit(1); });
}
