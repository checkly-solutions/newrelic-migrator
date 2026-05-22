/**
 * Migrates NewRelic SCRIPT_API monitors to Checkly BrowserChecks.
 *
 * Instead of converting to an ApiCheck (declarative), we convert the
 * original $http script to a Playwright test using the `request` fixture.
 * This preserves the full script logic (multi-step, conditional, etc.)
 * and achieves higher conversion coverage.
 */

import { NRMonitor, isEnabled } from '../../newrelic/models.js'
import { BaseGenerator, GenerateResult } from './base.js'
import { convertApiScript } from '../../converter/apiConverter.js'
import { lintGeneratedCode, formatLintResult } from '../../converter/linter.js'

const CHEATSHEET = `// CONVERSION REFERENCE: NewRelic $http → Playwright request fixture
//
//  $http.get(url, opts, cb)       → const r = await request.get(url, opts)
//  $http.post(url, opts, cb)      → const r = await request.post(url, opts)
//  $http.put(url, opts, cb)       → const r = await request.put(url, opts)
//  $http.delete(url, opts, cb)    → const r = await request.delete(url, opts)
//  response.statusCode            → r.status()
//  body / JSON.parse(response.body) → await r.json()
//  assert.equal(exp, act, msg)    → expect(act).toBe(exp)
//
//  Reference: https://playwright.dev/docs/api/class-apirequestcontext`

export class ScriptedApiAsBrowserCheckGenerator extends BaseGenerator {
  generate(monitor: NRMonitor): GenerateResult {
    const warnings: string[] = []
    const [locations, locWarnings] = this.mapLocations(monitor.locations)
    warnings.push(...locWarnings)

    const [frequency, freqWarning] = this.mapFrequency(monitor.frequency)
    if (freqWarning) warnings.push(freqWarning)

    const [specContent, scriptWarnings] = this.generateSpec(monitor)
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

  private generateSpec(monitor: NRMonitor): [string, string[]] {
    const script = monitor.script ?? ''
    const warnings: string[] = []

    if (!script.trim()) {
      warnings.push('SCRIPT_API: script body is empty — generated stub')
      return [this.buildStub(monitor), warnings]
    }

    const result = convertApiScript(script, monitor.name)
    warnings.push(...result.warnings)

    if (!result.success || !result.code.trim()) {
      warnings.push('SCRIPT_API: auto-conversion failed — generated stub with original script as comment')
      return [this.buildStub(monitor, script), warnings]
    }

    // Lint the generated code
    const lint = lintGeneratedCode(result.code)
    if (!lint.passed) {
      warnings.push('SCRIPT_API: syntax errors in generated code — manual fix required')
      warnings.push(...formatLintResult(lint))
    } else if (lint.warnings.length > 0) {
      warnings.push(...formatLintResult(lint))
    }
    // No generic warning when lint passes and conversion had no warnings

    return [result.code, warnings]
  }

  private buildStub(monitor: NRMonitor, originalScript?: string): string {
    const logicalId = this.sanitizeName(monitor.name)
    const embedded = originalScript ? '\n' + this.embedOriginalScript(originalScript) : ''

    return `// ============================================================
// MIGRATION STUB — MANUAL CONVERSION REQUIRED
// Original NewRelic Type: SCRIPT_API (uses $http callback API)
// Checkly Type: BrowserCheck (Playwright request fixture)
//
${CHEATSHEET}
// ============================================================

import { test, expect } from '@playwright/test'

test('TODO: ${logicalId}', async ({ request }) => {
  // TODO: Convert the original NewRelic $http script using Playwright's request fixture
  // const response = await request.get('https://...')
  // expect(response.status()).toBe(200)
})
${embedded}`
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
