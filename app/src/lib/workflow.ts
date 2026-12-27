import type { WorkflowDefinition } from './types'
import { downloadText } from './api'

const secret =
  /(?:^pass$|password|passwd|passphrase|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key|session(?:[-_]?id)?|connectionString)$/i
export function redactDefinition<T>(definition: T): T {
  const mask = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(mask)
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>
      const sensitive =
        record.sensitive || record.redacted || record.isSensitive || record.inputType === 'password'
      return Object.fromEntries(
        Object.entries(record).map(([k, v]) => [
          k,
          secret.test(k) || (sensitive && ['value', 'text', 'input'].includes(k)) ? '[REDACTED]' : mask(v),
        ]),
      )
    }
    if (typeof item === 'string')
      return item
        .replace(/(https?:\/\/)[^/\s@]*:[^/\s@]*@/gi, '$1')
        .replace(/([?&](?:[^&=]*(?:secret|token|password|api[_-]?key)|key)=)[^&#\s]*/gi, '$1[REDACTED]')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    return item
  }
  return mask(definition) as T
}

export function exportDefinition(definition: WorkflowDefinition, version?: number) {
  downloadText(
    definition.name + (version ? '-v' + version : '') + '.json',
    JSON.stringify(redactDefinition(definition), null, 2),
  )
}
export function inputText(definition?: WorkflowDefinition) {
  return JSON.stringify(definition?.exampleInput === undefined ? {} : definition.exampleInput, null, 2)
}
export function runRisks(definition: WorkflowDefinition) {
  return definition.nodes
    .filter(
      (node) =>
        node.risk === 'high' ||
        node.config.credentialId ||
        /^(agent|skill|browser|code-|file-write|subworkflow)/.test(node.type) ||
        (node.type === 'sqlite' && node.config.write) ||
        (node.type === 'http' && !['GET', 'HEAD'].includes(String(node.config.method ?? 'GET').toUpperCase())),
    )
    .map((n) => n.name)
}
