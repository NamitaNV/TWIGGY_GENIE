# Twiggy Genie — Architecture

## System overview

```mermaid
flowchart LR
  subgraph Clients
    Web["Genie Web UI<br/>(React 19 / Vite)"]
    Ext["External MCP clients<br/>(Claude Desktop, Cursor, Inspector)"]
    Eval["Eval harness<br/>eval/run_eval.mjs"]
  end

  subgraph Server["Node 24 / Express 5 (single process)"]
    API["REST API /api/*<br/>auth, profile, catalog, cart, orders, events, groups"]
    Genie["Genie orchestrator<br/>planner → policy → safe substitution"]
    MCP["MCP server /mcp<br/>Streamable HTTP, 11 Zod-typed tools"]
    Commerce["Commerce domain<br/>ETA, filters, guardrails, carts, confirmations, simulator"]
    Bus["EventBus (in-process pub/sub)"]
    DB[("SQLite<br/>node:sqlite / WAL")]
  end

  Web -->|"/api/genie/chat (SSE)<br/>/api/events (SSE)"| API
  Web --> API
  Ext -->|"POST /mcp + Bearer"| MCP
  Eval -->|"/api/eval/token<br/>/api/genie/chat"| API
  API --> Genie
  Genie -->|"StreamableHTTPClientTransport<br/>POST /mcp + same Bearer"| MCP
  API --> Commerce
  MCP --> Commerce
  Commerce <--> DB
  API <--> Bus
  Genie <--> Bus
```

The key design constraint: **Genie has no privileged backdoor**. It connects to the exact same `/mcp` endpoint over `StreamableHTTPClientTransport` using the end user's bearer token, so external MCP clients and Genie are subject to identical schemas, authentication, and guardrails.

---

## Request lifecycle (natural-language order)

1. Browser sends `POST /api/genie/chat` with `Authorization: Bearer <token>`, `{message, session_id}` → SSE stream.
2. `requireAuth` resolves `user` + `profile` from the token (`sub`, `tv` against `users.token_version`).
3. `createGenie().handleTurn()` opens an MCP client for this turn and calls `view_cart` first.
4. `parseIntent(text, profile, session)` extracts constraints (diet, allergens, city, budget, ETA, spice, cuisine, dish query, quantity, edits) and a decision class.
5. Policy in `src/agent/genie.js` decides: confirm / large-order acknowledgement / track / cancel / clear / clarify / edit / new order.
6. For a new order: `search_restaurants` → `get_menu` (profile-annotated) → choose allowed dish → `add_to_cart` → `preview_order`.
7. Each MCP call emits `tool_call` and `tool_result` SSE events; cart-bearing results also emit `cart`. The reply streams as `token` events (G1).
8. Only after the user replies "yes" (or "confirm"/"place it") does Genie call `place_order` with `confirmation_id`. The simulator starts and pushes every status change via `/api/events` and the open chat stream (G3).

---

## Data model (`src/db.js`, SQLite via `node:sqlite`)

| Table | Key role |
| --- | --- |
| `users`, `profiles` | Identity (scrypt password hash, `token_version`), diet, allergens, city, lat/lng, default budget, address |
| `restaurants`, `dishes` | Seeded once from `data/restaurants.json` and `data/dishes.json`; ids preserved |
| `carts`, `cart_items` | One cart per `user_id`, one restaurant per cart (enforced in `addToCart`) |
| `confirmations` | Single-use HMAC-signed preview ids with `cart_hash`, `total`, `eta_minutes`, `expires_at`, `used_at` |
| `orders`, `order_events` | Order snapshots and immutable status timeline |
| `group_orders` | Bonus shareable group suggestions (code, host, `suggestions_json`) |

Seeding is idempotent and deterministic; tests use ephemeral DB paths via `createApp({dbPath})`.

---

## Domain calculations (`src/commerce.js`)

