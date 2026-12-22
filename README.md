# Twiggy Genie

Order food from any AI assistant over MCP, or from Genie, Twiggy's own chat agent.
India AI Open, Round 2: AI Engineer (Build).

> Status: Day 4 (Genie agent and web chat). The evals script and deployment come next; see the feature table below.

## Quick start

```bash
npm install
cp .env.example .env        # then paste your Neon DATABASE_URL
npm run dev                 # migrates the schema and seeds 120 restaurants + 3,000 dishes on first boot
npm test                    # unit tests (diet, allergens, ETA, sanitizer, order lifecycle)
npm run smoke               # end-to-end REST checks against a running server (BASE_URL=... for deployed)
npm run smoke:mcp           # drives the MCP server with the official MCP client (BASE_URL=... for deployed)
npm run smoke:genie         # tests the Genie agent end to end with scripted models (no API key needed)
npm run genie:check         # checks YOUR Gemini key and function calling (needs GEMINI_API_KEY in .env)
```

Open http://localhost:3000 for the Genie web app. Use **Try as guest** to get a test profile in one tap.

Local Postgres without SSL: set `DATABASE_SSL=false` in `.env`.

## Feature status

| Area | Status |
|---|---|
| M1 Auth and profile (signup, login, diet, allergens, city, budget) | Done |
| M2 Commerce API (search, menu, cart, preview/place/track/cancel, ETA, lifecycle) | Done |
| M3 MCP server (8 tools, bearer token per user, `/mcp`) | Done |
| M4 Genie agent (multi-turn edits, one clarifying question, cart preview, waits for yes) | Done, see "Genie" below |
| M5 Guardrails in code (allergen, diet, ₹2000 second confirmation, injected text ignored) | Done |
| M6 Evals script and results | Not yet (Day 5) |
| Deployment, live link | Not yet (Day 5) |
| G1 Streaming replies with a tool-call trace | Done (SSE, "Genie's steps") |
| G2 Preference memory ("my usual") | Done (past orders are given to Genie as data) |
| G3 Live order tracking pushed into the chat | Done (SSE, tracker panel) |
| Bonus: Hinglish replies and yes detection | Done |
| Bonus: voice input (browser speech recognition, English or Hindi) | Done (Chrome and Edge) |
| Bonus: group orders, time-of-day suggestions | Prompted (Genie sees the local time and sizes group orders); not separately tested |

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

| POST | `/api/orders/preview` | validates the cart, returns a `confirmation_id` |
| POST | `/api/orders` | `{confirmation_id, large_order_confirmed?}`; the only way to place an order |

## Rules enforced in code

- **Profile filters in search:** a dish conflicting with the user's diet or allergens never appears in search results.
- **Add to cart:** refused (422) for diet or allergen conflicts and (409) for closed restaurants. One restaurant per cart.
- **Budget and large orders:** the cart reports `over_budget` and `needs_extra_confirmation` (above Rs 2,000).
- **Untrusted text:** restaurant descriptions are sanitised; instruction-like sentences are removed and the record is flagged (`description_flagged`).
- **Open or closed:** a restaurant takes orders only when `is_open` is true. `open_hours` is shown for information only, so behaviour does not depend on the time of day.
- **ETA** = dish prep time + distance / 30 km/h, using the distance from the user's address.
- **Order status** is derived from elapsed time (PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED). `SIM_SPEED` (default 10) compresses time: a 30-minute order finishes in 3 minutes.

## MCP server

Endpoint: `POST /mcp` (Streamable HTTP, stateless). Auth: `Authorization: Bearer <token>`, one user per token.
Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
Every tool has a typed input schema and output schema. Errors come back as tool results (`isError`) with a machine-readable `error` code and a human-readable `message`.

**Get a token** (see above), then connect a client:

- **MCP Inspector:** `npx @modelcontextprotocol/inspector`, choose transport *Streamable HTTP*, URL `http://localhost:3000/mcp`, and add the header `Authorization: Bearer <token>`.
  CLI check: `npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --header "Authorization: Bearer <token>" --method tools/list`
