import { NRMonitor, isEnabled } from '../../newrelic/models.js'
import { BaseGenerator, GenerateResult } from './base.js'

/**
 * Converts a NewRelic CERT_CHECK monitor into a Checkly SslMonitor.
 *
 * SslMonitor is Checkly's purpose-built TLS certificate monitor: it opens a
 * full TLS handshake against the host, inspects the certificate, and runs
 * the configured expiry / chain / baseline rules. This replaces the earlier
 * UrlMonitor-based mapping, which relied on the account-wide SSL expiry
 * alert and could not express assertions on the certificate itself.
 *
 * Mapping:
 *   - NR `uri` (or `domain`)                           → `request.hostname`
 *     (scheme and path stripped; port parsed out and sent as `request.port`)
 *   - NR `options.certificateExpiration` (days)        → `sslConfig.alertDaysBeforeExpiry`
 *     Also emitted as a hard assertion:
 *     `SslAssertionBuilder.certificate("daysUntilExpiry").greaterThan(N)`
 *     When the source field is absent, Checkly's default (20 days) applies
 *     and no assertion is added.
 *   - Status (ENABLED / MUTED / DISABLED)              → `activated` / `muted`
 *   - Frequency, locations, tags                       → carried through as-is
 *
 * Requires Checkly CLI 8.15.0+ in the generated project (SslMonitor was
 * introduced then). The scaffolded `package.json` pins that version.
 */
export class CertCheckGenerator extends BaseGenerator {
  generate(monitor: NRMonitor): GenerateResult {
    const warnings: string[] = []
    const [locations, locWarnings] = this.mapLocations(monitor.locations)
    warnings.push(...locWarnings)

    const [frequency, freqWarning] = this.mapFrequency(monitor.frequency)
    if (freqWarning) warnings.push(freqWarning)

    const { hostname, port, hostWarning } = parseHost(monitor.uri ?? '')
    if (hostWarning) warnings.push(hostWarning)

    const logicalId = this.getLogicalId(monitor)
    const alertDays = monitor.options.certificate_expiration
    const hasAlertDays = typeof alertDays === 'number' && alertDays > 0

    const sslConfigBody = hasAlertDays
      ? `      alertDaysBeforeExpiry: ${alertDays},\n`
      : ''

    const assertionsBody = hasAlertDays
      ? `    assertions: [
      SslAssertionBuilder.certificate('daysUntilExpiry').greaterThan(${alertDays}),
    ],
`
      : `    assertions: [],
`

    const portLine = port ? `    port: ${port},\n` : ''

    const content = `import { SslMonitor, SslAssertionBuilder } from 'checkly/constructs'
${this.buildGroupImport()}

// ============================================================
// SSL MONITOR — migrated from NewRelic CERT_CHECK
// Checkly's SslMonitor opens a TLS handshake, inspects the
// certificate, and runs expiry + chain + security baseline
// checks. Tune sslConfig below (alertDaysBeforeExpiry, baseline
// rules, mTLS) to match any NR alert policies that were layered
// on top of the original monitor.
// ============================================================

new SslMonitor('${logicalId}', {
  name: ${this.tsString(monitor.name)},
  activated: ${this.tsBool(isEnabled(monitor))},
  muted: ${this.tsBool(monitor.status === 'MUTED')},
  frequency: ${frequency},
  locations: ${this.tsLocationsArray(locations)},
  tags: ${this.buildTagsArrayFromMonitor(monitor, ['cert-check'])},
  group: ${this.groupReference()},
  request: {
    hostname: ${this.tsString(hostname)},
${portLine}    sslConfig: {
${sslConfigBody}    },
${assertionsBody}  },
})
`
    return [content, warnings]
  }
}

/**
 * Parses an NR CERT_CHECK `uri` / `domain` into the pieces SslMonitor expects.
 *
 * SslMonitor's `request.hostname` must not contain a scheme or port. Common
 * NR shapes to accept:
 *   - `https://www.example.com`               → hostname=`www.example.com`
 *   - `https://www.example.com:8443/some/path`→ hostname=`www.example.com`, port=8443
 *   - `www.example.com`                       → hostname=`www.example.com`
 *   - `www.example.com:8443`                  → hostname=`www.example.com`, port=8443
 *
 * When the input can't be parsed as a URL, the cleaned raw value is returned
 * as the hostname and a warning is emitted so the migration report flags it.
 */
function parseHost(raw: string): { hostname: string; port: number | null; hostWarning: string | null } {
  const trimmed = (raw ?? '').trim().replace(/\/$/, '')
  if (!trimmed) {
    return { hostname: '', port: null, hostWarning: 'CERT_CHECK monitor has no uri — hostname left empty' }
  }

  const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`

  try {
    const u = new URL(withScheme)
    const hostname = u.hostname
    const port = u.port ? Number(u.port) : null
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      return { hostname, port: null, hostWarning: `Ignored invalid port '${u.port}' from CERT_CHECK uri` }
    }
    return { hostname, port, hostWarning: null }
  } catch {
    return {
      hostname: trimmed.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, ''),
      port: null,
      hostWarning: `Could not parse CERT_CHECK uri '${raw}' — hostname taken verbatim, review in Checkly`,
    }
  }
}
