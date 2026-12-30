import type { WorkflowDefinition, WorkflowRun } from '@dsh-workflow/shared'

export interface AdapterRequest<T = unknown> {
  runId: string
  nodeId: string
  signal: AbortSignal
  input: T
}

export interface ModelAdapter {
  generate(
    request: AdapterRequest<{
      provider?: string
      model: string
      systemPrompt?: string
      userPrompt: string
      parameters?: Record<string, unknown>
      outputFormat?: 'text' | 'json'
    }>,
  ): Promise<{ output: unknown; tokens?: number }>
}

export interface AgentAdapter {
  run(
    request: AdapterRequest<{
      parentId?: string
      agent: string
      prompt: string
      model?: string
      tools?: string[]
      skills?: string[]
      maxTurns?: number
    }>,
  ): Promise<{ output: unknown; tokens?: number }>
}

export interface SkillAdapter {
  execute(
    request: AdapterRequest<{ parentId?: string; skill: string; parameters: Record<string, unknown> }>,
  ): Promise<unknown>
}

export type BrowserOperation =
  | 'open'
  | 'navigate'
  | 'click'
  | 'double-click'
  | 'type'
  | 'fill'
  | 'select'
  | 'check'
  | 'wait'
  | 'screenshot'
  | 'extract-text'
  | 'extract-elements'
  | 'evaluate'
  | 'scroll'
  | 'upload-file'
  | 'download-file'
  | 'close-page'

export interface BrowserCommand {
  operation: BrowserOperation
  sessionId?: string
  pageId?: string
  url?: string
  locator?: BrowserLocator
  value?: unknown
  timeoutMs?: number
  options?: Record<string, unknown>
}

export interface BrowserLocator {
  kind: 'getByRole' | 'getByText' | 'getByLabel' | 'locator' | 'getByPlaceholder'
  value: string
  options?: Record<string, unknown>
}

export interface BrowserAdapter {
  execute(request: AdapterRequest<BrowserCommand>): Promise<unknown>
}

export interface CodeExecutionRequest {
  language: 'javascript' | 'typescript' | 'python'
  code: string
  input: unknown
  timeoutMs: number
  memoryMb: number
  signal: AbortSignal
}

/** Core never evaluates workflow code in-process. Native execution is unrestricted. */
export interface CodeExecutionAdapter {
  execute(request: CodeExecutionRequest): Promise<unknown>
}

export interface AdapterPorts {
  workspaceParent?(
    workflowId: string,
    workflow: WorkflowDefinition,
    signal: AbortSignal,
  ): Promise<string | undefined>
  model?: ModelAdapter
  agent?: AgentAdapter
  skill?: SkillAdapter
  browser?: BrowserAdapter
  code?: CodeExecutionAdapter
  /** Used by the Subworkflow node; normally supplied by WorkflowEngine. */
  subworkflow?: (
    workflowId: string,
    input: unknown,
    depth: number,
    parentRunId: string,
    signal: AbortSignal,
  ) => Promise<WorkflowRun>
}

export type { WorkflowDefinition }
