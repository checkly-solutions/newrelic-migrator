import { NRMonitor, isEnabled } from '../../newrelic/models.js'
import { BaseGenerator, GenerateResult } from './base.js'

export class BrokenLinksGenerator extends BaseGenerator {
  generate(monitor: NRMonitor): GenerateResult {
    const warnings: string[] = []
    const [locations, locWarnings] = this.mapLocations(monitor.locations)
    warnings.push(...locWarnings)

    const [frequency, freqWarning] = this.mapFrequency(monitor.frequency)
    if (freqWarning) warnings.push(freqWarning)

    const uri = monitor.uri ?? 'https://example.com'
    const logicalId = this.getLogicalId(monitor)

    const checkContent = `import { BrowserCheck } from 'checkly/constructs'
import * as path from 'path'
${this.buildGroupImport()}

// ============================================================
// BROKEN LINKS CHECK — migrated from NewRelic BROKEN_LINKS
// Crawls all <a href> links on the page and reports any that
// return a non-2xx HTTP status code or fail to connect.
// ============================================================

new BrowserCheck('${logicalId}', {
  name: ${this.tsString(monitor.name)},
  activated: ${this.tsBool(isEnabled(monitor))},
  muted: ${this.tsBool(monitor.status === 'MUTED')},
  frequency: ${frequency},
  locations: ${this.tsLocationsArray(locations)},
  tags: ${this.buildTagsArrayFromMonitor(monitor, ['broken-links'])},
  group: ${this.groupReference()},
  code: {
    entrypoint: path.join(__dirname, '${logicalId}.spec.ts'),
  },
})
`

    const specContent = `import { test, expect } from '@playwright/test'

// Broken links check for: ${uri}
// Migrated from NewRelic BROKEN_LINKS monitor: ${monitor.name}

const TARGET_URL = ${this.tsString(uri)}

// Links returning these status codes are considered acceptable
const IGNORED_STATUSES = [999]  // e.g. LinkedIn blocks HEAD requests with 999

// Domains known to block automated requests (bot protection) — not real broken links
const IGNORED_DOMAINS = [
  'twitter.com',
  'x.com',
  'instagram.com',
  'facebook.com',
]

test(${this.tsString(monitor.name)}, async ({ page, request }) => {
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' })

  // Collect all unique absolute links on the page
  const hrefs: string[] = await page.$$eval('a[href]', (anchors) =>
    anchors
      .map((a) => (a as HTMLAnchorElement).href)
      .filter((href) => href.startsWith('http'))
  )
  const uniqueLinks = [...new Set(hrefs)].filter((url) => {
    try {
      const host = new URL(url).hostname.replace(/^www\\./, '')
      return !IGNORED_DOMAINS.some((d) => host === d || host.endsWith('.' + d))
    } catch {
      return true
    }
  })
  console.log(\`Found \${uniqueLinks.length} unique link(s) on \${TARGET_URL}\`)

  const broken: { url: string; status?: number; error?: string }[] = []

  for (const url of uniqueLinks) {
    try {
      // Use HEAD first (faster), fall back to GET if server rejects HEAD
      let response = await request.head(url, { timeout: 10000 }).catch(() => null)
      if (!response || response.status() === 405) {
        response = await request.get(url, { timeout: 10000 }).catch(() => null)
      }

      if (!response) {
        broken.push({ url, error: 'no response' })
      } else if (!response.ok() && !IGNORED_STATUSES.includes(response.status())) {
        broken.push({ url, status: response.status() })
      }
    } catch (e: any) {
      broken.push({ url, error: e.message })
    }
  }

  if (broken.length > 0) {
    const report = broken
      .map((b) => \`  \${b.url} → \${b.status ?? b.error}\`)
      .join('\\n')
    throw new Error(\`Found \${broken.length} broken link(s):\\n\${report}\`)
  }

  console.log(\`All \${uniqueLinks.length} link(s) OK\`)
})
`
    return [[checkContent, specContent], warnings]
  }

  getSpecFilename(monitor: NRMonitor): string {
    return `${this.getLogicalId(monitor)}.spec.ts`
  }
}
