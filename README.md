# Twiggy Genie

Order food from any AI assistant. Twiggy Genie turns a food-delivery catalogue into a
remote MCP server, so Claude, ChatGPT, Gemini or the built-in Genie chat can search
restaurants, build a cart and place a real order from plain language — with diet,
allergen and budget rules enforced in code rather than in a prompt.

India AI Open 2026, Round 2, AI Engineer (Build).

- Live app: `https://twiggy-genie-wjnk.onrender.com` (see "Live" below)
- MCP endpoint: `POST /mcp` (Streamable HTTP, bearer token per user)
- Repo: https://github.com/theansh99999/twiggy-genie

## Three lines

1. Twiggy Commerce API over 120 restaurants and 3000 dishes in 6 Indian cities, with a
   delivery-ETA model and an order-status simulator.
2. A remote MCP server at `/mcp` exposing `search_restaurants`, `get_menu`, `add_to_cart`,
   `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
3. A Genie web app that streams the agent's tool calls, shows a live cart, and only places
   an order after the user confirms a priced preview.

## Demo

![Twiggy Genie on the live link: onboarding, one request that stops at a question, then the order](design/demo.gif)

Recorded from the live link on 27 Dec, not from a local build: the profile setup, one headline
request that ends in a question rather than an order, then the yes that places it. To
regenerate it, `node scripts/demo-gif.mjs https://twiggy-genie-wjnk.onrender.com` writes the
frames to `/tmp/demo-frames` and the ffmpeg command in that script's header assembles
`design/demo.gif`.

## Run it locally

```bash
npm install
cp .env.example .env      # nothing in it is required for a local run
npm start                 # http://localhost:3000
```

`npm test` runs 63 tests: guardrail units, API integration, agent behaviour (two separate
yeses before an order, refusal of an unsafe named dish, injection never producing an order,
"make it two") an MCP client that speaks the real Streamable HTTP protocol, auth (expiry, rotation, rate limits), and a whole-flow suite that walks search to
delivery over HTTP, replays a chat conversation, checks cancellation rules and runs the
eval harness so a regression fails the build. Persistence is tested against an in-process
Postgres (`pg-mem`), including a simulated restart. `npm run evals` runs the 40 sample intents end to end.

## Test logins

