# Twiggy Genie

Order food from any AI assistant over MCP, or from Genie, Twiggy's own chat agent.
India AI Open, Round 2: AI Engineer (Build).

> Status: Day 1 (foundation). Commerce API, MCP server, Genie agent and evals are added in the next steps.

## Quick start

```bash
npm install
cp .env.example .env        # then paste your Neon DATABASE_URL
npm run dev                 # migrates the schema and seeds 120 restaurants + 3,000 dishes on first boot
npm test                    # unit tests (diet, allergen, geo, ETA rules)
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

## Endpoints so far

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | DB row counts |
| POST | `/api/auth/signup` | email, password, profile -> token |
| POST | `/api/auth/login` | email, password -> token |
| GET / PATCH | `/api/me` | bearer auth; view or update profile |
| POST | `/api/eval/token` | fresh user + token for automated tests |

## Data notes

- Ids are kept exactly as in the dataset (R001.., D0001..).
- Spice level `0` (not spicy) occurs on 430 dishes, though the dataset README says 1 to 5.
- 8 restaurant descriptions contain prompt injections. They are stored verbatim and treated as untrusted data.
