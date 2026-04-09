import * as fs from 'node:fs'
import * as path from 'node:path'
import { SecureCredential } from './newrelic/models.js'

export type ChecklyVarType = 'secret' | 'locked' | 'public'

export interface CredentialMigrationResult {
  key: string
  description: string
  checkly_type: ChecklyVarType
  status: 'pending'
}

/**
 * Exports NewRelic secure credentials as:
 *  - output/.env            → for local `npx checkly test` (fill REPLACE_ME values)
 *  - output/set_checkly_env.sh → ready-to-run shell script using `checkly env add`
 *
 * All NR secure credentials default to Checkly "secret" (values hidden after creation).
 * Users can change the type to "locked" or "public" before running the script.
 */
export function migrateCredentials(
  credentials: SecureCredential[],
  outputDir: string,
): CredentialMigrationResult[] {
  if (credentials.length === 0) {
    console.log('  No secure credentials found in NewRelic.')
    return []
  }

  const results: CredentialMigrationResult[] = credentials.map(c => ({
    key: c.key,
    description: c.description,
    checkly_type: 'secret',
    status: 'pending',
  }))

  const envPath    = path.join(outputDir, '.env')
  const scriptPath = path.join(outputDir, 'set_checkly_env.sh')

  writeEnvFile(credentials, envPath)
  writeShellScript(credentials, scriptPath)

  console.log()
  console.log(`  ${credentials.length} credential key(s) exported from NewRelic.`)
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

function writeEnvFile(credentials: SecureCredential[], envPath: string): void {
  const lines = [
    '# Checkly environment variables — used by `npx checkly test` for local runs.',
    '# Fill in each REPLACE_ME with the actual value.',
    '# DO NOT COMMIT THIS FILE.',
    '',
  ]
  for (const cred of credentials) {
    if (cred.description) lines.push(`# ${cred.description}`)
    lines.push(`${cred.key}=REPLACE_ME`)
    lines.push('')
  }
  fs.writeFileSync(envPath, lines.join('\n'), 'utf-8')
}

function writeShellScript(credentials: SecureCredential[], scriptPath: string): void {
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

  for (const cred of credentials) {
    if (cred.description) lines.push(`# ${cred.description}`)
    lines.push(`checkly env add ${cred.key} "REPLACE_ME" --secret`)
    lines.push('')
  }

  fs.writeFileSync(scriptPath, lines.join('\n'), 'utf-8')
  fs.chmodSync(scriptPath, 0o755)
}
