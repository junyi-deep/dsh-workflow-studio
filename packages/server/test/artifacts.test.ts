import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { describe, expect, it } from 'vitest'
import { createStandaloneServices, createStudioServer } from '../src/index.js'

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

function screenshotWorkflow() {
  return workflowDefinitionSchema.parse({
    name: 'Screenshot preview', nodes: [
      { id: 'manual', type: 'manual-trigger', name: 'Manual', position: { x: 0, y: 0 }, config: {} },
      { id: 'shot', type: 'browser-screenshot', name: 'Screenshot', position: { x: 200, y: 0 }, config: {} },
    ], edges: [{ id: 'manual-shot', source: 'manual', target: 'shot' }],
  })
}

describe('confined browser screenshot artifacts', () => {
  it('serves only authenticated, run-owned, confined image artifacts', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'dsh-screenshots-'))
    const root = path.join(base, 'artifacts')
    await mkdir(root)
    await writeFile(path.join(root, 'shot.png'), pixel)
    await writeFile(path.join(root, 'not-image.png'), 'not an image')
    await writeFile(path.join(base, 'outside.png'), pixel)
    let artifact = 'shot.png'
    const composed = createStandaloneServices({
      recover: false,
      browserDataDirectory: root,
      adapters: { browser: { execute: async () => ({ operation: 'screenshot', path: artifact }) } },
    })
    const app = createStudioServer(composed.services, { authToken: 'test-token' })
    try {
      await app.ready()
      const workflow = composed.engine.saveWorkflow(screenshotWorkflow())
      const first = await composed.engine.runWorkflow(workflow.id)
      expect(first.state).toBe('SUCCESS')
      const nodeRunId = first.nodes.find((node) => node.nodeId === 'shot')!.id
      const route = `/api/runs/${first.id}/nodes/${nodeRunId}/screenshot`

      expect((await app.inject({ method: 'GET', url: route })).statusCode).toBe(401)
      const response = await app.inject({ method: 'GET', url: route, headers: { authorization: 'Bearer test-token' } })
      expect(response.statusCode).toBe(200)
      expect(response.headers['content-type']).toBe('image/png')
      expect(response.headers['cache-control']).toBe('private, no-store')
      expect(response.rawPayload.equals(pixel)).toBe(true)

      const second = await composed.engine.runWorkflow(workflow.id)
      expect((await app.inject({ method: 'GET', url: `/api/runs/${second.id}/nodes/${nodeRunId}/screenshot`, headers: { authorization: 'Bearer test-token' } })).statusCode).toBe(404)

      artifact = '../outside.png'
      const traversal = await composed.engine.runWorkflow(workflow.id)
      const traversalNode = traversal.nodes.find((node) => node.nodeId === 'shot')!.id
      expect((await app.inject({ method: 'GET', url: `/api/runs/${traversal.id}/nodes/${traversalNode}/screenshot`, headers: { authorization: 'Bearer test-token' } })).statusCode).toBe(403)

      artifact = 'not-image.png'
      const invalid = await composed.engine.runWorkflow(workflow.id)
      const invalidNode = invalid.nodes.find((node) => node.nodeId === 'shot')!.id
      expect((await app.inject({ method: 'GET', url: `/api/runs/${invalid.id}/nodes/${invalidNode}/screenshot`, headers: { authorization: 'Bearer test-token' } })).statusCode).toBe(415)

      expect((await app.inject({ method: 'GET', url: `/api/runs/${first.id}/nodes/not-a-uuid/screenshot`, headers: { authorization: 'Bearer test-token' } })).statusCode).toBe(400)
    } finally {
      await app.close()
    }
  })
})
