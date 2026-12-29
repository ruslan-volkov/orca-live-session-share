import type { Client } from './share.ts'

/** The first match wins. */
export type Names = [name: string, pattern: RegExp][]

/** Edge also claims to be Chrome, and all of them claim to be Safari. */
const BROWSERS: Names = [
  ['Edge', /\bEdg(A|iOS)?\//],
  ['Firefox', /\b(Firefox|FxiOS)\//],
  ['Chrome', /\b(Chrome|CriOS)\//],
  ['Safari', /\bSafari\//],
]

/** Android also claims to be Linux. */
const SYSTEMS: Names = [
  ['iPhone', /\biPhone\b/],
  ['iPad', /\biPad\b/],
  ['Android', /\bAndroid\b/],
  ['macOS', /\bMacintosh\b/],
  ['Windows', /\bWindows\b/],
  ['Linux', /\bLinux\b/],
]

const COUNTRIES = new Intl.DisplayNames('en', { type: 'region' })

/** @param code As Cloudflare gives it, which has its own code for the Tor network. */
function countryName(code: string) {
  if (code === 'T1') return 'Tor network'
  try {
    return COUNTRIES.of(code)
  } catch {
    return code
  }
}

const nameIn = (names: Names, userAgent: string | null) =>
  names.find(([, pattern]) => pattern.test(userAgent ?? ''))?.[0]

/**
 * Where a guest is and what they use, such as "France · Chrome on iPhone". What is not known is
 * left out.
 */
export function describeClient({ country, userAgent }: Client) {
  const device = [nameIn(BROWSERS, userAgent), nameIn(SYSTEMS, userAgent)].filter(Boolean)
  return [country && countryName(country), device.join(' on ')].filter(Boolean).join(' · ')
}
