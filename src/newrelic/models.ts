export interface MonitorOptions {
  validation_string: string | null
  verify_ssl: boolean
  bypass_head_request: boolean
  treat_redirect_as_failure: boolean
  response_validation_enabled: boolean
  custom_headers: any[]
  /**
   * CERT_CHECK monitors only: days remaining before expiration that trigger a
   * failure. Mirrors NewRelic's `certificateExpiration` property. Null when
   * the source monitor is not a cert check or the value was not surfaced by
   * the API — the SslMonitor generator falls back to Checkly's default
   * (20 days) in that case.
   */
  certificate_expiration: number | null
}

function parseOptions(d: any): MonitorOptions {
  if (!d) return defaultOptions()
  return {
    validation_string: d.validationString ?? null,
    verify_ssl: d.verifySSL ?? true,
    bypass_head_request: d.bypassHEADRequest ?? false,
    treat_redirect_as_failure: d.treatRedirectAsFailure ?? false,
    response_validation_enabled: d.responseValidationEnabled ?? false,
    custom_headers: d.customHeaders ?? [],
    certificate_expiration: d.certificateExpiration ?? d.daysUntilExpiration ?? null,
  }
}

function defaultOptions(): MonitorOptions {
  return {
    validation_string: null,
    verify_ssl: true,
    bypass_head_request: false,
    treat_redirect_as_failure: false,
    response_validation_enabled: false,
    custom_headers: [],
    certificate_expiration: null,
  }
}

export interface NRMonitor {
  id: string
  name: string
  type: string
  frequency: number
  uri: string | null
  locations: string[]
  status: string
  sla_threshold: number
  options: MonitorOptions
  tags: string[]
  /** User-defined entity tags fetched from NerdGraph (key/values pairs).
   *  Distinct from `tags` which is reserved for legacy free-form labels. */
  user_tags: Array<{ key: string; values: string[] }>
  script: string | null
  steps: any[] | null
}

export function monitorFromApi(d: any): NRMonitor {
  return {
    id: d.id,
    name: d.name,
    type: d.type,
    frequency: d.frequency ?? 10,
    uri: d.uri ?? null,
    locations: d.locations ?? [],
    status: d.status ?? 'ENABLED',
    sla_threshold: parseFloat(d.slaThreshold ?? 7.0),
    options: parseOptions(d.options),
    tags: d.tags ?? [],
    user_tags: [],
    script: null,
    steps: d.steps ?? null,
  }
}

export function monitorFromStored(d: any): NRMonitor {
  const opts = d.options ?? {}
  return {
    id: d.id,
    name: d.name,
    type: d.type,
    frequency: d.frequency ?? 10,
    uri: d.uri ?? null,
    locations: d.locations ?? [],
    status: d.status ?? 'ENABLED',
    sla_threshold: parseFloat(d.sla_threshold ?? 7.0),
    options: {
      validation_string: opts.validation_string ?? null,
      verify_ssl: opts.verify_ssl ?? true,
      bypass_head_request: opts.bypass_head_request ?? false,
      treat_redirect_as_failure: opts.treat_redirect_as_failure ?? false,
      response_validation_enabled: opts.response_validation_enabled ?? false,
      custom_headers: opts.custom_headers ?? [],
      certificate_expiration: opts.certificate_expiration ?? null,
    },
    tags: d.tags ?? [],
    user_tags: d.user_tags ?? [],
    script: d.script ?? null,
    steps: d.steps ?? null,
  }
}

export function monitorToDict(m: NRMonitor): any {
  return {
    id: m.id,
    name: m.name,
    type: m.type,
    frequency: m.frequency,
    uri: m.uri,
    locations: m.locations,
    status: m.status,
    sla_threshold: m.sla_threshold,
    options: {
      validation_string: m.options.validation_string,
      verify_ssl: m.options.verify_ssl,
      bypass_head_request: m.options.bypass_head_request,
      treat_redirect_as_failure: m.options.treat_redirect_as_failure,
      response_validation_enabled: m.options.response_validation_enabled,
      custom_headers: m.options.custom_headers,
      certificate_expiration: m.options.certificate_expiration,
    },
    tags: m.tags,
    user_tags: m.user_tags,
    script: m.script,
    steps: m.steps,
  }
}

export function isEnabled(m: NRMonitor): boolean {
  return m.status === 'ENABLED'
}

/** DISABLED monitors are explicitly turned off and skipped by default.
 *  MUTED monitors still run but suppress alerts — they are kept by default. */
export function isDisabled(m: NRMonitor): boolean {
  return m.status === 'DISABLED'
}

export function isScripted(m: NRMonitor): boolean {
  return m.type === 'SCRIPT_BROWSER' || m.type === 'SCRIPT_API'
}

export interface SecureCredential {
  key: string
  description: string
  created_at: string
  last_updated: string
}

export function credentialFromApi(d: any): SecureCredential {
  return {
    key: d.key,
    description: d.description ?? '',
    created_at: d.createdAt ?? '',
    last_updated: d.lastUpdated ?? '',
  }
}
