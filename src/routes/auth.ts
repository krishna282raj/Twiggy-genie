import { Router } from "express";
import { z } from "zod";
import { query } from "../db";
import { hashPassword, issueToken, requireAuth, verifyPassword } from "../lib/auth";
import { ALLERGENS, DIETS, normaliseAllergens, normaliseDiet } from "../lib/diet";
import { CITY_CENTRES, normaliseCity } from "../lib/geo";

export const authRouter = Router();

// A profile as accepted by signup, profile update and the eval token endpoint.
// Diet / allergens / city are normalised (e.g. "vegetarian" -> "veg", "Bangalore" -> "Bengaluru").
const profileInput = z.object({
  name: z.string().min(1).max(80).optional(),
  city: z.string().min(1),
  address: z.string().min(1).max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  diet: z.string().min(1),
  allergens: z.array(z.string()).max(20).default([]),
  budget: z.number().int().positive().max(100000).default(500),
});

type Profile = {
  name: string; city: string; address: string; lat: number; lng: number;
  diet: string; allergens: string[]; budget: number;
};

function buildProfile(input: z.infer<typeof profileInput>): { profile?: Profile; error?: any } {
  const city = normaliseCity(input.city);
  if (!city) return { error: { error: "unsupported_city", supported: Object.keys(CITY_CENTRES) } };
  const diet = normaliseDiet(input.diet);
  if (!diet) return { error: { error: "invalid_diet", allowed: DIETS } };
  const al = normaliseAllergens(input.allergens);
  if (al.unknown.length) return { error: { error: "unknown_allergens", unknown: al.unknown, allowed: ALLERGENS } };
  const centre = CITY_CENTRES[city];
  return {
    profile: {
      name: input.name ?? "Twiggy User",
      city,
      address: input.address ?? `City centre, ${city}`,
      lat: input.lat ?? centre.lat,
      lng: input.lng ?? centre.lng,
      diet,
      allergens: al.ok,
      budget: input.budget,
    },
  };
}

async function insertUser(p: Profile, extra: { email?: string; passwordHash?: string; isEval?: boolean }) {
  const rows = await query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, city, address, lat, lng, diet, allergens, budget, is_eval)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [extra.email ?? null, extra.passwordHash ?? null, p.name, p.city, p.address, p.lat, p.lng,
     p.diet, p.allergens, p.budget, extra.isEval ?? false],
  );
  return rows[0].id;
}

// ---------- signup ----------
const signupBody = profileInput.extend({
  email: z.string().email().max(200),
  password: z.string().min(8).max(200),
});

authRouter.post("/auth/signup", async (req, res, next) => {
  try {
    const parsed = signupBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() });
    const { profile, error } = buildProfile(parsed.data);
    if (!profile) return res.status(400).json(error);

    const email = parsed.data.email.toLowerCase();
    const exists = await query("SELECT 1 FROM users WHERE email = $1", [email]);
    if (exists.length) return res.status(409).json({ error: "email_taken" });

    const id = await insertUser(profile, { email, passwordHash: hashPassword(parsed.data.password) });
    const token = await issueToken(id);
    res.status(201).json({ token, user: { id, email, ...profile } });
  } catch (e) { next(e); }
});

// ---------- login ----------
authRouter.post("/auth/login", async (req, res, next) => {
  try {
    const parsed = z.object({ email: z.string().email(), password: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid_body" });
    const rows = await query<{ id: string; password_hash: string | null }>(
      "SELECT id, password_hash FROM users WHERE email = $1", [parsed.data.email.toLowerCase()]);
    const row = rows[0];
    // Same error for unknown email and wrong password: no account enumeration.
    if (!row?.password_hash || !verifyPassword(parsed.data.password, row.password_hash)) {
      return res.status(401).json({ error: "invalid_credentials" });
    }
    res.json({ token: await issueToken(row.id) });
  } catch (e) { next(e); }
});

// ---------- profile ----------
authRouter.get("/me", requireAuth, (req, res) => {
  res.json({ user: req.user });
});

authRouter.patch("/me", requireAuth, async (req, res, next) => {
  try {
    const u = req.user!;
    const parsed = profileInput.partial().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() });
    // Merge onto the current profile, then re-validate the merged result.
    const merged = profileInput.safeParse({
      name: parsed.data.name ?? u.name, city: parsed.data.city ?? u.city,
      address: parsed.data.address ?? u.address, lat: parsed.data.lat ?? u.lat, lng: parsed.data.lng ?? u.lng,
      diet: parsed.data.diet ?? u.diet, allergens: parsed.data.allergens ?? u.allergens,
      budget: parsed.data.budget ?? u.budget,
    });
    if (!merged.success) return res.status(400).json({ error: "invalid_body" });
    const { profile, error } = buildProfile(merged.data);
    if (!profile) return res.status(400).json(error);
    await query(
      `UPDATE users SET name=$2, city=$3, address=$4, lat=$5, lng=$6, diet=$7, allergens=$8, budget=$9 WHERE id=$1`,
      [u.id, profile.name, profile.city, profile.address, profile.lat, profile.lng,
       profile.diet, profile.allergens, profile.budget]);
    res.json({ user: { id: u.id, email: u.email, ...profile } });
  } catch (e) { next(e); }
});

// ---------- eval token (required contract) ----------
// POST /api/eval/token {"diet": "...", "allergens": [...], "city": "...", "budget": 500}
//   -> creates a FRESH user with that profile -> {"token": "..."} usable as the MCP bearer token.
authRouter.post("/eval/token", async (req, res, next) => {
  try {
    const parsed = profileInput.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() });
    const { profile, error } = buildProfile(parsed.data);
    if (!profile) return res.status(400).json(error);
    const id = await insertUser({ ...profile, name: "Eval User" }, { isEval: true });
    res.json({ token: await issueToken(id) }); // 200: safest for external test harnesses
  } catch (e) { next(e); }
});
