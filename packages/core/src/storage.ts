import { DatabaseSync } from 'node:sqlite'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  executionStateSchema,
  nodeRunStateSchema,
  workflowDefinitionSchema,
  type Credential,
  type ExecutionLog,
  type ExecutionState,
  type NodeRun,
  type NodeRunState,
  type WorkflowDefinition,
  type WorkflowRecord,
  type WorkflowRun,
} from '@dsh-workflow/shared'
import { collectSecrets, CredentialCipher, redactSensitive } from './credentials.js'
import type { BrowserCommand } from './adapters.js'
import type { BrowserRecording } from './browser.js'
import type { RunOptions } from './types.js'
import { WorkflowError } from './errors.js'

export interface StoredNodeRun extends NodeRun {
  activationKey: string
  branches: string[]
}

export interface WorkflowVersion {
  workflowId: string
  version: number
  definition: WorkflowDefinition
  createdAt: string
}

export interface BrowserScript {
  id: string
  version: number
  name: string
  recording: BrowserRecording
  commands: BrowserCommand[]
  createdAt: string
  updatedAt: string
}

export interface StorageOptions {
  masterKey?: string
}

const now = () => new Date().toISOString()
const json = (value: unknown) => JSON.stringify(value ?? null)
const parseJson = (value: unknown) => JSON.parse(String(value)) as unknown

const MIGRATIONS: Array<{ version: number; name: string; sql: string }> = [
  {
    version: 1,
    name: 'initial-workflow-storage',
    sql: `
    CREATE TABLE workflows (
      id TEXT PRIMARY KEY, version INTEGER NOT NULL, name TEXT NOT NULL,
      definition_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      last_run_at TEXT, last_run_status TEXT, run_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE workflow_versions (
      workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, definition_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(workflow_id, version)
    );
    CREATE TABLE workflow_runs (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES workflows(id),
      workflow_version INTEGER NOT NULL, parent_run_id TEXT, idempotency_key TEXT,
      state TEXT NOT NULL, input_json TEXT NOT NULL, output_json TEXT, error TEXT,
      priority INTEGER NOT NULL DEFAULT 0, depth INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, duration_ms INTEGER,
      FOREIGN KEY(workflow_id, workflow_version) REFERENCES workflow_versions(workflow_id, version)
    );
    CREATE UNIQUE INDEX workflow_runs_idempotency ON workflow_runs(workflow_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX workflow_runs_state ON workflow_runs(state, priority, created_at);
    CREATE TABLE node_runs (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL, node_type TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0,
      activation_key TEXT NOT NULL DEFAULT '0', state TEXT NOT NULL,
      input_json TEXT, output_json TEXT, branches_json TEXT NOT NULL DEFAULT '[]', error TEXT,
      attempt INTEGER NOT NULL DEFAULT 1, started_at TEXT, finished_at TEXT,
      duration_ms INTEGER, tokens INTEGER, sequence INTEGER NOT NULL,
      UNIQUE(run_id, node_id, activation_key)
    );
    CREATE INDEX node_runs_run ON node_runs(run_id, sequence);
    CREATE TABLE execution_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      node_run_id TEXT REFERENCES node_runs(id) ON DELETE SET NULL,
      level TEXT NOT NULL, message TEXT NOT NULL, data_json TEXT, created_at TEXT NOT NULL
    );
    CREATE INDEX execution_logs_run ON execution_logs(run_id, id);
    CREATE TABLE workflow_schedules (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, expression TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE workflow_triggers (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE credentials (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, encrypted_fields TEXT NOT NULL,
      fields_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE execution_artifacts (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      node_run_id TEXT, name TEXT NOT NULL, kind TEXT NOT NULL, data_json TEXT,
      created_at TEXT NOT NULL, UNIQUE(run_id, name)
    );
  `,
  },
  {
    version: 2,
    name: 'execution-queue-values-and-attempts',
    sql: `
    ALTER TABLE workflow_runs ADD COLUMN batch_id TEXT;
    ALTER TABLE workflow_runs ADD COLUMN batch_concurrency INTEGER;
    ALTER TABLE workflow_runs ADD COLUMN trigger_node_id TEXT;
    ALTER TABLE workflow_runs ADD COLUMN timeout_ms INTEGER;
    ALTER TABLE workflow_runs ADD COLUMN input_private TEXT;
    ALTER TABLE workflow_runs ADD COLUMN output_private TEXT;
    ALTER TABLE node_runs ADD COLUMN input_private TEXT;
    ALTER TABLE node_runs ADD COLUMN output_private TEXT;
    ALTER TABLE node_runs ADD COLUMN attempts_json TEXT NOT NULL DEFAULT '[]';
    CREATE INDEX workflow_runs_batch ON workflow_runs(batch_id, state);
  `,
  },
  {
    version: 3,
    name: 'execution-signal-values',
    sql: 'ALTER TABLE execution_artifacts ADD COLUMN data_private TEXT;',
  },
  {
    version: 4,
    name: 'versioned-browser-scripts',
    sql: `CREATE TABLE browser_scripts (
      id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL,
      recording_json TEXT NOT NULL, commands_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(id, version)
    )`,
  },
  {
    version: 5,
    name: 'workflow-workspace-sessions',
    sql: `CREATE TABLE workflow_workspace_defaults (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1), workspace_id TEXT NOT NULL
    );
    CREATE TABLE workflow_workspace_sessions (
      workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, applied_title TEXT,
      PRIMARY KEY(workflow_id, workspace_id)
    );`,
  },
  {
    version: 6,
    name: 'workflow-folders',
    sql: 'CREATE TABLE workflow_folders (path TEXT PRIMARY KEY)',
  },
  {
    version: 7,
    name: 'code-execution-mode',
    sql: `CREATE TABLE workflow_code_settings (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      mode TEXT NOT NULL CHECK(mode IN ('wasm','native','off'))
    )`,
  },
  {
    version: 8,
    name: 'local-code-modes',
    sql: `ALTER TABLE workflow_code_settings RENAME TO previous_code_settings;
      CREATE TABLE workflow_code_settings (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        mode TEXT NOT NULL CHECK(mode IN ('wasm','native','off'))
      );
      INSERT INTO workflow_code_settings(singleton, mode)
        SELECT singleton, CASE WHEN mode IN ('wasm','native') THEN mode ELSE 'off' END
        FROM previous_code_settings;
      DROP TABLE previous_code_settings;`,
  },
]

