import * as fs from 'node:fs'
import * as yaml from 'js-yaml'

export class ConfigError extends Error {}

export interface NewRelicConfig {
  api_key: string
  account_id: string
  region: 'us' | 'eu'
}

export interface ChecklyConfig {
  api_key: string
  account_id: string
}

export interface MigrationConfig {
  output_dir: string
  monitor_filter: string[]
  skip_disabled: boolean
}

export interface Config {
  newrelic: NewRelicConfig
  checkly: ChecklyConfig
  migration: MigrationConfig
}

export function loadConfig(path = 'config.yml'): Config {
  let raw: any
  try {
    const content = fs.readFileSync(path, 'utf-8')
    raw = yaml.load(content)
  } catch (e: any) {
    if (e.code === 'ENOENT') {
      throw new ConfigError(`Config file not found: ${path}\nCopy config.yml and fill in your API keys.`)
    }
    throw new ConfigError(`Invalid YAML in ${path}: ${e.message}`)
  }

  requireSection(raw, 'newrelic', path)
  requireSection(raw, 'checkly', path)

  const nr = raw.newrelic
  requireField(nr, 'api_key', 'newrelic', path)
  requireField(nr, 'account_id', 'newrelic', path)
  checkPlaceholder(String(nr.api_key), 'newrelic.api_key')

  const ck = raw.checkly
  requireField(ck, 'api_key', 'checkly', path)
  requireField(ck, 'account_id', 'checkly', path)
  checkPlaceholder(String(ck.api_key), 'checkly.api_key')

  const mig = raw.migration ?? {}

  return {
    newrelic: {
      api_key: String(nr.api_key),
      account_id: String(nr.account_id),
      region: String(nr.region ?? 'us').toLowerCase() as 'us' | 'eu',
    },
    checkly: {
      api_key: String(ck.api_key),
      account_id: String(ck.account_id),
    },
    migration: {
      output_dir: mig.output_dir ?? './output',
      monitor_filter: mig.monitor_filter ?? [],
      skip_disabled: Boolean(mig.skip_disabled ?? true),
    },
  }
}

function requireSection(raw: any, section: string, path: string) {
  if (!raw?.[section]) {
    throw new ConfigError(`Missing required section '${section}' in ${path}`)
  }
}

function requireField(obj: any, field: string, section: string, path: string) {
  if (!obj?.[field]) {
    throw new ConfigError(`Missing required field '${section}.${field}' in ${path}`)
  }
}

function checkPlaceholder(value: string, field: string) {
  if (value.includes('XXXX') || value.startsWith('YOUR_')) {
    throw new ConfigError(`Please replace the placeholder value for '${field}' in config.yml`)
  }
}