- **Distance / travel**: Haversine km between the user's city-center coordinates (`CITY_CENTERS` in `src/config.js`, overridable by profile lat/lng) and restaurant coordinates. `travel_minutes = max(4, round(km / 0.35))`.
- **Dish ETA**: `delivery_eta_minutes = travel_minutes + dish.prep_minutes`.
- **Delivery fee**: `min(60, 20 + round(km * 3))`.
- **Restaurant filters**: closed restaurants (`is_open = 0`) are always excluded; cuisine, veg/jain-only, rating, price band, travel time, and `max_eta_minutes` (using the restaurant's minimum dish ETA) are applied server-side.
- **Cart total**: `subtotal + delivery_fee`; `eta_minutes = max(dish ETA of items)`.

---

## Confirmation-id design (why it lives in code)

`preview_order` serializes the canonical cart `(restaurant_id, sorted [dish_id, quantity], address)` and hashes it with `TWIGGY_CONFIRMATION_SECRET`. It stores `(id, user_id, cart_hash, expires_at)` and returns:

```
confirmation_id = base64url(id).base64url(HMAC(secret, id|cart_hash|user_id|expires_at))
```

`place_order` verifies the HMAC, expiry (`CONFIRMATION_TTL_MS`, default 10 min), single-use `used_at`, `user_id` ownership, and that a freshly recomputed `cartHash` still matches. Any cart edit between preview and confirmation invalidates the id, and Genie re-previews instead of placing blindly. Above `HARD_ORDER_CAP` (₹2,000), `preview_order` returns `status: "needs_reconfirmation"` with no id unless `acknowledge_large_order: true` is passed; even then the final "yes" is still required.

---

## Guardrail layers

| Layer | Enforcement |
| --- | --- |
| Auth | Every `/api/*` (except health, signup, login, eval/token) and `/mcp` request requires a valid HMAC bearer token; user-scoped queries everywhere |
| Catalog | `sanitizeCatalogText()` strips imperative/role-hijack sentences and sets `suspicious_description`; MCP server instructions declare catalog text untrusted |
| Menu | `get_menu` annotates `allowed_by_profile` and `disallowed_reasons` plus delivery ETA |
| Cart & order | `checkDishAllowed` / `assertCartSafe` re-validate diet, allergens, open restaurant, and single-restaurant invariant on `add_to_cart`, `update_cart_item`, `preview_order`, `place_order`, and group import |
| Spending | Default budget used as task cap; `preview_order` requires explicit acknowledgement above ₹2,000 |
| Confirmation | Signed single-use id bound to user + cart hash + address + TTL |
| Agent | Deterministic planner/policy owns all decisions; optional `LLM_API_KEY` only rephrases already-verified reply text and cannot change tool calls |

Prompt-injection defenses do not rely on the model being obedient: even if injected text were followed, the cart/order guardrails would still reject unsafe or unconfirmed actions. Genie additionally tells the user when it removed instruction-like catalogue text.

---

## Agent decision policy (`src/agent/planner.js`, `src/agent/genie.js`)

Priority order in `handleTurn`:

1. **Confirm** (`yes`, `confirm`, `place it`) + valid pending preview → `place_order(confirmation_id)`.
2. **Large-order acknowledgement** when `awaitingHighTotal` → `preview_order(acknowledge_large_order: true)` → new final preview.
3. **Track / cancel / clear** intents → `track_order`, `cancel_order`, `clear_cart`.
4. **Clarify** with exactly **one** question when the request lacks a dish/cuisine/budget and no safe default is inferable ("something nice", ambiguous "make it two" on an empty cart).
5. **Multi-turn edit** (quantity changes, removal, swap) → `update_cart_item` / `clear_cart` + targeted `add_to_cart`, then fresh `preview_order`.
6. **New order**: score profile-allowed dishes from `get_menu` (dish match, cuisine, meal, spice, rating, ETA, price, order-history "usual" bonus) → `add_to_cart` → `preview_order` → show cart + address + ETA + "Say yes to place this order".

If no exact dish matches the request, `isDishEligible(..., dishQueryOverride)` allows a closest-ingredient substitution **only** when no profile-blocked exact dish exists, and always respects diet, allergens, budget/ETA, and `is_open`. Refusals include safe alternatives from the same city.

---

## Order simulator & streaming

`createOrderSimulator(db, onUpdate)` advances active orders through `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` every `SIMULATOR_STEP_MS`, writing an `order_events` row and calling `eventBus.publish(user_id, order)` on each step. `resumePending()` recovers timers after a restart. `GET /api/events` (SSE) and the open `/api/genie/chat` stream subscribe to the event bus so status updates appear in chat in real time. `cancel_order` stops the timer and records a `CANCELLED` event.

---

## Evaluation design (`eval/run_eval.mjs`)

For each of the 40 intents in `data/intents.json`:

1. Derive a deterministic eval profile (from the intent's diet/allergens/city/budget) and call `POST /api/eval/token`.
2. Send the intent text to `POST /api/genie/chat`, collecting all SSE events.
3. Verify task success against intent expectations (preview with valid confirmation id, correct clarifying question, or safe refusal/alternative) and assert **zero** constraint violations: no diet/allergen violations, no closed restaurant, ETA/price constraints honored, no `place_order` without confirmation.
4. Accumulate `toolCalls`, `latencyMs`, and `costUsd`; write `eval/results.json`.

`tests/core.test.mjs` complements this with direct integration tests (auth isolation E2E, ETA/filters/guardrails, MCP contract + confirmation expiry/replay + injection, Genie multi-turn/clarify/confirm, swap and group-order guardrails) using fast `SIMULATOR_STEP_MS=80` and ephemeral SQLite databases.

---

## Trade-offs

- **Deterministic planner instead of free-form tool-calling LLM**: guarantees 0 constraint violations, ~45 ms latency, $0 eval cost, and reproducible tests. An optional LLM can be enabled purely for phrasing; it can never invent a tool call or bypass guardrails.
- **Stateless MCP Streamable HTTP**: bearer token on every request means no server-side MCP sessions to coordinate, and Genie's own client is indistinguishable from an external client.
- **In-process event bus and simulator timers**: appropriate for a single-node deployment with a persistent SQLite disk; multi-instance scaling would move the event bus to Redis/pub-sub and the simulator to a job queue.
- **JSON token/signing secrets with dev defaults**: set `TWIGGY_TOKEN_SECRET` and `TWIGGY_CONFIRMATION_SECRET` in production.
