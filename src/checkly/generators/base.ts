import * as path from 'node:path'
import { NRMonitor } from '../../newrelic/models.js'
import { MIGRATED_GROUP_EXPORT, MIGRATED_GROUP_FILE } from '../project.js'

export const LOCATION_MAP: Record<string, string> = {
  AWS_US_EAST_1: 'us-east-1',
  AWS_US_EAST_2: 'us-east-2',
  AWS_US_WEST_1: 'us-west-1',
  AWS_US_WEST_2: 'us-west-2',
  AWS_EU_WEST_1: 'eu-west-1',
  AWS_EU_WEST_2: 'eu-west-2',
  AWS_EU_WEST_3: 'eu-west-3',
  AWS_EU_CENTRAL_1: 'eu-central-1',
  AWS_EU_NORTH_1: 'eu-north-1',
  AWS_EU_SOUTH_1: 'eu-south-1',
  AWS_AP_NORTHEAST_1: 'ap-northeast-1',
  AWS_AP_NORTHEAST_2: 'ap-northeast-2',
  AWS_AP_NORTHEAST_3: 'ap-northeast-3',
  AWS_AP_SOUTHEAST_1: 'ap-southeast-1',
  AWS_AP_SOUTHEAST_2: 'ap-southeast-2',
  AWS_AP_SOUTH_1: 'ap-south-1',
  AWS_AP_EAST_1: 'ap-east-1',
  AWS_SA_EAST_1: 'sa-east-1',
  AWS_CA_CENTRAL_1: 'ca-central-1',
  AWS_ME_SOUTH_1: 'me-south-1',
  AWS_AF_SOUTH_1: 'af-south-1',
}

const VALID_FREQUENCIES = [1, 2, 5, 10, 15, 30, 60, 720, 1440]
const DEFAULT_LOCATION = 'us-east-1'

export type GenerateResult = [string | [string, string], string[]]

export abstract class BaseGenerator {
  abstract generate(monitor: NRMonitor): GenerateResult

  getFilename(monitor: NRMonitor): string {
    return `${this.sanitizeName(monitor.name)}.check.ts`
  }

  getLogicalId(monitor: NRMonitor): string {
    return this.sanitizeName(monitor.name)
  }

  sanitizeName(name: string): string {
    let s = name.toLowerCase()
    s = s.replace(/[^a-z0-9\s\-_]/g, '')
    s = s.replace(/[\s\-_]+/g, '-').replace(/^-+|-+$/g, '')
    return s || 'unnamed-monitor'
  }

  mapLocations(nrLocations: string[]): [string[], string[]] {
    const mapped: string[] = []
    const warnings: string[] = []

    for (const loc of nrLocations) {
      const checklyLoc = LOCATION_MAP[loc]
      if (checklyLoc) {
        mapped.push(checklyLoc)
      } else {
        const isPrivate = !loc.startsWith('AWS_')
        const kind = isPrivate ? 'Private location' : 'Unknown public location'
        warnings.push(`${kind} '${loc}' has no Checkly equivalent — defaulted to '${DEFAULT_LOCATION}'`)
        if (!mapped.includes(DEFAULT_LOCATION)) mapped.push(DEFAULT_LOCATION)
      }
    }

    if (mapped.length === 0) {
      mapped.push(DEFAULT_LOCATION)
      warnings.push(`No locations found — defaulted to '${DEFAULT_LOCATION}'`)
    }

    return [mapped, warnings]
  }

  mapFrequency(nrFrequency: number): [number, string | null] {
    if (VALID_FREQUENCIES.includes(nrFrequency)) return [nrFrequency, null]
    const nearest = VALID_FREQUENCIES.reduce((a, b) =>
      Math.abs(b - nrFrequency) < Math.abs(a - nrFrequency) ? b : a
    )
    return [nearest, `Frequency ${nrFrequency}min not supported by Checkly — mapped to ${nearest}min`]
  }

  hasPrivateLocations(nrLocations: string[]): boolean {
    return nrLocations.some(loc => !LOCATION_MAP[loc] && !loc.startsWith('AWS_'))
  }

  buildTagsArray(nrLocations: string[], extraTags: string[] = []): string {
    const tags = ['migrated-from-newrelic', ...extraTags]
    if (this.hasPrivateLocations(nrLocations)) tags.push('private-location')
    return `[${tags.map(t => `'${this.escapeTag(t)}'`).join(', ')}]`
  }

  /**
   * Builds a Checkly tag array including NR's user-defined entity tags.
   *   - Each NR tag (key, values[]) is emitted as `key:value` strings, one per value.
   *   - Empty keys/values are skipped.
   *   - Keys/values are normalized (whitespace collapsed, quotes escaped) so the
   *     generated TS array is always syntactically valid.
   * Use this method from generators that have access to the full monitor —
   * the older `buildTagsArray(locations, extra)` is kept for callers that
   * only have locations available.
   */
  buildTagsArrayFromMonitor(monitor: NRMonitor, extraTags: string[] = []): string {
    const tags: string[] = ['migrated-from-newrelic', ...extraTags]
    if (this.hasPrivateLocations(monitor.locations)) tags.push('private-location')
    for (const t of monitor.user_tags ?? []) {
      if (!t.key) continue
      for (const v of t.values ?? []) {
        if (v == null || v === '') continue
        tags.push(`${t.key}:${v}`)
      }
    }
    // Deduplicate while preserving order (NR sometimes returns duplicate values)
    const seen = new Set<string>()
    const deduped = tags.filter(t => (seen.has(t) ? false : (seen.add(t), true)))
    return `[${deduped.map(t => `'${this.escapeTag(t)}'`).join(', ')}]`
  }

  private escapeTag(t: string): string {
    return t.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\s+/g, ' ').trim()
  }

  /**
   * Returns the `import { migratedFromNrGroup } from '...'` line that a
   * generated check file needs in order to reference the umbrella group.
   *
   * All check files live at `<output>/__checks__/<subdir>/<name>.check.ts`,
   * and the group file at `<output>/__checks__/migrated-from-nr.group.ts`,
   * so the relative import is always exactly `../migrated-from-nr.group`.
   * The `path.relative` computation is kept for robustness in case the
   * scaffolding layout changes.
   */
  buildGroupImport(): string {
    const fromDir = '__checks__/_subdir_'
    let rel = path.relative(fromDir, MIGRATED_GROUP_FILE).replace(/\.ts$/, '')
    if (!rel.startsWith('.')) rel = './' + rel
    rel = rel.split(path.sep).join('/')
    return `import { ${MIGRATED_GROUP_EXPORT} } from '${rel}'`
  }

  /** The expression to assign to a check's `group:` field. */
  groupReference(): string {
    return MIGRATED_GROUP_EXPORT
  }

  tsBool(value: boolean): string {
    return value ? 'true' : 'false'
  }

  tsString(value: string): string {
    const escaped = value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')
    return `\`${escaped}\``
  }

  tsLocationsArray(locations: string[]): string {
    return `[${locations.map(l => `'${l}'`).join(', ')}]`
  }
}
