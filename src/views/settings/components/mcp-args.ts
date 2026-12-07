/**
 * MCP 启动参数的展示格式与解析。
 *
 * 参数本身是字符串数组，而旧的对话框用空格/逗号拼接后再拆开：只要参数里带
 * 空格、逗号或引号，编辑任意字段并保存就会把原参数拆坏。这里用引号支持做
 * 无损往返——含分隔符的参数在输入框里显示为带引号的形式，解析时再还原。
 */

/** 单个参数写成可被 {@link parseMcpArgs} 还原的形式。 */
function formatArg(arg: string): string {
  if (arg === '' || /[\s,'"]/.test(arg) || arg.endsWith('\\')) {
    return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return arg
}

export function formatMcpArgs(args: readonly string[]): string {
  return args.map(formatArg).join(' ')
}

export function parseMcpArgs(input: string): string[] {
  const args: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | null = null

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!
    if (quote) {
      if (char === quote) {
        quote = null
        continue
      }
      if (quote === '"' && char === '\\') {
        const next = input[index + 1]
        if (next === '\\' || next === '"') {
          current += next
          started = true
          index += 1
          continue
        }
      }
      current += char
      started = true
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === ',' || /\s/.test(char)) {
      if (started) {
        args.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (started) args.push(current)
  return args
}
