#!/usr/bin/env node
/**
 * NewRelic → Checkly Synthetic Monitor Migration Tool
 *
 * Usage:
 *   npx tsx src/cli.ts --step discover
 *   npx tsx src/cli.ts --step availability
 *   npx tsx src/cli.ts --step ssl
 *   npx tsx src/cli.ts --step broken-links
 *   npx tsx src/cli.ts --step browser
 *   npx tsx src/cli.ts --step scripted-browser
 *   npx tsx src/cli.ts --step scripted-api
 *   npx tsx src/cli.ts --step step-monitor
 *   npx tsx src/cli.ts --step credentials
 *   npx tsx src/cli.ts --step report
 */

import { Command } from 'commander'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadConfig, Config } from './config.js'

// NR monitor types handled by each per-type step
const STEP_TYPE_MAP: Record<string, string> = {
  'availability':     'SIMPLE',
  'ssl':              'CERT_CHECK',
  'broken-links':     'BROKEN_LINKS',
  'browser':          'BROWSER',
  'scripted-browser': 'SCRIPT_BROWSER',
  'scripted-api':     'SCRIPT_API',
  'step-monitor':     'STEP_MONITOR',
}

const NR_TYPE_LABEL: Record<string, string> = {
  SIMPLE:         'Availability',
  CERT_CHECK:     'SSL Certificate Check',
  BROKEN_LINKS:   'Broken Link Monitor',
  BROWSER:        'Page Load Performance',
  SCRIPT_BROWSER: 'Scripted Browser',
  SCRIPT_API:     'Scripted API',
  STEP_MONITOR:   'Step Monitor',
}

const STEP_CHECKLY_TYPE: Record<string, string> = {
  'availability':     'UrlMonitor or ApiCheck',
  'ssl':              'SslMonitor',
  'broken-links':     'BrowserCheck (link crawler)',
  'browser':          'BrowserCheck',
  'scripted-browser': 'BrowserCheck (auto-converted from Selenium)',
  'scripted-api':     'MultiStepCheck (pure-$http) or BrowserCheck (fallback)',
  'step-monitor':     'BrowserCheck',
}

const STEP_SUBDIR: Record<string, string> = {
  'availability':     'simple',
  'ssl':              'ssl',
  'broken-links':     'browser',
  'browser':          'browser',
  'scripted-browser': 'browser',
  'scripted-api':     'browser',
  'step-monitor':     'browser',
}

const VALID_STEPS = ['discover', ...Object.keys(STEP_TYPE_MAP), 'credentials', 'report']

const program = new Command()
program
  .name('nr-to-checkly')
  .description('Migrate NewRelic Synthetic monitors to Checkly')
  .requiredOption('--step <name>', `Step to run: ${VALID_STEPS.join(', ')}`)
  .option('--config <path>', 'Path to config.yml', 'config.yml')
  .option('--include-disabled', 'Also migrate DISABLED monitors (default: skip them, MUTED are always included)')
  .option('--test', 'After migration, run npx checkly test on generated specs and report pass/fail per monitor')
  .addHelpText('after', `
Steps:
  discover          Scan NR account, fetch all monitors + credentials + scripts,
                    generate project scaffold, print discovery report with next commands
  availability      Migrate Availability (SIMPLE) monitors → UrlMonitor (pure uptime) or ApiCheck (headers or body assertion)
  ssl               Migrate SSL Certificate Check (CERT_CHECK) → SslMonitor
  broken-links      Migrate Broken Link (BROKEN_LINKS) → BrowserCheck crawler
  browser           Migrate Page Load Performance (BROWSER) → BrowserCheck
  scripted-browser  Migrate Scripted Browser (SCRIPT_BROWSER) → BrowserCheck (auto-converted)
  scripted-api      Migrate Scripted API (SCRIPT_API) → MultiStepCheck (pure-$http) or BrowserCheck (fallback) via request fixture
  step-monitor      Migrate Step Monitor (STEP_MONITOR) → BrowserCheck (AI-assisted, no auto-conversion)
  credentials       Export secure credential keys → output/.env (fill values manually)
  report            Generate final migration report

Monitor status handling:
  ENABLED   → migrated, activated: true  (default)
  MUTED     → migrated, muted: true      (default — check runs but does not alert)
  DISABLED  → skipped by default         (use --include-disabled to migrate them)

Start with 'discover', then run any type step in any order.

Options:
  --test            After migrating, run checkly test on each generated spec.
                    Reports pass ✔ or fail ✖ per monitor so you know immediately
                    if the auto-converted code works or needs a manual fix.
                    Only runs on successfully converted monitors (not stubs).
                    Requires: npm install already run in the output directory
                    (done automatically during --step discover).`)

