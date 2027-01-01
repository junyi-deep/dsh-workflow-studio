import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

// Some installed launchers override DSH_HOME. A successful CLI exit alone
// is insufficient evidence that plugin add would target this test run.
export async function prepareRecordingProfile(cli, options) {
  const { cwd, env } = options
  const profile = resolve(env.DSH_HOME, 'profiles/web/package.json')
  assert.ok(profile.startsWith(resolve(cwd) + sep), 'An isolated DSH_HOME is required')
  const prepared = spawnSync(cli, ['--profile', 'web', '--dump-config'], {
    ...options,
    timeout: 90000,
    stdio: 'ignore',
  })
  assert.equal(prepared.status, 0, 'Unable to prepare isolated DSH web profile')
  const file = await realpath(profile).catch(() => '')
  if (!file.startsWith((await realpath(cwd)) + sep))
    throw new Error('The CLI ignored the disposable DSH_HOME. Use the DSH CLI directly.')
  return file
}
