/**
 * Converter test runner
 *
 * For each fixture in fixtures/browser/ and fixtures/api/, runs the converter
 * and ESLint lint, then prints a detailed report.
 *
 * Usage:
 *   npx tsx src/converter/tests/run-tests.ts
 *   npx tsx src/converter/tests/run-tests.ts --type browser
 *   npx tsx src/converter/tests/run-tests.ts --type api
 *   npx tsx src/converter/tests/run-tests.ts --verbose
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { convertBrowserScript } from '../browserConverter.js'
import { convertApiScript } from '../apiConverter.js'
import { lintGeneratedCode, formatLintResult } from '../linter.js'

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const args = process.argv.slice(2)
const verbose = args.includes('--verbose') || args.includes('-v')
const typeFilter = (() => {
  const idx = args.indexOf('--type')
  return idx !== -1 ? args[idx + 1] : null
})()

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TestCase {
  file: string
  name: string
  type: 'browser' | 'api'
  script: string
}

interface TestResult {
  file: string
  name: string
  type: 'browser' | 'api'
  conversionSuccess: boolean
  conversionWarnings: string[]
  lintPassed: boolean
  lintErrors: string[]
  lintWarnings: string[]
  generatedCode: string
}

// ---------------------------------------------------------------------------
// Load fixtures
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(__dirname, 'fixtures')

function loadFixtures(type: 'browser' | 'api'): TestCase[] {
  const dir = path.join(fixturesDir, type)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.js'))
    .sort()
    .map(file => {
      const fullPath = path.join(dir, file)
      const script = fs.readFileSync(fullPath, 'utf-8')
      // Extract fixture name from first comment line after the opening /**
      const nameMatch = script.match(/\* Fixture: (.+)/)
      const name = nameMatch ? nameMatch[1].trim() : file.replace('.js', '')
      return { file, name, type, script }
    })
}

// ---------------------------------------------------------------------------
// Run one test
// ---------------------------------------------------------------------------

function runTest(tc: TestCase): TestResult {
  const monitorName = tc.name

  let conversionResult: { code: string; warnings: string[]; success: boolean }

  if (tc.type === 'browser') {
    conversionResult = convertBrowserScript(tc.script, monitorName)
  } else {
    conversionResult = convertApiScript(tc.script, monitorName)
  }

  const lint = lintGeneratedCode(conversionResult.code || '// empty')
  const lintLines = formatLintResult(lint)

  return {
    file: tc.file,
    name: monitorName,
    type: tc.type,
    conversionSuccess: conversionResult.success,
    conversionWarnings: conversionResult.warnings,
    lintPassed: lint.passed,
    lintErrors: lintLines.filter(l => l.includes('error')),
    lintWarnings: lintLines.filter(l => l.includes('warning')),
    generatedCode: conversionResult.code,
  }
}

// ---------------------------------------------------------------------------
// Print result
// ---------------------------------------------------------------------------

const RESET  = '\x1b[0m'
const BOLD   = '\x1b[1m'
const GREEN  = '\x1b[32m'
const RED    = '\x1b[31m'
const YELLOW = '\x1b[33m'
const CYAN   = '\x1b[36m'
const DIM    = '\x1b[2m'

function icon(ok: boolean) { return ok ? `${GREEN}✔${RESET}` : `${RED}✖${RESET}` }

function printResult(r: TestResult, index: number): void {
  const overallOk = r.conversionSuccess && r.lintPassed
  const prefix = `  [${String(index + 1).padStart(2, '0')}]`

  console.log()
  console.log(`${prefix} ${BOLD}${r.type.toUpperCase()} — ${r.name}${RESET}  ${DIM}(${r.file})${RESET}`)
  console.log(`       Convert: ${icon(r.conversionSuccess)}  Lint: ${icon(r.lintPassed)}  Overall: ${icon(overallOk)}`)

  if (r.conversionWarnings.length > 0) {
    for (const w of r.conversionWarnings) {
      console.log(`       ${YELLOW}⚠ ${w}${RESET}`)
    }
  }
  if (r.lintErrors.length > 0) {
    for (const e of r.lintErrors) {
      console.log(`       ${RED}${e}${RESET}`)
    }
  }
  if (r.lintWarnings.length > 0) {
    for (const w of r.lintWarnings) {
      console.log(`       ${YELLOW}${w}${RESET}`)
    }
  }

  if (verbose && r.generatedCode) {
    console.log()
    console.log(`       ${CYAN}--- Generated code ---${RESET}`)
    const lines = r.generatedCode.split('\n')
    for (const line of lines) {
      console.log(`       ${DIM}${line}${RESET}`)
    }
    console.log(`       ${CYAN}--- End ---${RESET}`)
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const types: Array<'browser' | 'api'> = typeFilter === 'browser'
    ? ['browser']
    : typeFilter === 'api'
      ? ['api']
      : ['browser', 'api']

  const allCases: TestCase[] = types.flatMap(t => loadFixtures(t))

  if (allCases.length === 0) {
    console.error('No fixtures found.')
    process.exit(1)
  }

  console.log()
  console.log(`${BOLD}${'='.repeat(62)}${RESET}`)
  console.log(`${BOLD}  CONVERTER TEST RUNNER${RESET}`)
  console.log(`${BOLD}${'='.repeat(62)}${RESET}`)
  console.log(`  Fixtures: ${allCases.length}  (${types.join(', ')})`)
  if (verbose) console.log(`  Mode: verbose`)

  const results: TestResult[] = allCases.map((tc, i) => runTest(tc))
  results.forEach((r, i) => printResult(r, i))

  // ---------------------------------------------------------------------------
  // Summary
  // ---------------------------------------------------------------------------

  const converted      = results.filter(r => r.conversionSuccess).length
  const lintPassed     = results.filter(r => r.lintPassed).length
  const fullyOk        = results.filter(r => r.conversionSuccess && r.lintPassed).length
  const withWarnings   = results.filter(r => r.conversionWarnings.length > 0).length
  const lintWithErrors = results.filter(r => !r.lintPassed).length
  const convFailed     = results.filter(r => !r.conversionSuccess).length

  console.log()
  console.log(`${BOLD}${'='.repeat(62)}${RESET}`)
  console.log(`${BOLD}  SUMMARY${RESET}`)
  console.log(`${BOLD}${'='.repeat(62)}${RESET}`)
  console.log()
  console.log(`  Total fixtures    : ${results.length}`)
  console.log(`  Fully OK          : ${icon(fullyOk === results.length)} ${fullyOk}/${results.length}`)
  console.log(`  Conversion OK     : ${icon(converted === results.length)} ${converted}/${results.length}`)
  console.log(`  Lint passed       : ${icon(lintPassed === results.length)} ${lintPassed}/${results.length}`)
  if (withWarnings > 0)   console.log(`  With warnings     : ${YELLOW}${withWarnings}${RESET}`)
  if (convFailed > 0)     console.log(`  Conversion failed : ${RED}${convFailed}${RESET}`)
  if (lintWithErrors > 0) console.log(`  Lint errors       : ${RED}${lintWithErrors}${RESET}`)
  console.log()

  // Per-type breakdown
  for (const type of types) {
    const subset = results.filter(r => r.type === type)
    if (subset.length === 0) continue
    const ok = subset.filter(r => r.conversionSuccess && r.lintPassed).length
    const color = ok === subset.length ? GREEN : RED
    console.log(`  ${type.toUpperCase().padEnd(10)} ${color}${ok}/${subset.length} fully OK${RESET}`)
    const failing = subset.filter(r => !r.conversionSuccess || !r.lintPassed)
    for (const r of failing) {
      const reason = !r.conversionSuccess ? 'conversion failed' : 'lint errors'
      console.log(`    ${RED}✖ ${r.file} — ${reason}${RESET}`)
    }
  }

  console.log()

  process.exit(fullyOk === results.length ? 0 : 1)
}

main()
