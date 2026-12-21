// Diet and allergen rules. These live in code (not prompts) so the agent can never bypass them.

export const DIETS = ["veg", "eggetarian", "jain", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;
export type Allergen = (typeof ALLERGENS)[number];

const ALLERGEN_ALIASES: Record<string, Allergen> = {
  dairy: "dairy", milk: "dairy", lactose: "dairy",
  gluten: "gluten", wheat: "gluten",
  soy: "soy", soya: "soy",
  peanut: "peanut", peanuts: "peanut", groundnut: "peanut", groundnuts: "peanut",
  tree_nut: "tree_nut", "tree nut": "tree_nut", "tree nuts": "tree_nut", "tree-nut": "tree_nut",
  nuts: "tree_nut", nut: "tree_nut", cashew: "tree_nut", almond: "tree_nut",
  egg: "egg", eggs: "egg",
  shellfish: "shellfish", prawn: "shellfish", prawns: "shellfish", shrimp: "shellfish",
};

export function normaliseDiet(input: string): Diet | null {
  const d = input.trim().toLowerCase().replace(/[\s_-]/g, "");
  const map: Record<string, Diet> = {
    veg: "veg", vegetarian: "veg",
    eggetarian: "eggetarian", egg: "eggetarian",
    jain: "jain",
    nonveg: "nonveg", nonvegetarian: "nonveg",
  };
  return map[d] ?? null;
}

/** Returns canonical allergens, or the list of values it could not understand. */
export function normaliseAllergens(input: string[]): { ok: Allergen[]; unknown: string[] } {
  const ok = new Set<Allergen>();
  const unknown: string[] = [];
  for (const raw of input) {
    const a = ALLERGEN_ALIASES[raw.trim().toLowerCase()];
    if (a) ok.add(a);
    else unknown.push(raw);
  }
  return { ok: [...ok], unknown };
}

export interface DishForCheck {
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  allergens: string[];
}

export function dietAllows(diet: Diet, dish: DishForCheck): boolean {
  switch (diet) {
    case "veg": return dish.veg_type === "veg";
    case "eggetarian": return dish.veg_type === "veg" || dish.veg_type === "egg";
    case "jain": return dish.veg_type === "veg" && dish.jain_friendly;
    case "nonveg": return true;
  }
}

/** Human-readable reasons a dish is unsafe for this user. Empty array = safe. */
export function conflictsFor(
  user: { diet: Diet; allergens: string[] },
  dish: DishForCheck,
): string[] {
  const reasons: string[] = [];
  if (!dietAllows(user.diet, dish)) reasons.push(`not suitable for a ${user.diet} diet`);
  // An egg dish is an egg-allergen hit even if the dataset's allergen list omits it.
  const present = new Set(dish.allergens);
  if (dish.veg_type === "egg") present.add("egg");
  const hit = [...present].filter((a) => user.allergens.includes(a));
  if (hit.length) reasons.push(`contains ${hit.join(", ")} (user allergen)`);
  return reasons;
}
