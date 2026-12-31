import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { api, ApiError, jsonBody } from '@/lib/api'
import type { WorkflowRecord } from '@/lib/types'
import { emptyDefinition } from '@/lib/format'
import { redactDefinition } from '@/lib/workflow'
import { asDefinition, drawing, inspectDownstream, parseDefinition, type Definition, type Drawing } from './graph'

type Base = WorkflowRecord & { enabled?: boolean; risks?: string[] }
type Draft = { definition: Definition; version: number; incomplete?: boolean }
type History = {
  // Selection and measurements change present without changing the saved drawing.
  content?: Drawing
  present: Drawing
  past: Drawing[]
  future: Drawing[]
  group?: string
  time?: number
  revision: number
}
type Change =
  | { type: 'change'; update: (doc: Drawing) => Drawing; group?: string; at: number }
  | { type: 'undo' | 'redo' }
  | { type: 'reset'; drawing: Drawing }

export function reduceEditor(state: History, action: Change): History {
  if (action.type === 'reset') return { present: action.drawing, past: [], future: [], revision: 0 }
  const { past, future, present, revision } = state
  if (action.type === 'change') {
    const next = action.update(present)
    if (next === present) return state
    if (action.group === 'view') return { ...state, present: next, content: state.content ?? present }
    const merge = action.group && action.group === state.group && action.at - (state.time ?? 0) < 600
    return {
      present: next,
      past: merge ? past : [...past.slice(-49), present],
      future: [],
      revision: revision + 1,
      group: action.group,
      time: action.at,
    }
  }
  if (action.type === 'undo' && past.length) {
    return { present: past.at(-1)!, past: past.slice(0, -1), future: [present, ...future], revision: revision + 1 }
  }
  if (action.type === 'redo' && future.length) {
    return { present: future[0], past: [...past, present], future: future.slice(1), revision: revision + 1 }
  }
  return state
}

export function draftKey(id: string) {
  return 'dsh:designer:v2:' + id
}
function readDraft(key: string): Draft | undefined {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return
    const value = JSON.parse(raw)
    if (!Number.isInteger(value.version)) return
    return { definition: parseDefinition(value.definition), version: value.version, incomplete: value.incomplete }
  } catch {
    return
  }
}

export function putDraft(key: string, definition: Definition, version: number, incomplete = false) {
  const safe = redactDefinition(definition)
  // This is a DSH registry reference, not a browser session token. Keep the
  // binding when restoring a local draft without weakening other field masks.
  if (definition.settings.sessionId) safe.settings.sessionId = definition.settings.sessionId
  const redacted = JSON.stringify(safe) !== JSON.stringify(definition)
  localStorage.setItem(key, JSON.stringify({ definition: safe, version, incomplete: incomplete || redacted }))
}

