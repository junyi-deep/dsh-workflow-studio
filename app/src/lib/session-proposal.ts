// Extract one complete top-level proposal. Never pick nested actions out of
// other objects, truncate at the first closing brace, or evaluate model code.
export function parseProposal(text: string) {
  if (text.length > 500000) throw new Error('提案过长，请让助手精简回复。')
  const invalid = '未识别到完整的工作流提案，请让助手以包含 actions 数组的 JSON 回复。'
  const blocks = Array.from(text.matchAll(/^[ \t]*`{3}(?:json)?[ \t]*\r?\n([\s\S]*?)^[ \t]*`{3}[ \t]*\r?$/gim))
  if (blocks.length > 1) throw new Error('回复中有多段 JSON，请让助手只保留一个工作流提案。')
  let raw = blocks[0]?.[1]
  if (raw === undefined) {
    // Allow a short introduction or closing sentence around a bare object.
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start || /[[\]{}`]/.test(text.slice(0, start) + text.slice(end + 1)))
      throw new Error(invalid)
    raw = text.slice(start, end + 1)
  }
  let output
  try {
    output = JSON.parse(raw)
  } catch {
    throw new Error(invalid)
  }
  if (!Array.isArray(output?.actions)) throw new Error(invalid)
  return output as { actions: unknown[]; summary?: string }
}
