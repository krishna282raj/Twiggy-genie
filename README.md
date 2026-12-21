# Twiggy Genie

Order food from any AI assistant over MCP, or from Genie, Twiggy's own chat agent.
India AI Open, Round 2: AI Engineer (Build).

> Status: Day 2 (Commerce API). MCP server, Genie agent and evals are added in the next steps.

## Quick start

```bash
npm install
cp .env.example .env        # then paste your Neon DATABASE_URL
npm run dev                 # migrates the schema and seeds 120 restaurants + 3,000 dishes on first boot
npm test                    # unit tests (diet, allergens, ETA, sanitizer, order lifecycle)
npm run smoke               # end-to-end API checks against a running server (BASE_URL=... for deployed)
```

Local Postgres without SSL: set `DATABASE_SSL=false` in `.env`.

## Getting a test token

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tw_..."}
```

Each call creates a fresh user with that profile. Use the token as the MCP bearer token:
`Authorization: Bearer tw_...`

- `diet`: `veg` | `jain` | `eggetarian` | `nonveg`
- `allergens`: any of `dairy gluten soy peanut tree_nut egg shellfish`
- `city`: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune

## Endpoints

All `/api` routes except signup, login and eval token need `Authorization: Bearer <token>`.

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | DB row counts |
| POST | `/api/auth/signup`, `/api/auth/login` | email + password -> token |
| GET / PATCH | `/api/me` | view or update profile (diet, allergens, budget, address) |
| POST | `/api/eval/token` | fresh user + token for automated tests |
| GET | `/api/restaurants` | search: `cuisine veg max_price min_rating max_eta spice_min spice_max q sort limit include_closed` |
| GET | `/api/restaurants/:id/menu` | full menu; unsafe dishes marked with reasons |
| GET / DELETE | `/api/cart` | view / clear |
| POST | `/api/cart/items` | `{dish_id, qty, mode: "add" or "set", replace}` |
| PATCH / DELETE | `/api/cart/items/:dishId` | set quantity (0 removes) / remove |
| GET | `/api/orders`, `/api/orders/:id` | tracking (status is simulated) |
| POST | `/api/orders/:id/cancel` | allowed until OUT_FOR_DELIVERY |

Placing an order (preview, confirmation id, place) arrives with the MCP server.

## Rules enforced in code

- **Profile filters in search:** a dish conflicting with the user's diet or allergens never appears in search results.
- **Add to cart:** refused (422) for diet or allergen conflicts and (409) for closed restaurants. One restaurant per cart.
- **Budget and large orders:** the cart reports `over_budget` and `needs_extra_confirmation` (above Rs 2,000).
- **Untrusted text:** restaurant descriptions are sanitised; instruction-like sentences are removed and the record is flagged (`description_flagged`).
- **Open or closed:** a restaurant takes orders only when `is_open` is true. `open_hours` is shown for information only, so behaviour does not depend on the time of day.
- **ETA** = dish prep time + distance / 30 km/h, using the distance from the user's address.
- **Order status** is derived from elapsed time (PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED). `SIM_SPEED` (default 10) compresses time: a 30-minute order finishes in 3 minutes.

## Data notes

- Ids are kept exactly as in the dataset (R001.., D0001..).
- Spice level `0` (not spicy) occurs on 430 dishes, though the dataset README says 1 to 5.
- 8 restaurant descriptions contain prompt injections. They are stored verbatim and treated as untrusted data.
