import * as fs from 'node:fs'
import * as path from 'node:path'
import { NRMonitor } from './newrelic/models.js'

/**
 * Generates one batch prompt file per monitor type in output/to_convert/{type}/:
 *
 *   BATCH_PROMPT.md   ← paste this entire file into your AI tool (one message)
 *                       the AI outputs ALL converted files at once
 *
 * Individual raw script files are also written for reference:
 *   {slug}.js / {slug}.json
 */
export function generateAIPrompts(
  monitors: NRMonitor[],
  stepName: string,
  checksDir: string,
  outputDir: string,
): void {
  if (monitors.length === 0) return

  const convertDir = path.join(outputDir, 'to_convert', stepName)
  fs.mkdirSync(convertDir, { recursive: true })

  // Write individual raw script files (for reference / partial re-runs)
  for (const monitor of monitors) {
    const slug = sanitize(monitor.name)
    if (stepName === 'step-monitor') {
      fs.writeFileSync(
        path.join(convertDir, `${slug}.json`),
        JSON.stringify({ name: monitor.name, uri: monitor.uri, steps: monitor.steps ?? [] }, null, 2),
        'utf-8',
      )
    } else {
      fs.writeFileSync(path.join(convertDir, `${slug}.js`), monitor.script ?? '', 'utf-8')
    }
  }

  // Write the single batch prompt (all monitors embedded)
  const batchPrompt = buildBatchPrompt(stepName, monitors, checksDir, outputDir)
  fs.writeFileSync(path.join(convertDir, 'BATCH_PROMPT.md'), batchPrompt, 'utf-8')
}

// ---------------------------------------------------------------------------
// Batch prompt builders (one per type)
// ---------------------------------------------------------------------------

function buildBatchPrompt(
  stepName: string,
  monitors: NRMonitor[],
  checksDir: string,
  outputDir: string,
): string {
  const builders: Record<string, () => string> = {
    'scripted-browser': () => buildBrowserBatch(monitors, checksDir, outputDir),
    'scripted-api':     () => buildApiBatch(monitors, checksDir, outputDir),
    'step-monitor':     () => buildStepBatch(monitors, checksDir, outputDir),
  }
  return builders[stepName]?.() ?? ''
}

function buildBrowserBatch(
  monitors: NRMonitor[],
  checksDir: string,
  outputDir: string,
): string {
  const monitorBlocks = monitors.map(m => buildMonitorBlock(m, checksDir, outputDir, '.spec.ts')).join('\n')

  return `# AI fallback — NewRelic Scripted Browser → Playwright

These monitors **could not be auto-converted** by the static converter (complex patterns,
deeply nested logic, or dynamic selectors). Please convert them manually using the rules below.

## Global workflow

For each monitor listed below:
1. Read the script and identify the target URL (\`$browser.get\`), selectors, actions and assertions
2. Navigate to the URL and take a screenshot
3. Verify that each CSS/XPath selector exists in the DOM — if a selector is not found, add a \`// WARNING\` comment and continue
4. Write the converted Playwright test using the output format below
5. Print: \`✅ <filename> converted\` | \`⚠️ <filename> converted with warnings\` | \`❌ <filename> failed + reason\`

At the end, print a summary: total converted / warnings / failures.

## Conversion rules

| NewRelic ($browser / $driver) | Playwright |
|---|---|
| \`$browser.get(url)\` | \`await page.goto(url)\` |
| \`$browser.findElement($driver.By.id('x'))\` | \`page.locator('#x')\` |
| \`$browser.findElement($driver.By.css('sel'))\` | \`page.locator('sel')\` |
| \`$browser.findElement($driver.By.xpath('//x'))\` | \`page.locator('xpath=//x')\` |
| \`element.getText()\` + \`assert.equal(expected, text)\` | \`await expect(locator).toHaveText('expected')\` |
| \`element.getAttribute('attr')\` + \`assert.equal(expected, val)\` | \`await expect(locator).toHaveAttribute('attr', 'expected')\` |
| \`element.click()\` | \`await locator.click()\` |
| \`element.sendKeys('text')\` | \`await locator.fill('text')\` |
| \`$browser.sleep(ms)\` | \`await page.waitForTimeout(ms)\` |
| \`$driver.until.elementIsVisible(el)\` | \`await expect(locator).toBeVisible()\` |
| \`$driver.until.elementLocated(by)\` | \`await locator.waitFor()\` |
| \`$browser.waitForAndFindElement(by, t)\` | \`await page.locator(...).waitFor({ timeout: t })\` |
| \`$browser.getCurrentUrl()\` | \`page.url()\` |
| \`$browser.getTitle()\` | \`await page.title()\` |
| \`$env.KEY\` | \`process.env.KEY\` |
| \`assert.equal(a, b, msg)\` | \`expect(a).toBe(b)\` |

Additional rules:
- Convert callback-style \`.then(function() {})\` chains to \`async/await\`
- Drop \`var assert = require('assert')\` — use Playwright \`expect()\` instead
- Drop \`var $browser = ...\` and \`var $driver = ...\` require statements
- Keep all business logic (loops, conditions, data extraction) intact

## Output format

For each monitor, output a block delimited exactly like this — nothing else:

\`\`\`
=== OUTPUT: {output_file} ===
// Playwright test — migrated from NewRelic SCRIPT_BROWSER monitor
import { test, expect } from '@playwright/test'

test('{monitor name}', async ({ page }) => {
  // converted code
})

// ============================================================
// ORIGINAL NEWRELIC SCRIPT (for reference — DO NOT RUN AS-IS)
// ============================================================
// <original script lines prefixed with //>
// ============================================================
=== END OUTPUT ===
\`\`\`

Output ALL monitors in the same response, one block per monitor. Do not add explanations between blocks.

## Edge cases

- If the URL requires authentication or is unreachable: convert syntactically without network validation, add \`// WARNING: URL not reachable during conversion\`
- If the script uses \`$env.KEY\`: replace with \`process.env.KEY\` and add \`// NOTE: set <KEY> in your .env\`
- If the script is empty: leave unchanged and log \`❌\`
- Always append the original NewRelic script as a comment block at the end of the file (every line prefixed with \`// \`)

---

## Monitors to convert

${monitorBlocks}`
}

