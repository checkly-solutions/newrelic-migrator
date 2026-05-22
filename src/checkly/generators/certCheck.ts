import { NRMonitor, isEnabled } from '../../newrelic/models.js'
import { BaseGenerator, GenerateResult } from './base.js'

export class CertCheckGenerator extends BaseGenerator {
  generate(monitor: NRMonitor): GenerateResult {
    const warnings: string[] = []
    const [locations, locWarnings] = this.mapLocations(monitor.locations)
    warnings.push(...locWarnings)

    const [frequency, freqWarning] = this.mapFrequency(monitor.frequency)
    if (freqWarning) warnings.push(freqWarning)

    let hostname = (monitor.uri ?? '').trim().replace(/\/$/, '')
    if (hostname.startsWith('http')) {
      try { hostname = new URL(hostname).hostname } catch { /* keep as-is */ }
    }
    const httpsUrl = `https://${hostname}`
    const logicalId = this.getLogicalId(monitor)

    const content = `import { UrlMonitor, UrlAssertionBuilder } from 'checkly/constructs'
${this.buildGroupImport()}

// ============================================================
// CERT CHECK — migrated from NewRelic CERT_CHECK
// Checkly UrlMonitor automatically monitors SSL certificate expiry.
// Configure the SSL expiry alert threshold in your Checkly account
// settings (Alerts → SSL certificates).
// ============================================================

new UrlMonitor('${logicalId}', {
  name: ${this.tsString(monitor.name)},
  activated: ${this.tsBool(isEnabled(monitor))},
  muted: ${this.tsBool(monitor.status === 'MUTED')},
  frequency: ${frequency},
  locations: ${this.tsLocationsArray(locations)},
  tags: ${this.buildTagsArrayFromMonitor(monitor, ['cert-check'])},
  group: ${this.groupReference()},
  request: {
    url: ${this.tsString(httpsUrl)},
    assertions: [
      UrlAssertionBuilder.statusCode().lessThan(400),
    ],
  },
})
`
    return [content, warnings]
  }
}
