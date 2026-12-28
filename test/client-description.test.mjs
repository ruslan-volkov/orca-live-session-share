import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { describeClient } from '../src/client-description.mjs'

const APPLE = 'AppleWebKit/605.1.15 (KHTML, like Gecko)'
const CHROMIUM = 'AppleWebKit/537.36 (KHTML, like Gecko)'
const IPHONE = `Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) ${APPLE}`
const IPAD = `Mozilla/5.0 (iPad; CPU OS 19_1 like Mac OS X) ${APPLE}`
const ANDROID = `Mozilla/5.0 (Linux; Android 10; K) ${CHROMIUM}`
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'

describe('a user agent is named by its browser and system', () => {
  for (const [expected, userAgent] of [
    ['Safari on iPhone', `${IPHONE} Version/19.1 Mobile/15E148 Safari/604.1`],
    ['Chrome on iPhone', `${IPHONE} CriOS/144.0.7559.53 Mobile/15E148 Safari/604.1`],
    ['Firefox on iPhone', `${IPHONE} FxiOS/146.0 Mobile/15E148 Safari/605.1.15`],
    ['Edge on iPhone', `${IPHONE} Version/19.0 EdgiOS/143.0 Mobile/15E148 Safari/604.1`],
    ['Safari on iPad', `${IPAD} Version/19.1 Mobile/15E148 Safari/604.1`],
    ['Chrome on Android', `${ANDROID} Chrome/144.0.0.0 Mobile Safari/537.36`],
    ['Edge on Android', `${ANDROID} Chrome/144.0.0.0 Mobile Safari/537.36 EdgA/143.0.0.0`],
    ['Safari on macOS', `${MAC} ${APPLE} Version/19.1 Safari/605.1.15`],
    ['Chrome on macOS', `${MAC} ${CHROMIUM} Chrome/144.0.0.0 Safari/537.36`],
    ['Edge on Windows', `${WINDOWS} ${CHROMIUM} Chrome/144.0.0.0 Safari/537.36 Edg/144.0.0.0`],
    [
      'Firefox on Windows',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0',
    ],
    ['Firefox on Linux', 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0'],
  ]) {
    test(expected, () => assert.equal(describeClient({ country: null, userAgent }), expected))
  }
})

test('the country comes first, and what is not known is left out', () => {
  const userAgent = `${IPHONE} CriOS/144.0.7559.53 Mobile/15E148 Safari/604.1`
  assert.equal(describeClient({ country: 'FR', userAgent }), 'France · Chrome on iPhone')
  assert.equal(describeClient({ country: 'FR', userAgent: null }), 'France')
  assert.equal(describeClient({ country: 'FR', userAgent: 'curl/8.7.1' }), 'France')
  assert.equal(describeClient({ country: null, userAgent: 'Firefox/146.0' }), 'Firefox')
  assert.equal(describeClient({ country: null, userAgent: WINDOWS }), 'Windows')
  assert.equal(describeClient({ country: null, userAgent: null }), '')
})

test('a country code without a name stands for itself, except the one for Tor', () => {
  assert.equal(describeClient({ country: 'QX', userAgent: null }), 'QX')
  assert.equal(describeClient({ country: 'A1', userAgent: null }), 'A1')
  assert.equal(describeClient({ country: 'T1', userAgent: null }), 'Tor network')
})
