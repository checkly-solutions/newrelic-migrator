import { NRMonitor } from '../../newrelic/models.js'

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
    return `[${tags.map(t => `'${t}'`).join(', ')}]`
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
