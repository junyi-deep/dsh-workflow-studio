import jsep, { type Expression } from 'jsep'
import { WorkflowError } from './errors.js'

const BLOCKED_PROPERTIES = new Set(['__proto__', 'prototype', 'constructor'])
const CACHE_LIMIT = 1000
const cache = new Map<string, Expression>()

function preprocess(source: string): string {
  const operators: Record<string, string> = { AND: '&&', OR: '||', NOT: '!' }
  // Consume quoted strings (including escapes) as a whole. Dotted names
  // such as input.or are property references, not logical operators.
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?<![.$])\b(?:AND|OR|NOT)\b/gi,
    (token) => operators[token.toUpperCase()] ?? token,
  )
}

function parse(source: string): Expression {
  if (source.length > 2000) throw new WorkflowError('Expression exceeds 2000 characters', 'EXPRESSION_TOO_LONG')
  const normalized = preprocess(source)
  const cached = cache.get(normalized)
  if (cached) return cached
  const ast = jsep(normalized)
  if (cache.size >= CACHE_LIMIT) cache.clear()
  cache.set(normalized, ast)
  return ast
}

function assertSafeProperty(property: unknown): asserts property is string | number {
  if ((typeof property !== 'string' && typeof property !== 'number') || BLOCKED_PROPERTIES.has(String(property))) {
    throw new WorkflowError(`Unsafe expression property "${String(property)}"`, 'UNSAFE_EXPRESSION')
  }
}

function evaluateAst(node: Expression, scope: Record<string, unknown>): unknown {
  switch (node.type) {
    case 'Literal':
      return (node as jsep.Literal).value
    case 'Identifier': {
      const name = (node as jsep.Identifier).name
      if (BLOCKED_PROPERTIES.has(name))
        throw new WorkflowError('Unsafe expression identifier', 'UNSAFE_EXPRESSION')
      return Object.hasOwn(scope, name) ? scope[name] : undefined
    }
    case 'ArrayExpression':
      return (node as jsep.ArrayExpression).elements.map((item) => (item ? evaluateAst(item, scope) : null))
    case 'ObjectExpression':
      throw new WorkflowError('Object literals are not supported in expressions', 'UNSAFE_EXPRESSION')
    case 'MemberExpression': {
      const member = node as jsep.MemberExpression
      const object = evaluateAst(member.object, scope) as Record<string | number, unknown> | null | undefined
      if (object == null) return undefined
      const property = member.computed
        ? evaluateAst(member.property, scope)
        : (member.property as jsep.Identifier).name
      assertSafeProperty(property)
      return Object.hasOwn(object, property) ? object[property] : undefined
    }
    case 'UnaryExpression': {
      const expression = node as jsep.UnaryExpression
      const value = evaluateAst(expression.argument, scope)
      if (expression.operator === '!') return !value
      if (expression.operator === '-') return -(value as number)
      if (expression.operator === '+') return +(value as number)
      if (expression.operator === 'typeof') return typeof value
      throw new WorkflowError(`Unsupported unary operator ${expression.operator}`, 'UNSAFE_EXPRESSION')
    }
    case 'LogicalExpression':
    case 'BinaryExpression': {
      const expression = node as jsep.BinaryExpression
      if (expression.operator === '&&')
        return evaluateAst(expression.left, scope) && evaluateAst(expression.right, scope)
      if (expression.operator === '||')
        return evaluateAst(expression.left, scope) || evaluateAst(expression.right, scope)
      const left = evaluateAst(expression.left, scope) as never
      const right = evaluateAst(expression.right, scope) as never
      switch (expression.operator) {
        case '==':
          return left == right // Deliberately supports the documented loose equality operator.
        case '!=':
          return left != right
        case '===':
          return left === right
        case '!==':
          return left !== right
        case '>':
          return left > right
        case '<':
          return left < right
        case '>=':
          return left >= right
        case '<=':
          return left <= right
        case '+':
          return (left as never) + right
        case '-':
          return (left as number) - (right as number)
        case '*':
          return (left as number) * (right as number)
        case '/':
          return (left as number) / (right as number)
        case '%':
          return (left as number) % (right as number)
        default:
          throw new WorkflowError(`Unsupported operator ${expression.operator}`, 'UNSAFE_EXPRESSION')
      }
    }
    case 'ConditionalExpression': {
      const expression = node as jsep.ConditionalExpression
      return evaluateAst(expression.test, scope)
        ? evaluateAst(expression.consequent, scope)
        : evaluateAst(expression.alternate, scope)
    }
    case 'CallExpression': {
      const call = node as jsep.CallExpression
      if (call.callee.type !== 'Identifier')
        throw new WorkflowError('Only allow-listed expression functions can be called', 'UNSAFE_EXPRESSION')
      const name = (call.callee as jsep.Identifier).name
      const args = call.arguments.map((argument) => evaluateAst(argument, scope))
      switch (name.toUpperCase()) {
        case 'EXISTS':
          return args[0] !== undefined && args[0] !== null
        case 'CONTAINS':
          return typeof args[0] === 'string' || Array.isArray(args[0])
            ? (args[0] as string | unknown[]).includes(args[1] as never)
            : false
        case 'MATCHES': {
          if (typeof args[0] !== 'string' || typeof args[1] !== 'string' || args[1].length > 256) return false
          return new RegExp(
            args[1],
            typeof args[2] === 'string' ? args[2].replace(/[^gimsuy]/g, '') : undefined,
          ).test(args[0])
        }
        case 'SUM': {
          const values = args[0]
          if (!Array.isArray(values) || !values.every(Number.isFinite))
            throw new WorkflowError('SUM 需要数值数组', 'INVALID_FIELD')
          return values.reduce((total: number, n: number) => total + n, 0)
        }
        case 'LENGTH':
          return (args[0] as string | unknown[] | null | undefined)?.length ?? 0
        case 'NUMBER':
          return Number(args[0])
        case 'STRING':
          return String(args[0])
        case 'BOOLEAN':
          return Boolean(args[0])
        case 'JSON':
          return JSON.stringify(args[0])
        default:
          throw new WorkflowError(`Function "${name}" is not allowed`, 'UNSAFE_EXPRESSION')
      }
    }
    default:
      throw new WorkflowError(`Unsupported expression syntax ${node.type}`, 'UNSAFE_EXPRESSION')
  }
}

