import { deepStrictEqual } from 'node:assert'
import { invalidAdapterResponse } from './validation.js'
import { jsonPatchSchema } from './schemas.js'

export type JsonPatchOperation = {
  op: 'add' | 'remove' | 'replace' | 'move' | 'copy' | 'test'
  path: string
  from?: string
  value?: unknown
}

function assertSafeSegment(segment: string): void {
  if (['__proto__', 'prototype', 'constructor'].includes(segment)) {
    throw invalidAdapterResponse('JSON Patch', { message: 'Unsafe object path' })
  }
}

function segments(pointer: string): string[] {
  if (pointer === '') return []
  if (!pointer.startsWith('/')) throw invalidAdapterResponse('JSON Patch', { message: 'Invalid JSON pointer' })
  return pointer.slice(1).split('/').map((part) => {
    const decoded = part.replace(/~1/g, '/').replace(/~0/g, '~')
    assertSafeSegment(decoded)
    return decoded
  })
}

function parent(document: unknown, pointer: string): { container: Record<string, unknown> | unknown[]; key: string } {
  const parts = segments(pointer)
  if (parts.length === 0) throw invalidAdapterResponse('JSON Patch', { message: 'Root has no parent' })
  let current = document
  for (const part of parts.slice(0, -1)) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(part) || Number(part) >= current.length) throw invalidAdapterResponse('JSON Patch', { message: 'Invalid array path' })
      current = current[Number(part)]
    } else if (current && typeof current === 'object' && Object.hasOwn(current, part)) {
      current = (current as Record<string, unknown>)[part]
    } else {
      throw invalidAdapterResponse('JSON Patch', { message: 'Path does not exist' })
    }
  }
  if (!current || typeof current !== 'object') throw invalidAdapterResponse('JSON Patch', { message: 'Invalid parent path' })
  return { container: current as Record<string, unknown> | unknown[], key: parts.at(-1)! }
}

function get(document: unknown, pointer: string): unknown {
  let current = document
  for (const part of segments(pointer)) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(part) || Number(part) >= current.length) throw invalidAdapterResponse('JSON Patch', { message: 'Invalid array path' })
      current = current[Number(part)]
    } else if (current && typeof current === 'object' && Object.hasOwn(current, part)) {
      current = (current as Record<string, unknown>)[part]
    } else {
      throw invalidAdapterResponse('JSON Patch', { message: 'Path does not exist' })
    }
  }
  return current
}

function add(document: unknown, pointer: string, value: unknown): unknown {
  if (pointer === '') return structuredClone(value)
  const { container, key } = parent(document, pointer)
  if (Array.isArray(container)) {
    if (key !== '-' && (!/^\d+$/.test(key) || Number(key) > container.length)) {
      throw invalidAdapterResponse('JSON Patch', { message: 'Invalid array index' })
    }
    container.splice(key === '-' ? container.length : Number(key), 0, structuredClone(value))
  } else {
    container[key] = structuredClone(value)
  }
  return document
}

function remove(document: unknown, pointer: string): { document: unknown; value: unknown } {
  if (pointer === '') return { document: undefined, value: document }
  const value = get(document, pointer)
  const { container, key } = parent(document, pointer)
  if (Array.isArray(container)) {
    if (!/^\d+$/.test(key) || Number(key) >= container.length) throw invalidAdapterResponse('JSON Patch', { message: 'Invalid array index' })
    container.splice(Number(key), 1)
  } else {
    if (!Object.hasOwn(container, key)) throw invalidAdapterResponse('JSON Patch', { message: 'Path does not exist' })
    delete container[key]
  }
  return { document, value }
}

function replace(document: unknown, pointer: string, value: unknown): unknown {
  if (pointer === '') return structuredClone(value)
  get(document, pointer)
  const { container, key } = parent(document, pointer)
  if (Array.isArray(container)) container[Number(key)] = structuredClone(value)
  else container[key] = structuredClone(value)
  return document
}

export function applyJsonPatch<T>(base: T, input: unknown): T {
  const parsed = jsonPatchSchema.safeParse(input)
  if (!parsed.success) {
    throw invalidAdapterResponse('JSON Patch', parsed.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
      code: issue.code,
    })))
  }
  const patch = parsed.data
  let document: unknown = structuredClone(base)
  for (const operation of patch as JsonPatchOperation[]) {
    switch (operation.op) {
      case 'add':
        document = add(document, operation.path, operation.value)
        break
      case 'remove':
        document = remove(document, operation.path).document
        break
      case 'replace':
        document = replace(document, operation.path, operation.value)
        break
      case 'test':
        try {
          deepStrictEqual(get(document, operation.path), operation.value)
        } catch {
          throw invalidAdapterResponse('JSON Patch', { message: 'Test operation failed' })
        }
        break
      case 'copy':
        document = add(document, operation.path, get(document, operation.from!))
        break
      case 'move': {
        if (operation.path.startsWith(`${operation.from}/`)) throw invalidAdapterResponse('JSON Patch', { message: 'Cannot move a node into itself' })
        const removed = remove(document, operation.from!)
        document = add(removed.document, operation.path, removed.value)
        break
      }
    }
  }
  return document as T
}

function escape(pointerSegment: string): string {
  return pointerSegment.replace(/~/g, '~0').replace(/\//g, '~1')
}

/** A compact RFC 6902 structural diff used to review Copilot changes. */
export function createJsonDiff(before: unknown, after: unknown, path = '', output: JsonPatchOperation[] = []): JsonPatchOperation[] {
  if (Object.is(before, after)) return output
  const beforeObject = before !== null && typeof before === 'object' && !Array.isArray(before)
  const afterObject = after !== null && typeof after === 'object' && !Array.isArray(after)
  if (beforeObject && afterObject) {
    const left = before as Record<string, unknown>
    const right = after as Record<string, unknown>
    for (const key of Object.keys(left)) {
      const child = `${path}/${escape(key)}`
      if (!Object.hasOwn(right, key)) output.push({ op: 'remove', path: child })
      else createJsonDiff(left[key], right[key], child, output)
    }
    for (const key of Object.keys(right)) {
      if (!Object.hasOwn(left, key)) output.push({ op: 'add', path: `${path}/${escape(key)}`, value: right[key] })
    }
    return output
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const common = Math.min(before.length, after.length)
    for (let index = 0; index < common; index += 1) createJsonDiff(before[index], after[index], `${path}/${index}`, output)
    for (let index = before.length - 1; index >= after.length; index -= 1) output.push({ op: 'remove', path: `${path}/${index}` })
    for (let index = common; index < after.length; index += 1) output.push({ op: 'add', path: `${path}/-`, value: after[index] })
    return output
  }
  try {
    deepStrictEqual(before, after)
  } catch {
    output.push({ op: before === undefined ? 'add' : 'replace', path, value: after })
  }
  return output
}