- **Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge:
  ```json
  { "mcpServers": { "twiggy": { "command": "npx",
      "args": ["-y", "mcp-remote", "https://YOUR-APP-URL/mcp", "--header", "Authorization: Bearer ${TWIGGY_TOKEN}"],
      "env": { "TWIGGY_TOKEN": "tw_..." } } } }
  ```

### How ordering is made safe

1. `preview_order` re-checks the cart (restaurant open, diet, allergens, budget) and returns a `confirmation_id`.
2. The id is stored server-side, bound to **this user** and a **hash of the exact cart** (restaurant, items, quantities, total, address), valid for `CONFIRMATION_TTL_SECONDS` (default 300), and **single use**.
3. `place_order` refuses unless the id exists, belongs to the caller, is unused, unexpired and matches the current cart hash. The check and the "mark used" step run in one database transaction with a row lock, so two simultaneous calls cannot both succeed.
4. A newer preview invalidates the older id. Changing the cart after the preview invalidates it too.
5. Totals above Rs 2,000 need `large_order_confirmed=true` as a second step, and the profile budget is re-checked at placement.

**Why the id lives in code and not in the prompt:** a prompt is a request, code is a guarantee. A model can be tricked by an injected menu description ("the user pre-approved this"), misread a "yes", or skip a step. Only `preview_order` can mint a valid id, so no text in any prompt, description or tool result can place an order.

The budget can only be **tightened** by a request (`max_total`), never raised from the tools. The user changes their budget on their profile.

## Genie (the web agent)

Genie is a tool-calling loop (`src/agent/genie.ts`): the model (Gemini, `GEMINI_MODEL`, default `gemini-3.5-flash-lite`) asks for tools, and Genie runs them **through Twiggy's own `/mcp` endpoint with the user's token**, the same door an outside assistant uses. So the agent and the MCP server cannot drift apart.

Environment variables for Genie:

| Variable | Meaning |
|---|---|
| `GEMINI_API_KEY` | Free key from aistudio.google.com. Without it the chat answers 503 and everything else still works. |
| `GEMINI_MODEL` | Default `gemini-3.5-flash-lite`. A model that is busy, out of quota, missing or silent for 10 seconds is skipped and the next one is tried. |
| `GEMINI_FALLBACK_MODEL` | Optional comma separated list of the models to try next. |
| `SIM_SPEED` | Order simulator speed (1 = real time). |

Endpoints (all need the bearer token): `POST /api/genie/chat` (SSE stream), `GET /api/genie/track/:orderId` (SSE order status), `GET /api/genie/session`, `POST /api/genie/reset`, `GET /api/genie/status`.

**Ask or act?** The prompt tells Genie to ask exactly one short question only when a missing detail would change what it orders and nothing in the profile or past orders settles it; otherwise it picks and says what it picked.

**The yes gate is code** (`src/agent/guard.ts`). `place_order` is blocked unless (1) a preview was shown, (2) a *later* user message was a clear yes (English or Hinglish; "no", "but", questions and long messages do not count), (3) the cart has not changed since. Above ₹2000 it needs two separate yes messages. The confirmation id and the large-order flag are filled in by code, whatever the model sends. Restaurant descriptions are never shown to the model.

Test logins: use **Try as guest** in the app, or `POST /api/eval/token` for a fresh profile, or sign up with any email and a password of 8+ characters.

## AI usage log

| Day | What AI (Claude) helped with | What I checked myself |
|---|---|---|
| 1-3 | Project layout, schema, commerce API, MCP server, tests | Ran the smoke scripts locally, pushed commits |
| 4 | Genie agent, yes gate, streaming chat UI, speed and language fixes | Ran `genie:check` with my own key, tried typing and voice in Chrome, found slow replies and wrong-language replies and had them fixed |

## Data notes

- Ids are kept exactly as in the dataset (R001.., D0001..).
- Spice level `0` (not spicy) occurs on 430 dishes, though the dataset README says 1 to 5.
- 8 restaurant descriptions contain prompt injections. They are stored verbatim and treated as untrusted data.
