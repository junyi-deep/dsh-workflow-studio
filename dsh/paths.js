import { resolve } from 'node:path'

export function workflowDatabase(config, profile, env = process.env) {
  // Tauri runs from its replaceable runtime directory. Keep data in the
  // active profile across core updates. Preserve the existing Web location.
  const base = profile?.name === 'tauri' && profile.dir ? profile.dir : process.cwd()
  return (
    config.database ??
    env.DSH_WORKFLOW_DATABASE ??
    resolve(env.DSH_WORKFLOW_DATA ?? resolve(base, '.dsh-workflow'), 'workflow.sqlite')
  )
}
