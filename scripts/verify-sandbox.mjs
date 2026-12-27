// Run after building @dsh-workflow/core and explicitly installing both local images.
import { strict as assert } from 'node:assert'
import { createDockerSandbox, WorkflowEngine, Storage } from '../packages/core/dist/index.js'

const code = createDockerSandbox()
const storage = new Storage(':memory:')
const engine = new WorkflowEngine(storage, undefined, { adapters: { code } })
function submit(language, body, input, timeoutMs = 12_000, signal = new AbortController().signal) {
  return code.execute({language, code:body, input, timeoutMs, signal, memoryMb:128})
}
const prior = process.env.DSH_TEST_SANDBOX_SENTINEL
process.env.DSH_TEST_SANDBOX_SENTINEL = 'host-only-canary'
try {
  const sources = [
    ['javascript', 'console.log("hello"); return {value: input.n + 1}'],
    ['typescript', 'const amount: number = input.n + 1; return {value: amount}'],
    ['python', 'print("hello")\nreturn {"value": input["n"] + 1}'],
  ]
  for (const [language, body] of sources) {
    const types = ['manual-trigger', 'code-' + language, 'end']
    const definition = {
      name: 'sandbox-' + language,
      nodes: types.map((type,i) => ({id:'n'+i, name:type, type, position:{x:i*100,y:0},
        config:i === 1 ? {code:body, memoryMb:128} : {}, timeoutMs:12_000})),
      edges: [{id:'a',source:'n0',target:'n1'},{id:'b',source:'n1',target:'n2'}],
    }
    const saved = engine.saveWorkflow(definition)
    const run = await engine.runWorkflow(saved.id,{n:41})
    assert.equal(run.state, 'SUCCESS', run.error)
    assert.deepEqual(run.output, {value:42})
    console.log(language, run.state, run.output)
  }
  const controls = await submit('python', `import os, socket
try:
    with open('/tmp/blocked', 'w') as f:
        f.write('hello')
    writable = True
except OSError:
    writable = False
return {
    'uid': os.getuid(),
    'interfaces': [name for index,name in socket.if_nameindex()],
    'writable': writable,
    'hostEnv': 'DSH_TEST_SANDBOX_SENTINEL' in os.environ,
    'dockerSocket': os.path.exists('/var/run/docker.sock'),
}`, null)
  assert.deepEqual(controls, {uid:65534,interfaces:['lo'],writable:false,hostEnv:false,dockerSocket:false})
  console.log('container isolation', controls)
  await assert.rejects(submit('javascript', 'return input.missing.field', {}), {code:'SANDBOX_EXECUTION_FAILED'})
  await assert.rejects(submit('javascript', 'await new Promise(r => setTimeout(r, 8000)); return 1', null, 1500), {code:'NODE_TIMEOUT'})
  const cancel = new AbortController()
  const task = submit('python', 'import asyncio\nawait asyncio.sleep(8)\nreturn 1', null, 10_000, cancel.signal)
  setTimeout(() => cancel.abort(), 1000)
  await assert.rejects(task, {code:'CANCELLED'})
  console.log('failure, timeout, cancellation verified')
} finally {
  if (prior === undefined) delete process.env.DSH_TEST_SANDBOX_SENTINEL
  else process.env.DSH_TEST_SANDBOX_SENTINEL = prior
  engine.dispose()
  storage.close()
}
