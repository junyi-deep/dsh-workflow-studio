import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { toast } from 'sonner'
import { needsSecret, protectStep, type RecorderStep } from '@/lib/recording'

type Snapshot = { steps: RecorderStep[]; ids: string[] }
type Options = {
  steps: RecorderStep[]
  selected: string
  disabled: boolean
  recording: boolean
  select: (id: string) => void
  replace: (steps: RecorderStep[]) => void
  remove: (id: string) => void
}

// The recording is a single ordered chain. Paste inserts after the last
// selected step, and links are regenerated from the resulting sequence.
export function useRecordingSelection(host: RefObject<HTMLDivElement | null>, options: Options) {
  const { steps, selected, disabled, recording, select, replace, remove } = options
  const [multi, setMulti] = useState<string[]>([])
  const [mode, setMode] = useState(false)
  const [link, setLink] = useState('')
  const clipboard = useRef<RecorderStep[]>([])
  const history = useRef<{ current: RecorderStep[]; past: Snapshot[]; future: Snapshot[] }>({
    current: steps,
    past: [],
    future: [],
  })
  const marked = new Set(selected ? [selected] : multi)
  const chosen = steps.filter((step) => marked.has(step.id))
  const ids = chosen.map((step) => step.id)
  const canBatch = !disabled && !recording
  const active = mode && canBatch

  useLayoutEffect(() => {
    // Inspector edits, imported scripts and new live steps supersede the old
    // batch history. Never restore the old value of a newly protected field.
    if (history.current.current !== steps || !canBatch) {
      history.current = { current: steps, past: [], future: [] }
      const secrets = new Set(steps.filter(needsSecret).map((s) => s.id))
      if (!canBatch || clipboard.current.some((s) => secrets.has(s.id))) clipboard.current = []
    }
  }, [steps, canBatch])

  function choose(next: string[], edge = '') {
    select('')
    setLink(edge)
    setMulti(next)
  }
  function click(id?: string, extend = false) {
    if (id && canBatch && (active || extend)) {
      choose(marked.has(id) ? ids.filter((i) => i !== id) : [...ids, id])
    } else {
      setLink('')
      setMulti([])
      select(id ?? '')
    }
  }
  function commit(next: RecorderStep[], picked: string[]) {
    history.current = { current: next, past: [...history.current.past.slice(-29), { steps, ids }], future: [] }
    replace(next)
    choose(picked)
  }
  function restore(back: boolean) {
    const state = history.current
    const next = (back ? state.past : state.future).pop()
    if (!next) return
    ;(back ? state.future : state.past).push({ steps, ids })
    state.current = next.steps
    replace(next.steps)
    choose(next.ids)
  }
  function erase() {
    if (!chosen.length || disabled) return
    if (recording) {
      if (selected) remove(selected)
      return
    }
    commit(
      steps.filter((s) => !marked.has(s.id)),
      [],
    )
  }
  function paste(source: RecorderStep[]) {
    if (!source.length || !canBatch) return
    const copies = source.map((s) =>
      protectStep({ ...structuredClone(s), id: crypto.randomUUID(), timestamp: new Date().toISOString() }),
    )
    const edgeAt = link ? steps.findIndex((s) => 'line-step-' + s.id === link) + 1 : undefined
    const at = edgeAt ?? (chosen.length ? steps.indexOf(chosen.at(-1)!) + 1 : steps.length)
    commit(
      [...steps.slice(0, at), ...copies, ...steps.slice(at)],
      copies.map((s) => s.id),
    )
  }

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        disabled ||
        document.querySelector('[role="dialog"]')
      )
        return
      const target = event.target
      if (
        !(target instanceof Element) ||
        (target !== document.body && !host.current?.contains(target)) ||
        target.closest('input,textarea,select,[contenteditable],[role=combobox],[role=menu],[role=listbox]') ||
        window.getSelection()?.toString()
      )
        return
      const key = event.key.toLowerCase()
      const command = event.ctrlKey || event.metaKey
      if (key === 'escape') {
        setMode(false)
        choose([])
      } else if (!command && ['delete', 'backspace'].includes(key) && chosen.length) erase()
      else if (!command || !canBatch) return
      else if (key === 'a') choose(steps.map((s) => s.id))
      else if (key === 'c' && chosen.length) {
        clipboard.current = chosen.map((s) => protectStep(structuredClone(s)))
        toast.success('已复制 ' + chosen.length + ' 个步骤')
      } else if (key === 'v' && clipboard.current.length) paste(clipboard.current)
      else if (key === 'd' && chosen.length) paste(chosen)
      else if (key === 'z' || key === 'y') restore(key === 'z' && !event.shiftKey)
      else return
      event.preventDefault()
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  })
  return {
    marked,
    chosen,
    link,
    choose,
    click,
    erase,
    duplicate: () => paste(chosen),
    active,
    canBatch,
    toggle: () => setMode(!active),
  }
}
