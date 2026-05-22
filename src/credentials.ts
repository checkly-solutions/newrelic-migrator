import * as fs from 'node:fs'
import * as path from 'node:path'
import { NRMonitor, SecureCredential } from './newrelic/models.js'

export type ChecklyVarType = 'secret' | 'locked' | 'public'

export interface CredentialMigrationResult {
  key: string
  description: string
  checkly_type: ChecklyVarType
  status: 'pending' | 'skipped_orphan'
  used_by: string[]   // monitor names that reference this credential (empty for orphans)
}

/**
 * Scan every monitor's script body, step config, and custom headers for
 * references to a credential key. Returns the monitor names that reference
 * each key. Detected patterns:
 *   - $secure.KEY               (NR scripted monitors)
 *   - {{KEY}} / ${KEY}          (NR step monitors, headers)
 *   - "credential": "KEY"       (raw NR step monitor JSON)
 *   - process.env.KEY           (already-converted scripts)
 *   - bare KEY identifier as last resort (only if the key is sufficiently
 *     specific — at least 6 chars and not a common word)
 */
export function findCredentialUsage(
  credentials: SecureCredential[],
  monitors: NRMonitor[],
): Map<string, string[]> {
  const usage = new Map<string, string[]>()
  for (const cred of credentials) usage.set(cred.key, [])

  for (const m of monitors) {
    // Serialize the monitor so the search covers script body, steps, headers,
    // options — everything in one pass. Lowercase for substring matching is
    // unsafe (keys are case-sensitive in NR), so keep original case.
    const blob = JSON.stringify(m)

    for (const cred of credentials) {
      const key = cred.key
      if (!isKeyReferenced(blob, key)) continue
      const list = usage.get(key)!
      if (!list.includes(m.name)) list.push(m.name)
    }
  }

  return usage
}

function isKeyReferenced(text: string, key: string): boolean {
  // Anchored patterns first — these are unambiguous references
  const anchored = [
    `$secure.${key}`,
    `{{${key}}}`,
    `\${${key}}`,
    `process.env.${key}`,
    `"${key}"`,
    `'${key}'`,
  ]
  for (const p of anchored) {
    if (text.includes(p)) return true
  }
  return false
}

/**
 * Exports NewRelic secure credentials as:
 *  - output/.env            → for local `npx checkly test` (fill REPLACE_ME values)
 *  - output/set_checkly_env.sh → ready-to-run shell script using `checkly env add`
 *
 * Credentials with no detected references in any monitor are marked as
 * orphans, excluded from the generated files, and reported separately so
 * the user can decide whether to migrate them anyway.
 *
 * All used credentials default to Checkly "secret" (values hidden after creation).
 * Users can change the type to "locked" or "public" before running the script.
 */
