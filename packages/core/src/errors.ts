export class WorkflowError extends Error {
  constructor(
    message: string,
    public readonly code = 'WORKFLOW_ERROR',
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'WorkflowError'
  }
}

export class NodeUnavailableError extends WorkflowError {
  constructor(type: string, reason?: string) {
    super(
      `Node "${type}" is unavailable${reason ? `: ${reason}` : ': required adapter was not injected'}`,
      'NODE_UNAVAILABLE',
    )
    this.name = 'NodeUnavailableError'
  }
}

export class NodeWaitError extends WorkflowError {
  constructor(
    message: string,
    public readonly waitKey: string,
  ) {
    super(message, 'NODE_WAITING')
    this.name = 'NodeWaitError'
  }
}

export class CancellationError extends WorkflowError {
  constructor(message = 'Execution was cancelled') {
    super(message, 'CANCELLED')
    this.name = 'CancellationError'
  }
}

export class TimeoutError extends WorkflowError {
  constructor(timeoutMs: number) {
    super(`Node execution exceeded ${timeoutMs} ms`, 'NODE_TIMEOUT')
    this.name = 'TimeoutError'
  }
}
