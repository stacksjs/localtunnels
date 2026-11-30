/**
 * Local Tunnels inspector & bookmark store for the mobile Craft app.
 *
 * Lets a phone inspect live HTTP traffic and replay webhook requests against
 * any running localtunnels endpoint (`/devtools/api/stats`, `/devtools/api/requests`,
 * `/devtools/api/replay`).
 */

export interface SavedTunnel {
  id: string
  label: string
  url: string
}

export interface TunnelRequestSummary {
  id: number
  method: string
  path: string
  status: number
  size: string
  time: string
  ts: string
}

export interface TunnelStatsSummary {
  totalRequests: number
  s2xx: number
  s3xx: number
  s4xx: number
  s5xx: number
  uptime: number
  subdomain?: string
  tunnelUrl?: string
  online: boolean
}

const TUNNELS_KEY = 'buddyvpn.mobile.tunnels'

export function normalizeTunnelUrl(raw: string): string {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '')
  if (!trimmed)
    return ''
  if (/^https?:\/\//i.test(trimmed))
    return trimmed
  return `https://${trimmed}`
}

export function readSavedTunnels(): SavedTunnel[] {
  try {
    const raw = globalThis.localStorage?.getItem(TUNNELS_KEY)
    if (!raw)
      return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed))
      return []
    return parsed.filter((item): item is SavedTunnel =>
      Boolean(item && typeof item.url === 'string' && item.url.length > 0),
    )
  }
  catch {
    return []
  }
}

export function writeSavedTunnels(list: SavedTunnel[]): SavedTunnel[] {
  const cleaned = list
    .map(item => ({
      id: item.id || `tun-${Date.now()}`,
      label: (item.label || '').trim() || normalizeTunnelUrl(item.url).replace(/^https?:\/\//, ''),
      url: normalizeTunnelUrl(item.url),
    }))
    .filter(item => Boolean(item.url))
  try {
    globalThis.localStorage?.setItem(TUNNELS_KEY, JSON.stringify(cleaned))
  }
  catch {}
  return cleaned
}

export function addSavedTunnel(url: string, label?: string): SavedTunnel[] {
  const normalized = normalizeTunnelUrl(url)
  if (!normalized)
    return readSavedTunnels()
  const existing = readSavedTunnels().filter(t => t.url !== normalized)
  return writeSavedTunnels([
    {
      id: `tun-${Date.now()}`,
      label: (label || '').trim() || normalized.replace(/^https?:\/\//, ''),
      url: normalized,
    },
    ...existing,
  ])
}

export function removeSavedTunnel(id: string): SavedTunnel[] {
  return writeSavedTunnels(readSavedTunnels().filter(t => t.id !== id))
}

export async function inspectTunnel(baseUrl: string): Promise<{
  stats: TunnelStatsSummary
  requests: TunnelRequestSummary[]
  error: string | null
}> {
  const clean = normalizeTunnelUrl(baseUrl)
  if (!clean) {
    return {
      stats: { totalRequests: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, uptime: 0, online: false },
      requests: [],
      error: 'Enter a tunnel URL first',
    }
  }
  try {
    const [statsRes, reqRes] = await Promise.all([
      fetch(`${clean}/devtools/api/stats`),
      fetch(`${clean}/devtools/api/requests`),
    ])
    if (!statsRes.ok || !reqRes.ok) {
      return {
        stats: { totalRequests: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, uptime: 0, online: false },
        requests: [],
        error: `Tunnel returned HTTP ${statsRes.status}`,
      }
    }
    const statsJson = await statsRes.json() as Record<string, any>
    const reqJson = await reqRes.json() as TunnelRequestSummary[]
    return {
      stats: {
        totalRequests: Number(statsJson.totalRequests) || 0,
        s2xx: Number(statsJson.s2xx) || 0,
        s3xx: Number(statsJson.s3xx) || 0,
        s4xx: Number(statsJson.s4xx) || 0,
        s5xx: Number(statsJson.s5xx) || 0,
        uptime: Number(statsJson.uptime) || 0,
        subdomain: typeof statsJson.subdomain === 'string' ? statsJson.subdomain : undefined,
        tunnelUrl: typeof statsJson.tunnelUrl === 'string' ? statsJson.tunnelUrl : clean,
        online: true,
      },
      requests: Array.isArray(reqJson) ? reqJson.slice(-25).reverse() : [],
      error: null,
    }
  }
  catch (err) {
    return {
      stats: { totalRequests: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, uptime: 0, online: false },
      requests: [],
      error: err instanceof Error ? err.message : 'Could not reach tunnel',
    }
  }
}

export async function replayTunnelRequest(baseUrl: string, requestId: number): Promise<{ success: boolean, status?: number, error?: string }> {
  const clean = normalizeTunnelUrl(baseUrl)
  try {
    const res = await fetch(`${clean}/devtools/api/replay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId }),
    })
    return await res.json() as { success: boolean, status?: number, error?: string }
  }
  catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Replay failed' }
  }
}
