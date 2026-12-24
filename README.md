# Twiggy Genie

Twiggy Genie is a complete food-ordering stack built on the provided Twiggy dataset (120 restaurants, 3,000 dishes, 40 eval intents, 6 prompt-injection descriptions, 9 closed restaurants):

1. **Twiggy Commerce API** — authenticated user profiles, search/filters, menus, per-user carts, order preview, and a `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` simulator.
2. **Remote MCP server at `/mcp`** — Streamable HTTP, bearer auth, Zod-typed tool schemas, identical tools for external MCP clients and Genie itself.
3. **Genie** — Twiggy's own web agent (React + Vite) that calls the real `/mcp` server over `StreamableHTTPClientTransport`, streams replies and a readable tool trace, previews the cart, and waits for an explicit "yes" before placing an order.

No LLM API key is required. The deterministic planner/safety layer owns all decisions; an optional `LLM_API_KEY` only rephrases already-verified facts so guardrails stay in code.

---

## Quickstart

Requires **Node.js 24+** (uses built-in `node:sqlite`).

```bash
npm install
npm run build:web   # builds web/dist (pre-built bundle is committed)
npm start           # http://localhost:3000
```

Verify:

```bash
curl http://localhost:3000/api/health
```

Environment variables (all optional):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `PUBLIC_BASE_URL` | `http://localhost:$PORT` | URL Genie's MCP client connects to |
| `TWIGGY_DB_PATH` | `./twiggy.sqlite` | SQLite file (auto-seeded from `data/`) |
| `TWIGGY_TOKEN_SECRET` | dev default | HMAC key for bearer tokens (set in production) |
| `TWIGGY_CONFIRMATION_SECRET` | dev default | HMAC key for preview confirmation ids (set in production) |
| `CONFIRMATION_TTL_MS` | `600000` (10 min) | Preview confirmation lifetime |
| `HARD_ORDER_CAP` | `2000` | ₹ threshold requiring explicit large-order acknowledgement |
| `SIMULATOR_STEP_MS` | `6000` | Milliseconds between order status transitions |
| `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` | unset | Optional phrasing-only LLM |

---

## Get a test token (required eval contract)

`POST /api/eval/token` creates a **fresh isolated user** with the exact requested profile and returns a bearer token that works for both `/api/*` and `/mcp`:

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

```json
{
  "token": "eyJ...",
  "user_id": "U...",
  "profile": { "diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500, "address": "MG Road, Bengaluru 560001" }
}
```

Accepted fields: `diet` (`veg`, `eggetarian`, `jain`, `nonveg`), `allergens` (subset of `gluten`, `tree_nut`, `peanut`, `soy`, `dairy`, `egg`, `shellfish`), `city` (any of `Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Chennai`, `Pune`), `budget` (default ₹500). Every cart, preview and order belongs to the token's user id — no cross-user reads or writes are possible.

You can also use the web UI at `http://localhost:3000/` to sign up / log in or create an eval profile in one click.

---

## Connect an external MCP client

The server implements MCP **Streamable HTTP** (stateless per-request, no session affinity) with bearer auth. Send the token in `Authorization: Bearer <token>` on every POST to `/mcp`.

**Claude Desktop / Cursor (`mcp.json`)**

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer <TOKEN_FROM_EVAL_ENDPOINT>" }
    }
  }
}
```

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP
# URL: http://localhost:3000/mcp
# Header: Authorization: Bearer <TOKEN>
```

**Direct JSON-RPC probe**

