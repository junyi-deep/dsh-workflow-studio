import type { BrowserAdapter } from '@dsh-workflow/core'
import type { BrowserServices } from '@dsh-workflow/server'

export interface PlaywrightBrowserOptions {
  dataDirectory?: string
  headless?: boolean
  recorderHeadless?: boolean
  allowEvaluate?: boolean
  timeoutMs?: number
  maxTimeoutMs?: number
  maxRecordingSteps?: number
  sharedSessionIds?: string[]
  allowRecorderControl?: boolean
  launchOptions?: Record<string, unknown>
  contextOptions?: Record<string, unknown>
}

export declare function createPlaywrightBrowserServices(options?: PlaywrightBrowserOptions): {
  adapter: BrowserAdapter & { closeRun(runId: string): Promise<void>; allowEvaluate: boolean }
  services: BrowserServices
  close(): Promise<void>
}
