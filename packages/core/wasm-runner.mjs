// This process only runs the fixed WASI host. Guest source and input live in
// the interpreter's virtual filesystem, never in a Node eval or a shell.
import { readFileSync } from 'node:fs'
import { fetchWASIFS } from '@runno/sandbox'
import { WASI } from '@runno/wasi'

const { language, code, input } = JSON.parse(readFileSync(0, 'utf8'))
const python = language === 'python'
const runtime = python ? 'python-3.11.3' : 'wasmedge_quickjs'
const assets = new URL('./langs/', import.meta.resolve('@runno/sandbox'))
const fs = python ? await fetchWASIFS(new URL(runtime + '.tar.gz', assets).href) : {}
let source
if (python) {
  source = `import json, sys, contextlib, textwrap
request = json.loads(${JSON.stringify(JSON.stringify({ code, input }))})
scope = {}
with contextlib.redirect_stdout(sys.stderr):
    exec(compile('def main(input):\\n' + textwrap.indent(request['code'], '    '), '<workflow>', 'exec'), scope)
    result = scope['main'](request['input'])
print(json.dumps({'output': result}, allow_nan=False))
`
} else {
  let body = 'async function main(input) {\n' + code + '\n}'
  if (language === 'typescript') {
    const { stripTypeScriptTypes } = await import('node:module')
    // Select the mode inside the child process, just like the native runner.
    const mode = Number.parseInt(process.versions.node, 10) >= 26 ? 'strip' : 'transform'
    body = stripTypeScriptTypes(body, { mode })
  }
  source = `const emit = console.log.bind(console)
console.log = console.info = console.debug = console.warn = console.error = () => {}
${body}
main(JSON.parse(${JSON.stringify(JSON.stringify(input))})).then(value => {
  emit(JSON.stringify({ output: value === undefined ? null : value }))
})
`
}
const now = new Date()
fs['/program'] = {
  path: '/program',
  content: source,
  mode: 'string',
  timestamps: { access: now, change: now, modification: now },
}
const wasi = new WASI({
  fs,
  args: [python ? 'python' : 'quickjs', '/program'],
  env: {},
  stdin: () => null,
  stdout: (out) => process.stdout.write(out),
  stderr: (err) => process.stderr.write(err),
})
const wasm = readFileSync(new URL(runtime + '.wasm', assets))
const result = wasi.start(await WebAssembly.instantiate(wasm, wasi.getImportObject()))
process.exitCode = result.exitCode
