// @ts-check

/** @typedef {[name: string, pattern: RegExp][]} Names The first match wins. */

/** @type {Names} Edge also claims to be Chrome, and all of them claim to be Safari. */
const BROWSERS = [
  ['Edge', /\bEdg(A|iOS)?\//],
  ['Firefox', /\b(Firefox|FxiOS)\//],
  ['Chrome', /\b(Chrome|CriOS)\//],
  ['Safari', /\bSafari\//],
]

/** @type {Names} Android also claims to be Linux. */
const SYSTEMS = [
  ['iPhone', /\biPhone\b/],
  ['iPad', /\biPad\b/],
  ['Android', /\bAndroid\b/],
  ['macOS', /\bMacintosh\b/],
  ['Windows', /\bWindows\b/],
  ['Linux', /\bLinux\b/],
]

const COUNTRIES = new Intl.DisplayNames('en', { type: 'region' })

/** @param {string} code As Cloudflare gives it, which has its own code for the Tor network. */
function countryName(code) {
  if (code === 'T1') return 'Tor network'
  try {
    return COUNTRIES.of(code)
  } catch {
    return code
  }
}

/**
 * @param {Names} names
 * @param {string | null} userAgent
 */
const nameIn = (names, userAgent) => names.find(([, pattern]) => pattern.test(userAgent ?? ''))?.[0]

/**
 * Where a guest is and what they use, such as "France · Chrome on iPhone". What is not known is
 * left out.
 * @param {import('./share.mjs').Client} client
 */
export function describeClient({ country, userAgent }) {
  const device = [nameIn(BROWSERS, userAgent), nameIn(SYSTEMS, userAgent)].filter(Boolean)
  return [country && countryName(country), device.join(' on ')].filter(Boolean).join(' · ')
}