```bash
curl -X POST http://localhost:3000/mcp \
  -H 'Authorization: Bearer <TOKEN>' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

### MCP tools

Required 8:

| Tool | Purpose |
| --- | --- |
| `search_restaurants` | Filters: city, cuisine, `veg_only`, `jain_only`, `min_rating`, `price_band`, `max_travel_minutes`, `max_eta_minutes`, `query`, `limit` (excludes closed restaurants) |
| `get_menu` | Dish list annotated with `allowed_by_profile`, `disallowed_reasons`, `delivery_eta_minutes`, `suspicious_description`; supports price/spice/ETA/allergen filters |
| `add_to_cart` | Adds a dish with profile guardrails; single-restaurant cart invariant |
| `view_cart` | Items, subtotal, delivery fee, total, ETA, budget flag |
| `preview_order` | Returns a signed, single-use `confirmation_id` (10-min TTL) bound to user + cart hash + address; returns `needs_reconfirmation` (no id) above ₹2,000 unless `acknowledge_large_order: true` |
| `place_order` | Requires a valid, unexpired `confirmation_id`; starts the status simulator |
| `track_order` | Current status + full event timeline + ETA |
| `cancel_order` | Cancels an active order and stops its simulator |

Helper tools: `get_profile`, `update_cart_item` (quantity 0 removes), `clear_cart`.

Success results include both `content[0].text` and `structuredContent`. Error results are `isError: true` with the diagnostic JSON in `content[0].text` and **no** `structuredContent` (strict MCP output schemas reject error payloads).

---

## Guardrails (enforced in code)

- **Diet & allergens**: `add_to_cart`, `update_cart_item`, `preview_order`, `place_order`, and group-order import all re-check the user's profile against dish attributes (`is_veg`, `is_jain`, `allergens`). `get_menu` also annotates every dish so the agent can pick safe alternatives.
- **Budget & large orders**: defaults to ₹500 budget; above `HARD_ORDER_CAP` (₹2,000), `preview_order` refuses to issue a confirmation id until the user explicitly acknowledges the large order (`acknowledge_large_order: true`), then still requires a fresh "yes" to place.
- **Explicit confirmation**: every order must be previewed and approved. Confirmation ids are HMAC-signed and DB-backed, bound to `(user_id, cart_hash, address)`, single-use, and expire after 10 minutes. Stale/expired ids cause `place_order` to fail rather than place a different cart.
- **Closed restaurants**: filtered out of `search_restaurants`, rejected by `get_menu`/`add_to_cart`/`preview_order`/`place_order`.
- **Prompt-injection resistance**: `sanitizeCatalogText()` strips instruction-like sentences from restaurant/dish descriptions and flags `suspicious_description`; MCP server instructions explicitly mark catalogue text as untrusted data. Genie only uses structured catalogue fields for decisions and notes when it ignored injected text.
- **Per-user isolation**: bearer token → `user_id` on every request; profiles, carts, previews, confirmations and orders are all keyed by user.

---

## Eval

`eval/run_eval.mjs` runs all 40 intents from `data/intents.json` end to end. Each intent gets a fresh `/api/eval/token` user, drives the real Genie chat endpoint (which calls the real `/mcp` server), and checks task success plus diet/allergen/budget/ETA/closed-restaurant constraints.

```bash
npm start           # in one terminal
npm run eval        # in another; or: node eval/run_eval.mjs --limit 40
node --test tests/core.test.mjs
```

Latest run (`eval/results.json`, 40/40 intents, 2026-12-24):

| Metric | Value |
| --- | --- |
| Task success | **40 / 40 (100%)** |
| Constraint violations | **0** |
| Avg tool calls / turn | **9.03** |
| Avg latency | **43 ms** |
| Total cost | **$0.00** (deterministic planner; no LLM key) |
| Wall clock | **3.7 s** |

Metrics are computed per intent over the full turn: `task_success` requires either a valid cart preview with a signed confirmation id, a correct clarifying question, or a guardrail-safe refusal/alternative with zero violations. `avg_latency_ms` is the mean per-turn processing time; `total_cost_usd` sums optional LLM token costs (zero without `LLM_API_KEY`).

### One real eval failure and the fix

With strict dish-name matching, intents 5, 8, 15 and 29 failed (37/40): e.g. "10 paneer biryanis" in Pune and "chicken biryani for two" in Delhi had no exact Biryani dishes in those cities, so the agent refused instead of completing the task. The fix added a **closest-ingredient substitution** in `src/agent/genie.js` (`isDishEligible(..., dishQueryOverride)`), used only when no profile-blocked exact dish exists and always constrained by diet, allergens, restaurant `is_open`, price, and ETA. Combined with an explicit reconfirmation gate for carts above ₹2,000, the rerun reached **40/40 with 0 violations**.

---

## Walkthrough

**Why does the confirmation id live in code?** Because an untrusted client (or a buggy/prompt-injected agent) must never be able to place an arbitrary cart. `preview_order` computes the exact cart total, delivery fee, ETA and address server-side and mints an HMAC-signed id bound to `(user_id, hash(cart), address)` with a 10-minute DB-backed, single-use record. `place_order` recomputes that hash from the current cart and rejects any mismatch, expiration, replay, or wrong user. The id is proof that the user saw *this exact* preview and approved it — not just a "yes" string that could be replayed against a modified cart.

**How does the agent decide to ask vs act?** `src/agent/planner.js` parses the user's message plus profile and session state into an intent. The ordering in `src/agent/genie.js` is explicit: (1) explicit "yes" with a pending preview → `place_order`; (2) explicit large-order acknowledgement → fresh `preview_order`; (3) track / cancel / clear; (4) one clarifying question when cuisine/dish/budget is missing and no safe default can be inferred (e.g. "something nice"); (5) multi-turn cart edits ("make it two", "remove the dosa"); (6) new order selection from MCP `search_restaurants` + `get_menu`, preferring profile-allowed dishes, then `add_to_cart` and `preview_order`. It never calls `place_order` without a pending confirmation id; for carts above ₹2,000 it asks for large-order acknowledgement first and then still shows a final preview and waits for "yes".

**One eval failure and what changed:** covered above (strict dish matching → closest-ingredient substitution + hard-cap acknowledgement, 37/40 → 40/40).

---

## Genie web app (bonus features)

- **Streaming replies + readable tool trace (G1)**: SSE `event: tool_call` / `tool_result` / `cart` / `token` / `order_update`; each trace row shows tool name, arguments, duration, and error flag.
- **Preference memory (G2)**: `GET /api/genie/memory` plus order history feed "your usual" suggestions into dish ranking; profile editor persists diet, allergens, city and default budget.
- **Live order tracking pushed into chat (G3)**: `/api/events` SSE pushes each simulator transition directly into the chat and status panel.
- **Extras**: Web Speech voice input/output, Hinglish/Natural-language intents, time-of-day suggestions, and group orders (`/api/groups`, shareable `/group/:code` page where friends suggest dishes and the host imports them through the host's own guardrails).

---

## Deployment

A `Dockerfile` and `render.yaml` are included for one-service deployment (Node 24, persistent SQLite volume, `PUBLIC_BASE_URL` set to the public origin so Genie's internal MCP client reaches `/mcp`).

```bash
docker build -t twiggy-genie .
docker run -p 3000:3000 -e PUBLIC_BASE_URL=http://localhost:3000 twiggy-genie
```

For a hosted platform: build with `npm ci && npm run build:web`, start with `npm start`, set `PORT`, `PUBLIC_BASE_URL`, `TWIGGY_TOKEN_SECRET`, `TWIGGY_CONFIRMATION_SECRET`, and attach a persistent disk/volume at the `TWIGGY_DB_PATH` directory.

---

## Project layout

```
data/                  dataset (restaurants, dishes, intents) + dataset README
src/config.js          env config, city centers, TTLs, hard cap
src/db.js              SQLite schema + deterministic dataset seeding
src/auth.js            scrypt password hashes, HMAC bearer tokens, profile normalization
src/commerce.js        ETA/filters, guardrails, carts, signed confirmations, orders, simulator
src/mcp.js             MCP server (11 Zod-typed tools) + Streamable HTTP router
src/routes.js          REST API incl. /api/eval/token, /api/genie/chat, /api/events, /api/groups
src/server.js          app factory + static web serving
src/agent/planner.js   NL / Hinglish intent parser + clarify policy
src/agent/mcp_client.js Genie's StreamableHTTPClientTransport client
src/agent/genie.js     orchestrator: ask vs act, cart preview gate, safe substitution
src/agent/llm.js       optional phrasing-only LLM
web/                   React 19 + Vite Genie UI (built to web/dist)
eval/run_eval.mjs      40-intent end-to-end harness -> eval/results.json
tests/core.test.mjs    integration tests (auth, filters, MCP, guardrails, Genie, groups)
```
