export interface ImportedCookie {
  name: string
  value: string
  domain: string
  path: string
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

export function parseCookieJson(text: string): unknown[] | null {
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed))
      return parsed
    if (parsed && Array.isArray(parsed.cookies))
      return parsed.cookies
    return null
  }
  catch {
    return null
  }
}

function mapSameSite(value: unknown): ImportedCookie['sameSite'] {
  const s = String(value ?? '').toLowerCase()
  if (s === 'no_restriction' || s === 'none')
    return 'None'
  if (s === 'lax')
    return 'Lax'
  if (s === 'strict')
    return 'Strict'
  return undefined
}

export function normalizeCookies(raw: unknown[]): ImportedCookie[] {
  const result: ImportedCookie[] = []

  for (const item of raw) {
    if (!item || typeof item !== 'object')
      continue

    const c = item as Record<string, unknown>
    const name = typeof c.name === 'string' ? c.name : ''
    const value = typeof c.value === 'string' ? c.value : ''
    const domain = typeof c.domain === 'string' ? c.domain : ''

    if (!name || !value || !domain.includes('hh.ru'))
      continue

    const expiresRaw = c.expirationDate ?? c.expires
    const expires = typeof expiresRaw === 'number'
      ? Math.floor(expiresRaw)
      : (c.session === true ? -1 : undefined)

    const cookie: ImportedCookie = {
      name,
      value,
      domain,
      path: typeof c.path === 'string' && c.path ? c.path : '/',
    }

    if (expires !== undefined)
      cookie.expires = expires
    if (typeof c.httpOnly === 'boolean')
      cookie.httpOnly = c.httpOnly
    if (typeof c.secure === 'boolean')
      cookie.secure = c.secure

    const sameSite = mapSameSite(c.sameSite)
    if (sameSite)
      cookie.sameSite = sameSite

    result.push(cookie)
  }

  return result
}
