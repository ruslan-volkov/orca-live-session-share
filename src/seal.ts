import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'

/**
 * Hides the messages of one connection from the tunnel that relays them. `guest/index.html` does the
 * same with Web Crypto, whose layout this is: the IV, the encrypted text, then the tag.
 */
export type Seal = {
  seal: (text: string) => Buffer
  /** Null for anything but a text that was sealed for this connection. */
  open: (sealed: Buffer) => string | null
}

const CIPHER = 'aes-256-gcm'
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_LABEL = 'live-session-share'

function createSeal(key: Buffer): Seal {
  return {
    seal(text) {
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES })
      return Buffer.concat([iv, cipher.update(text), cipher.final(), cipher.getAuthTag()])
    },

    open(sealed) {
      try {
        const iv = sealed.subarray(0, IV_BYTES)
        const decipher = createDecipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES })
        decipher.setAuthTag(sealed.subarray(-TAG_BYTES))
        const text = decipher.update(sealed.subarray(IV_BYTES, -TAG_BYTES))
        return Buffer.concat([text, decipher.final()]).toString()
      } catch {
        return null
      }
    },
  }
}

/** One side's keys. The private key stays in here, and lives as long as this object. */
export function createKeyPair() {
  const pair = createECDH('prime256v1')
  const publicKey = pair.generateKeys()
  return {
    publicKey,

    /** The seal of a connection to the owner of this public key, or null when it is not a key. */
    agree(theirPublicKey: Buffer): Seal | null {
      let secret: Buffer
      try {
        secret = pair.computeSecret(theirPublicKey)
      } catch {
        return null
      }
      return createSeal(Buffer.from(hkdfSync('sha256', secret, '', KEY_LABEL, KEY_BYTES)))
    },
  }
}
