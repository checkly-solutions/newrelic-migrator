import { NRMonitor, isEnabled } from '../../newrelic/models.js'
import { BaseGenerator, GenerateResult } from './base.js'

/**
 * Migrates NR Availability monitors (SIMPLE) to Checkly.
 *
 * Two output shapes depending on the source monitor:
 *   - UrlMonitor: pure status-code + SSL check (default)
 *   - ApiCheck:   when the NR monitor has a non-empty validation_string,
 *                 because UrlMonitor cannot assert on response body.
 *
 * Why two targets rather than always emitting ApiCheck?
 *   - UrlMonitor is cheaper and faster: it's the right primitive for a
 *     plain "is this URL up?" check, which is what most NR Availability
 *     monitors actually do.
 *   - ApiCheck adds full request/response handling — only needed when the
 *     NR monitor asserts on response body.
 */
export class UrlMonitorGenerator extends BaseGenerator {
  generate(monitor: NRMonitor): GenerateResult {
    const warnings: string[] = []
    const [locations, locWarnings] = this.mapLocations(monitor.locations)
    warnings.push(...locWarnings)

    const [frequency, freqWarning] = this.mapFrequency(monitor.frequency)
    if (freqWarning) warnings.push(freqWarning)

    const logicalId = this.getLogicalId(monitor)
    const uri = monitor.uri ?? 'https://example.com'
    const opts = monitor.options

    if (opts.validation_string) {
      // Body content assertion required → emit an ApiCheck.
      // Note the NR `response_validation_enabled` flag: when false, the
      // string is configured but not actively enforced. We still emit the
      // assertion (so the migrated check has the same intent) but warn so
      // the user can decide whether to keep or remove it post-migration.
      if (!opts.response_validation_enabled) {
        warnings.push(
          `validation_string is set ('${opts.validation_string}') but response_validation_enabled=false in NewRelic — ` +
          'assertion is emitted in the ApiCheck for parity, but you may want to drop it if the original monitor was not enforcing it',
        )
      }
      const content = this.buildApiCheck(monitor, logicalId, locations, frequency, uri)
      return [content, warnings]
    }

    const content = this.buildUrlMonitor(monitor, logicalId, locations, frequency, uri)
    return [content, warnings]
  }

  private buildUrlMonitor(
    monitor: NRMonitor,
    logicalId: string,
    locations: string[],
    frequency: number,
    uri: string,
  ): string {
    const followRedirects = this.tsBool(!monitor.options.treat_redirect_as_failure)
    const skipSSL = this.tsBool(!monitor.options.verify_ssl)

    return `import { UrlMonitor, UrlAssertionBuilder } from 'checkly/constructs'
${this.buildGroupImport()}

new UrlMonitor('${logicalId}', {
  name: ${this.tsString(monitor.name)},
  activated: ${this.tsBool(isEnabled(monitor))},
  muted: ${this.tsBool(monitor.status === 'MUTED')},
  frequency: ${frequency},
  locations: ${this.tsLocationsArray(locations)},
  tags: ${this.buildTagsArrayFromMonitor(monitor)},
  group: ${this.groupReference()},
  request: {
    url: ${this.tsString(uri)},
    followRedirects: ${followRedirects},
    skipSSL: ${skipSSL},
    assertions: [
      UrlAssertionBuilder.statusCode().lessThan(400),
    ],
  },
})
`
  }

  private buildApiCheck(
    monitor: NRMonitor,
    logicalId: string,
    locations: string[],
    frequency: number,
    uri: string,
  ): string {
    const followRedirects = this.tsBool(!monitor.options.treat_redirect_as_failure)
    const skipSSL = this.tsBool(!monitor.options.verify_ssl)
    const validationString = monitor.options.validation_string ?? ''

    const customHeaders = this.buildCustomHeadersArray(monitor.options.custom_headers)
    const headersBlock = customHeaders ? `\n    headers: ${customHeaders},` : ''

    return `import { ApiCheck, AssertionBuilder } from 'checkly/constructs'
${this.buildGroupImport()}

new ApiCheck('${logicalId}', {
  name: ${this.tsString(monitor.name)},
  activated: ${this.tsBool(isEnabled(monitor))},
  muted: ${this.tsBool(monitor.status === 'MUTED')},
  frequency: ${frequency},
  locations: ${this.tsLocationsArray(locations)},
  tags: ${this.buildTagsArrayFromMonitor(monitor)},
  group: ${this.groupReference()},
  request: {
    url: ${this.tsString(uri)},
    method: 'GET',
    followRedirects: ${followRedirects},
    skipSSL: ${skipSSL},${headersBlock}
    assertions: [
      AssertionBuilder.statusCode().lessThan(400),
      AssertionBuilder.responseTime().lessThan(30000),
      AssertionBuilder.textBody().contains(${this.tsString(validationString)}),
    ],
  },
})
`
  }

  private buildCustomHeadersArray(headers: any[]): string | null {
    if (!Array.isArray(headers) || headers.length === 0) return null
    const entries = headers
      .filter(h => h && typeof h === 'object' && h.name)
      .map(h => `      { key: ${this.tsString(h.name)}, value: ${this.tsString(String(h.value ?? ''))} }`)
    if (entries.length === 0) return null
    return `[\n${entries.join(',\n')}\n    ]`
  }
}
