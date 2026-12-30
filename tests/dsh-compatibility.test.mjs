import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test from 'node:test'
import semver from 'semver'
import { workflowDatabase } from '../dsh/paths.js'

test('DSH accepts the 0.3 and 0.4 lines including prereleases and excludes adjacent lines', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  // DSH app-boot includes prereleases when evaluating engines.dsh.
  const supports = (version) => semver.satisfies(version, manifest.engines.dsh, { includePrerelease: true })
  for (const version of [
    '0.3.0-alpha.1',
    '0.3.0-rc.4',
    '0.3.0-rc.5',
    '0.3.0',
    '0.3.1-beta.1',
    '0.3.42',
    '0.4.0-0',
    '0.4.0-rc.1',
    '0.4.0',
    '0.4.1-beta.1',
    '0.4.99',
  ]) {
    assert.equal(supports(version), true, version)
  }
  for (const version of ['0.2.99', '0.5.0-0', '0.5.0-rc.1', '0.5.0', '1.0.0']) {
    assert.equal(supports(version), false, version)
  }
})

test('Tauri data follows the active profile while existing Web paths and explicit overrides win', () => {
  const profile = { name: 'tauri', dir: resolve('user-home/profiles/tauri') }
  const file = '.dsh-workflow/workflow.sqlite'
  assert.equal(workflowDatabase({}, profile, {}), resolve(profile.dir, file))
  assert.equal(workflowDatabase({}, { ...profile, name: 'web' }, {}), resolve(file))
  assert.equal(workflowDatabase({}, undefined, {}), resolve(file))
  const env = { DSH_WORKFLOW_DATA: resolve('custom') }
  assert.equal(workflowDatabase({}, profile, env), resolve('custom/workflow.sqlite'))
  env.DSH_WORKFLOW_DATABASE = resolve('explicit.db')
  assert.equal(workflowDatabase({}, profile, env), env.DSH_WORKFLOW_DATABASE)
  assert.equal(workflowDatabase({ database: ':memory:' }, profile, env), ':memory:')
})
