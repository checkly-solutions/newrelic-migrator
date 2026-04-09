import { NRMonitor, isEnabled } from '../../newrelic/models.js'
import { BaseGenerator, GenerateResult } from './base.js'

export class UrlMonitorGenerator extends BaseGenerator {
  generate(monitor: NRMonitor): GenerateResult {
    const warnings: string[] = []
    const [locations, locWarnings] = this.mapLocations(monitor.locations)
    warnings.push(...locWarnings)

    const [frequency, freqWarning] = this.mapFrequency(monitor.frequency)
    if (freqWarning) warnings.push(freqWarning)

    const logicalId = this.getLogicalId(monitor)
    const uri = monitor.uri ?? 'https://example.com'

    if (monitor.options.validation_string) {
      warnings.push(
        'validation_string is not supported by UrlMonitor — ' +
        'consider switching to ApiCheck for body content assertions'
      )
    }

    const followRedirects = this.tsBool(!monitor.options.treat_redirect_as_failure)
    const skipSSL = this.tsBool(!monitor.options.verify_ssl)

    const content = `import { UrlMonitor, UrlAssertionBuilder } from 'checkly/constructs'

new UrlMonitor('${logicalId}', {
  name: ${this.tsString(monitor.name)},
  activated: ${this.tsBool(isEnabled(monitor))},
  muted: ${this.tsBool(monitor.status === 'MUTED')},
  frequency: ${frequency},
  locations: ${this.tsLocationsArray(locations)},
  tags: ${this.buildTagsArray(monitor.locations)},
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
    return [content, warnings]
  }
}
