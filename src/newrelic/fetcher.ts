import * as fs from 'node:fs'
import * as path from 'node:path'
import { NewRelicClient, NewRelicAPIError } from './client.js'
import {
  NRMonitor,
  SecureCredential,
  monitorFromApi,
  monitorFromStored,
  monitorToDict,
  credentialFromApi,
  isScripted,
} from './models.js'

export async function fetchMonitorsPaginated(
  client: NewRelicClient,
  filterIds?: string[],
): Promise<[NRMonitor[], any[]]> {
  const monitors: NRMonitor[] = []
  const errors: any[] = []
  let nextUrl: string | null = null
  // Hard cap to prevent an infinite loop if the API ever returns a self-referential Link.
  const maxPages = 1000

  for (let pageNum = 0; pageNum < maxPages; pageNum++) {
    let page: { monitors: any[]; nextUrl: string | null }
    try {
      page = await client.getMonitorsPage(nextUrl ?? undefined)
    } catch (e: any) {
      errors.push({ step: 'list_monitors', page: pageNum, error: String(e) })
      break
    }

    for (const raw of page.monitors) {
      try {
        const monitor = monitorFromApi(raw)
        if (filterIds && filterIds.length > 0 && !filterIds.includes(monitor.id)) continue
        monitors.push(monitor)
      } catch (e: any) {
        errors.push({ nr_id: raw?.id ?? 'unknown', name: raw?.name ?? 'unknown', step: 'parse_monitor', error: String(e) })
      }
    }

    if (!page.nextUrl) break
    nextUrl = page.nextUrl
  }

  return [monitors, errors]
}

/**
 * Enriches each monitor with its user-defined entity tags fetched from
 * NerdGraph. Tags are batched (25 GUIDs per request, NR's limit) and the
 * operation is best-effort: a failure on a batch leaves the monitors in
 * that batch with empty tags rather than aborting the whole step.
 */
export async function fetchMonitorTags(
  client: NewRelicClient,
  monitors: NRMonitor[],
): Promise<{ enriched: number; failedBatches: number }> {
  const BATCH_SIZE = 25
  let enriched = 0
  let failedBatches = 0

  for (let i = 0; i < monitors.length; i += BATCH_SIZE) {
    const batch = monitors.slice(i, i + BATCH_SIZE)
    const ids = batch.map(m => m.id)
    let tagsByMonitor: Map<string, Array<{ key: string; values: string[] }>>
    try {
      tagsByMonitor = await client.getMonitorTagsBatch(ids)
    } catch {
      failedBatches++
      continue
    }
    for (const m of batch) {
      const tags = tagsByMonitor.get(m.id)
      if (tags) {
        m.user_tags = tags
        enriched++
      }
    }
  }
  return { enriched, failedBatches }
}

export async function fetchCredentials(client: NewRelicClient): Promise<[SecureCredential[], any[]]> {
  try {
    const raw = await client.getSecureCredentials()
    return [raw.map(credentialFromApi), []]
  } catch (e: any) {
    return [[], [{ step: 'fetch_credentials', error: String(e) }]]
  }
}

export async function fetchScripts(
  client: NewRelicClient,
  monitors: NRMonitor[],
  outputDir: string,
): Promise<any[]> {
  const scriptsDir = path.join(outputDir, 'raw', 'scripts')
  fs.mkdirSync(scriptsDir, { recursive: true })

  const errors: any[] = []
  const needsFetch = monitors.filter(m => isScripted(m) || m.type === 'STEP_MONITOR')

  for (const monitor of needsFetch) {
    if (monitor.type === 'STEP_MONITOR') {
      try {
        const detail = await client.getMonitor(monitor.id)
        monitor.steps = detail?.steps ?? []
        const stepsPath = path.join(scriptsDir, `${monitor.id}.steps.json`)
        fs.writeFileSync(stepsPath, JSON.stringify(monitor.steps, null, 2), 'utf-8')
      } catch (e: any) {
        errors.push({ nr_id: monitor.id, name: monitor.name, step: 'fetch_steps', error: String(e) })
      }
    } else {
      try {
        const scriptText = await client.getMonitorScript(monitor.id)
        monitor.script = scriptText
        const scriptPath = path.join(scriptsDir, `${monitor.id}.js`)
        fs.writeFileSync(scriptPath, scriptText, 'utf-8')
      } catch (e: any) {
        errors.push({ nr_id: monitor.id, name: monitor.name, step: 'fetch_script', error: String(e) })
      }
    }
  }

  return errors
}

export function saveMonitors(monitors: NRMonitor[], filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(monitors.map(monitorToDict), null, 2), 'utf-8')
}

export function saveCredentials(credentials: SecureCredential[], filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(credentials, null, 2), 'utf-8')
}

export function loadMonitors(filePath: string): NRMonitor[] {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  return data.map(monitorFromStored)
}

export function loadCredentials(filePath: string): SecureCredential[] {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  return data as SecureCredential[]
}
