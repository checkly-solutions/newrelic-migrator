import { NRMonitor, isEnabled } from '../../newrelic/models.js'
import { BaseGenerator, GenerateResult } from './base.js'
import { convertBrowserScript } from '../../converter/browserConverter.js'
import { lintGeneratedCode, formatLintResult } from '../../converter/linter.js'

const CHEATSHEET = `// CONVERSION CHEAT-SHEET: NewRelic $browser (Selenium) → Playwright
//
//  $browser.get(url)                     → await page.goto(url)
//  $browser.findElement($driver.By.id('x'))        → page.locator('#x')
//  $browser.findElement($driver.By.css('sel'))     → page.locator('sel')
//  $browser.findElement($driver.By.xpath('//x'))   → page.locator('xpath=//x')
//  $driver.until.elementIsVisible(el)    → await expect(locator).toBeVisible()
//  $driver.until.elementLocated(by)      → await locator.waitFor()
//  el.click()                            → await locator.click()
//  el.sendKeys('text')                   → await locator.fill('text')
//  el.getText()                          → await locator.textContent()
//  $browser.sleep(ms)                    → await page.waitForTimeout(ms)
//  $browser.waitForAndFindElement(by, t) → await page.locator(...).waitFor({timeout: t})
//  $browser.getCurrentUrl()             → page.url()
//  $browser.getTitle()                  → await page.title()
//
//  Reference: https://www.checklyhq.com/docs/browser-checks/`

export class BrowserCheckGenerator extends BaseGenerator {
  generate(monitor: NRMonitor): GenerateResult {
    const warnings: string[] = []
    const [locations, locWarnings] = this.mapLocations(monitor.locations)
    warnings.push(...locWarnings)

    const [frequency, freqWarning] = this.mapFrequency(monitor.frequency)
    if (freqWarning) warnings.push(freqWarning)

    let [specContent, scriptWarnings] =
      monitor.type === 'BROWSER'
        ? this.generateSimpleVisit(monitor)
        : monitor.type === 'STEP_MONITOR'
        ? this.generateStepMonitorStub(monitor)
        : this.generateScriptedBrowser(monitor)

    warnings.push(...scriptWarnings)

    const logicalId = this.getLogicalId(monitor)

    const checkContent = `import { BrowserCheck } from 'checkly/constructs'
import * as path from 'path'
${this.buildGroupImport()}

new BrowserCheck('${logicalId}', {
  name: ${this.tsString(monitor.name)},
  activated: ${this.tsBool(isEnabled(monitor))},
  muted: ${this.tsBool(monitor.status === 'MUTED')},
  frequency: ${frequency},
  locations: ${this.tsLocationsArray(locations)},
  tags: ${this.buildTagsArrayFromMonitor(monitor)},
  group: ${this.groupReference()},
  code: {
    entrypoint: path.join(__dirname, '${logicalId}.spec.ts'),
  },
})
`
    return [[checkContent, specContent], warnings]
  }

  getSpecFilename(monitor: NRMonitor): string {
    return `${this.getLogicalId(monitor)}.spec.ts`
  }

  private generateSimpleVisit(monitor: NRMonitor): [string, string[]] {
    const uri = monitor.uri ?? 'https://example.com'
    const content = `// Playwright test — migrated from NewRelic BROWSER monitor
import { test, expect } from '@playwright/test'

test(${this.tsString(monitor.name)}, async ({ page }) => {
  await page.goto(${this.tsString(uri)})
  await expect(page).not.toHaveURL(/error/i)
})
`
    return [content, []]
  }

  private generateScriptedBrowser(monitor: NRMonitor): [string, string[]] {
    const script = monitor.script ?? ''
    const warnings: string[] = []

    if (!script.trim()) {
      warnings.push('SCRIPT_BROWSER: script body is empty — generated stub')
      return [this.buildStub(monitor), warnings]
    }

    const result = convertBrowserScript(script, monitor.name)
    warnings.push(...result.warnings)

    if (!result.success || !result.code.trim()) {
      warnings.push('SCRIPT_BROWSER: auto-conversion failed — generated stub with original script as comment')
      return [this.buildStub(monitor, script), warnings]
    }

    // Lint the generated code
    const lint = lintGeneratedCode(result.code)
    if (!lint.passed) {
      warnings.push('SCRIPT_BROWSER: syntax errors in generated code — manual fix required')
      warnings.push(...formatLintResult(lint))
    } else if (lint.warnings.length > 0) {
      warnings.push(...formatLintResult(lint))
    }
    // No generic warning when lint passes and conversion had no warnings

    return [result.code, warnings]
  }

  private buildStub(monitor: NRMonitor, originalScript?: string): string {
    const uri = monitor.uri ?? ''
    const logicalId = this.sanitizeName(monitor.name)
    const gotoLine = uri ? `  await page.goto(${this.tsString(uri)})` : `  // await page.goto('https://...')`
    const embedded = originalScript ? '\n' + this.embedOriginalScript(originalScript) : ''

    return `// ============================================================
// MIGRATION STUB — MANUAL CONVERSION REQUIRED
// Original NewRelic Type: SCRIPT_BROWSER (uses $browser / $driver Selenium API)
// Checkly Type: BrowserCheck (Playwright)
//
${CHEATSHEET}
// ============================================================

import { test, expect } from '@playwright/test'

test('TODO: ${logicalId}', async ({ page }) => {
  // TODO: Rewrite the original NewRelic script below using Playwright API
${gotoLine}
  // Add your Playwright assertions here
})
${embedded}`
  }

  private generateStepMonitorStub(monitor: NRMonitor): [string, string[]] {
    const warnings = [
      'STEP_MONITOR: manual Playwright rewrite required — ' +
      'NR Step Monitor uses a GUI-based JSON step format not compatible with Playwright',
    ]
    const uri = monitor.uri ?? ''
    const stepsJson = JSON.stringify(monitor.steps ?? [], null, 2)
    const logicalId = this.sanitizeName(monitor.name)
    const gotoLine = uri ? `  await page.goto(${this.tsString(uri)})` : `  // await page.goto('https://...')`

    const content = `// ============================================================
// MIGRATION STUB — MANUAL CONVERSION REQUIRED
// Original NewRelic Type: STEP_MONITOR (GUI-based multi-step monitor)
// Checkly Type: BrowserCheck (Playwright)
//
// NewRelic Step Monitors use a JSON step definition (click, assert, navigate, etc.)
// that is NOT directly compatible with Playwright. The steps are exported below
// for reference — rewrite them as a Playwright test.
//
// Reference: https://www.checklyhq.com/docs/browser-checks/
// ============================================================

import { test, expect } from '@playwright/test'

test('TODO: ${logicalId}', async ({ page }) => {
  // TODO: Rewrite the steps below as Playwright actions
${gotoLine}
  // Add your Playwright assertions here
})

/*
 * ============================================================
 * ORIGINAL NEWRELIC STEP DEFINITIONS (for reference)
 * ============================================================
${stepsJson}
 * ============================================================
 */
`
    return [content, warnings]
  }

  private embedOriginalScript(script: string): string {
    const commented = script.split('\n').map(line => `// ${line}`).join('\n')
    return (
      '// ============================================================\n' +
      '// ORIGINAL NEWRELIC SCRIPT (for reference — DO NOT RUN AS-IS)\n' +
      '// ============================================================\n' +
      commented + '\n' +
      '// ============================================================\n'
    )
  }
}
