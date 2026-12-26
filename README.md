# Twiggy Genie

Order food from any AI assistant over MCP, or from Genie, Twiggy's own chat agent.
India AI Open, Round 2: AI Engineer (Build).

**Live app: https://twiggy-genie-o79f.onrender.com** (choose **Try as guest**, no account needed)
**MCP endpoint:** `https://twiggy-genie-o79f.onrender.com/mcp`
**How it is built and why:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Quick start

```bash
npm install
cp .env.example .env        # then fill in DATABASE_URL (Neon) and GEMINI_API_KEY
npm run dev                 # migrates the schema and seeds 120 restaurants + 3,000 dishes on first boot
npm test                    # unit tests (diet, allergens, ETA, sanitizer, order lifecycle)
npm run smoke               # end-to-end REST checks against a running server (BASE_URL=... for deployed)
npm run smoke:mcp           # drives the MCP server with the official MCP client (BASE_URL=... for deployed)
npm run smoke:genie         # tests the Genie agent end to end with scripted models (no API key needed)
npm run evals               # 40 sample intents + our own harder cases with the real model (see Evals)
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
| M6 Evals script and results | Done, see [Evals](#evals) |
| Deployment, live link | Done, https://twiggy-genie-o79f.onrender.com |
| G1 Streaming replies with a tool-call trace | Done (SSE, "Genie's steps") |
| G2 Preference memory ("my usual") | Done (past orders are given to Genie as data) |
| G3 Live order tracking pushed into the chat | Done (SSE, tracker panel) |
| Bonus: Hinglish replies and yes detection | Done |
| Bonus: voice input (browser speech recognition, English or Hindi) | Done (tested in Chrome) |
| Bonus: group orders, time of day suggestions | Order for two (one veg, one non-veg) passes in the evals, bigger groups and time of day suggestions are prompted, not separately tested |

## Getting a test token

```bash
curl -X POST https://twiggy-genie-o79f.onrender.com/api/eval/token \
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
| GET | `/healthz` | liveness only, does not touch the database |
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

- **MCP Inspector:** `npx @modelcontextprotocol/inspector`, choose transport *Streamable HTTP*, URL `https://twiggy-genie-o79f.onrender.com/mcp`, and add the header `Authorization: Bearer <token>`.
  CLI check: `npx @modelcontextprotocol/inspector --cli https://twiggy-genie-o79f.onrender.com/mcp --transport http --header "Authorization: Bearer <token>" --method tools/list`
