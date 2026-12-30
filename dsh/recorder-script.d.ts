export const SENSITIVE_FIELD: RegExp
export function visibleUrl(value: string): string | undefined
export function recorderInitScript(options: { bindingName: string; sensitivePattern: string }): void
export function installGuestRecorder(
  init: typeof recorderInitScript,
  options: Parameters<typeof recorderInitScript>[0],
): void