// Unquoted hyphenated IDs would normally be parsed as subtraction. In a direct
// dotted reference prefer an existing node. Bracket notation remains unambiguous.
function normalizePath(expression: string, exists: (id: string) => boolean) {
  return expression.replace(/^(\s*)([a-zA-Z0-9_]+(?:-[a-zA-Z0-9_]+)+)(?=\.|\[)/, (original, space, id) =>
    exists(id) ? space + 'nodes[' + JSON.stringify(id) + ']' : original,
  )
}

export function expressionPaths(source: string, exists: (id: string) => boolean = () => false): string[][] {
  const paths: string[][] = []
  function walk(node: Expression) {
    if (node.type === 'CallExpression') {
      for (const argument of (node as jsep.CallExpression).arguments) walk(argument)
      return
    }
    if (node.type === 'MemberExpression' || node.type === 'Identifier') {
      const parts: string[] = []
      while (node.type === 'MemberExpression') {
        const member = node as jsep.MemberExpression
        if (!member.computed) parts.unshift((member.property as jsep.Identifier).name)
        else if (member.property.type === 'Literal') parts.unshift(String((member.property as jsep.Literal).value))
        else {
          if (
            member.object.type === 'Identifier' &&
            ['nodes', 'env'].includes((member.object as jsep.Identifier).name)
          )
            throw Error('请直接指定节点标识或环境变量名')
          walk(member.property)
          parts.length = 0
        }
        node = member.object
      }
      if (node.type === 'Identifier') paths.push([(node as jsep.Identifier).name, ...parts])
      else walk(node)
      return
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) walk(child)
      } else if (value && typeof value === 'object' && 'type' in value) walk(value as Expression)
    }
  }
  walk(parse(normalizePath(source, exists)))
  return paths
}

export function evaluateExpression(expression: string, scope: Record<string, unknown>): unknown {
  return evaluateAst(
    parse(normalizePath(expression, (id) => !!scope.nodes && Object.hasOwn(scope.nodes as object, id))),
    scope,
  )
}

/** Renders {{ expression }} placeholders. A single full-string placeholder preserves its original type. */
export function renderTemplate<T = unknown>(value: T, scope: Record<string, unknown>): T {
  if (typeof value === 'string') {
    const full = value.match(/^\s*\{\{((?:(?!\}\})[\s\S])+)\}\}\s*$/)
    if (full) return evaluateExpression(full[1]!, scope) as T
    return value.replace(/\{\{([\s\S]+?)\}\}/g, (_, expression: string) => {
      const item = evaluateExpression(expression, scope)
      return item !== null && typeof item === 'object' ? JSON.stringify(item) : String(item ?? '')
    }) as T
  }
  if (Array.isArray(value)) return value.map((item) => renderTemplate(item, scope)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderTemplate(item, scope)])) as T
  }
  return value
}