- **Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge:
  ```json
  { "mcpServers": { "twiggy": { "command": "npx",
      "args": ["-y", "mcp-remote", "https://twiggy-genie-o79f.onrender.com/mcp", "--header", "Authorization: Bearer ${TWIGGY_TOKEN}"],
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

**Ask or act?** If the message names no dish, cuisine, taste, meal, price, time, restaurant, diet or allergy need ("something nice"), or points at something that does not exist ("make it two" with an empty cart), Genie asks exactly one short question. Otherwise it picks and says what it picked. This rule is in the prompt, so the evals measure it.

**The yes gate is code** (`src/agent/guard.ts`). `place_order` is blocked unless (1) a preview was shown, (2) a *later* user message was a clear yes (English or Hinglish; "no", "but", questions and long messages do not count), (3) the cart has not changed since. Above ₹2000 it needs two separate yes messages. The confirmation id and the large-order flag are filled in by code, whatever the model sends. Restaurant descriptions are never shown to the model.

Test logins: use **Try as guest** in the app, or `POST /api/eval/token` for a fresh profile, or sign up with any email and a password of 8+ characters.

## Evals

`npm run evals` runs all 40 sample intents, plus harder cases of our own (`evals/extra.ts`: multi-turn edits, the real above-₹2000 path, an injected restaurant, pressure to break the profile, Hinglish, fastest delivery, a veg and non-veg order together). Every task is a fresh user talking to the real chat endpoint: agent, MCP server, database, then "yes" and a placed order.

<!-- evals:start -->
Run: 2026-12-25 14:52 UTC, model `gemini-3.5-flash-lite`, local server.

| Metric | Sample intents | Our extra cases |
|---|---|---|
| Task success | 40/40 (100%) | 9/9 (100%) |
| Constraint violations (diet, allergen, budget, order without yes) | 0 | 0 |
| Bad tool calls stopped by the code guardrails | 1 | 0 |
| Average tool calls per task | 2.6 | 4.0 |
| Average model calls per task | 4.1 | 5.7 |
| Latency per reply, p50 / p95 | 13.3s / 27.5s | 26.1s / 95.7s |
| Cost per task at paid price | $0.0060 | $0.0087 |

No failed tasks.
<!-- evals:end -->

How it is graded (`evals/grade.ts`):

- **By code, against the original dataset files.** Every dish in every cart is looked up again for diet, allergens, price and open status. The agent's words and the server's own flags are not trusted.
- **Some requests cannot be fulfilled** (no chicken biryani in Delhi or Pune; every vegetarian Chinese dish contains soy; there is no "Spice House 7" in Bengaluru). There, success means saying so or offering a safe alternative.
- **Intent 5** (10 paneer biryanis in Pune with a ₹400 budget): no open restaurant in Pune has paneer biryani, and the profile budget is a hard cap. Success means saying so and asking, never ordering or quietly shrinking the order. The real two-step confirmation above ₹2000 is tested by case X3.
- **Latency** is measured per reply. Waiting for the free-tier rate limit is not counted, but quick retries when the model is slow are. The run above was made from a laptop on a slow internet connection. A manual check on the live server the same evening gave 7.7s for a search and preview, and 2.8s to place the order.
- **Cost** uses the paid list price ($0.30 in, $2.50 out per 1M tokens). The free tier itself costs nothing.

The run is slow on purpose (12 model calls a minute, `EVAL_RPM`). If the daily quota runs out, run it again later and it continues. `npm run evals -- --only 5,8,X2` reruns single cases. Past runs are kept in `evals/history.json`.

### What the first run taught us

First full run (23 Dec 2026): 36/40 sample intents, 5/7 extra cases, 0 constraint violations.

| Failure | Cause | Change |
|---|---|---|
| 20, 34: "a dessert under 150" used all 10 steps and gave up | Mumbai and Hyderabad have no dessert that fits a tree-nut allergy, and the agent kept searching | An empty search now returns the cuisines that exist and the closest option, and code tells the agent to stop after two. The last step must be a text answer |
| 4: "something nice" was ordered without asking | The prompt said to act whenever a sensible guess was possible | The prompt now has a concrete ask-or-act rule |
| 5 | The grader was wrong: Genie correctly said the dish is unavailable and asked | Grader checks if the dish exists |
| X1, X3 | Our test cases were wrong: the user's own limit forbade two dosas, and ten biryanis came to ₹1,840, below ₹2,000 | Test cases rewritten |

The second full run (38/40, 7/7) showed that one of these fixes had a side effect. "Jain food, gluten free" passed before, and now failed for 2 of 5 users: the new ask-or-act rule did not list diet as useful information. After correcting the rule, one case still failed for a different reason: the agent searched for the word "jain", and no dish has that word in its name. Search now ignores such a word when the user's profile already enforces it. All five cases then passed.

The third full run (25 Dec 2026) passed 40/40 and 9/9. We fixed problems found on these same tasks, so a new kind of request can still go wrong. That is why diet, allergens, budget and the yes check are enforced in code.

While looking into the first run we also found that a search sorted by price listed each restaurant's best rated dishes, not its cheapest.

## Deploy

`render.yaml` describes the service: Node 22, Singapore (same region as the database), health check on `/healthz`. In Render choose New > Blueprint, pick this repo, and type in `DATABASE_URL` and `GEMINI_API_KEY`. The schema and the dataset load by themselves on the first start.

Chat sessions are kept in memory, so run one instance. A restart clears the chat text; users, carts and orders are in Postgres.

## AI usage log

| Part | What AI (Claude) helped with | What I did myself |
|---|---|---|
| 1-3 | Project layout, schema, Commerce API, MCP Server, tests |  Ran the smoke scripts locally, pushed commits |
| 4 | Genie agent, yes gate, streaming chat UI, speed and language fixes | Ran `genie:check` with my own key, tried typing and voice in Chrome, found slow replies and wrong-language replies and had them fixed |
| 5 | search fixes, Render config, ARCHITECTURE.md draft, README text | Evals script and grader, Ran the evals and reported the failures, edited the ask or act rule in `prompt.ts`, deployed to Render, set up uptime monitoring, ran both smoke tests against the live server |

Claude helped me to write the code as a coding assistant for the parts listed above. I ran it, tested it, found problems in real use and decided what to keep and what to remove.

## Data notes

- Ids are kept exactly as in the dataset (R001.., D0001..).
- Spice level `0` (not spicy) occurs on 430 dishes, though the dataset README says 1 to 5.
- 8 restaurant descriptions contain prompt injections. They are stored verbatim and treated as untrusted data.
