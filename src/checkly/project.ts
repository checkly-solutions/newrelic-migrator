import * as fs from 'node:fs'
import * as path from 'node:path'

/** Logical id of the umbrella group that holds every migrated check. */
export const MIGRATED_GROUP_LOGICAL_ID = 'migrated-from-nr'
/** Display name shown in the Checkly UI for the umbrella group. */
export const MIGRATED_GROUP_NAME = 'Migrated from NewRelic'
/** Name of the variable exported by the group file (used by generated checks). */
export const MIGRATED_GROUP_EXPORT = 'migratedFromNrGroup'
/** Relative path (from outputDir) of the group construct file. */
export const MIGRATED_GROUP_FILE = path.join('__checks__', 'migrated-from-nr.group.ts')

export function scaffoldProject(checklyAccountId: string, outputDir: string): void {
  for (const subdir of ['__checks__/simple', '__checks__/ssl', '__checks__/browser', '__checks__/api', 'raw/scripts']) {
    fs.mkdirSync(path.join(outputDir, subdir), { recursive: true })
  }
  generateConfig(outputDir)
  generatePackageJson(outputDir)
  generateTsConfig(outputDir)
  generateGitignore(outputDir)
  generateMigratedGroup(outputDir)
}

/**
 * Writes the single CheckGroup construct that every migrated check references
 * via its `group:` field. This keeps the migrated checks isolated under one
 * UI-visible umbrella so they don't pollute the user's existing config and
 * can be muted / activated / deleted en masse.
 *
 * Safe to call multiple times — the file is overwritten with the same content.
 */
export function generateMigratedGroup(outputDir: string): void {
  const filePath = path.join(outputDir, MIGRATED_GROUP_FILE)
  const content = `import { CheckGroupV2 } from 'checkly/constructs'

/**
 * Umbrella group holding every check migrated from NewRelic.
 *
 * Every generated check references this group via its \`group:\` field so
 * that all migrated monitors stay isolated under one UI-visible entry in
 * Checkly and don't pollute the rest of the account's configuration.
 *
 * - Mute, activate, or delete the entire migration cohort by changing
 *   props on this group instead of editing every check.
 * - Per-check overrides (locations, tags, frequency) still apply on top
 *   of any defaults you set here.
 */
export const ${MIGRATED_GROUP_EXPORT} = new CheckGroupV2('${MIGRATED_GROUP_LOGICAL_ID}', {
  name: '${MIGRATED_GROUP_NAME}',
  activated: true,
  muted: false,
  tags: ['migrated-from-newrelic'],
  locations: [],
})
`
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf-8')
}

function generateConfig(outputDir: string): void {
  const content = `import { defineConfig } from 'checkly'

export default defineConfig({
  projectName: 'Migrated from NewRelic',
  logicalId: 'nr-migrated-project',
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
  fs.writeFileSync(path.join(outputDir, 'checkly.config.ts'), content, 'utf-8')
}

function generatePackageJson(outputDir: string): void {
  const pkg = {
    name: 'nr-migrated-checks',
    version: '1.0.0',
    description: 'Synthetic monitoring checks migrated from NewRelic',
    scripts: {
      test: 'npx checkly test',
      deploy: 'npx checkly deploy',
    },
    devDependencies: {
      // 8.15.0+ required for the SslMonitor construct used by the SSL step.
      checkly: '^8.15.0',
      '@playwright/test': '^1.40.0',
      typescript: '^5.0.0',
      jiti: '^2.0.0',
    },
    dependencies: {
      axios: '^1.6.0',
    },
  }
  fs.writeFileSync(path.join(outputDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf-8')
}

function generateTsConfig(outputDir: string): void {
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
  fs.writeFileSync(path.join(outputDir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2) + '\n', 'utf-8')
}

function generateGitignore(outputDir: string): void {
  const content = `node_modules/
dist/
.env
*.log
`
  fs.writeFileSync(path.join(outputDir, '.gitignore'), content, 'utf-8')
}
