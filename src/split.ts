/**
 * Splits the migrated output into one self-contained Checkly project per
 * target so each can be deployed independently via `npx checkly deploy`.
 *
 * This is a POST-MIGRATION tool. It does not touch the migration pipeline.
 * Workflow:
 *   1. Run the migration normally (`npx tsx src/cli.ts ...`)
 *   2. Run this splitter (`npx tsx src/split.ts`)
 *   3. Each target dir under `output/<target>/` is a deployable project:
 *      `cd output/<target> && npx checkly deploy`
 *
 * Classification rules and target metadata live in `split.yml` (next to
 * `config.yml`). Example:
 *
 *   targets:
 *     - dir: jlr
 *       project_name: "Configteq — Migrated from NewRelic"
 *       logical_id: configteq-nr-migrated
 *       match: '\bJLR\b'         # JS regex, case-insensitive
 *     - dir: other
 *       project_name: "Storyteq — Migrated from NewRelic"
 *       logical_id: storyteq-nr-migrated
 *       match: default            # catch-all (must be the LAST target)
 *
 * Each generated target dir contains its own checkly.config.ts,
 * package.json, tsconfig.json, .gitignore, __checks__/ tree (with check
 * + spec files copied over), and migrated-from-nr.group.ts. The original
 * `output/__checks__/` is left untouched as a single source of truth.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as yaml from 'js-yaml'

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

interface SplitTarget {
  dir: string
  project_name: string
  logical_id: string
  /** A JS regex source (no flags) or the literal string 'default'. */
  match: string
}

interface SplitConfig {
  targets: SplitTarget[]
}

