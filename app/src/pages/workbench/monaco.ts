import { editor } from 'monaco-editor/esm/vs/editor/editor.api.js'
import 'monaco-editor/esm/vs/editor/browser/coreCommands.js'
import 'monaco-editor/esm/vs/editor/contrib/clipboard/browser/clipboard.js'
import 'monaco-editor/esm/vs/language/json/monaco.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution.js'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker'
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker.js?worker'

// Vite resolves both worker assets relative to this chunk, including hosted deployments.
export function mount(
  host: HTMLElement,
  title: string,
  language: string,
  value: string,
  change: (value: string) => void,
) {
  if (!window.MonacoEnvironment?.getWorker && !window.MonacoEnvironment?.getWorkerUrl) {
    window.MonacoEnvironment = {
      ...window.MonacoEnvironment,
      getWorker: (_, label) => (label === 'json' ? new JsonWorker() : new EditorWorker()),
    }
  }
  const theme = () => (document.documentElement.dataset.theme === 'dark' ? 'vs-dark' : 'vs')
  const instance = editor.create(host, {
    language,
    value,
    ariaLabel: title + ' 高级编辑器',
    automaticLayout: true,
    theme: theme(),
    minimap: { enabled: false },
    wordWrap: 'on',
    fontSize: 14,
    tabSize: 2,
    insertSpaces: true,
    folding: false,
    contextmenu: false,
    scrollBeyondLastLine: false,
    lineNumbersMinChars: 3,
    padding: { top: 10, bottom: 10 },
    stickyScroll: { enabled: false },
  })
  // Keep the open model, selection and undo history when DSH changes mode.
  const themeObserver = new MutationObserver(() => editor.setTheme(theme()))
  themeObserver.observe(document.documentElement, { attributeFilter: ['data-theme'] })
  const listener = instance.onDidChangeModelContent(() => change(instance.getValue()))
  instance.focus()
  return {
    write(value: string) {
      instance.executeEdits('format', [{ range: instance.getModel()!.getFullModelRange(), text: value }])
      instance.pushUndoStop()
      instance.focus()
    },
    dispose() {
      themeObserver.disconnect()
      listener.dispose()
      instance.dispose()
    },
  }
}