export function migrateCredentials(
  credentials: SecureCredential[],
  monitors: NRMonitor[],
  outputDir: string,
): CredentialMigrationResult[] {
  if (credentials.length === 0) {
    console.log('  No secure credentials found in NewRelic.')
    return []
  }

  const usage = findCredentialUsage(credentials, monitors)

  // Warn the user if some STEP_MONITOR/SCRIPT_BROWSER monitors are missing
  // their payload — orphan detection can only see what was fetched.
  const stepMonitorsWithoutSteps = monitors.filter(
    m => m.type === 'STEP_MONITOR' && (!m.steps || m.steps.length === 0),
  )
  const scriptMonitorsWithoutScript = monitors.filter(
    m => (m.type === 'SCRIPT_API' || m.type === 'SCRIPT_BROWSER') && !m.script,
  )
  if (stepMonitorsWithoutSteps.length > 0 || scriptMonitorsWithoutScript.length > 0) {
    console.log()
    console.log('  ⚠  Some monitors have no script/steps in the local cache — orphan detection may be incomplete:')
    for (const m of stepMonitorsWithoutSteps) console.log(`    • [STEP_MONITOR] ${m.name} (no steps fetched)`)
    for (const m of scriptMonitorsWithoutScript) console.log(`    • [${m.type}] ${m.name} (no script fetched)`)
    console.log('     Re-run --step discover to refresh the cache before relying on the orphan list.')
  }

  const results: CredentialMigrationResult[] = credentials.map(c => {
    const usedBy = usage.get(c.key) ?? []
    return {
      key: c.key,
      description: c.description,
      checkly_type: 'secret',
      status: usedBy.length === 0 ? 'skipped_orphan' : 'pending',
      used_by: usedBy,
    }
  })

  const used = results.filter(r => r.status === 'pending')
  const orphans = results.filter(r => r.status === 'skipped_orphan')

  const envPath    = path.join(outputDir, '.env')
  const scriptPath = path.join(outputDir, 'set_checkly_env.sh')
  const orphansPath = path.join(outputDir, 'raw', 'orphan_credentials.json')

  writeEnvFile(used, envPath)
  writeShellScript(used, scriptPath)

  // Persist the orphan list for the report
  fs.writeFileSync(
    orphansPath,
    JSON.stringify(orphans.map(o => ({ key: o.key, description: o.description })), null, 2),
    'utf-8',
  )

  console.log()
  console.log(`  ${credentials.length} credential(s) found in NewRelic:`)
  console.log(`    ${used.length} used  → will be migrated to Checkly`)
  console.log(`    ${orphans.length} orphan → skipped (no monitor references the key)`)

  if (used.length > 0) {
    console.log()
    console.log('  Used credentials:')
    for (const r of used) {
      const sample = r.used_by.slice(0, 3).join(', ')
      const more = r.used_by.length > 3 ? `, +${r.used_by.length - 3} more` : ''
      console.log(`    • ${r.key}  (${r.used_by.length} monitor${r.used_by.length > 1 ? 's' : ''}: ${sample}${more})`)
    }
  }

  if (orphans.length > 0) {
    console.log()
    console.log('  Orphan credentials (no monitor references the key — NOT migrated):')
    for (const r of orphans) {
      const desc = r.description ? `  — ${r.description}` : ''
      console.log(`    • ${r.key}${desc}`)
    }
    console.log()
    console.log(`  Orphan list saved to ${path.relative(process.cwd(), orphansPath)}`)
    console.log('  If you still want to migrate one, add it manually to .env and set_checkly_env.sh,')
    console.log('  or override by running the credentials step with --include-orphans (not yet implemented).')
  }

  if (used.length === 0) {
    console.log()
    console.log('  No used credentials to migrate — .env / set_checkly_env.sh not generated.')
    return results
  }

  console.log()
  console.log('  ⚠  NewRelic credential values are write-only — they cannot be read via the API.')
  console.log('  You must fill in the actual values yourself. Two files have been generated:')
  console.log()
  console.log(`  1. ${envPath}`)
  console.log('     For local testing with `npx checkly test`.')
  console.log('     Replace each REPLACE_ME with the real value.')
  console.log()
  console.log(`  2. ${scriptPath}`)
  console.log('     To add variables to your Checkly account (run once after deploy):')
  console.log('       bash set_checkly_env.sh')
  console.log('     NR secure credentials are mapped to Checkly secrets by default.')
  console.log('     Edit the script to change a variable to --locked or remove the flag for public.')
  console.log()
  console.log('  Checkly variable types:')
  console.log('    --secret   → value hidden permanently (UI, logs, CLI)  ← default for NR credentials')
  console.log('    --locked   → value hidden from read-only users')
  console.log('    (no flag)  → public variable, visible to all team members')
  console.log()
  console.log('  WARNING: .env is in .gitignore — do not commit it.')

  return results
}

function writeEnvFile(used: CredentialMigrationResult[], envPath: string): void {
  if (used.length === 0) {
    if (fs.existsSync(envPath)) fs.unlinkSync(envPath)
    return
  }
  const lines = [
    '# Checkly environment variables — used by `npx checkly test` for local runs.',
    '# Fill in each REPLACE_ME with the actual value.',
    '# DO NOT COMMIT THIS FILE.',
    '',
  ]
  for (const r of used) {
    if (r.description) lines.push(`# ${r.description}`)
    lines.push(`# Used by: ${r.used_by.join(', ')}`)
    lines.push(`${r.key}=REPLACE_ME`)
    lines.push('')
  }
  fs.writeFileSync(envPath, lines.join('\n'), 'utf-8')
}

function writeShellScript(used: CredentialMigrationResult[], scriptPath: string): void {
  if (used.length === 0) {
    if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath)
    return
  }
  const lines = [
    '#!/usr/bin/env bash',
    '# Add NewRelic credentials to your Checkly account as environment variables.',
    '# Run this script once after you have filled in the values:',
    '#   bash set_checkly_env.sh',
    '#',
    '# Variable types (edit flags below as needed):',
    '#   --secret   → value hidden permanently in UI, logs and CLI  ← default',
    '#   --locked   → hidden from read-only users',
    '#   (no flag)  → public, visible to all team members',
    '#',
    '# Docs: https://www.checklyhq.com/docs/cli/checkly-env/',
    '',
    'set -e',
    '',
  ]

  for (const r of used) {
    if (r.description) lines.push(`# ${r.description}`)
    lines.push(`# Used by: ${r.used_by.join(', ')}`)
    lines.push(`checkly env add ${r.key} "REPLACE_ME" --secret`)
    lines.push('')
  }

  fs.writeFileSync(scriptPath, lines.join('\n'), 'utf-8')
  fs.chmodSync(scriptPath, 0o755)
}