function loadSplitConfig(configPath: string): SplitConfig {
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Split config not found at ${configPath}. ` +
      `Create it with two or more entries — see src/split.ts header for the schema.`,
    )
  }
  const raw = yaml.load(fs.readFileSync(configPath, 'utf-8')) as any
  if (!raw?.targets || !Array.isArray(raw.targets) || raw.targets.length === 0) {
    throw new Error(`${configPath} must contain a non-empty 'targets:' list`)
  }
  for (const t of raw.targets) {
    for (const field of ['dir', 'project_name', 'logical_id', 'match']) {
      if (!t[field]) throw new Error(`Target is missing required field '${field}': ${JSON.stringify(t)}`)
    }
  }
  // Validate that 'default' only appears at most once and only as the last entry
  const defaultIdx = raw.targets.findIndex((t: SplitTarget) => t.match === 'default')
  if (defaultIdx !== -1 && defaultIdx !== raw.targets.length - 1) {
    throw new Error("A target with match: 'default' must be the LAST entry (catch-all)")
  }
  return { targets: raw.targets }
}

// ---------------------------------------------------------------------------
// Status loading & classification
// ---------------------------------------------------------------------------

interface MigratedCheck {
  name: string
  output_file: string  // relative to repo root, e.g. "output/__checks__/simple/foo.check.ts"
  nr_type: string
  checkly_type: string
  status: string
}

function loadAllStatuses(outputDir: string): MigratedCheck[] {
  const statusesDir = path.join(outputDir, 'raw', 'statuses')
  if (!fs.existsSync(statusesDir)) {
    throw new Error(
      `No statuses found at ${statusesDir}. ` +
      `Run the migration first (npx tsx src/cli.ts --step <type>).`,
    )
  }
  const all: MigratedCheck[] = []
  for (const f of fs.readdirSync(statusesDir).filter(n => n.endsWith('.json'))) {
    const entries = JSON.parse(fs.readFileSync(path.join(statusesDir, f), 'utf-8'))
    for (const e of entries) {
      if (e.output_file && (e.status === 'migrated' || e.status === 'stub_generated')) {
        all.push(e)
      }
    }
  }
  return all
}

function classify(check: MigratedCheck, targets: SplitTarget[]): SplitTarget {
  for (const t of targets) {
    if (t.match === 'default') return t
    const re = new RegExp(t.match, 'i')
    if (re.test(check.name)) return t
  }
  // No default target matched anything — should be rare given validation above
  throw new Error(
    `Monitor "${check.name}" did not match any target and no default target is defined`,
  )
}

// ---------------------------------------------------------------------------
// Per-target scaffolding
// ---------------------------------------------------------------------------

function scaffoldTarget(target: SplitTarget, targetRoot: string): void {
  fs.mkdirSync(targetRoot, { recursive: true })
  for (const sub of ['__checks__/simple', '__checks__/browser', '__checks__/api']) {
    fs.mkdirSync(path.join(targetRoot, sub), { recursive: true })
  }
  writeChecklyConfig(target, targetRoot)
  writePackageJson(target, targetRoot)
  writeTsConfig(targetRoot)
  writeGitignore(targetRoot)
  writeGroupFile(targetRoot)
}

function writeChecklyConfig(target: SplitTarget, targetRoot: string): void {
  const content = `import { defineConfig } from 'checkly'

export default defineConfig({
  projectName: ${JSON.stringify(target.project_name)},
  logicalId: ${JSON.stringify(target.logical_id)},
  repoUrl: '',
  checks: {
    activated: true,
    muted: false,
    runtimeId: '2024.02',
    frequency: 10,
    locations: ['us-east-1', 'eu-west-1'],
    tags: ['migrated-from-newrelic'],
    checkMatch: '**/__checks__/**/*.check.ts',
    browserChecks: {
      testMatch: '**/__checks__/**/*.spec.ts',
    },
  },
  cli: {
    runLocation: 'us-east-1',
  },
})
`
  fs.writeFileSync(path.join(targetRoot, 'checkly.config.ts'), content, 'utf-8')
}

function writePackageJson(target: SplitTarget, targetRoot: string): void {
  const pkg = {
    name: `nr-migrated-${target.dir}`,
    version: '1.0.0',
    description: `Synthetic monitoring checks migrated from NewRelic — ${target.project_name}`,
    scripts: {
      test: 'npx checkly test',
      deploy: 'npx checkly deploy',
    },
    devDependencies: {
      checkly: '^7.0.0',
      '@playwright/test': '^1.40.0',
      typescript: '^5.0.0',
      jiti: '^2.0.0',
    },
    dependencies: {
      axios: '^1.6.0',
    },
  }
  fs.writeFileSync(path.join(targetRoot, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf-8')
}

function writeTsConfig(targetRoot: string): void {
  const tsconfig = {
    compilerOptions: {
      target: 'ES2020',
      module: 'commonjs',
      strict: false,
      esModuleInterop: true,
      outDir: './dist',
      rootDir: './',
    },
    include: ['**/*.ts'],
    exclude: ['node_modules', 'dist'],
  }
  fs.writeFileSync(path.join(targetRoot, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2) + '\n', 'utf-8')
}

function writeGitignore(targetRoot: string): void {
  fs.writeFileSync(path.join(targetRoot, '.gitignore'), 'node_modules/\ndist/\n.env\n*.log\n', 'utf-8')
}

/**
 * Re-emits the migrated-from-nr group inside this target. The logicalId stays
 * the same across targets because Checkly logicalIds are project-scoped, and
 * each target deploys to a different Checkly project.
 */
function writeGroupFile(targetRoot: string): void {
  const content = `import { CheckGroupV2 } from 'checkly/constructs'

/**
 * Umbrella group holding every check migrated from NewRelic for this target.
 *
 * Mute / activate / delete the entire migration cohort by changing this
 * group's props instead of editing every check.
 */
export const migratedFromNrGroup = new CheckGroupV2('migrated-from-nr', {
  name: 'Migrated from NewRelic',
  activated: true,
  muted: false,
  tags: ['migrated-from-newrelic'],
  locations: [],
})
`
  fs.writeFileSync(path.join(targetRoot, '__checks__', 'migrated-from-nr.group.ts'), content, 'utf-8')
}

// ---------------------------------------------------------------------------
// Copying check files (+ adjacent spec files for BrowserChecks)
// ---------------------------------------------------------------------------

/**
 * Copies a `.check.ts` file (and its sibling `.spec.ts` if present) from
 * the original migration output into a target directory, preserving the
 * `__checks__/<subdir>/` layout so the relative group import resolves
 * correctly (the import is always `../migrated-from-nr.group`).
 */
function copyCheckToTarget(checkOriginalPath: string, targetRoot: string, sourceRoot: string): void {
  // checkOriginalPath is like "output/__checks__/simple/foo.check.ts"
  // We want to land it at "<targetRoot>/__checks__/simple/foo.check.ts"
  const relFromOutput = path.relative(sourceRoot, checkOriginalPath)
  const destPath = path.join(targetRoot, relFromOutput)
  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  fs.copyFileSync(checkOriginalPath, destPath)

  // BrowserChecks have a sibling .spec.ts with the same stem
  const specOriginal = checkOriginalPath.replace(/\.check\.ts$/, '.spec.ts')
  if (fs.existsSync(specOriginal)) {
    const specDest = destPath.replace(/\.check\.ts$/, '.spec.ts')
    fs.copyFileSync(specOriginal, specDest)
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): { config: string; sourceDir: string; clean: boolean } {
  let config = 'split.yml'
  let sourceDir = './output'
  let clean = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--config' || a === '-c') config = argv[++i]
    else if (a === '--source' || a === '-s') sourceDir = argv[++i]
    else if (a === '--clean') clean = true
    else if (a === '--help' || a === '-h') {
      console.log('Usage: npx tsx src/split.ts [--config split.yml] [--source ./output] [--clean]')
      console.log('  --config <path>  YAML file describing the targets (default: split.yml)')
      console.log('  --source <path>  Root of the migration output (default: ./output)')
      console.log('  --clean          Wipe each target dir before re-populating it')
      process.exit(0)
    }
  }
  return { config, sourceDir, clean }
}

function main(): void {
  const { config: configPath, sourceDir, clean } = parseArgs(process.argv.slice(2))
  const splitCfg = loadSplitConfig(configPath)
  const sourceRoot = path.resolve(sourceDir)

  const checks = loadAllStatuses(sourceRoot)
  console.log(`Loaded ${checks.length} migrated check(s) from ${sourceRoot}/raw/statuses/`)
  console.log(`Targets (${splitCfg.targets.length}):`)
  for (const t of splitCfg.targets) {
    console.log(`  • ${t.dir.padEnd(12)} match=${t.match!=='default'?`/${t.match}/i`:'(catch-all)'}  →  ${t.project_name}`)
  }
  console.log()

  // Scaffold each target dir (optionally cleaning first)
  for (const t of splitCfg.targets) {
    const targetRoot = path.join(sourceRoot, t.dir)
    if (clean && fs.existsSync(targetRoot)) {
      // Only wipe the parts we own — leave any node_modules/.env in place
      for (const owned of ['__checks__', 'checkly.config.ts', 'package.json', 'tsconfig.json', '.gitignore']) {
        const p = path.join(targetRoot, owned)
        if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true })
      }
    }
    scaffoldTarget(t, targetRoot)
  }

  // Classify and copy
  const counts = new Map<string, number>()
  for (const t of splitCfg.targets) counts.set(t.dir, 0)
  const unmatched: string[] = []

  for (const check of checks) {
    let target: SplitTarget
    try {
      target = classify(check, splitCfg.targets)
    } catch {
      unmatched.push(check.name)
      continue
    }
    copyCheckToTarget(path.resolve(check.output_file), path.join(sourceRoot, target.dir), sourceRoot)
    counts.set(target.dir, (counts.get(target.dir) ?? 0) + 1)
  }

  console.log('Split results:')
  for (const t of splitCfg.targets) {
    const n = counts.get(t.dir) ?? 0
    const root = path.relative(process.cwd(), path.join(sourceRoot, t.dir))
    console.log(`  ${t.dir.padEnd(12)} → ${String(n).padStart(4)} check(s) copied to ${root}/`)
  }
  if (unmatched.length > 0) {
    console.log()
    console.log(`  ⚠ ${unmatched.length} check(s) did not match any target:`)
    for (const n of unmatched.slice(0, 10)) console.log(`    • ${n}`)
    if (unmatched.length > 10) console.log(`    … (+${unmatched.length - 10} more)`)
    console.log(`    Tip: add a target with match: 'default' as the last entry to catch the rest.`)
  }

  console.log()
  console.log('Each target is now a deployable Checkly project:')
  for (const t of splitCfg.targets) {
    console.log(`  cd ${path.relative(process.cwd(), path.join(sourceRoot, t.dir))} && npm install && npx checkly deploy`)
  }
}

main()
