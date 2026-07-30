# Adobe Target Activity Monitor — Phase 1.5 Complete

Phase 1.5 is the pre-scheduler reliability pass. The tool now produces
trustworthy results on both **at.js** and **alloy.js (Adobe Experience
Platform Web SDK)** deployments, correctly distinguishes "didn't deliver"
from "selectors broken," and traverses shadow DOM + same-origin iframes
rather than silently reporting missing.

## What this tool does

1. User enters a live URL where Adobe Target is deployed.
2. Puppeteer loads the page (with retry + backoff) and intercepts all
   Adobe Target delivery calls — both **at.js** (`/rest/v1/delivery`) and
   **alloy.js** (`/ee/vN/interact`).
3. The tool waits for Target/alloy to actually render (at.js lifecycle
   events or alloy grace period) and scrolls the page so view-based
   activities fire too.
4. Activity definitions are fetched from Target's Admin API. Custom code
   is passed through the **deterministic** selector extractor.
5. Each selector is checked against the live DOM, including shadow DOM
   and same-origin iframes. Cross-origin iframes are flagged as
   unreachable rather than treated as failures.
6. The outcome is classified into one of six statuses. Only
   `DELIVERED_BUT_SELECTORS_MISSING` triggers an email alert.

## File layout

```
email.js                          # Express server, two routes
selectorExtractor.js              # CSS/JS selector extraction (pure, 0 deps)
deliveryResponseParser.js         # at.js + alloy.js response parsing (pure, 0 deps)
domChecker.js                     # Puppeteer: navigation, settling, DOM check
validationStatus.js               # Pure classifier: status + impact + alertable
qaUrl.js                          # QA parameter injection helper
tests/
  selectorExtractor.test.js       # 47 assertions
  deliveryResponseParser.test.js  # 52 assertions
  validationStatus.test.js        # 25 assertions
  qaUrl.test.js                   # 15 assertions
.env.example                      # Env var template
index.html                        # Single-page UI
README.md                         # This file
```

Total test coverage: **139 assertions, zero external dependencies**.

## Status taxonomy

Every validation now returns a structured status, not just a "passed/failed":

| Status | Impact | Alert? | Meaning |
|---|---|---|---|
| `DELIVERED_AND_HEALTHY` | No Issues | No | Activity delivered and all selectors present. |
| `DELIVERED_BUT_SELECTORS_MISSING` | Moderate or Critical | **Yes** | Activity delivered but selectors are missing. The alert-worthy case. |
| `NOT_DELIVERED` | Advisory | No | Activity didn't appear in delivery responses. Usually an audience or config issue — not a selector break. |
| `PARTIALLY_UNCHECKABLE` | Unknown | No | Missing selectors might be inside cross-origin iframes the tool can't inspect. |
| `NAVIGATION_FAILED` | Operational Issue | No | Couldn't load the page. Retried 3× with backoff. |
| `NO_CODE` | No Issues | No | Activity has no `<script>` or `<style>` content. |

This taxonomy eliminates the biggest source of false positives in the
previous version — where "activity didn't deliver" was conflated with
"selectors broken" and fired Critical alerts for both.

## at.js and alloy.js support — how it works

**Detection.** Every intercepted call is classified by URL first, then by
payload shape as a tiebreaker:
- `/rest/v1/delivery`, `/m2/*/mbox/`, `tt.omtrdc.net` → `at.js`
- `/ee/v1/interact`, `/ee/v2/interact`, `adobedc.net` → `alloy`
- Payload with `responseBody.handle[]` → `alloy`
- Payload with `responseBody.execute` or `prefetch` → `at.js`
- Otherwise → `unknown`

**Parsing.** Each implementation's response shape is handled in its own
parser (`parseAtJsResponse`, `parseAlloyResponse`). Alloy decisions from
non-Target providers (e.g. Adobe Journey Optimizer, which shares the
same `personalization:decisions` channel) are filtered out by checking
`scopeDetails.decisionProvider === "TGT"`.

**Settling.** at.js dispatches `at-content-rendering-succeeded` and
`at-request-succeeded` on `document`. The tool listens for either.
Per Adobe's own confirmation, alloy has no equivalent lifecycle event,
so for alloy the tool uses a bounded grace period after `networkidle2`.
Both strategies run simultaneously so pages with mixed implementations
just work.

## Prerequisite: the QA audience

Adobe Target activities only deliver to users matching their audience
rules. A headless checker running from a cloud IP rarely qualifies for
real-world audiences ("returning visitor from California on iOS"). The
fix is a standard industry pattern:

1. In Target UI, create an audience called something like
   `ActivityMonitor_QA` with a single rule:
   **URL parameter `at_qa_mode` equals `true`** (names are configurable).
