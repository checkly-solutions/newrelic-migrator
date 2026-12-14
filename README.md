# nr-to-checkly

Migrate NewRelic Synthetic monitors to [Checkly](https://www.checklyhq.com/) monitoring-as-code.

The tool reads your NewRelic account via the Synthetics REST API and generates a ready-to-deploy Checkly project (TypeScript `.check.ts` files, `checkly.config.ts`, credentials).

---

## Prerequisites

| Requirement | Notes |
|---|---|
| Node.js ≥ 18 | Uses native `fetch` |
| NewRelic User API Key | Starts with `NRAK-` — **not** an Account key |
| Checkly account + API key | Starts with `cu_` |

### Creating a NewRelic User API Key

1. Go to **newrelic.com → (account menu) → API keys**
2. Click **Create a key**
3. Type: **User** — name it anything you like
4. Copy the key (shown only once)

---

## Installation

```bash
git clone <this-repo>
cd nr-to-checkly
npm install
```

---

## Configuration

Edit `config.yml`:

```yaml
newrelic:
  api_key: "NRAK-..."        # Your NewRelic User API Key
  account_id: "1234567"      # Your NewRelic Account ID
  region: "eu"               # "us" (default) or "eu"

checkly:
  api_key: "cu_..."          # Your Checkly API Key
  account_id: "abc-123"      # Your Checkly Account ID

migration:
  output_dir: "./output"     # Where to write the generated project
  monitor_filter: []         # Empty = migrate all. Add NR monitor IDs to restrict.
  skip_disabled: true        # true: skip DISABLED monitors (default)
                             # false or --include-disabled flag: also migrate them
```

---

## Usage

Run steps in order. Each step is independent and idempotent (safe to re-run).

```bash
npx tsx src/cli.ts --step <name>
```

### Step overview

| Step | What it does |
|---|---|
| `discover` | Connects to NewRelic, fetches all monitors + credentials + scripts, scaffolds the Checkly project, installs dependencies in `output/`, prints a summary and the list of commands to run next |
| `availability` | Migrates **Availability** (SIMPLE) monitors → Checkly `UrlMonitor` |
| `ssl` | Migrates **SSL Certificate Check** (CERT_CHECK) monitors → Checkly `SslMonitor` (purpose-built TLS cert monitor with expiry, chain, and baseline assertions) |
| `broken-links` | Migrates **Broken Link** (BROKEN_LINKS) monitors → Playwright link crawler `BrowserCheck` |
| `browser` | Migrates **Page Load Performance** (BROWSER) monitors → `BrowserCheck` with simple `page.goto()` |
| `scripted-browser` | Migrates **Scripted Browser** (SCRIPT_BROWSER) monitors → `BrowserCheck` (auto-converted from Selenium) |
| `scripted-api` | Migrates **Scripted API** (SCRIPT_API) monitors → `BrowserCheck` (auto-converted from `$http` to Playwright `request` fixture) |
| `step-monitor` | Migrates **Step Monitor** (STEP_MONITOR) monitors → `BrowserCheck` stub (AI-assisted conversion) |
| `credentials` | Exports secure credential keys to `output/.env` and `output/set_checkly_env.sh` |
| `report` | Generates `migration_report.json` and prints a summary |

### Full migration example

```bash
# 1. Discover — always run first (also runs npm install in output/)
npx tsx src/cli.ts --step discover

# 2. Migrate each type (skip types with 0 monitors)
npx tsx src/cli.ts --step availability
npx tsx src/cli.ts --step ssl
npx tsx src/cli.ts --step broken-links
npx tsx src/cli.ts --step browser
npx tsx src/cli.ts --step scripted-browser
npx tsx src/cli.ts --step scripted-api
npx tsx src/cli.ts --step step-monitor

# 3. Credentials
npx tsx src/cli.ts --step credentials

# 4. Report
npx tsx src/cli.ts --step report
```

The `discover` step prints the exact commands needed for your account (only types with monitors are listed).

### Options

| Flag | Description |
|---|---|
| `--config <path>` | Path to config file (default: `config.yml`) |
| `--include-disabled` | Also migrate DISABLED monitors (default: skip them) |
| `--test` | After migration, run `checkly test` on each generated spec and report pass ✔ / fail ✖ per monitor |

#### Using `--test`

The `--test` flag runs the converted checks directly against Checkly after each migration step, so you know immediately if the auto-converted code is functional or needs a manual fix:

```bash
npx tsx src/cli.ts --step scripted-browser --test
npx tsx src/cli.ts --step scripted-api --test
```

- Only runs on successfully converted monitors (stubs are skipped — they contain placeholder code)
- Requires `npm install` to have been run in `output/` (done automatically by `--step discover`)
- Results are saved in `output/raw/statuses/{step}.json` under the `checkly_test` field

---

## Monitor status mapping

| NewRelic status | Checkly output | Notes |
|---|---|---|
| ENABLED | `activated: true` | Migrated by default |
| MUTED | `muted: true` | Migrated by default — check runs but does not alert |
| DISABLED | skipped | Use `--include-disabled` to migrate with `activated: false` |

---

## Monitor type mapping

New Relic Synthetics ships seven source monitor types. Each row is the authoritative mapping to the best-fit Checkly construct.

### New Relic source types → Checkly constructs

| NewRelic type | Checkly construct | Status | Notes |
|---|---|---|---|
| SIMPLE | **UrlMonitor** when no custom headers and no response-body assertion, else **ApiCheck** | ✅ Implemented | Routing is driven by `options.custom_headers` (non-empty → ApiCheck) and `options.validation_string` (set → ApiCheck + `textBody().contains(...)` assertion). When NR's `response_validation_enabled` is false but a `validation_string` is set, the ApiCheck still emits the assertion and prints a WARNING so the operator can drop it if the original monitor was not enforcing it. |
| CERT_CHECK | **SslMonitor** | ✅ Fully automated | NR `certificateExpiration` → `sslConfig.alertDaysBeforeExpiry` + hard `daysUntilExpiry > N` assertion |
| BROKEN_LINKS | **BrowserCheck** (link crawler) | ✅ Automated | Playwright script crawls all links |
| BROWSER | **BrowserCheck** | ✅ Automated | Simple `page.goto()` + assertion |
| SCRIPT_BROWSER | **BrowserCheck** | ✅ Auto-converted | Selenium `$browser`/`$driver` → Playwright (AST-based) |
| SCRIPT_API | **MultiStepCheck** when the converted spec uses only the `request` fixture (no `page.*`), else **BrowserCheck** | ✅ Implemented | The AST-based `$http` → Playwright converter has always emitted request-fixture code. This PR adds the construct-selection step: the generator scans the converted spec and routes to MultiStepCheck when it contains no `page.*` references and is not a stub. Falls back to BrowserCheck for scripts that touch browser APIs or need manual conversion. |
| STEP_MONITOR | **BrowserCheck** | ✅ Implemented (AI-assisted conversion) | Investigation finding: NR STEP_MONITOR is exclusively a no-code browser monitor. Every step type (Assert Modal, Assert Text, Assert Title, Assert Element, Click Element, Dismiss Modal, Double Click, Enter Secure Credential, Hover, Locate by CSS/HTML ID/Xpath/value, Navigate to URL, Select from Dropdown, Type Text) is a browser interaction — there is no API-step variant. So there is no routing decision to make here. BrowserCheck is always the right target. |

### Checkly constructs with no New Relic equivalent

| Checkly construct | Why not produced |
|---|---|
| `ApiCheck` | New Relic has no single-request API test type that carries headers/body in a way that maps better to ApiCheck than MultiStepCheck. SIMPLE monitors route here when they carry headers or a validation string. |
| `TcpMonitor` | New Relic Synthetics has no TCP check type. |
| `DnsMonitor` | New Relic Synthetics has no DNS check type. |
| `IcmpMonitor` | New Relic Synthetics has no ICMP check type. |
| `TracerouteMonitor` | New Relic Synthetics has no traceroute check type. |
| `GrpcMonitor` | New Relic Synthetics has no gRPC check type. |
| `HeartbeatMonitor` | New Relic Synthetics has no scheduled-job heartbeat type. |
| `PlaywrightCheck` | Checkly-native multi-browser suite construct; no NR source counterpart. |
| `AgenticCheck` | Checkly-native AI-driven monitor; no NR source counterpart. |

### Runtime audit against Checkly's live construct list

The `--step discover` command hits Checkly's official docs index (`/docs/llms.txt`) at startup and prints an audit line. If Checkly ships a construct that isn't in this migrator's known set (`src/checkly/types-check.ts`), discover prints a `⚠` warning naming the new construct and pointing you here. The migration continues regardless — the audit is a passive signal, never a gate. Update `KNOWN_CHECKLY_TYPES` and `NEWRELIC_MIGRATOR_PRODUCES` in that file when you teach a new mapping.

### Script auto-conversion

`SCRIPT_BROWSER` and `SCRIPT_API` monitors are converted automatically using an AST transformer ([@babel/parser](https://babeljs.io/docs/babel-parser)) with no AI required:

**Scripted Browser — patterns converted:**

| NewRelic (`$browser` / `$driver`) | Playwright |
|---|---|
| `$browser.get(url)` | `await page.goto(url)` |
| `.then(function() {})` chains | `async/await` |
| `$browser.findElement(By.css('x'))` | `page.locator('x')` |
| `$browser.findElement(By.id('x'))` | `page.locator('#x')` |
| `$browser.findElement(By.xpath('//x'))` | `page.locator('xpath=//x')` |
| `$browser.waitForAndFindElement(by, t)` | `page.locator(...).waitFor({ timeout: t })` |
| `element.click()` | `await locator.click()` |
| `element.sendKeys('text')` | `await locator.fill('text')` |
| `element.getText()` | `await locator.textContent()` |
| `element.getAttribute('x')` | `await locator.getAttribute('x')` |
| `element.isDisplayed()` | `await locator.isVisible()` |
| `$browser.executeScript(fn)` | `await page.evaluate(fn)` |
| `$browser.sleep(ms)` | `await page.waitForTimeout(ms)` |
| `$browser.getCurrentUrl()` | `page.url()` |
| `$browser.getTitle()` | `await page.title()` |
| `assert.equal(expected, actual)` | `expect(actual).toBe(expected)` |
| `assert.ok(val)` | `expect(val).toBeTruthy()` |
| `$env.KEY` | `process.env.KEY` |

**Scripted API — patterns converted:**

| NewRelic (`$http`) | Playwright (`request` fixture) |
|---|---|
| `$http.get(url, opts, callback)` | `const r = await request.get(url, opts)` |
| `$http.post(url, opts, callback)` | `const r = await request.post(url, opts)` |
| `$http.put / delete / patch` | `await request.put / delete / patch` |
| `{ json: {...} }` option | `{ data: {...} }` |
| `{ qs: {...} }` option | `{ params: {...} }` |
| `response.statusCode` | `response.status()` |
| `JSON.parse(response.body)` | `await response.json()` |
| `assert.equal(expected, actual)` | `expect(actual).toBe(expected)` |
| `$env.KEY` | `process.env.KEY` |

After conversion, the generated code is validated with **ESLint + `@typescript-eslint/parser`**. Warnings are shown only when a specific pattern requires attention (e.g. `executeScript`, `sleep`, `$env` references). If the generated code is clean, no warning is shown.

### Fallback: AI-assisted conversion

When auto-conversion fails (complex patterns, unrecognised constructs), the tool generates:
- A stub `.spec.ts` with the original script preserved as a comment
- `output/to_convert/{type}/BATCH_PROMPT.md` — a prompt containing all failed scripts, ready to paste into an AI tool

For `step-monitor`, which has no auto-converter, the AI prompt is always generated.

**Workflow:**

1. Open `output/to_convert/scripted-browser/BATCH_PROMPT.md` (or `step-monitor/`)
2. Paste the **entire file** as a single message into Claude, ChatGPT, or any AI assistant
3. The AI outputs all converted tests in one response, each clearly delimited:
   ```
   === OUTPUT: output/__checks__/browser/my-monitor.spec.ts ===
   import { test, expect } from '@playwright/test'
   ...
   === END OUTPUT ===
   ```
4. Copy each block into the corresponding `.spec.ts` file

---

## Credentials

NewRelic secure credential **values** cannot be read via the API (write-only). The `credentials` step generates two files:

### `output/.env`

Used by `checkly test` for **local test runs**. Fill in each `REPLACE_ME`:

```env
# My API token
MY_API_TOKEN=REPLACE_ME

API_BASE_URL=REPLACE_ME
```

> **Do not commit this file** — it is already in `.gitignore`.

### `output/set_checkly_env.sh`

Shell script to push variables to your **Checkly account**. Fill in the values and run once:

```bash
# Edit the script to fill in values, then:
bash output/set_checkly_env.sh
```

All NR secure credentials are mapped to Checkly **secrets** by default (values hidden permanently in UI, logs, and API). You can edit the script to change a variable's type:

```bash
# Secret — hidden permanently (default for NR secure credentials)
checkly env add MY_API_TOKEN "actual-value" --secret

# Locked — hidden from read-only users
checkly env add INTERNAL_KEY "actual-value" --locked

# Public — visible to all team members
checkly env add BASE_URL "https://api.example.com"
```

In checks, reference variables with `process.env.KEY` — they are injected at runtime by Checkly.

---

## Output structure

After running all steps, the `output/` directory contains a complete Checkly project:

```
output/
├── checkly.config.ts          # Checkly project configuration
├── package.json               # checkly, @playwright/test, jiti
├── tsconfig.json
├── .gitignore
├── .env                       # Local credentials (fill in, do not commit)
├── set_checkly_env.sh         # Push credentials to Checkly account
│
├── to_convert/                # AI fallback workspace (only for stubs / failed conversions)
│   ├── scripted-browser/
│   │   ├── BATCH_PROMPT.md   ← paste into AI tool if auto-conversion produced stubs
│   │   └── *.js              ← individual raw NR scripts (reference)
│   └── step-monitor/
│       ├── BATCH_PROMPT.md   ← always generated (no auto-conversion for step monitors)
│       └── *.json            ← NR step definitions (reference)
│
├── __checks__/
│   ├── simple/                # UrlMonitor checks (SIMPLE)
│   ├── ssl/                   # SslMonitor checks (CERT_CHECK)
│   └── browser/               # BrowserCheck checks (all other types)
│       ├── my-monitor.check.ts
│       └── my-monitor.spec.ts
│
└── raw/                       # Intermediate data (re-run steps without re-fetching)
    ├── monitors.json
    ├── monitors_with_scripts.json
    ├── credentials.json
    ├── private_locations.json
    ├── statuses/              # Per-step migration status (used by report)
    └── scripts/               # Raw NR scripts (base64-decoded)
```

---

## Deploying

The `discover` step automatically runs `npm install` in `output/` the first time. If needed, you can run it manually:

```bash
cd output
npm install

# Optional: validate all checks before deploying
npx checkly test --reporter=list

# Deploy to your Checkly account
npx checkly deploy
```

---

## Location mapping

Public NewRelic locations are mapped to Checkly AWS regions:

| NewRelic | Checkly |
|---|---|
| AWS_US_EAST_1 | us-east-1 |
| AWS_US_WEST_2 | us-west-2 |
| AWS_EU_WEST_1 | eu-west-1 |
| AWS_EU_CENTRAL_1 | eu-central-1 |
| AWS_AP_NORTHEAST_1 | ap-northeast-1 |
| AWS_AP_SOUTHEAST_1 | ap-southeast-1 |
| … | … (full list in `src/checkly/generators/base.ts`) |

### Private locations

If your NewRelic monitors use private locations, the `discover` step detects them and prints a warning. During migration they default to `us-east-1`. You must:

1. Create matching [private locations in Checkly](https://www.checklyhq.com/docs/private-locations/)
2. Update the generated `locations` arrays in the affected `.check.ts` files

---

## Frequency mapping

Checkly supports a fixed set of frequencies (in minutes): `1, 2, 5, 10, 15, 30, 60, 720, 1440`.

NewRelic frequencies that don't match are rounded to the nearest supported value. A warning is added to the monitor's status in the report.

---

## Migration report

After running `--step report`, two outputs are produced:

**Console summary** — migrated/stub/failed counts, next steps.

**`migration_report.json`** — full detail:
- `summary` — totals per status
- `by_type` — breakdown per NewRelic monitor type
- `monitors[]` — per-monitor record: status, output file, warnings, location/frequency mapping, `checkly_test` result if `--test` was used
- `credentials[]` — credential keys with Checkly type
- `fetch_errors[]` — monitors where script fetch failed
- `next_steps[]` — dynamic action list based on actual results

---

## Troubleshooting

| Error | Cause | Fix |
|---|---|---|
| `401 Invalid API key` | Wrong key type or region | Use a **User** API key (NRAK-…), verify `region: eu` if needed |
| `403 Forbidden` | Key lacks Synthetics permissions | Ensure the user has Synthetics read access |
| `No monitors found` | `monitor_filter` too restrictive | Clear the filter or check the IDs |
| `UnsupportedFileLoaderError` | Missing `jiti` v2 in output | Run `npm install` inside `output/` |
| `--test skipped: Checkly CLI not found` | `npm install` not run in `output/` | Run `--step discover` first, or `npm install --prefix output/` |
| Script not available | Script fetch failed during discover | Check `output/raw/script_errors.json` |