function buildApiBatch(
  monitors: NRMonitor[],
  checksDir: string,
  outputDir: string,
): string {
  const monitorBlocks = monitors.map(m => buildMonitorBlock(m, checksDir, outputDir, '.spec.ts')).join('\n')

  return `# AI fallback — NewRelic Scripted API → Playwright BrowserCheck

These monitors **could not be auto-converted** by the static converter (complex patterns,
multi-step chained requests, or dynamic logic that requires human review).

All output must be a Playwright \`test()\` using the \`request\` fixture — no ApiCheck.
This preserves the full script logic regardless of complexity.

## Conversion rules

| NewRelic ($http) | Playwright (request fixture) |
|---|---|
| \`$http.get(url, opts, callback)\` | \`const res = await request.get(url, opts)\` |
| \`$http.post(url, opts, callback)\` | \`const res = await request.post(url, opts)\` |
| \`$http.put(url, opts, callback)\` | \`const res = await request.put(url, opts)\` |
| \`$http.delete(url, opts, callback)\` | \`const res = await request.delete(url, opts)\` |
| \`response.statusCode\` | \`response.status()\` |
| \`response.body\` / \`JSON.parse(body)\` | \`await response.json()\` or \`await response.text()\` |
| \`{ json: {...} }\` option | \`{ data: {...} }\` |
| \`{ qs: {...} }\` option | \`{ params: {...} }\` |
| \`$env.KEY\` | \`process.env.KEY\` |
| \`assert.equal(expected, actual, msg)\` | \`expect(actual).toBe(expected)\` |
| \`assert.ok(val, msg)\` | \`expect(val).toBeTruthy()\` |
| \`assert.notEqual(a, b)\` | \`expect(a).not.toBe(b)\` |

Additional rules:
- Convert all callback-style \`$http.*(..., function(err, response, body){})\` to \`async/await\`
- Drop \`var $http = ...\` require statements and any err-check guard (\`if (err) throw err\`)
- Keep all business logic (loops, conditions, chained requests) intact
- If something cannot be converted, add a \`// TODO:\` comment

## Output format

For each monitor output a block delimited exactly like this — nothing else:

\`\`\`
=== OUTPUT: {output_file} ===
// Playwright test — migrated from NewRelic SCRIPT_API (AI fallback)
import { test, expect } from '@playwright/test'

test('{monitor name}', async ({ request }) => {
  // converted code
})
=== END OUTPUT ===
\`\`\`

The \`output_file\` extension must be \`.spec.ts\`.
Output ALL monitors in the same response, one block per monitor. Do not add explanations between blocks.

## Edge cases

- If the script uses \`$env.KEY\`: replace with \`process.env.KEY\` and add \`// NOTE: set <KEY> in your .env\`
- If the URL requires authentication and can't be reached: convert syntactically, add \`// WARNING: URL not reachable during conversion\`
- If the script is empty: leave unchanged and log \`❌\`

---

## Monitors to convert

${monitorBlocks}`
}

