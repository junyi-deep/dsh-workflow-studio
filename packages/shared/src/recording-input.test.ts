import { describe, expect, it } from 'vitest'
import {
  normalizeRecordingUrl,
  recordingInputPaths,
  recordingParts,
  recordingText,
  RecordingInputError,
} from './recording-input.js'

describe('browser recording parameters', () => {
  it('deduplicates portable paths, including text, URLs, multi-select and indexed fields', () => {
    const steps = [
      { operation: 'navigate', url: 'https://example.test/{{input.rows[0].id}}' },
      { operation: 'fill', value: '{{ input.rows.0.id }} / {{input.订单.数量}}' },
      { operation: 'select', value: ['{{input.rows[0].id}}', '{{input.selected}}'] },
      { operation: 'type', sensitive: true, value: '{{input.password}}' },
      { operation: 'click', value: '{{input.skipped}}' },
    ]
    expect(recordingInputPaths(steps)).toEqual(['rows.0.id', '订单.数量', 'selected'])
    expect(
      recordingText('{{input.rows[0].id}} · {{input.订单.数量}} · {{input.selected}}', {
        rows: [{ id: '{{input.selected}}' }],
        订单: { 数量: 0 },
        selected: false,
      }),
    ).toBe('{{input.selected}} · 0 · false')
  })

  it('fails closed on missing, unsafe or incompatible references', () => {
    for (const path of [
      'missing',
      'obj',
      'toString',
      '__proto__.x',
      'constructor',
      'pwd',
      'user.password',
      'apiKey',
      'secret',
      '密码',
    ]) {
      expect(() => recordingText('{{input.' + path + '}}', { obj: {} })).toThrow(RecordingInputError)
    }
    expect(() => recordingParts('{{input.unclosed')).toThrow(RecordingInputError)
    expect(() => recordingInputPaths([{ operation: 'type', value: '{{input.user}} {{input.user.id}}' }])).toThrow(
      RecordingInputError,
    )
  })

  it('preserves fixed URL boundaries and encodes each supplied value only once', () => {
    const clean = (s: string) => new URL(s).href
    for (const url of [
      'https://{{input.host}}/x',
      'https:////{{input.host}}/x',
      'https://example.test:{{input.port}}/x',
      'https://example.test\\{{input.path}}',
      'https://example.test/{{env.route}}',
    ]) {
      expect(() => normalizeRecordingUrl(url, clean)).toThrow(RecordingInputError)
    }
    const template = normalizeRecordingUrl(
      'https://DWSINPUT1END.test/订单/{{input.id}}?q={{input.query}}#{{input.anchor}}',
      clean,
    )
    const parsed = new URL(recordingText(template, { id: '//elsewhere', query: '茶&x=2#', anchor: 'a b' }, true))
    expect(parsed.hostname).toBe('dwsinput1end.test')
    expect(parsed.pathname).toContain('%2F%2Felsewhere')
    expect([...parsed.searchParams]).toEqual([['q', '茶&x=2#']])
    expect(parsed.hash).toBe('#a%20b')
  })
})