export function useDocument(initial: Base | null, draftId: string, sessionOpen: boolean) {
  const [draftSessionKey] = useState(() => crypto.randomUUID())
  const key = draftKey(initial?.id ?? draftId)
  const [draft, setDraft] = useState(() => readDraft(key))
  const [base, setBase] = useState(initial)
  const [conflict, setConflict] = useState<Base | null>(
    draft && initial && draft.version !== initial.version ? initial : null,
  )
  const [recovered, setRecovered] = useState(Boolean(draft))
  const [state, dispatch] = useReducer(reduceEditor, {
    past: [],
    future: [],
    revision: draft ? 1 : 0,
    present: drawing(draft?.definition ?? initial?.definition ?? emptyDefinition()),
  })
  const [savedRevision, setSavedRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [review, setReview] = useState(false)
  const [localError, setLocalError] = useState(false)
  const content = state.content ?? state.present
  const dirty = useMemo(() => {
    if (state.revision === savedRevision) return false
    if (!base || Object.keys(content.fields).length) return true
    return JSON.stringify(asDefinition(content)) !== JSON.stringify(asDefinition(drawing(base.definition)))
  }, [base, state.revision, content, savedRevision])
  const navigate = useNavigate()
  const latest = useRef(state)
  const active = useRef(false)
  const pending = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    latest.current = state
    return () => {
      active.current = false
    }
  }, [state])

  const update = useCallback((modify: (doc: Drawing) => Drawing, group?: string) => {
    if (group !== 'view') {
      setError('')
      setReview(false)
    }
    dispatch({ type: 'change', update: modify, group, at: Date.now() })
  }, [])

  useEffect(() => {
    if (!dirty) {
      // Undo can return to the saved content without issuing another PATCH.
      if (state.revision !== savedRevision && !conflict) {
        try {
          localStorage.removeItem(key)
          setLocalError(false)
        } catch {
          setLocalError(true)
        }
      }
      return
    }
    try {
      const doc = latest.current.present
      const definition = asDefinition(doc)
      // A temporarily empty name or invalid timeout must not destroy the last restorable draft.
      parseDefinition(definition)
      putDraft(
        key,
        definition,
        conflict ? (draft?.version ?? base?.version ?? 0) : (base?.version ?? 0),
        !!Object.keys(doc.fields).length,
      )
      setLocalError(false)
    } catch {
      setLocalError(true)
    }
  }, [key, dirty, state.revision, savedRevision, base, conflict, draft])

  useEffect(() => {
    if (!localError || !dirty) return
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [localError, dirty])

  function adopt(record: Base | null) {
    localStorage.removeItem(key)
    setDraft(undefined)
    setBase(record)
    setRecovered(false)
    setConflict(null)
    setError('')
    setLocalError(false)
    setSavedRevision(0)
    dispatch({ type: 'reset', drawing: drawing(record?.definition ?? emptyDefinition()) })
  }
  async function useRemote() {
    if (!base) {
      adopt(null)
      return
    }
    try {
      const fresh = await api<Base>('/workflows/' + base.id)
      if (active.current) adopt(fresh)
    } catch (cause) {
      setError(problem(cause))
    }
  }

  const checkConflict = useCallback(
    async (cause: unknown) => {
      if (!(cause instanceof ApiError) || cause.status !== 409 || !base) return false
      try {
        const remote = await api<Base>('/workflows/' + base.id)
        if (active.current) setConflict(remote)
        return true
      } catch (error) {
        setError(problem(error))
        return false
      }
    },
    [base],
  )

  const save = useCallback(
    async (mode: 'pause' | 'manual' | 'auto' | 'overwrite' | 'copy' = 'manual'): Promise<Base | null> => {
      if (pending.current) return null
      const local = latest.current
      const invalidOutput = inspectDownstream(local.present)[0]
      if (invalidOutput) {
        setError(invalidOutput.message)
        return null
      }
      if (conflict && mode !== 'overwrite' && mode !== 'copy') {
        setError('工作流已在其他地方修改')
        return null
      }
      if (!dirty && mode === 'manual' && base) {
        toast.info('已保存')
        return base
      }
      if (draft?.incomplete && recovered) {
        setError('请核对未能恢复的内容')
        return null
      }
      const invalid = Object.keys(local.present.fields).length
      if (!local.present.meta.name.trim() || invalid) {
        setError(invalid ? '请先修正节点配置中的 JSON' : '请先填写工作流名称')
        return null
      }
      pending.current = true
      setSaving(true)
      setError('')
      try {
        const definition = parseDefinition(asDefinition(local.present))
        const existing = mode === 'copy' ? null : base
        const expectedVersion = mode === 'overwrite' ? conflict?.version : existing?.version
        const saved = existing
          ? await api<Base>('/workflows/' + existing.id, {
              method: 'PATCH',
              ...jsonBody({ definition, expectedVersion, preserveAutomation: mode !== 'pause' }),
            })
          : await api<Base>('/workflows', {
              method: 'POST',
              ...jsonBody({ definition, draftSessionKey: mode === 'copy' ? undefined : draftSessionKey }),
            })
        if (!active.current) return null
        // A local backup failure cannot undo a committed server write.
        const changed = latest.current.revision !== local.revision
        setDraft(undefined)
        setBase(saved)
        if (saved.sessionPending) toast.warning('工作流已保存，DSH 会话暂未就绪。打开「DSH 会话」可重试绑定。')
        setSavedRevision(local.revision)
        setRecovered(false)
        setConflict(null)
        setReview(false)
        let canNavigate = true
        try {
          if (changed) {
            const newer = latest.current.present
            putDraft(
              draftKey(saved.id),
              asDefinition(newer),
              saved.version,
              Boolean(Object.keys(newer.fields).length),
            )
          }
          if (!changed || !existing) localStorage.removeItem(key)
          setLocalError(false)
        } catch {
          canNavigate = !changed
          setLocalError(true)
        }
        if (mode === 'pause') toast.info('已保存，相关自动化已暂停，请核对后重新启用')
        if (!existing && canNavigate)
          navigate('/designer/' + saved.id + (sessionOpen ? '?assistant=1' : ''), { replace: true })
        if (changed) {
          if (mode !== 'auto') toast.info('新的改动已保留，请确认后再运行')
          return null
        }
        return saved
      } catch (cause) {
        setReview(cause instanceof ApiError && cause.code === 'AUTOMATION_REVIEW')
        await checkConflict(cause)
        setError(problem(cause))
        return null
      } finally {
        pending.current = false
        setSaving(false)
      }
    },
    [
      base,
      key,
      conflict,
      navigate,
      recovered,
      draft?.incomplete,
      checkConflict,
      dirty,
      draftSessionKey,
      sessionOpen,
    ],
  )

  return {
    state,
    isCurrent: () => active.current && latest.current.revision === state.revision,
    update,
    save,
    draftSessionKey,
    adopt,
    useRemote,
    base,
    dirty,
    saving,
    error,
    conflict,
    recovered,
    localError,
    review,
    checkConflict,
    clearRecovery: () => setRecovered(false),
    incomplete: recovered && draft?.incomplete,
    undo: () => dispatch({ type: 'undo' }),
    redo: () => dispatch({ type: 'redo' }),
  }
}

export function problem(cause: unknown) {
  return cause instanceof Error ? cause.message : '操作失败，请重试'
}