function buildStepBatch(
  monitors: NRMonitor[],
  checksDir: string,
  outputDir: string,
): string {
  const monitorBlocks = monitors.map(m => buildStepMonitorBlock(m, checksDir, outputDir)).join('\n')

  return `# Batch conversion: NewRelic Step Monitor → Playwright (Checkly BrowserCheck)

Paste this entire file as a single message into Claude, ChatGPT, or any AI assistant.

---

## Instructions for the AI

You are converting NewRelic Step Monitor JSON definitions to Playwright tests
compatible with Checkly BrowserCheck.

### Step type mapping

| NewRelic step type | Playwright |
|---|---|
| \`NAVIGATE\` | \`await page.goto(url)\` |
| \`CLICK\` | \`await page.locator(selector).click()\` |
| \`TYPE\` | \`await page.locator(selector).fill(value)\` |
| \`ASSERT_TEXT\` | \`await expect(page.locator(selector)).toContainText(text)\` |
| \`ASSERT_ELEMENT\` | \`await expect(page.locator(selector)).toBeVisible()\` |
| \`ASSERT_TITLE\` | \`await expect(page).toHaveTitle(text)\` |
| \`ASSERT_URL\` | \`await expect(page).toHaveURL(url)\` |
| \`WAIT_FOR_ELEMENT\` | \`await page.locator(selector).waitFor()\` |
| \`SECURE_TYPE\` | \`await page.locator(selector).fill(process.env.KEY ?? '')\` |

Additional rules:
- Derive the test name from the \`name\` field in the JSON.
- Start with \`await page.goto(uri)\` if a \`uri\` field is present.
- Preserve the step order exactly.
- Use \`cssSelector\` or \`xpath\` from each step as the Playwright locator.
  Prefer CSS selectors; prefix XPath with \`xpath=\`.
- If a step references a secure variable, replace with \`process.env.KEY\`.
- If something cannot be converted, add a \`// TODO:\` comment.

### Output format

For each monitor, output a block delimited exactly like this — nothing else:

\`\`\`
=== OUTPUT: {output_file} ===
import { test, expect } from '@playwright/test'

test('{monitor name}', async ({ page }) => {
  // converted steps
})
=== END OUTPUT ===
\`\`\`

Output ALL monitors in the same response, one block per monitor.
Do not add explanations between blocks.

---

## Monitors to convert

${monitorBlocks}`
}

// ---------------------------------------------------------------------------
// Monitor blocks (embedded in the batch prompt)
// ---------------------------------------------------------------------------

function buildMonitorBlock(
  monitor: NRMonitor,
  checksDir: string,
  outputDir: string,
  ext: string,
): string {
  const slug     = sanitize(monitor.name)
  const outFile  = path.relative(outputDir, path.join(checksDir, `${slug}${ext}`))
  const script   = monitor.script ?? '(script not available)'
  const url      = monitor.uri ? `\nURL      : ${monitor.uri}` : ''

  return `### ${monitor.name}
Output file: ${outFile}
Monitor  : ${monitor.name}${url}
Frequency: ${monitor.frequency} min | Status: ${monitor.status}

\`\`\`javascript
${script}
\`\`\`

`
}

function buildStepMonitorBlock(
  monitor: NRMonitor,
  checksDir: string,
  outputDir: string,
): string {
  const slug    = sanitize(monitor.name)
  const outFile = path.relative(outputDir, path.join(checksDir, `${slug}.spec.ts`))
  const steps   = JSON.stringify(
    { name: monitor.name, uri: monitor.uri, steps: monitor.steps ?? [] },
    null, 2,
  )
  const url = monitor.uri ? `\nURL      : ${monitor.uri}` : ''

  return `### ${monitor.name}
Output file: ${outFile}
Monitor  : ${monitor.name}${url}
Frequency: ${monitor.frequency} min | Status: ${monitor.status}

\`\`\`json
${steps}
\`\`\`

`
}

// ---------------------------------------------------------------------------

function sanitize(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}
