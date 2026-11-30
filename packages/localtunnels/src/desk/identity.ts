import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const NINE_DIGITS = /^\d{9}$/

/** Strip formatting spaces/hyphens from a user-entered Desk ID. */
export function normalizeDeskId(input: string): string {
  return input.replace(/[\s-]+/g, '').trim()
}

/** True when `input` normalizes to a valid 9-digit Desk ID. */
export function isValidDeskId(input: string): boolean {
  return NINE_DIGITS.test(normalizeDeskId(input))
}

/** Format a 9-digit Desk ID as `XXX XXX XXX` for display. */
export function formatDeskId(raw: string): string {
  const clean = normalizeDeskId(raw)
  if (!NINE_DIGITS.test(clean))
    return raw.trim()
  return `${clean.slice(0, 3)} ${clean.slice(3, 6)} ${clean.slice(6, 9)}`
}

/**
 * Derive a deterministic 9-digit Desk ID from a WireGuard public key (or
 * stable machine seed). Never starts with `0`, so the formatted address always
 * reads cleanly as `100 000 000`..`999 999 999`.
 */
export function deriveDeskId(seed: string): string {
  const digest = createHash('sha256').update(`localtunnels:desk:v1:${seed}`).digest()
  const num = digest.readUInt32BE(0) % 900_000_000 + 100_000_000
  return String(num)
}

/** Generate a fresh random 9-digit Desk ID. */
export function generateDeskId(): string {
  const num = randomBytes(4).readUInt32BE(0) % 900_000_000 + 100_000_000
  return String(num)
}

/** Hash an unattended-access PIN with scrypt and a per-PIN random salt. */
export function hashPin(pin: string, saltHex?: string): string {
  const salt = saltHex ?? randomBytes(16).toString('hex')
  const derived = scryptSync(pin, salt, 32).toString('hex')
  return `scrypt$${salt}$${derived}`
}

/** Verify a candidate PIN against a stored `scrypt$salt$hash` string in constant time. */
export function verifyPin(pin: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt')
    return false
  const [, salt, expectedHex] = parts
  if (!salt || !expectedHex)
    return false
  try {
    const actual = scryptSync(pin, salt, 32)
    const expected = Buffer.from(expectedHex, 'hex')
    if (actual.length !== expected.length)
      return false
    return timingSafeEqual(actual, expected)
  }
  catch {
    return false
  }
}
