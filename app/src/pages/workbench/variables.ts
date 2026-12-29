import { parseFieldValue, checkFieldValue, type DataField } from '@dsh-workflow/shared'
export function withVariables(input: unknown, fields: DataField[], values: Record<string, string>) {
  if (!fields.length) return input
  const overrides: Record<string, unknown> = {}
  for (const field of fields) {
    let v: unknown
    try {
      v = parseFieldValue(values[field.name] ?? field.value ?? '', field.type)
    } catch {
      throw Error('请检查环境变量「' + field.name + '」的格式')
    }
    checkFieldValue(field, v, field.name)
    if (Object.hasOwn(values, field.name)) overrides[field.name] = v ?? null
  }
  return Object.keys(overrides).length ? { $input: input, $env: overrides } : input
}
