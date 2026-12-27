import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { WorkflowError } from './errors.js'

const REDACTED = '[REDACTED]'
// Match field names and conventional suffixes, not business words like
// "passed", "passengerCount", "tokenCost" or "credentialId".
const SENSITIVE_KEY =
  /(?:^pass$|password|passwd|passphrase|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key|session(?:[-_]?id)?)$/i

export class CredentialCipher {
  private readonly key: Buffer

  constructor(masterKey: string) {
    if (masterKey.length < 16)
      throw new WorkflowError('Credential master key must contain at least 16 characters', 'WEAK_MASTER_KEY')
    this.key = createHash('sha256').update(masterKey).digest()
  }

  encrypt(value: unknown): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const plaintext = Buffer.from(JSON.stringify(value), 'utf8')
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    return ['v1', iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.')
  }

  decrypt(payload: string): unknown {
    const [version, ivText, tagText, encryptedText] = payload.split('.')
    if (version !== 'v1' || !ivText || !tagText || !encryptedText)
      throw new WorkflowError('Invalid encrypted credential payload', 'INVALID_CREDENTIAL')
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivText, 'base64url'))
      const tag = Buffer.from(tagText, 'base64url')
      if (tag.length !== 16) throw new Error('Invalid authentication tag')
      decipher.setAuthTag(tag)
      const decrypted = Buffer.concat([decipher.update(Buffer.from(encryptedText, 'base64url')), decipher.final()])
      return JSON.parse(decrypted.toString('utf8'))
    } catch {
      throw new WorkflowError(
        'Unable to decrypt credential: wrong key or corrupted data',
        'CREDENTIAL_DECRYPTION_FAILED',
      )
    }
  }
}

export function redactSensitive(value: unknown, secrets: Iterable<string> = []): unknown {
  const secretValues = [...secrets].filter((secret) => secret.length >= 3).sort((a, b) => b.length - a.length)
  const seen = new WeakSet<object>()
  function visit(item: unknown, key = ''): unknown {
    if (SENSITIVE_KEY.test(key)) return REDACTED
    if (typeof item === 'string') {
      return secretValues.reduce((text, secret) => text.split(secret).join(REDACTED), item)
    }
    if (!item || typeof item !== 'object') return item
    if (seen.has(item)) return '[Circular]'
    seen.add(item)
    if (Array.isArray(item)) {
      const result = item.map((entry) => visit(entry))
      seen.delete(item)
      return result
    }
    const result = Object.fromEntries(
      Object.entries(item).map(([childKey, child]) => [childKey, visit(child, childKey)]),
    )
    seen.delete(item)
    return result
  }
  return visit(value)
}

export function collectSecrets(value: unknown): Set<string> {
  const secrets = new Set<string>()
  function visit(item: unknown, key = '') {
    if (typeof item === 'string' && SENSITIVE_KEY.test(key) && item.length >= 3) secrets.add(item)
    if (item && typeof item === 'object')
      for (const [childKey, child] of Object.entries(item)) visit(child, childKey)
  }
  visit(value)
  return secrets
}

export const REDACTION_PLACEHOLDER = REDACTED