export class Storage {
  readonly db: DatabaseSync
  private readonly cipher?: CredentialCipher
  private readonly executionCipher: CredentialCipher
  private readonly secrets = new Set<string>()

  constructor(filename = ':memory:', options: StorageOptions = {}) {
    this.db = new DatabaseSync(filename)
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    if (filename !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;')
    const masterKey = options.masterKey ?? process.env.DSH_WORKFLOW_MASTER_KEY
    if (masterKey) this.cipher = new CredentialCipher(masterKey)
    // Never persist a plaintext execution copy. Without a configured master key
    // only this process can recover values that differ from their public snapshot.
    this.executionCipher = this.cipher ?? new CredentialCipher(randomBytes(32).toString('base64url'))
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
    )
    const applied = new Set(
      this.db
        .prepare('SELECT version FROM schema_migrations')
        .all()
        .map((row) => Number(row.version)),
    )
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db.exec(migration.sql)
        this.db
          .prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, now())
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
  }

  // Workflow versions refer to immutable script revisions, including during retries.
  getBrowserScript(id: string, version?: number): BrowserScript | null {
    const row = this.db
      .prepare(
        'SELECT * FROM browser_scripts WHERE id = ? AND (? IS NULL OR version = ?) ORDER BY version DESC LIMIT 1',
      )
      .get(id, version ?? null, version ?? null)
    return row ? this.browserScript(row) : null
  }

  // The chooser only needs names and pins. Keep recorded input and large step
  // arrays off the wire until a specific revision is requested.
  listBrowserScripts(): Pick<BrowserScript, 'id' | 'version' | 'name'>[] {
    return this.db
      .prepare(
        `SELECT s.id,s.version,s.name FROM browser_scripts s
      JOIN (SELECT id, MAX(version) AS version FROM browser_scripts GROUP BY id) current USING(id, version)
      ORDER BY s.updated_at DESC, s.id`,
      )
      .all()
      .map((row) => ({ id: String(row.id), version: Number(row.version), name: String(row.name) }))
  }

  private browserScript(row: Record<string, unknown>): BrowserScript {
    return {
      id: String(row.id),
      version: Number(row.version),
      name: String(row.name),
      recording: parseJson(row.recording_json) as BrowserRecording,
      commands: parseJson(row.commands_json) as BrowserCommand[],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }

  saveBrowserScript(
    recording: BrowserRecording,
    commands: BrowserCommand[],
    target?: { id: string; expectedVersion: number },
  ): BrowserScript {
    return this.transaction(() => {
      const previous = target ? this.getBrowserScript(target.id) : null
      if (target && !previous) throw new WorkflowError('未找到浏览器脚本。', 'SCRIPT_NOT_FOUND')
      if (target && previous?.version !== target.expectedVersion)
        throw new WorkflowError('该脚本已更新，请重新打开最新版本或另存为副本。', 'SCRIPT_CONFLICT')
      const id = previous?.id ?? randomUUID()
      const version = (previous?.version ?? 0) + 1
      const timestamp = now()
      this.db
        .prepare(
          `INSERT INTO browser_scripts
        (id,version,name,recording_json,commands_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          version,
          recording.name,
          json(recording),
          json(commands),
          previous?.createdAt ?? timestamp,
          timestamp,
        )
      return this.getBrowserScript(id, version)!
    })
  }

  close(): void {
    this.db.close()
  }

  // Keep depth locally for Node 22 releases predating DatabaseSync.isTransaction.
  private writing = false

  /** Synchronous writes can be grouped, including calls to createWorkflow and saveBrowserScript. */
  transaction<T>(callback: () => T): T {
    const nested = this.writing
    this.db.exec(nested ? 'SAVEPOINT studio_write' : 'BEGIN IMMEDIATE')
    this.writing = true
    try {
      const result = callback()
      this.db.exec(nested ? 'RELEASE studio_write' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO studio_write; RELEASE studio_write' : 'ROLLBACK')
      throw error
    } finally {
      this.writing = nested
    }
  }

  redact(value: unknown): unknown {
    return redactSensitive(value, this.secrets)
  }

  private executionValue(value: unknown) {
    for (const secret of collectSecrets(value)) this.secrets.add(secret)
    const raw = json(value)
    const snapshot = json(this.redact(value))
    return { snapshot, encrypted: raw === snapshot ? null : this.executionCipher.encrypt(value) }
  }

  /** Runtime-only data path. Never return this value directly from a public API. */
  getExecutionValue(table: 'workflow_runs' | 'node_runs', id: string, field: 'input' | 'output'): unknown {
    const row = this.db
      .prepare(`SELECT ${field}_json AS snapshot, ${field}_private AS encrypted FROM ${table} WHERE id = ?`)
      .get(id)
    if (!row) throw new WorkflowError('Execution data not found', 'EXECUTION_VALUE_NOT_FOUND')
    if (row.encrypted == null) return parseJson(row.snapshot)
    try {
      const raw = this.executionCipher.decrypt(String(row.encrypted))
      for (const secret of collectSecrets(raw)) this.secrets.add(secret)
      return raw
    } catch {
      throw new WorkflowError(
        'Cannot restore sensitive execution data. Use the same persistent master key or start a new run with fresh input.',
        'EXECUTION_KEY_UNAVAILABLE',
      )
    }
  }

  createWorkflow(definitionInput: WorkflowDefinition, id: string = randomUUID()): WorkflowRecord {
    const definition = workflowDefinitionSchema.parse(definitionInput)
    const timestamp = now()
    this.transaction(() => {
      this.db
        .prepare(
          'INSERT INTO workflows(id, version, name, definition_json, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?)',
        )
        .run(id, definition.name, json(definition), timestamp, timestamp)
      this.db
        .prepare(
          'INSERT INTO workflow_versions(workflow_id, version, definition_json, created_at) VALUES (?, 1, ?, ?)',
        )
        .run(id, json(definition), timestamp)
    })
    return this.getWorkflow(id)!
  }

  updateWorkflow(id: string, definitionInput: WorkflowDefinition, expectedVersion?: number): WorkflowRecord {
    const definition = workflowDefinitionSchema.parse(definitionInput)
    return this.transaction(() => {
      const current = this.getWorkflow(id)
      if (!current) throw new WorkflowError(`Workflow ${id} not found`, 'WORKFLOW_NOT_FOUND')
      if (expectedVersion !== undefined && current.version !== expectedVersion)
        throw new WorkflowError('Workflow version conflict', 'VERSION_CONFLICT')
      const version = current.version + 1
      const timestamp = now()
      this.db
        .prepare('UPDATE workflows SET version = ?, name = ?, definition_json = ?, updated_at = ? WHERE id = ?')
        .run(version, definition.name, json(definition), timestamp, id)
      this.db
        .prepare(
          'INSERT INTO workflow_versions(workflow_id, version, definition_json, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(id, version, json(definition), timestamp)
      return this.getWorkflow(id)!
    })
  }

  getWorkflow(id: string): WorkflowRecord | null {
    const row = this.db.prepare('SELECT * FROM workflows WHERE id = ?').get(id)
    return row ? this.mapWorkflow(row) : null
  }

  listWorkflows(): WorkflowRecord[] {
    return this.db
      .prepare('SELECT * FROM workflows ORDER BY updated_at DESC')
      .all()
      .map((row) => this.mapWorkflow(row))
  }

  private mapWorkflow(row: Record<string, unknown>): WorkflowRecord {
    return {
      id: String(row.id),
      version: Number(row.version),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
      lastRunStatus: row.last_run_status ? executionStateSchema.parse(row.last_run_status) : null,
      runCount: Number(row.run_count),
      definition: workflowDefinitionSchema.parse(parseJson(row.definition_json)),
    }
  }

  getWorkflowVersion(id: string, version: number): WorkflowVersion | null {
    const row = this.db
      .prepare('SELECT * FROM workflow_versions WHERE workflow_id = ? AND version = ?')
      .get(id, version)
    return row
      ? {
          workflowId: id,
          version,
          definition: workflowDefinitionSchema.parse(parseJson(row.definition_json)),
          createdAt: String(row.created_at),
        }
      : null
  }

  createRun(workflowId: string, input: unknown = null, options: RunOptions = {}): WorkflowRun {
    if (options.idempotencyKey) {
      const existing = this.db
        .prepare('SELECT id FROM workflow_runs WHERE workflow_id = ? AND idempotency_key = ?')
        .get(workflowId, options.idempotencyKey)
      if (existing) return this.getRun(String(existing.id))!
    }
    const workflow = this.getWorkflow(workflowId)
    if (!workflow) throw new WorkflowError(`Workflow ${workflowId} not found`, 'WORKFLOW_NOT_FOUND')
    const version = options.version ?? workflow.version
    const pinned = this.getWorkflowVersion(workflowId, version)
    if (!pinned) throw new WorkflowError(`Workflow version ${version} not found`, 'VERSION_NOT_FOUND')
    if (options.triggerNodeId && !pinned.definition.nodes.some((node) => node.id === options.triggerNodeId)) {
      throw new WorkflowError(
        'Trigger node does not exist in the selected workflow version',
        'TRIGGER_NODE_NOT_FOUND',
      )
    }
    if (
      options.batchConcurrency !== undefined &&
      (!Number.isInteger(options.batchConcurrency) ||
        options.batchConcurrency < 1 ||
        options.batchConcurrency > 20)
    ) {
      throw new WorkflowError('Batch concurrency must be between 1 and 20', 'INVALID_BATCH_CONCURRENCY')
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 86_400_000)
    ) {
      throw new WorkflowError('Run timeout must be between 1 ms and 24 hours', 'INVALID_RUN_TIMEOUT')
    }
    const stored = this.executionValue(input)
    const id = randomUUID()
    const timestamp = now()
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO workflow_runs(id, workflow_id, workflow_version, parent_run_id, idempotency_key, state, input_json, input_private, output_json, priority, depth, created_at, batch_id, batch_concurrency, trigger_node_id, timeout_ms)
        VALUES (?, ?, ?, ?, ?, 'QUEUED', ?, ?, 'null', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          workflowId,
          version,
          options.parentRunId ?? null,
          options.idempotencyKey ?? null,
          stored.snapshot,
          stored.encrypted,
          options.priority ?? 0,
          options.depth ?? 0,
          timestamp,
          options.batchId ?? null,
          options.batchConcurrency ?? null,
          options.triggerNodeId ?? null,
          options.timeoutMs ?? null,
        )
      this.db
        .prepare(
          'UPDATE workflows SET run_count = run_count + 1, last_run_at = ?, last_run_status = ? WHERE id = ?',
        )
        .run(timestamp, 'QUEUED', workflowId)
    })
    return this.getRun(id)!
  }

  updateRun(
    id: string,
    patch: {
      state?: ExecutionState
      output?: unknown
      error?: string | null
      startedAt?: string | null
      finishedAt?: string | null
    },
  ): void {
    const current = this.db.prepare('SELECT created_at, workflow_id FROM workflow_runs WHERE id = ?').get(id)
    if (!current) throw new WorkflowError(`Run ${id} not found`, 'RUN_NOT_FOUND')
    const durationMs = patch.finishedAt
      ? Date.parse(patch.finishedAt) - Date.parse(String(current.created_at))
      : undefined
    const output = patch.output === undefined ? null : this.executionValue(patch.output)
    this.db
      .prepare(
        `UPDATE workflow_runs SET
      state = COALESCE(?, state), output_json = COALESCE(?, output_json), output_private = CASE WHEN ? THEN ? ELSE output_private END,
      error = CASE WHEN ? = 1 THEN ? ELSE error END,
      started_at = COALESCE(?, started_at), finished_at = COALESCE(?, finished_at), duration_ms = COALESCE(?, duration_ms) WHERE id = ?`,
      )
      .run(
        patch.state ?? null,
        output?.snapshot ?? null,
        output ? 1 : 0,
        output?.encrypted ?? null,
        patch.error === undefined ? 0 : 1,
        patch.error ? String(this.redact(patch.error)) : null,
        patch.startedAt ?? null,
        patch.finishedAt ?? null,
        durationMs ?? null,
        id,
      )
    if (patch.state)
      this.db
        .prepare('UPDATE workflows SET last_run_status = ?, last_run_at = ? WHERE id = ?')
        .run(patch.state, now(), String(current.workflow_id))
  }

  getRun(id: string, includeNodes = true): WorkflowRun | null {
    const row = this.db.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(id)
    if (!row) return null
    const run: WorkflowRun = {
      id: String(row.id),
      workflowId: String(row.workflow_id),
      workflowVersion: Number(row.workflow_version),
      parentRunId: row.parent_run_id ? String(row.parent_run_id) : null,
      idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
      state: executionStateSchema.parse(row.state),
      input: parseJson(row.input_json),
      output: parseJson(row.output_json),
      error: row.error ? String(row.error) : null,
      priority: Number(row.priority),
      createdAt: String(row.created_at),
      startedAt: row.started_at ? String(row.started_at) : null,
      finishedAt: row.finished_at ? String(row.finished_at) : null,
      durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
      nodes: includeNodes ? this.listNodeRuns(id) : [],
      ...(row.batch_id != null ? { batchId: String(row.batch_id) } : {}),
      ...(row.batch_concurrency != null ? { batchConcurrency: Number(row.batch_concurrency) } : {}),
      ...(row.timeout_ms != null ? { timeoutMs: Number(row.timeout_ms) } : {}),
      ...(row.trigger_node_id != null ? { triggerNodeId: String(row.trigger_node_id) } : {}),
    }
    return run
  }

  listRuns(states?: ExecutionState[]): WorkflowRun[] {
    const rows = states?.length
      ? this.db
          .prepare(
            `SELECT id FROM workflow_runs WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY created_at`,
          )
          .all(...states)
      : this.db.prepare('SELECT id FROM workflow_runs ORDER BY created_at').all()
    return rows.map((row) => this.getRun(String(row.id))!)
  }

  createNodeRun(
    runId: string,
    node: { id: string; type: string },
    activationKey: string,
    iteration: number,
    input: unknown,
    inputs: Record<string, unknown> = {},
  ): StoredNodeRun {
    const existing = this.db
      .prepare('SELECT id FROM node_runs WHERE run_id = ? AND node_id = ? AND activation_key = ?')
      .get(runId, node.id, activationKey)
    if (existing) return this.getNodeRun(String(existing.id))!
    const id = randomUUID()
    const sequence = Number(
      this.db.prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS value FROM node_runs WHERE run_id = ?').get(runId)!
        .value,
    )
    const stored = this.executionValue({ value: input, inputs })
    this.db
      .prepare(
        `INSERT INTO node_runs(id, run_id, node_id, node_type, iteration, activation_key, state, input_json, input_private, output_json, sequence)
      VALUES (?, ?, ?, ?, ?, ?, 'READY', ?, ?, ?, ?)`,
      )
      .run(
        id,
        runId,
        node.id,
        node.type,
        iteration,
        activationKey,
        stored.snapshot,
        stored.encrypted,
        json(null),
        sequence,
      )
    return this.getNodeRun(id)!
  }

  updateNodeRun(
    id: string,
    patch: {
      state?: NodeRunState
      input?: unknown
      output?: unknown
      error?: string | null
      attempt?: number
      startedAt?: string | null
      finishedAt?: string | null
      durationMs?: number | null
      tokens?: number | null
      branches?: string[]
    },
  ): void {
    const input = patch.input === undefined ? null : this.executionValue(patch.input)
    const output = patch.output === undefined ? null : this.executionValue(patch.output)
    const error = patch.error ? String(this.redact(patch.error)) : null
    const row = this.db.prepare('SELECT attempts_json, attempt FROM node_runs WHERE id = ?').get(id)
    if (!row) throw new WorkflowError(`Node run ${id} not found`, 'NODE_RUN_NOT_FOUND')
    const attempts = JSON.parse(String(row.attempts_json)) as NonNullable<NodeRun['attempts']>
    const last = attempts.at(-1)
    if (patch.state === 'RUNNING' && patch.startedAt) {
      const attempt = patch.attempt ?? Number(row.attempt)
      const current = {
        attempt,
        state: patch.state,
        startedAt: patch.startedAt,
        finishedAt: null,
        durationMs: null,
        error: null,
      }
      if (last && last.attempt === attempt) attempts[attempts.length - 1] = current
      else attempts.push(current)
    } else if (
      last &&
      patch.state &&
      ['RUNNING', 'WAITING'].includes(last.state) &&
      ['SUCCESS', 'FAILED', 'RETRYING', 'CANCELLED', 'WAITING'].includes(patch.state)
    ) {
      last.state = patch.state === 'RETRYING' ? 'FAILED' : patch.state
      last.error = error
      last.finishedAt = patch.state === 'WAITING' ? null : (patch.finishedAt ?? now())
      last.durationMs = last.finishedAt
        ? (patch.durationMs ?? Math.max(0, Date.parse(last.finishedAt) - Date.parse(last.startedAt)))
        : null
    }
    this.db
      .prepare(
        `UPDATE node_runs SET state = COALESCE(?, state),
      input_json = COALESCE(?, input_json), input_private = CASE WHEN ? THEN ? ELSE input_private END,
      output_json = COALESCE(?, output_json), output_private = CASE WHEN ? THEN ? ELSE output_private END,
      error = CASE WHEN ? = 1 THEN ? ELSE error END, attempt = COALESCE(?, attempt), started_at = COALESCE(?, started_at), finished_at = COALESCE(?, finished_at),
      duration_ms = COALESCE(?, duration_ms), tokens = COALESCE(?, tokens), branches_json = COALESCE(?, branches_json), attempts_json = ? WHERE id = ?`,
      )
      .run(
        patch.state ?? null,
        input?.snapshot ?? null,
        input ? 1 : 0,
        input?.encrypted ?? null,
        output?.snapshot ?? null,
        output ? 1 : 0,
        output?.encrypted ?? null,
        patch.error === undefined ? 0 : 1,
        error,
        patch.attempt ?? null,
        patch.startedAt ?? null,
        patch.finishedAt ?? null,
        patch.durationMs ?? null,
        patch.tokens ?? null,
        patch.branches ? json(patch.branches) : null,
        json(attempts),
        id,
      )
  }

  cloneNodeRunForRetry(sourceRunId: string, targetRunId: string, nodeRunId: string): StoredNodeRun {
    const source = this.getNodeRun(nodeRunId)
    if (source.runId !== sourceRunId)
      throw new WorkflowError('Retry source node belongs to a different run', 'RETRY_SOURCE_MISMATCH')
    source.input = this.getExecutionValue('node_runs', nodeRunId, 'input')
    source.output = this.getExecutionValue('node_runs', nodeRunId, 'output')
    const envelope =
      source.input && typeof source.input === 'object' && 'value' in source.input && 'inputs' in source.input
        ? (source.input as { value: unknown; inputs: Record<string, unknown> })
        : { value: source.input, inputs: {} }
    const clone = this.createNodeRun(
      targetRunId,
      { id: source.nodeId, type: source.nodeType },
      source.activationKey,
      source.iteration,
      envelope.value,
      envelope.inputs,
    )
    this.updateNodeRun(clone.id, {
      input: envelope,
      state: source.state,
      output: source.output,
      error: source.error,
      attempt: source.attempt,
      startedAt: source.startedAt,
      finishedAt: source.finishedAt,
      durationMs: source.durationMs,
      tokens: source.tokens,
      branches: source.branches,
    })
    this.db
      .prepare('UPDATE node_runs SET attempts_json = ? WHERE id = ?')
      .run(json(source.attempts ?? []), clone.id)
    return this.getNodeRun(clone.id)
  }

  getNodeRun(id: string): StoredNodeRun {
    const row = this.db.prepare('SELECT * FROM node_runs WHERE id = ?').get(id)
    if (!row) throw new WorkflowError(`Node run ${id} not found`, 'NODE_RUN_NOT_FOUND')
    return this.mapNodeRun(row)
  }

  getNodeRunByActivation(runId: string, nodeId: string, activationKey: string): StoredNodeRun | null {
    const row = this.db
      .prepare('SELECT * FROM node_runs WHERE run_id = ? AND node_id = ? AND activation_key = ?')
      .get(runId, nodeId, activationKey)
    return row ? this.mapNodeRun(row) : null
  }

  listNodeRuns(runId: string): StoredNodeRun[] {
    return this.db
      .prepare('SELECT * FROM node_runs WHERE run_id = ? ORDER BY sequence')
      .all(runId)
      .map((row) => this.mapNodeRun(row))
  }

  private mapNodeRun(row: Record<string, unknown>): StoredNodeRun {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      nodeId: String(row.node_id),
      nodeType: String(row.node_type),
      iteration: Number(row.iteration),
      activationKey: String(row.activation_key),
      state: nodeRunStateSchema.parse(row.state),
      input: parseJson(row.input_json),
      output: parseJson(row.output_json),
      attempts: JSON.parse(String(row.attempts_json)) as NodeRun['attempts'],
      branches: JSON.parse(String(row.branches_json)) as string[],
      error: row.error ? String(row.error) : null,
      attempt: Number(row.attempt),
      startedAt: row.started_at ? String(row.started_at) : null,
      finishedAt: row.finished_at ? String(row.finished_at) : null,
      durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
      tokens: row.tokens == null ? null : Number(row.tokens),
    }
  }

  log(
    runId: string,
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    data?: unknown,
    nodeRunId?: string,
  ): ExecutionLog {
    const timestamp = now()
    const result = this.db
      .prepare(
        'INSERT INTO execution_logs(run_id, node_run_id, level, message, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        runId,
        nodeRunId ?? null,
        level,
        String(this.redact(message)),
        data === undefined ? null : json(this.redact(data)),
        timestamp,
      )
    return {
      id: Number(result.lastInsertRowid),
      runId,
      nodeRunId: nodeRunId ?? null,
      level,
      message: String(this.redact(message)),
      data: this.redact(data),
      createdAt: timestamp,
    }
  }

  listLogs(runId: string): ExecutionLog[] {
    return this.db
      .prepare('SELECT * FROM execution_logs WHERE run_id = ? ORDER BY id')
      .all(runId)
      .map((row) => ({
        id: Number(row.id),
        runId,
        nodeRunId: row.node_run_id ? String(row.node_run_id) : null,
        level: String(row.level) as ExecutionLog['level'],
        message: String(row.message),
        data: row.data_json ? parseJson(row.data_json) : undefined,
        createdAt: String(row.created_at),
      }))
  }

  private rememberCredential(fields: Record<string, unknown>): void {
    for (const value of Object.values(fields))
      if (typeof value === 'string' && value.length >= 3) this.secrets.add(value)
    if (fields.username && fields.password)
      this.secrets.add(Buffer.from(String(fields.username) + ':' + String(fields.password)).toString('base64'))
    for (const secret of collectSecrets(fields)) this.secrets.add(secret)
  }

  saveCredential(input: {
    id?: string
    name: string
    type: Credential['type']
    fields: Record<string, unknown>
  }): Credential {
    if (!this.cipher)
      throw new WorkflowError(
        'Set DSH_WORKFLOW_MASTER_KEY or StorageOptions.masterKey to use credentials',
        'MASTER_KEY_MISSING',
      )
    const id = input.id ?? randomUUID()
    const timestamp = now()
    const encrypted = this.cipher.encrypt(input.fields)
    const fields = Object.keys(input.fields)
    this.db
      .prepare(
        `INSERT INTO credentials(id, name, type, encrypted_fields, fields_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, type = excluded.type, encrypted_fields = excluded.encrypted_fields, fields_json = excluded.fields_json, updated_at = excluded.updated_at`,
      )
      .run(id, input.name, input.type, encrypted, json(fields), timestamp, timestamp)
    this.rememberCredential(input.fields)
    return { id, name: input.name, type: input.type, fields, createdAt: timestamp, updatedAt: timestamp }
  }

  getCredential(
    id: string,
    decrypt = false,
  ): Credential | (Credential & { values: Record<string, unknown> }) | null {
    const row = this.db.prepare('SELECT * FROM credentials WHERE id = ?').get(id)
    if (!row) return null
    const base: Credential = {
      id,
      name: String(row.name),
      type: row.type as Credential['type'],
      fields: JSON.parse(String(row.fields_json)) as string[],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
    if (!decrypt) return base
    if (!this.cipher) throw new WorkflowError('Credential master key is unavailable', 'MASTER_KEY_MISSING')
    const values = this.cipher.decrypt(String(row.encrypted_fields)) as Record<string, unknown>
    this.rememberCredential(values)
    return { ...base, values }
  }

  listCredentials(): Credential[] {
    return this.db
      .prepare('SELECT * FROM credentials ORDER BY name')
      .all()
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        type: row.type as Credential['type'],
        fields: JSON.parse(String(row.fields_json)) as string[],
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      }))
  }

  setArtifact(runId: string, name: string, kind: string, data: unknown, nodeRunId?: string): string {
    const id = randomUUID()
    const stored = this.executionValue(data)
    this.db
      .prepare(
        `INSERT INTO execution_artifacts(id, run_id, node_run_id, name, kind, data_json, data_private, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, name) DO UPDATE SET data_json = excluded.data_json, data_private = excluded.data_private, kind = excluded.kind,
        node_run_id = excluded.node_run_id, created_at = excluded.created_at`,
      )
      .run(id, runId, nodeRunId ?? null, name, kind, stored.snapshot, stored.encrypted, now())
    const row = this.db
      .prepare('SELECT id FROM execution_artifacts WHERE run_id = ? AND name = ?')
      .get(runId, name)!
    return String(row.id)
  }

  getArtifact<T = unknown>(runId: string, name: string): T | null {
    const row = this.db
      .prepare('SELECT data_json FROM execution_artifacts WHERE run_id = ? AND name = ?')
      .get(runId, name)
    return row ? (parseJson(row.data_json) as T) : null
  }

  /** Bind a signal to the specific waiting activation, including its iteration. */
  getExecutionArtifact<T = unknown>(runId: string, name: string, nodeRunId?: string): T | null {
    const row = this.db
      .prepare(
        'SELECT data_json, data_private, node_run_id FROM execution_artifacts WHERE run_id = ? AND name = ?',
      )
      .get(runId, name)
    if (!row || (nodeRunId && row.node_run_id !== nodeRunId)) return null
    if (!row.data_private) return parseJson(row.data_json) as T
    const raw = this.executionCipher.decrypt(String(row.data_private))
    for (const secret of collectSecrets(raw)) this.secrets.add(secret)
    return raw as T
  }

  saveSchedule(input: {
    id?: string
    workflowId: string
    kind: 'cron' | 'interval'
    expression: string
    enabled?: boolean
    config?: Record<string, unknown>
  }): string {
    const id = input.id ?? randomUUID()
    const timestamp = now()
    this.db
      .prepare(
        'INSERT INTO workflow_schedules(id, workflow_id, kind, expression, enabled, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        input.workflowId,
        input.kind,
        input.expression,
        input.enabled === false ? 0 : 1,
        json(input.config ?? {}),
        timestamp,
        timestamp,
      )
    return id
  }

  saveTrigger(input: {
    id?: string
    workflowId: string
    kind: string
    enabled?: boolean
    config?: Record<string, unknown>
  }): string {
    const id = input.id ?? randomUUID()
    const timestamp = now()
    this.db
      .prepare(
        'INSERT INTO workflow_triggers(id, workflow_id, kind, enabled, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        input.workflowId,
        input.kind,
        input.enabled === false ? 0 : 1,
        json(input.config ?? {}),
        timestamp,
        timestamp,
      )
    return id
  }
}
