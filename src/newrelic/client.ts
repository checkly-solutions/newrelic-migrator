const NR_BASE: Record<string, string> = {
  us: 'https://synthetics.newrelic.com/synthetics/api',
  eu: 'https://synthetics.eu.newrelic.com/synthetics/api',
}

const NERDGRAPH_URL: Record<string, string> = {
  us: 'https://api.newrelic.com/graphql',
  eu: 'https://api.eu.newrelic.com/graphql',
}

/**
 * Tag keys auto-injected by NewRelic on every Synthetics entity. They are
 * already represented by other monitor fields (status, frequency, type, etc.)
 * so porting them to Checkly would just clutter the tag list with redundant
 * metadata. Anything not in this set is treated as user-defined.
 */
const SYSTEM_TAG_KEYS = new Set([
  'account', 'accountId', 'trustedAccountId',
  'monitorId', 'monitorStatus', 'monitorType', 'status',
  'period', 'apdexTarget',
  'publicLocation', 'privateLocation',
  'redirectIsFailure', 'shouldBypassHeadRequest', 'useTlsValidation',
  'guid', 'entityGuid', 'name', 'type',
  // NR auto-injects these for scripted monitors — they reflect the NR
  // runtime, not anything Checkly needs to know.
  'runtimeType', 'runtimeTypeVersion', 'scriptLanguage',
])

/** Tag key prefixes also dropped (NR-internal namespaces). */
const SYSTEM_TAG_KEY_PREFIXES = ['nr.']

export interface EntityTag {
  key: string
  values: string[]
}

export class NewRelicAPIError extends Error {
  constructor(public status_code: number, message: string) {
    super(`NewRelic API error ${status_code}: ${message}`)
  }
}

export class NewRelicClient {
  private monitorsUrl: string
  private credentialsUrl: string
  private nerdgraphUrl: string
  private accountId: string
  private headers: Record<string, string>

  constructor(api_key: string, region = 'us', accountId = '') {
    const base = NR_BASE[region.toLowerCase()]
    if (!base) throw new Error(`Unknown region '${region}'. Use 'us' or 'eu'.`)
    this.monitorsUrl = `${base}/v3/monitors`
    this.credentialsUrl = `${base}/v1/secure-credentials`
    this.nerdgraphUrl = NERDGRAPH_URL[region.toLowerCase()]
    this.accountId = accountId
    this.headers = {
      'X-Api-Key': api_key,
      'Api-Key': api_key,
      'Content-Type': 'application/json',
    }
  }

