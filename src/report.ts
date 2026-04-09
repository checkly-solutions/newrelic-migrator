import * as fs from 'node:fs'
import { CredentialMigrationResult } from './credentials.js'

export interface MonitorMigrationStatus {
  nr_id: string
  name: string
  nr_type: string
  checkly_type: string
  status: 'migrated' | 'stub_generated' | 'failed'
  output_file?: string
  warnings: string[]
  nr_locations: string[]
  checkly_locations: string[]
  frequency_original: number
  frequency_mapped: number
}

export interface MigrationReport {
  generated_at: string
  tool_version: string
  summary: Record<string, number>
  by_type: Record<string, Record<string, number>>
  monitors: any[]
  credentials: any[]
  fetch_errors: any[]
  next_steps: string[]
}

const TOOL_VERSION = '1.0.0'

export function buildReport(
  monitorStatuses: MonitorMigrationStatus[],
  credentialResults: CredentialMigrationResult[],
  fetchErrors: any[],
): MigrationReport {
  const total = monitorStatuses.length
  const migrated = monitorStatuses.filter(m => m.status === 'migrated').length
  const stubs = monitorStatuses.filter(m => m.status === 'stub_generated').length
  const failed = monitorStatuses.filter(m => m.status === 'failed').length

  const credTotal = credentialResults.length

  const seenTypes = [...new Set(monitorStatuses.map(m => m.nr_type))].sort()
  const byType: Record<string, Record<string, number>> = {}
  for (const nrType of seenTypes) {
    const typeMonitors = monitorStatuses.filter(m => m.nr_type === nrType)
    byType[nrType] = {
      total: typeMonitors.length,
      migrated: typeMonitors.filter(m => m.status === 'migrated').length,
      stubs: typeMonitors.filter(m => m.status === 'stub_generated').length,
      failed: typeMonitors.filter(m => m.status === 'failed').length,
    }
  }

  return {
    generated_at: new Date().toISOString(),
    tool_version: TOOL_VERSION,
    summary: {
      newrelic_total: total,
      migrated,
      stub_generated: stubs,
      failed,
      credentials_total: credTotal,
    },
    by_type: byType,
    monitors: monitorStatuses.map(m => ({ ...m })),
    credentials: credentialResults.map(c => ({ key: c.key, description: c.description, checkly_type: c.checkly_type })),
    fetch_errors: fetchErrors,
    next_steps: buildNextSteps(monitorStatuses, credentialResults),
  }
}

export function writeReport(report: MigrationReport, outputPath: string): void {
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf-8')
}

export function printSummary(report: MigrationReport, outputDir: string): void {
  const s = report.summary
  const total = s.newrelic_total ?? 0
  const migrated = s.migrated ?? 0
  const stubs = s.stub_generated ?? 0
  const failed = s.failed ?? 0

  const pct = (n: number) => total > 0 ? `(${Math.round(n / total * 100)}%)` : ''

  console.log()
  console.log('='.repeat(60))
  console.log('  MIGRATION REPORT')
  console.log('='.repeat(60))
  console.log()
  console.log(`  Total NR Monitors : ${total}`)
  console.log(`  Migrated          : ${String(migrated).padEnd(4)} ${pct(migrated)}`)
  console.log(`  Stubs (manual)    : ${String(stubs).padEnd(4)} ${pct(stubs)}`)
  console.log(`  Failed            : ${String(failed).padEnd(4)} ${pct(failed)}`)
  console.log()

  if (Object.keys(report.by_type).length > 0) {
    console.log('  By Type:')
    for (const [nrType, counts] of Object.entries(report.by_type)) {
      const t = counts.total, m = counts.migrated, st = counts.stubs, fa = counts.failed
      let note = ''
      if (st > 0) note += `  → ${st} stub(s) requiring manual work`
      if (fa > 0) note += `  → ${fa} failed (see report)`
      console.log(`    ${nrType.padEnd(20)} ${m}/${t} migrated${note}`)
    }
    console.log()
  }

  const credTotal = s.credentials_total ?? 0
  if (credTotal > 0) {
    console.log(`  Credentials : ${credTotal} key(s) — fill output/.env + run output/set_checkly_env.sh`)
    console.log()
  }

  if (report.fetch_errors.length > 0) {
    console.log(`  Fetch errors: ${report.fetch_errors.length} (see migration_report.json → fetch_errors)`)
    console.log()
  }

  if (report.next_steps.length > 0) {
    console.log('  NEXT STEPS:')
    report.next_steps.forEach((step, i) => console.log(`    ${i + 1}. ${step}`))
    console.log()
  }

  console.log('='.repeat(60))
  console.log()
}

function buildNextSteps(
  monitorStatuses: MonitorMigrationStatus[],
  credentialResults: CredentialMigrationResult[],
): string[] {
  const steps: string[] = []

  const stubs = monitorStatuses.filter(m => m.status === 'stub_generated')
  const browserStubs = stubs.filter(m => ['SCRIPT_BROWSER', 'STEP_MONITOR'].includes(m.nr_type))
  const apiStubs = stubs.filter(m => m.nr_type === 'SCRIPT_API')

  if (browserStubs.length > 0) {
    steps.push(
      `Convert ${browserStubs.length} browser/step stub(s): open output/to_convert/scripted-browser/ ` +
      '(or step-monitor/) — configure CONVERSION_INSTRUCTIONS.md as AI system prompt, paste each .js/.json'
    )
  }
  if (apiStubs.length > 0) {
    steps.push(
      `Convert ${apiStubs.length} API stub(s): open output/to_convert/scripted-api/ ` +
      '— configure CONVERSION_INSTRUCTIONS.md as AI system prompt, paste each .js'
    )
  }

  if (credentialResults.length > 0) {
    steps.push(
      `Fill in ${credentialResults.length} credential value(s) in output/.env (local testing) ` +
      'and output/set_checkly_env.sh (Checkly account), then run: bash set_checkly_env.sh'
    )
  }

  steps.push('cd output && npm install')
  steps.push('npx checkly test --reporter=list   # dry run')
  steps.push('npx checkly deploy                 # deploy to Checkly')

  return steps
}