program.parse()
const opts = program.opts()

async function main() {
  const stepName: string = opts.step

  if (!VALID_STEPS.includes(stepName)) {
    console.error(`\n  ERROR: Unknown step '${stepName}'.`)
    console.error(`  Valid steps: ${VALID_STEPS.join(', ')}\n`)
    process.exit(1)
  }

  let config: Config
  try {
    config = loadConfig(opts.config)
  } catch (e: any) {
    console.error(`\n  ERROR: ${e.message}\n`)
    process.exit(1)
  }

  if (opts.includeDisabled) {
    config.migration.skip_disabled = false
  }

  let ok = false
  try {
    if (stepName === 'discover') {
      ok = await stepDiscover(config)
    } else if (stepName === 'credentials') {
      ok = await stepCredentials(config)
    } else if (stepName === 'report') {
      ok = await stepReport(config)
    } else {
      ok = await stepMigrateType(stepName, config)
    }
  } catch (e: any) {
    console.error(`\n  UNEXPECTED ERROR: ${e.message}\n`)
    console.error(e.stack)
    process.exit(1)
  }

  process.exit(ok ? 0 : 1)
}

// ---------------------------------------------------------------------------
// DISCOVER — fetch everything, scaffold project, print discovery report
// ---------------------------------------------------------------------------
async function stepDiscover(config: Config): Promise<boolean> {
  console.log('\n[discover] Scanning NewRelic account...')

  // Passive audit against Checkly's live construct list. Warns if Checkly
  // ships a construct this migrator does not know about. Never fatal.
  const { auditChecklyTypes, logAuditResult } = await import('./checkly/types-check.js')
  const audit = await auditChecklyTypes()
  logAuditResult(audit)

  const outputDir = config.migration.output_dir
  const rawDir = path.join(outputDir, 'raw')
  fs.mkdirSync(rawDir, { recursive: true })

  const { NewRelicClient } = await import('./newrelic/client.js')
  const { fetchMonitorsPaginated, fetchCredentials, fetchScripts, saveMonitors, saveCredentials } =
    await import('./newrelic/fetcher.js')
  const { isEnabled, isDisabled, isScripted } = await import('./newrelic/models.js')
  const { scaffoldProject } = await import('./checkly/project.js')

  // 1. Test connection
  const client = new NewRelicClient(
    config.newrelic.api_key,
    config.newrelic.region,
    config.newrelic.account_id,
  )
  try {
    await client.testConnection()
  } catch (e: any) {
    console.error(`\n  ERROR: ${e.message}`)
    if (e.status_code === 401) {
      console.error('\n  The API key was rejected. Please verify:')
      console.error('  1. You are using a NewRelic USER API KEY (starts with NRAK-)')
      console.error('  2. To create one: newrelic.com → (account menu) → API keys → Create key → type: User')
    }
    return false
  }

  // 2. Fetch ALL monitors (unfiltered — we need counts for the report)
  let [allMonitors, monitorErrors] = await fetchMonitorsPaginated(
    client,
    config.migration.monitor_filter.length > 0 ? config.migration.monitor_filter : undefined,
  )

  // Split by status for reporting
  const enabledMonitors  = allMonitors.filter(m => isEnabled(m))
  const mutedMonitors    = allMonitors.filter(m => m.status === 'MUTED')
  const disabledMonitors = allMonitors.filter(m => isDisabled(m))

  // Apply filter: by default skip DISABLED; MUTED are always included
  let monitors = config.migration.skip_disabled
    ? allMonitors.filter(m => !isDisabled(m))   // keep ENABLED + MUTED
    : allMonitors                                 // keep everything

  // Enrich each monitor with user-defined entity tags. NR Synthetics REST v3
  // does not return tags in the monitor payload — they live on the entity in
  // NerdGraph. This is best-effort: it never aborts the step.
  const { fetchMonitorTags } = await import('./newrelic/fetcher.js')
  process.stdout.write(`  Fetching tags for ${monitors.length} monitor(s)...`)
  const tagSummary = await fetchMonitorTags(client, monitors)
  console.log(` ${tagSummary.enriched}/${monitors.length} enriched`)
  if (tagSummary.failedBatches > 0) {
    console.log(`    (${tagSummary.failedBatches} batch(es) failed — those monitors will have no tags)`)
  }

  saveMonitors(monitors, path.join(rawDir, 'monitors.json'))

  // 3. Fetch credentials
  const [credentials, credErrors] = await fetchCredentials(client)
  saveCredentials(credentials, path.join(rawDir, 'credentials.json'))

  // 4. Fetch scripts (SCRIPT_BROWSER, SCRIPT_API, STEP_MONITOR)
  const needsFetch = monitors.filter(m => isScripted(m) || m.type === 'STEP_MONITOR')
  let scriptErrors: any[] = []
  if (needsFetch.length > 0) {
    process.stdout.write(`  Fetching ${needsFetch.length} script(s)...`)
    scriptErrors = await fetchScripts(client, monitors, outputDir)
    console.log(` ${needsFetch.length - scriptErrors.length}/${needsFetch.length} OK`)
  }

  saveMonitors(monitors, path.join(rawDir, 'monitors_with_scripts.json'))

  // Save errors
  const allErrors = [...monitorErrors, ...credErrors]
  if (allErrors.length > 0) {
    fs.writeFileSync(path.join(rawDir, 'fetch_errors.json'), JSON.stringify(allErrors, null, 2), 'utf-8')
  }
  if (scriptErrors.length > 0) {
    fs.writeFileSync(path.join(rawDir, 'script_errors.json'), JSON.stringify(scriptErrors, null, 2), 'utf-8')
  }

  // 5. Detect private locations
  const { LOCATION_MAP } = await import('./checkly/generators/base.js')
  const privateLocs = detectPrivateLocations(monitors, LOCATION_MAP)

  // 5b. Scan scripts for $env.KEY references
  const envRefMap = scanEnvRefs(monitors)

  // Try to resolve private location names from NR API
  const privateLocNames: Record<string, string> = {}
  if (privateLocs.size > 0) {
    const plData = await client.getPrivateLocations()
    for (const pl of plData) {
      if (pl.guid) privateLocNames[pl.guid] = pl.name
    }
  }

  // Persist private location data for use in migration steps and report
  if (privateLocs.size > 0) {
    const plReport = [...privateLocs.entries()].map(([locId, monitorNames]) => ({
      location_id: locId,
      location_name: privateLocNames[locId] ?? null,
      monitor_count: monitorNames.length,
      monitors: monitorNames,
    }))
    fs.writeFileSync(path.join(rawDir, 'private_locations.json'), JSON.stringify(plReport, null, 2), 'utf-8')
  }

  // 6. Scaffold project (checkly.config.ts, package.json, etc.)
  scaffoldProject(config.checkly.account_id, outputDir)

  // 6b. Install dependencies in output/ (needed for `checkly test --test`)
  const outputNodeModules = path.join(outputDir, 'node_modules')
  if (!fs.existsSync(outputNodeModules)) {
    console.log(`\n  Installing Checkly CLI and Playwright in ${outputDir}/...`)
    const install = spawnSync('npm', ['install'], {
      cwd: path.resolve(outputDir),
      encoding: 'utf-8',
      timeout: 120_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (install.status !== 0) {
      console.log(`  ⚠ npm install failed in ${outputDir}/ — run it manually before using --test`)
      if (install.stderr) console.log(install.stderr.slice(0, 300))
    } else {
      console.log(`  ✔ Dependencies installed in ${outputDir}/`)
    }
  }

  // 7. Print discovery report
  const counts: Record<string, number> = {}
  for (const m of monitors) counts[m.type] = (counts[m.type] ?? 0) + 1

  console.log()
  console.log('='.repeat(62))
  console.log('  DISCOVERY REPORT')
  console.log('='.repeat(62))
  console.log()
  console.log(`  Account  : ${config.newrelic.account_id} (${config.newrelic.region} region)`)
  console.log(`  Monitors : ${allMonitors.length} found in account`)
  console.log(`    Enabled          : ${enabledMonitors.length}`)
  console.log(`    Muted            : ${mutedMonitors.length}  (will be migrated with muted: true)`)
  if (disabledMonitors.length > 0) {
    if (config.migration.skip_disabled) {
      console.log(`    Disabled         : ${disabledMonitors.length}  ⚠ skipped — run with --include-disabled to migrate`)
      console.log(`    Will migrate     : ${monitors.length}`)
    } else {
      console.log(`    Disabled         : ${disabledMonitors.length}  (included via --include-disabled, activated: false)`)
    }
  }
  console.log()
  console.log('  Type breakdown (monitors to migrate):')
  for (const [nrType, label] of Object.entries(NR_TYPE_LABEL)) {
    const n = counts[nrType] ?? 0
    if (n > 0) console.log(`    ${label.padEnd(30)} ${n} monitor(s)`)
  }
  const unknownTypes = Object.keys(counts).filter(t => !NR_TYPE_LABEL[t])
  for (const t of unknownTypes) {
    console.log(`    ${t.padEnd(30)} ${counts[t]} monitor(s)  ⚠ unknown type`)
  }
  console.log()
  console.log(`  Secure credentials : ${credentials.length} key(s) found`)
  if (needsFetch.length > 0) {
    const scripted = needsFetch.filter(m => isScripted(m)).length
    const steps = needsFetch.filter(m => m.type === 'STEP_MONITOR').length
    console.log(`  Scripts fetched    : ${scripted - scriptErrors.filter(e => e.step === 'fetch_script').length}/${scripted} scripted, ${steps - scriptErrors.filter(e => e.step === 'fetch_steps').length}/${steps} step monitors`)
  }

  // ACTION REQUIRED block — only when there is something to prepare
  const hasPrereqs = envRefMap.size > 0 || privateLocs.size > 0
  if (hasPrereqs) {
    console.log()
    console.log('╔' + '═'.repeat(60) + '╗')
    console.log('║  ACTION REQUIRED — Prepare Checkly before migrating' + ' '.repeat(8) + '║')
    console.log('╚' + '═'.repeat(60) + '╝')

    let sectionIdx = 1

    // ① Credentials / env vars
    if (envRefMap.size > 0) {
      console.log()
      console.log(`  ${sectionIdx++}) CREDENTIALS  (${envRefMap.size} variable(s) detected in scripts)`)
      console.log()
      console.log(`     After migrating, run: npx tsx src/cli.ts --step credentials`)
      console.log(`     Then fill in values:  bash output/set_checkly_env.sh`)
      console.log()
      for (const [varName, monNames] of envRefMap.entries()) {
        const monList = monNames.join(', ')
        console.log(`     ${'$env.' + varName}  →  ${monList}`)
      }
    }

    // ② Private locations
    if (privateLocs.size > 0) {
      console.log()
      console.log(`  ${sectionIdx++}) PRIVATE LOCATIONS  (${privateLocs.size} location(s) detected)`)
      console.log()
      console.log(`     Create matching locations in Checkly before migrating:`)
      console.log(`     → https://app.checklyhq.com/private-locations/`)
      console.log()
      for (const [locId, monitorNames] of privateLocs.entries()) {
        const name = privateLocNames[locId]
        const display = name ? `${name} (${locId})` : locId
        console.log(`     ${display}`)
        for (const mName of monitorNames) {
          console.log(`       → ${mName}`)
        }
      }
      console.log()
      console.log(`     ⚠ Until configured, these monitors will default to 'us-east-1' during migration.`)
    }

    console.log()
    console.log('  ' + '─'.repeat(58))
    console.log('  Once ready, run the migration steps below:')
    console.log('  ' + '─'.repeat(58))
  }

  // Print per-type migration commands
  console.log()
  console.log('  Migration commands (run in any order):')
  console.log()
  for (const [stepName, nrType] of Object.entries(STEP_TYPE_MAP)) {
    const n = counts[nrType] ?? 0
    if (n === 0) continue
    const label = NR_TYPE_LABEL[nrType] ?? nrType
    const needsAI = ['STEP_MONITOR'].includes(nrType)
    const autoConverted = ['SCRIPT_BROWSER', 'SCRIPT_API'].includes(nrType)
    console.log(`    npx tsx src/cli.ts --step ${stepName.padEnd(18)} # ${n} monitor(s) — ${label}`)
    if (autoConverted) console.log(`    ${''.padEnd(38)}  → auto-converted to Playwright (AI fallback generated for any stubs)`)
    if (needsAI) console.log(`    ${''.padEnd(38)}  → AI-assisted conversion (see BATCH_PROMPT.md after running)`)
  }
  if (credentials.length > 0) {
    console.log(`    npx tsx src/cli.ts --step credentials`)
  }
  console.log(`    npx tsx src/cli.ts --step report`)

  console.log()
  console.log(`  Project scaffold created in ${outputDir}/`)
  console.log('='.repeat(62))
  console.log()

  return true
}

// ---------------------------------------------------------------------------
// PER-TYPE MIGRATION — one step per NR monitor type
// ---------------------------------------------------------------------------
async function stepMigrateType(stepName: string, config: Config): Promise<boolean> {
  const nrType = STEP_TYPE_MAP[stepName]
  const label = NR_TYPE_LABEL[nrType] ?? nrType
  const checklyType = STEP_CHECKLY_TYPE[stepName]
  const subdir = STEP_SUBDIR[stepName]

  console.log(`\n[${stepName}] Migrating ${label} monitors (${nrType} → ${checklyType})...`)

  const outputDir = config.migration.output_dir
  const rawDir = path.join(outputDir, 'raw')

  const scriptsPath = path.join(rawDir, 'monitors_with_scripts.json')
  const basePath = path.join(rawDir, 'monitors.json')
  const monitorsPath = fs.existsSync(scriptsPath) ? scriptsPath : basePath

  if (!fs.existsSync(monitorsPath)) {
    console.error(`\n  ERROR: ${basePath} not found. Run --step discover first.\n`)
    return false
  }

  const { loadMonitors } = await import('./newrelic/fetcher.js')
  const generator = await loadGenerator(stepName)

  const allMonitors = loadMonitors(monitorsPath)
  const monitors = allMonitors.filter(m => m.type === nrType)

  if (monitors.length === 0) {
    console.log(`  No ${label} monitors found — nothing to migrate.`)
    console.log(`  Step OK.\n`)
    return true
  }

  // Every generated check imports the umbrella `migrated-from-nr` group, so
  // make sure that file exists before we start emitting checks — necessary
  // when this step is invoked directly without going through `discover`.
  const { generateMigratedGroup } = await import('./checkly/project.js')
  generateMigratedGroup(outputDir)

  console.log(`  Found ${monitors.length} monitor(s) of type ${nrType}.`)

  const checksDir = path.join(outputDir, '__checks__', subdir)
  fs.mkdirSync(checksDir, { recursive: true })

  const statuses: any[] = []

  for (const monitor of monitors) {
    const [locations] = generator.mapLocations(monitor.locations)
    const [frequency] = generator.mapFrequency(monitor.frequency)

    let tsContent: string | [string, string]
    let warnings: string[]

    try {
      ;[tsContent, warnings] = generator.generate(monitor)
    } catch (e: any) {
      console.log(`    ✖ ${monitor.name} — generation error: ${e.message}`)
      statuses.push(makeStatus(monitor, nrType, checklyType, 'failed', undefined, [], locations, frequency, [`Generation error: ${e.message}`]))
      continue
    }

    const filename = generator.getFilename(monitor)
    const filePath = path.join(checksDir, filename)

    if (Array.isArray(tsContent)) {
      const [checkContent, specContent] = tsContent
      fs.writeFileSync(filePath, checkContent, 'utf-8')
      const specFilename = generator.getSpecFilename(monitor)
      fs.writeFileSync(path.join(checksDir, specFilename), specContent, 'utf-8')
    } else {
      fs.writeFileSync(filePath, tsContent, 'utf-8')
    }

    // A monitor is a "stub" only when the generator explicitly marks it as
    // such — typically because the converter could not handle the script and
    // produced a TODO template. Individual partial-conversion warnings (e.g.
    // an unrecognized assert method) do NOT downgrade an otherwise successful
    // conversion to stub status.
    const isStub = warnings.some(w => /\bstub\b/i.test(w))
    const hasReviewNote = warnings.some(w => /manual\s+review\s+needed/i.test(w))
    const status = isStub ? 'stub_generated' : 'migrated'

    const relPath = path.relative(process.cwd(), filePath)
    const icon = isStub ? '~' : (hasReviewNote ? '◐' : '✔')
    const note = isStub
      ? ' (auto-conversion failed — AI fallback available)'
      : (hasReviewNote ? ' (partial conversion — review warnings)' : '')
    console.log(`    ${icon} ${monitor.name}${note}`)
    if (warnings.length > 0) {
      for (const w of warnings) console.log(`      ⚠ ${w}`)
    }

    statuses.push(makeStatus(monitor, nrType, checklyType, status, relPath, warnings, locations, frequency))
  }

  // Persist per-type statuses
  const statusesDir = path.join(rawDir, 'statuses')
  fs.mkdirSync(statusesDir, { recursive: true })
  fs.writeFileSync(path.join(statusesDir, `${stepName}.json`), JSON.stringify(statuses, null, 2), 'utf-8')

  const migrated = statuses.filter(s => s.status === 'migrated').length
  const stubs = statuses.filter(s => s.status === 'stub_generated').length
  const failed = statuses.filter(s => s.status === 'failed').length

  // Generate AI conversion prompts for stub-type steps
  const AI_PROMPT_STEPS = ['scripted-browser', 'step-monitor']
  if (AI_PROMPT_STEPS.includes(stepName) && stubs > 0) {
    const { generateAIPrompts } = await import('./aiPrompts.js')
    const stubIds = new Set(statuses.filter(s => s.status === 'stub_generated').map((s: any) => s.nr_id))
    const stubMonitors = monitors.filter(m => stubIds.has(m.id))
    generateAIPrompts(stubMonitors, stepName, checksDir, outputDir)
    const convertDir = path.join(outputDir, 'to_convert', stepName)
    const batchFile  = path.relative(process.cwd(), path.join(convertDir, 'BATCH_PROMPT.md'))
    const isAutoConverted = ['scripted-browser', 'scripted-api'].includes(stepName)
    console.log(`  AI fallback prompt → ${batchFile}`)
    if (isAutoConverted) {
      console.log(`    ${stubs} monitor(s) could not be auto-converted — paste this file into an AI tool as fallback`)
    } else {
      console.log(`    Paste the entire file into an AI tool to convert all ${stubs} monitor(s)`)
    }
  }

  // Run checkly test on generated specs if --test flag is set
  // Only makes sense for BrowserCheck steps that produce .spec.ts files
  const TESTABLE_STEPS = ['scripted-browser', 'scripted-api', 'broken-links', 'browser', 'step-monitor']
  if (opts.test && TESTABLE_STEPS.includes(stepName) && migrated + stubs > 0) {
    const testResults = await runChecklyTest(statuses, outputDir)
    for (const [name, result] of testResults.entries()) {
      const idx = statuses.findIndex(s => s.name === name)
      if (idx === -1) continue
      statuses[idx].checkly_test = result.status
      if (result.status === 'passed') {
        console.log(`    ✔ [test] ${name} — passed`)
      } else if (result.status === 'failed') {
        console.log(`    ✖ [test] ${name} — FAILED (manual fix required)`)
        if (result.error) console.log(`      ${result.error}`)
      }
    }
    // Persist updated statuses with test results
    fs.writeFileSync(path.join(statusesDir, `${stepName}.json`), JSON.stringify(statuses, null, 2), 'utf-8')

    if (testResults.size > 0) {
      const testPassed  = [...testResults.values()].filter(r => r.status === 'passed').length
      const testFailed  = [...testResults.values()].filter(r => r.status === 'failed').length
      const testSkipped = [...testResults.values()].filter(r => r.status === 'skipped').length
      const parts = [`${testPassed} passed`, `${testFailed} failed`]
      if (testSkipped > 0) parts.push(`${testSkipped} skipped`)
      if (stubs > 0) parts.push(`${stubs} stub(s) not tested`)
      console.log()
      console.log(`  Test results: ${parts.join(', ')}`)
    }
  }

  console.log()
  console.log(`  Results: ${migrated} migrated, ${stubs} stub(s), ${failed} failed`)
  console.log(`  Files written to ${checksDir}/`)
  console.log(`  Step OK.\n`)
  return failed < monitors.length
}

// ---------------------------------------------------------------------------
// CREDENTIALS
// ---------------------------------------------------------------------------
async function stepCredentials(config: Config): Promise<boolean> {
  console.log('\n[credentials] Migrating secure credentials...')

  const outputDir = config.migration.output_dir
  const rawDir = path.join(outputDir, 'raw')
  const credsPath = path.join(rawDir, 'credentials.json')

  if (!fs.existsSync(credsPath)) {
    console.error(`\n  ERROR: ${credsPath} not found. Run --step discover first.\n`)
    return false
  }

  const { loadCredentials, loadMonitors } = await import('./newrelic/fetcher.js')
  const { migrateCredentials } = await import('./credentials.js')
  // migrateCredentials is now synchronous — no interactive prompts

  const credentials = loadCredentials(credsPath)
  console.log(`  Found ${credentials.length} secure credential(s) in NewRelic.`)

  // Load all monitors (with their scripts) so we can detect which credentials
  // are actually referenced. Without this, every credential is migrated even
  // if it is orphaned in NewRelic, which leads to dead env vars in Checkly.
  const scriptsPath = path.join(rawDir, 'monitors_with_scripts.json')
  const basePath = path.join(rawDir, 'monitors.json')
  const monitorsPath = fs.existsSync(scriptsPath) ? scriptsPath : basePath
  const monitors = fs.existsSync(monitorsPath) ? loadMonitors(monitorsPath) : []
  if (monitors.length === 0) {
    console.log('  WARNING: no monitors loaded — every credential will be treated as used.')
    console.log('           Run --step discover first to enable orphan detection.')
  }

  const results = migrateCredentials(credentials, monitors, outputDir)

  fs.writeFileSync(
    path.join(rawDir, 'credential_results.json'),
    JSON.stringify(
      results.map(r => ({
        key: r.key,
        description: r.description,
        status: r.status,
        used_by: r.used_by,
      })),
      null,
      2,
    ),
    'utf-8',
  )

  console.log()
  console.log('  Step OK.\n')
  return true
}

// ---------------------------------------------------------------------------
// REPORT
// ---------------------------------------------------------------------------
async function stepReport(config: Config): Promise<boolean> {
  console.log('\n[report] Generating migration report...')

  const outputDir = config.migration.output_dir
  const rawDir = path.join(outputDir, 'raw')
  const { buildReport, writeReport, printSummary } = await import('./report.js')

  // Collect all per-type statuses
  const statusesDir = path.join(rawDir, 'statuses')
  let monitorStatuses: any[] = []
  if (fs.existsSync(statusesDir)) {
    for (const file of fs.readdirSync(statusesDir).filter(f => f.endsWith('.json'))) {
      const data = JSON.parse(fs.readFileSync(path.join(statusesDir, file), 'utf-8'))
      monitorStatuses.push(...data)
    }
  } else {
    console.log('  WARNING: No migration steps have been run yet. Run type steps first.')
  }

  // Also include any monitors from the old single-file format (backward compat)
  const legacyStatusesPath = path.join(rawDir, 'monitor_statuses.json')
  if (fs.existsSync(legacyStatusesPath) && monitorStatuses.length === 0) {
    monitorStatuses = JSON.parse(fs.readFileSync(legacyStatusesPath, 'utf-8'))
  }

  // Load credentials results
  let credentialResults: any[] = []
  const credResultsPath = path.join(rawDir, 'credential_results.json')
  if (fs.existsSync(credResultsPath)) {
    credentialResults = JSON.parse(fs.readFileSync(credResultsPath, 'utf-8'))
  }

  // Load fetch errors
  let fetchErrors: any[] = []
  for (const errFile of ['fetch_errors.json', 'script_errors.json']) {
    const p = path.join(rawDir, errFile)
    if (fs.existsSync(p)) fetchErrors.push(...JSON.parse(fs.readFileSync(p, 'utf-8')))
  }

  const report = buildReport(monitorStatuses, credentialResults, fetchErrors)
  const reportPath = 'migration_report.json'
  writeReport(report, reportPath)

  printSummary(report, outputDir)
  console.log(`  Full report written to ${reportPath}`)
  console.log('  Step OK.\n')

  const total = report.summary.newrelic_total ?? 0
  const migrated = report.summary.migrated ?? 0
  return total === 0 || migrated > 0
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Scans all monitor locations and returns a map of
 * private location IDs → list of monitor names that use them.
 * A location is considered private if it is not in the Checkly LOCATION_MAP
 * (i.e. it doesn't match any known AWS_* public region).
 */
// ---------------------------------------------------------------------------
// Checkly test runner
// ---------------------------------------------------------------------------

interface ChecklyTestResult { status: 'passed' | 'failed' | 'skipped'; error?: string }

async function runChecklyTest(
  statuses: any[],
  outputDir: string,
): Promise<Map<string, ChecklyTestResult>> {
  const results = new Map<string, ChecklyTestResult>()

  // Only test monitors that were successfully converted (not stubs — placeholder code)
  const toTest = statuses.filter(s => s.status === 'migrated' && s.output_file)
  if (toTest.length === 0) return results

  // Require local checkly install (npm install must have been run in outputDir)
  const checklyBin = path.resolve(outputDir, 'node_modules', '.bin', 'checkly')
  if (!fs.existsSync(checklyBin)) {
    console.log()
    console.log(`  ⚠ --test skipped: Checkly CLI not found in ${outputDir}/node_modules/`)
    console.log(`    Run 'npm install' in ${outputDir}/ then retry.`)
    return results
  }

  console.log()
  console.log(`  Running checkly test on ${toTest.length} generated spec(s)...`)

  // Build a regex matching any of the generated logical IDs (basename without ext)
  const specPattern = toTest
    .map(s => path.basename(s.output_file ?? '', '.check.ts').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')

  const proc = spawnSync(
    checklyBin,
    ['test', specPattern, '--reporter', 'json', '--timeout', '60000'],
    {
      cwd: path.resolve(outputDir),
      encoding: 'utf-8',
      timeout: 180_000,
      // Clear tsx loader hooks so the child process uses its own jiti loader
      env: { ...process.env, NODE_OPTIONS: '' },
    },
  )

  if (proc.error) {
    console.log(`    ⚠ checkly test error: ${proc.error.message}`)
    return results
  }

  // Parse ndjson from stdout — checkly JSON reporter emits one object per line
  // Each line: { name, checkType, hasErrors, runError, ... }
  interface ChecklyJsonEntry { name?: string; hasErrors?: boolean; runError?: string; passed?: boolean }

  const stdout = proc.stdout ?? ''
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const entry: ChecklyJsonEntry = JSON.parse(trimmed)
      if (!entry.name) continue
      const matched = toTest.find(s => s.name === entry.name)
      if (!matched) continue
      const passed = entry.passed ?? !entry.hasErrors
      results.set(matched.name, passed
        ? { status: 'passed' }
        : { status: 'failed', error: entry.runError ?? 'Test failed — run checkly test manually for details' }
      )
    } catch { /* non-JSON line, skip */ }
  }

  // Fallback: if JSON gave nothing, use exit code for single-check runs
  for (const s of toTest) {
    if (results.has(s.name)) continue
    if (toTest.length === 1) {
      results.set(s.name, proc.status === 0
        ? { status: 'passed' }
        : { status: 'failed', error: `checkly test exited with code ${proc.status}` }
      )
    } else {
      results.set(s.name, { status: 'skipped' })
    }
  }

  return results
}

/**
 * Scans monitor scripts and step definitions for $env.KEY references.
 * Returns a map of variable name → list of monitor names that use it.
 */
function scanEnvRefs(monitors: any[]): Map<string, string[]> {
  const result = new Map<string, string[]>()
  const pattern = /\$env\.([A-Z0-9_]+)/g
  for (const monitor of monitors) {
    const sources: string[] = []
    if (monitor.script) sources.push(monitor.script)
    if (monitor.steps) sources.push(JSON.stringify(monitor.steps))
    for (const source of sources) {
      pattern.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = pattern.exec(source)) !== null) {
        const varName = match[1]
        const existing = result.get(varName) ?? []
        if (!existing.includes(monitor.name)) existing.push(monitor.name)
        result.set(varName, existing)
      }
    }
  }
  return result
}

function detectPrivateLocations(
  monitors: any[],
  locationMap: Record<string, string>,
): Map<string, string[]> {
  const result = new Map<string, string[]>()
  for (const monitor of monitors) {
    for (const loc of monitor.locations ?? []) {
      if (!locationMap[loc]) {
        const existing = result.get(loc) ?? []
        existing.push(monitor.name)
        result.set(loc, existing)
      }
    }
  }
  return result
}

async function loadGenerator(stepName: string): Promise<any> {
  switch (stepName) {
    case 'availability':     return new (await import('./checkly/generators/urlMonitor.js')).UrlMonitorGenerator()
    case 'ssl':              return new (await import('./checkly/generators/certCheck.js')).CertCheckGenerator()
    case 'broken-links':     return new (await import('./checkly/generators/brokenLinks.js')).BrokenLinksGenerator()
    case 'browser':          return new (await import('./checkly/generators/browserCheck.js')).BrowserCheckGenerator()
    case 'scripted-browser': return new (await import('./checkly/generators/browserCheck.js')).BrowserCheckGenerator()
    case 'scripted-api':     return new (await import('./checkly/generators/scriptedApiAsBrowserCheck.js')).ScriptedApiAsBrowserCheckGenerator()
    case 'step-monitor':     return new (await import('./checkly/generators/browserCheck.js')).BrowserCheckGenerator()
    default: throw new Error(`No generator for step '${stepName}'`)
  }
}

function makeStatus(
  monitor: any,
  nrType: string,
  checklyType: string,
  status: string,
  outputFile: string | undefined,
  warnings: string[],
  checklyLocations: string[],
  frequencyMapped: number,
  extraWarnings?: string[],
): any {
  return {
    nr_id: monitor.id,
    name: monitor.name,
    nr_type: nrType,
    checkly_type: checklyType,
    status,
    output_file: outputFile ?? null,
    warnings: [...warnings, ...(extraWarnings ?? [])],
    nr_locations: monitor.locations,
    checkly_locations: checklyLocations,
    frequency_original: monitor.frequency,
    frequency_mapped: frequencyMapped,
  }
}

main()