2. For every activity you want monitored, add this audience as an
   **additional** qualifier — OR it with the real audience. Do NOT
   replace the real audience.
3. In `.env`, set `QA_PARAM_KEY=at_qa_mode` and `QA_PARAM_VALUE=true`.

The tool will automatically append `?at_qa_mode=true` to every URL it
visits. Real users who don't pass the parameter continue to see normal
targeting — no production leakage.

### Known limitations of this approach

- **Mutex groups**: if activities are in a mutual-exclusivity group, adding
  the QA audience doesn't override the mutex. One activity per group still
  wins.
- **Auto-Allocate / Auto-Target**: the QA audience gets the activity to
  deliver, but which *experience* you see is still ML-selected and may
  change between checks. Phase 2 will add per-activity experience overrides.
- **Activities with URL-based page delivery rules**: if an activity is
  scoped to a specific URL pattern, appending `?at_qa_mode=true` may shift
  the URL outside that pattern. In Target UI, use "URL contains" rather
  than "URL equals" for pages you want monitored.

### Alternative: per-activity QA URLs (Phase 2)

Adobe's Admin API exposes `createABActivityQA` and `createXTActivityQA`
endpoints that generate activity-specific QA URLs with encrypted
`at_preview_token` / `at_qa_mode` values. This avoids the setup burden
of adding a QA audience to every activity but requires calling the API
per monitored activity. It's scheduled for Phase 2 when we also build
per-activity monitoring configuration.

## Phase 1.5 fixes applied

- **at.js + alloy.js auto-detection and parsing.** The tool now works on
  both implementations without configuration. Detection is URL-first with
  payload-shape fallback for CNAME'd edges.
- **Correct settling.** at.js lifecycle events are listened for; alloy gets
  a bounded grace period (documented Adobe limitation). Scroll-to-bottom
  triggers view-based activities.
- **Status taxonomy.** Six distinct statuses replace the previous
  binary "Critical / Moderate / OK", eliminating the #1 false positive
  (conflating "didn't deliver" with "selectors broken").
- **Shadow DOM traversal.** `document.querySelector`, `getElementById`,
  and `getElementsByClassName` all recursively descend into shadow roots
  during the DOM check.
- **Same-origin iframe descent.** Puppeteer's `page.frames()` is used to
  check selectors inside same-origin iframes. Cross-origin iframes are
  flagged explicitly as unreachable.
- **Navigation retry with backoff.** `page.goto` gets 3 attempts with
  exponential backoff. Navigation failures become a dedicated
  `NAVIGATION_FAILED` status, never a selector-break alert.
- **Unresolved JS call detection.** The extractor now surfaces
  `document.querySelector(variable)`, template-literal interpolation,
  and string concatenation patterns as `Unresolved_JS_Calls` rather
  than silently skipping them. These appear in the UI and email so
  operators know where the blind spots are.
- **QA parameter injection.** Configurable env vars automatically append
  the QA parameter to every navigation — or skip it gracefully when not
  configured.

## Phase 1.5 fixes NOT yet applied (deferred to Phase 2)

- **Browser pooling.** Every validation spins up a fresh Chrome. Fine for
  on-demand use; must be pooled before the scheduler lands.
- **Activity-definition caching.** Target Admin API is called fresh every
  check. Phase 2 adds a DB with TTL-based cache keyed on `modifiedAt`.
- **Structured logging.** Logs are currently plain `console.error` — fine
  for local dev, needs JSON lines for production log aggregation.
- **Audience simulation.** Only the URL-parameter QA strategy is supported.
  Cookie-based audiences and geo simulation are Phase 2+.

## Running the tests

```bash
# Each test file runs standalone, no framework needed
for f in tests/*.test.js; do node "$f"; done
```

Expected: `Results: N passed, 0 failed` for each. Exit code 0 on success,
1 on any failure — safe for CI.

## Running the service

```bash
npm install            # same deps as before plus none new (all modules are zero-dep)
cp .env.example .env   # then edit .env
node email.js
```

Listens on `http://localhost:4201`. Drop `index.html` into the server's
`public/` directory, or serve it separately.

## Credentials the UI collects

- **Tenant ID** — Adobe Target tenant identifier
- **API Key** — Adobe IO API key with Target access
- **Bearer Token** — valid IMS access token

LDAP and Firefall Key fields are both removed. No LLMs are in the critical path.

## What Phase 2 looks like

With Phase 1.5 in place, the scheduled monitoring engine can safely sit
on top: scheduler, database for history and regression detection,
per-activity configuration (frequency, recipients, thresholds), multi-client
support, browser pooling, and structured logging. Every alert fired by
the scheduler will be actionable because the classification underneath
is trustworthy.