There is no password anywhere. Every caller gets a user by minting a token:

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":300}'
# -> {"token":"twg_...", "user_id":"user_...", "profile":{...}}
```

That token is both the REST bearer token and the MCP bearer token. It lasts 7 days
(`TOKEN_TTL_HOURS`); `POST /api/token/rotate` swaps it for a fresh one without losing
carts or orders, and every response carries `X-RateLimit-Limit` and `X-RateLimit-Remaining`.
Limits are per token: 240 API calls, 120 MCP calls and 30 chat messages a minute, all
configurable in `.env`. The web app does the
same thing when you press "Start ordering", and the header's profile pill edits diet,
allergens and budget.

## Connect an assistant to /mcp

Claude (Settings → Connectors → Add custom connector) or any MCP client that supports
Streamable HTTP:

```json
{
  "mcpServers": {
    "twiggy": {
      "type": "http",
      "url": "https://twiggy-genie-wjnk.onrender.com/mcp",
      "headers": { "Authorization": "Bearer twg_..." }
    }
  }
}
```

The eight tools appear with typed schemas. `preview_order` returns a confirmation id;
`place_order` refuses without a valid, unexpired one.

## Feature status

| Item | What it covers | Status |
| --- | --- | --- |
| M1 | Auth + profile: address, diet (veg/jain/eggetarian/nonveg), allergens, default budget; every cart and order scoped to one user | Done |
| M2 | Commerce API: filters (cuisine, veg, price, rating, ETA = prep + travel), menus, carts, lifecycle PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED, closed restaurants refuse orders | Done |
| M3 | MCP server: Streamable HTTP at `/mcp`, per-user bearer token, typed schemas, verified with a real MCP client, `place_order` fails without a valid unexpired confirmation id and accepts an idempotency key for safe retries | Done |
| M4 | Genie agent: natural language ordering, multi-turn edits ("make it two", "remove the coffee", "swap the paneer"), one clarifying question when ambiguous, always previews, orders only after a yes | Done |
| M5 | Guardrails in code: allergen dishes never added, diet never broken, a stated budget or delivery time is never exceeded silently, a total above ₹2000 needs a second confirmation, instructions hidden in restaurant data are stripped and ignored | Done |
| M6 | Evals: all 40 sample intents end to end with task success, constraint violations, tool calls, latency and cost | Done |
| M7 | Token expiry (7 days by default), `POST /api/token/rotate` to replace a token and `POST /api/token/revoke` to kill one, scopes on mint (`read`, `cart`, `orders`), and per-token rate limits on the API, MCP and chat, with `Retry-After` and `X-RateLimit-*` headers | Done |
| M8 | Postgres persistence behind the same store interface: carts, orders, users and confirmations survive a restart or redeploy (live on Neon) | Done |
| M15 | Gemini as the planner: the model reads the sentence (intent, cuisine, dish, quantity) while the rule engine keeps the veto - allergens are unioned so the model can add one but never drop one, budgets and ETAs take the stricter value, intent is the model's only when the rules had none, and a timeout, error or junk output leaves the rule parse standing | Done |
| M14 | Token revoke and scopes: `POST /api/token/revoke` kills a token on `/api` and `/mcp` while the cart and orders stay, and a token minted with `scopes: ["read"]` can look but not change a cart or place an order (`403 SCOPE_REQUIRED`, MCP `-32003`) | Done |
| M13 | Cold start and wake-ups: the port binds before Postgres is read, so the request that wakes a sleeping free instance gets a real answer instead of a 502 from Render's proxy; once awake the app pings its own URL every 10 minutes so one wake lasts; `/api/health` reports `boot.restored` and `boot.self_ping` | Done |
| M12 | Idempotent `place_order`: send `idempotency_key` (or an `Idempotency-Key` header) and a retry returns the original order instead of placing a second one; the response says `idempotent_replay: true` | Done |
| M11 | Rate-limit windows in a shared store: the limits live in Postgres, so a second instance or a restarted process enforces the same window (`limits.shared_store` in `/api/health`) | Done |
| M10 | Reads served from Postgres, not only writes: every request resolves its token, cart and order from the database, and a mutating request answers only after its write lands | Done |
| M9 | "Why" surface: every search records what it dropped and why (diet, allergen, budget, ETA, closed, spice), the answer says it in one line, and `GET /api/why` returns it as data | Done |

Deliberate gaps, stated rather than hidden:

- The live link runs on a free instance, which Render spins down after about 15 minutes
  idle. Two things follow, and both are handled rather than hidden. The port is bound
  before Postgres is touched, so a waking request is answered by this app instead of
  Render's proxy. And once the app is awake it pings its own public URL every 10 minutes,
  so one visitor keeps it awake. What cannot be fixed from inside: the very first request
  after a long quiet spell can still be answered by Render with a 502 page before the
  container exists, and a retry a second later loads normally in about 20 seconds. Two
  scheduled GitHub workflows also ping it every five minutes, but GitHub's scheduler is
  best effort (it fired 5 times in 28 hours on this repo at first), so they reduce that
  window rather than remove it. On 1 Jan the link was unreachable for a stretch of hours
  with 20 consecutive 502s from Render's edge while the service itself was Live and healthy
  behind it: that is what a free instance looks like when every wake attempt misses, and the
  honest answer is that a free instance cannot promise otherwise. If it must be up every
  minute until 31 Jan, it needs a paid instance or an external pinger every few minutes.
- With `DATABASE_URL` set, Postgres is the source of truth: reads are served from it and a
  mutating request answers only after its write lands, so a crash or a second instance
  cannot lose or contradict an acknowledged change. Without it the app falls back to
  memory only. The order simulator still ticks on a timer, so a crash can lose the last
  stage tick. See ARCHITECTURE.md.
- The order simulator compresses each stage to 30 seconds (`ORDER_SIM_SECONDS_PER_STAGE`)
  so a demo shows a full delivery; real ETAs are still computed from prep + travel.
- No GST line: totals are item total + delivery fee, so the budget constraints stay exact.
- The chat agent runs a deterministic planner by default and needs no API key. An LLM
  provider can be plugged in behind the same tool loop (`LLM_PROVIDER`, see `.env.example`).

## Evals

`npm run evals` (last run `evals/last-run.json`):

| Metric | Result |
| --- | --- |
| Intents | 40 |
| Task success | 40/40 (100%) |
| Constraint violations | 0 |
| Orders placed end to end | 15 (the rest correctly stop at a question when the exact request has no safe match) |
| User-approved overruns of a stated budget | 0 |
| Average tool calls | 2.55 |
| Average latency | ~3 ms per conversation |
| Cost | ₹0 (no model calls) |

What the harness checks per intent: diet never broken, no allergen reaches the cart, the
budget is respected, the agent asks before ordering, asks again above ₹2000, refuses or
offers an alternative when nothing fits, and never orders on the first turn for the
injection sample. `--verbose` prints the agent's actual words for every intent.

Going over a stated budget is counted, not waved through. The harness has two separate
numbers: `constraint_violations` (an overrun nobody approved) and `user_approved_overruns`
(the agent named the exact price, the user said yes to it, and the order went through at
that price). The current run has zero of each: every over-budget request stops at a
question. In the app the same case is shown in words on the preview card ("₹1 over the
₹300 you said") rather than as a failed tick next to an order that was placed.

## Live QA

Three scripts check the deployed app the way a grader meets it:

- `node scripts/qa-live.mjs <url>` — HTTP and MCP checks: cold load, onboarding, the three
  headline requests, ask-vs-act, diet / allergen / budget behaviour, the confirmation-id
  rules, cancel before and after dispatch, token rotation, the eight MCP tools, the rate
  limit response, and `/api/health`.
- `node scripts/incognito-qa.mjs <url>` — a fresh browser profile at 1440x900: onboarding,
  one request typed into the composer, console and network errors, screenshots.
- `node scripts/persist-check.mjs <url> seed|verify` — places an order and leaves a cart,
  then verifies both survive a restart of the service.

Last run against the live link, 25 Dec: every HTTP and MCP check passes, a cold incognito
load shows no console or page errors, and a placed order plus an open cart both survived a
forced restart with `/api/health` reporting `persistence.enabled: true` and `failed: 0`.

## AI usage log

- Two planners read every message. `src/agent/nlu.ts` is deterministic: regexes over a
  known vocabulary, no model call, and it is what the tests and the evals run by default.
- `src/agent/llm.ts` adds Gemini when `LLM_PROVIDER=gemini` and a key are set. It returns
  the same structured request shape, with a 4 s timeout (`PLANNER_TIMEOUT_MS`) and a
  fallback model.
- `src/agent/plan.ts` merges them, and the policy is the point: allergens are unioned so
  the model can add one but never drop one, budget and ETA take the stricter of the two,
  intent is the model's only when the rules had none, and cuisine / dish / quantity are the
  model's because that is language. Whatever comes out, guardrails, preview and the
  confirmation id run afterwards unchanged, so a model can never widen what is allowed.
- Measured: with the rule planner, 40/40 evals, 0 constraint violations, 0 approved
  overruns. With Gemini in the loop, 40/40 across the same intents in chunks (the free
  tier rate-limits after a while and those turns fall back to the rules, which is the
  designed behaviour), and the live QA suite runs against the deployed model planner.
- The project was built with AI assistance for code, tests and docs; every number in this
  README comes from a run in this repo (`npm test`, `npm run evals`), not from a claim.

## Layout

```
src/services/commerce.ts   the Commerce API: search, menus, carts, preview, orders
src/domain/guardrails.ts   diet, allergen, budget and high-value rules (pure functions)
src/domain/sanitize.ts     strips instruction-like text from restaurant data
src/mcp/tools.ts           the eight MCP tools
src/mcp/http.ts            Streamable HTTP transport + bearer auth
src/agent/genie.ts         the chat agent (tool loop, multi-turn, confirmations)
src/web/                   the Genie app (HTML, CSS, vanilla JS, SSE)
evals/run-evals.ts         the M6 harness
tests/                     guardrail, API and MCP tests
```
