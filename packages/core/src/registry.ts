import type { NodeDefinition } from '@dsh-workflow/shared'
import { NodeUnavailableError, WorkflowError } from './errors.js'
import { normalizeNodeType, type NodeExecutor } from './types.js'
import type { AdapterPorts } from './adapters.js'

export class Registry {
  private readonly executors = new Map<string, NodeExecutor>()

  constructor(readonly adapters: AdapterPorts = {}) {}

  register(executor: NodeExecutor): this {
    const type = normalizeNodeType(executor.definition.type)
    if (this.executors.has(type))
      throw new WorkflowError(`Node type "${type}" is already registered`, 'DUPLICATE_NODE_TYPE')
    this.executors.set(type, {
      ...executor,
      definition: { ...executor.definition, type },
    })
    return this
  }

  registerUnavailable(definition: Omit<NodeDefinition, 'available'>, reason: string): this {
    return this.register({
      definition: { ...definition, available: false, unavailableReason: reason },
      async execute() {
        throw new NodeUnavailableError(definition.type, reason)
      },
    })
  }

  has(type: string): boolean {
    return this.executors.has(normalizeNodeType(type))
  }

  get(type: string): NodeExecutor {
    const normalized = normalizeNodeType(type)
    const executor = this.executors.get(normalized)
    if (!executor) throw new WorkflowError(`Unknown node type "${type}"`, 'UNKNOWN_NODE_TYPE')
    return executor
  }

  getExecutable(type: string): NodeExecutor {
    const executor = this.get(type)
    if (!executor.definition.available) throw new NodeUnavailableError(type, executor.definition.unavailableReason)
    return executor
  }

  list(): NodeDefinition[] {
    return [...this.executors.values()]
      .map((entry) => ({ ...entry.definition }))
      .sort((a, b) => a.type.localeCompare(b.type))
  }
}
