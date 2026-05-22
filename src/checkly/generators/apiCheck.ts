import { NRMonitor, isEnabled } from '../../newrelic/models.js'
import { BaseGenerator, GenerateResult } from './base.js'

export class ApiCheckGenerator extends BaseGenerator {
  generate(monitor: NRMonitor): GenerateResult {
    const warnings: string[] = []
    const [locations, locWarnings] = this.mapLocations(monitor.locations)
    warnings.push(...locWarnings)

    const [frequency, freqWarning] = this.mapFrequency(monitor.frequency)
    if (freqWarning) warnings.push(freqWarning)

    const originalScript = monitor.script ?? ''
    const [convertedScript, conversionWarnings] = this.convertScript(originalScript)
    warnings.push(...conversionWarnings)

    // Always flag as requiring manual review: the converted script is embedded
    // as a comment only — the ApiCheck request block above must be adapted
    // to match the original script's intent (URL, method, assertions, auth…).
    warnings.push(
      'SCRIPT_API: manual review required — ' +
      'the converted script is for reference only. Update the request URL, method, ' +
      'headers and assertions in the ApiCheck construct to match the original logic.'
    )

    const logicalId = this.getLogicalId(monitor)
    const uri = monitor.uri ?? 'https://example.com'

    const content = this.buildCheck(
      monitor, logicalId, locations, frequency, uri,
      convertedScript, originalScript, conversionWarnings,
    )
    return [content, warnings]
  }

  private buildCheck(
    monitor: NRMonitor,
    logicalId: string,
    locations: string[],
    frequency: number,
    uri: string,
    convertedScript: string,
    originalScript: string,
    conversionWarnings: string[],
  ): string {
    const warningLines = conversionWarnings.length > 0
      ? '\n' + conversionWarnings.map(w => `// WARNING: ${w}`).join('\n') + '\n'
      : ''

    const needsAxios = convertedScript.includes('axios')
    const safeConverted = convertedScript.replace(/\*\//g, '*\\/')
    const embeddedOriginal = originalScript ? this.embedOriginalScript(originalScript) : ''

    const imports = needsAxios
      ? `import { ApiCheck, AssertionBuilder } from 'checkly/constructs'\n// Note: run 'npm install axios' in the output directory`
      : `import { ApiCheck, AssertionBuilder } from 'checkly/constructs'`

    return `${imports}
${this.buildGroupImport()}

// ============================================================
// MIGRATION NOTE — REVIEW REQUIRED
// Original NewRelic Type: SCRIPT_API
// Checkly Type: ApiCheck
//
// Automated conversions applied:
//   - $http.get/post/put → axios equivalents
//   - $env.KEY → process.env.KEY
//${warningLines}
// The original NewRelic script is preserved at the bottom of this file.
// ============================================================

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
    assertions: [
      AssertionBuilder.statusCode().equals(200),
    ],
  },
})

// ============================================================
// CONVERTED SETUP SCRIPT (review and adapt as needed)
// ============================================================
/*
${safeConverted}
*/

${embeddedOriginal}`
  }

  private convertScript(script: string): [string, string[]] {
    if (!script) return ['', []]

    const warnings: string[] = []
    let converted = script

    // Remove NR-specific var declarations
    converted = converted.replace(/var\s+\$\w+\s*=\s*require\(['"'][^'"]+['"']\)\s*;?\n?/g, '')

    // $http.get
    if (converted.includes('$http.get(')) {
      warnings.push('Replaced $http.get → axios.get (verify callback conversion)')
      converted = converted.replace(
        /\$http\.get\(([^,]+),\s*function\s*\(([^,]+),\s*([^,]+),\s*([^)]+)\)/g,
        'axios.get($1).then(res => { const $2=null, $3=res, $4=res.data; return (function($2,$3,$4)',
      )
      converted = converted.replace(/\$http\.get\(/g, 'axios.get(')
    }

    // $http.post / put / delete / patch
    for (const method of ['post', 'put', 'delete', 'patch']) {
      if (converted.includes(`$http.${method}(`)) {
        warnings.push(`Replaced $http.${method} → axios.${method}`)
        converted = converted.replace(new RegExp(`\\$http\\.${method}\\(`, 'g'), `axios.${method}(`)
      }
    }

    // $env.KEY → process.env.KEY
    const envRefs = [...new Set([...converted.matchAll(/\$env\.([A-Z0-9_]+)/g)].map(m => m[1]))]
    if (envRefs.length > 0) {
      warnings.push(`Replaced $env references: ${envRefs.join(', ')} → process.env.*`)
      converted = converted.replace(/\$env\.([A-Z0-9_]+)/g, 'process.env.$1')
    }

    // Add axios import if needed
    if (converted.includes('axios.') && !converted.includes("require('axios')")) {
      converted = "const axios = require('axios');\n\n" + converted
    }

    return [converted, warnings]
  }

  private embedOriginalScript(script: string): string {
    const safe = script.replace(/\*\//g, '*\\/')
    return `/*
 * ============================================================
 * ORIGINAL NEWRELIC SCRIPT (for reference — DO NOT RUN AS-IS)
 * ============================================================
${safe}
 * ============================================================
 */
`
  }
}
