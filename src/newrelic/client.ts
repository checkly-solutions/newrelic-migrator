const NR_BASE: Record<string, string> = {
  us: 'https://synthetics.newrelic.com/synthetics/api',
  eu: 'https://synthetics.eu.newrelic.com/synthetics/api',
}

export class NewRelicAPIError extends Error {
  constructor(public status_code: number, message: string) {
    super(`NewRelic API error ${status_code}: ${message}`)
  }
}

export class NewRelicClient {
  private monitorsUrl: string
  private credentialsUrl: string
  private headers: Record<string, string>

  constructor(api_key: string, region = 'us') {
    const base = NR_BASE[region.toLowerCase()]
    if (!base) throw new Error(`Unknown region '${region}'. Use 'us' or 'eu'.`)
    this.monitorsUrl = `${base}/v3/monitors`
    this.credentialsUrl = `${base}/v1/secure-credentials`
    this.headers = {
      'X-Api-Key': api_key,
      'Api-Key': api_key,
      'Content-Type': 'application/json',
    }
  }

  async getMonitors(offset = 0, limit = 100): Promise<any> {
    return this.request('GET', this.monitorsUrl, { offset, limit })
  }

  async getMonitor(monitorId: string): Promise<any> {
    return this.request('GET', `${this.monitorsUrl}/${monitorId}`)
  }

  async getMonitorScript(monitorId: string): Promise<string> {
    const data = await this.request('GET', `${this.monitorsUrl}/${monitorId}/script`)
    const encoded: string = data?.scriptText ?? ''
    return Buffer.from(encoded, 'base64').toString('utf-8')
  }

  async getSecureCredentials(): Promise<any[]> {
    const data = await this.request('GET', this.credentialsUrl)
    return data?.secureCredentials ?? []
  }

  async testConnection(): Promise<{ total: number }> {
    const data = await this.request('GET', this.monitorsUrl, { limit: 1 })
    return { total: data?.total ?? 0 }
  }

  /**
   * Fetches private location metadata (guid → name).
   * Returns an empty array if the account has no private locations or the
   * call fails (endpoint requires Synthetics read permissions).
   */
  async getPrivateLocations(): Promise<Array<{ guid: string; name: string }>> {
    const base = this.monitorsUrl.replace('/v3/monitors', '')
    try {
      const data = await this.request('GET', `${base}/v1/private-locations`)
      return (data?.privateLocations ?? []).map((pl: any) => ({
        guid: pl.guid ?? pl.id ?? '',
        name: pl.name ?? pl.label ?? pl.guid ?? pl.id ?? 'unknown',
      }))
    } catch {
      // Not a fatal error — private locations are optional
      return []
    }
  }

  private async request(method: string, url: string, params?: Record<string, any>, retries = 3): Promise<any> {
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
      return text ? JSON.parse(text) : {}
    }

    throw new NewRelicAPIError(429, 'Too many retries due to rate limiting')
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