  /**
   * Fetches entity tags for a batch of monitor IDs via NerdGraph.
   * NR stores synthetics tags at the entity level (not in the Synthetics
   * REST v3 payload), so a separate call is required.
   *
   * Returns a map: monitorId → user-defined tags only. Returns an empty map
   * when accountId is missing or the API call fails (tags are optional).
   *
   * Up to 25 entity GUIDs per NerdGraph request (NR limit). Caller is
   * responsible for batching larger sets — this method handles one batch.
   */
  async getMonitorTagsBatch(monitorIds: string[]): Promise<Map<string, EntityTag[]>> {
    const result = new Map<string, EntityTag[]>()
    if (!this.accountId || monitorIds.length === 0) return result

    const guids = monitorIds.map(id => buildSyntheticsEntityGuid(this.accountId, id))
    const guidToMonitor = new Map(guids.map((g, i) => [g, monitorIds[i]]))

    const query = `{
      actor {
        entities(guids: [${guids.map(g => `"${g}"`).join(', ')}]) {
          guid
          tags { key values }
        }
      }
    }`

    try {
      const resp = await fetch(this.nerdgraphUrl, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(30000),
      })
      if (!resp.ok) return result
      const json: any = await resp.json()
      const entities = json?.data?.actor?.entities ?? []
      for (const e of entities) {
        const mid = guidToMonitor.get(e.guid)
        if (!mid) continue
        const userTags: EntityTag[] = (e.tags ?? []).filter((t: EntityTag) => {
          if (SYSTEM_TAG_KEYS.has(t.key)) return false
          if (SYSTEM_TAG_KEY_PREFIXES.some(p => t.key.startsWith(p))) return false
          return true
        })
        result.set(mid, userTags)
      }
    } catch {
      // tag fetching is best-effort; missing tags should not block migration
    }
    return result
  }

  /**
   * Fetches one page of monitors. If `url` is provided (next-page URL from a
   * previous Link header), it is followed as-is. Otherwise the first page is
   * fetched using `limit`. Returns the page's monitors and the next-page URL
   * parsed from the `Link` header (rel="next"), or null when there are no
   * more pages. The v3 Synthetics API uses Link-header pagination — it does
   * not return a `total` field in the body.
   */
  async getMonitorsPage(url?: string, limit = 100): Promise<{ monitors: any[]; nextUrl: string | null }> {
    const target = url ?? this.monitorsUrl
    const params = url ? undefined : { limit }
    const { data, headers } = await this.request('GET', target, params)
    return {
      monitors: data?.monitors ?? [],
      nextUrl: parseNextLink(headers.get('link')),
    }
  }

  async getMonitor(monitorId: string): Promise<any> {
    const { data } = await this.request('GET', `${this.monitorsUrl}/${monitorId}`)
    return data
  }

  async getMonitorScript(monitorId: string): Promise<string> {
    const { data } = await this.request('GET', `${this.monitorsUrl}/${monitorId}/script`)
    const encoded: string = data?.scriptText ?? ''
    return Buffer.from(encoded, 'base64').toString('utf-8')
  }

  async getSecureCredentials(): Promise<any[]> {
    const { data } = await this.request('GET', this.credentialsUrl)
    return data?.secureCredentials ?? []
  }

  async testConnection(): Promise<{ total: number }> {
    const { data } = await this.request('GET', this.monitorsUrl, { limit: 1 })
    return { total: data?.count ?? data?.total ?? 0 }
  }

  /**
   * Fetches private location metadata (guid → name).
   * Returns an empty array if the account has no private locations or the
   * call fails (endpoint requires Synthetics read permissions).
   */
  async getPrivateLocations(): Promise<Array<{ guid: string; name: string }>> {
    const base = this.monitorsUrl.replace('/v3/monitors', '')
    try {
      const { data } = await this.request('GET', `${base}/v1/private-locations`)
      return (data?.privateLocations ?? []).map((pl: any) => ({
        guid: pl.guid ?? pl.id ?? '',
        name: pl.name ?? pl.label ?? pl.guid ?? pl.id ?? 'unknown',
      }))
    } catch {
      // Not a fatal error — private locations are optional
      return []
    }
  }

  private async request(method: string, url: string, params?: Record<string, any>, retries = 3): Promise<{ data: any; headers: Headers }> {
    let fullUrl = url
    if (params) {
      const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
      fullUrl = `${url}?${qs}`
    }

    for (let attempt = 0; attempt < retries; attempt++) {
      let resp: Response
      try {
        resp = await fetch(fullUrl, { method, headers: this.headers, signal: AbortSignal.timeout(30000) })
      } catch (e: any) {
        if (attempt < retries - 1) {
          await sleep(2 ** attempt * 1000)
          continue
        }
        throw new NewRelicAPIError(0, `Connection failed: ${e.message}`)
      }

      if (resp.status === 429) {
        const retryAfter = parseInt(resp.headers.get('Retry-After') ?? String(2 ** attempt), 10)
        await sleep(retryAfter * 1000)
        continue
      }
      if (resp.status === 401) throw new NewRelicAPIError(401, 'Invalid API key. Check newrelic.api_key in config.yml')
      if (resp.status === 403) throw new NewRelicAPIError(403, 'Forbidden. Ensure your API key has Synthetics permissions.')
      if (resp.status === 404) throw new NewRelicAPIError(404, `Not found: ${url}`)
      if (!resp.ok) {
        const text = await resp.text()
        throw new NewRelicAPIError(resp.status, text.slice(0, 200))
      }

      const text = await resp.text()
      return { data: text ? JSON.parse(text) : {}, headers: resp.headers }
    }

    throw new NewRelicAPIError(429, 'Too many retries due to rate limiting')
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Parses an RFC 5988 Link header and returns the URL for rel="next", or null.
 * Example input: `<https://.../v3/monitors?offset=100&limit=100>; rel="next"`
 */
/**
 * NewRelic entity GUID format for a synthetics monitor:
 *   base64(<accountId>|SYNTH|MONITOR|<monitorId>) (padding stripped)
 */
function buildSyntheticsEntityGuid(accountId: string, monitorId: string): string {
  return Buffer.from(`${accountId}|SYNTH|MONITOR|${monitorId}`, 'utf-8')
    .toString('base64')
    .replace(/=+$/, '')
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i)
    if (match) return match[1]
  }
  return null
}
