// 用 vue-i18n 实际编译器复现语言包里的链接格式错误
const path = require('path')
const fs = require('fs')

const zhPath = path.join(__dirname, '..', 'src', 'languages', 'modules', 'zh.ts')
const enPath = path.join(__dirname, '..', 'src', 'languages', 'modules', 'en.ts')

function loadTs(file) {
  const src = fs.readFileSync(file, 'utf8')
  // 去掉 export default，转成可 eval 的对象字面量（语言包是纯字面量）
  const body = src.replace(/^export default\s*/, '').trim().replace(/;\s*$/, '')
  return new Function(`return (${body})`)()
}

function walk(node, path, out) {
  if (typeof node === 'string') {
    out.push([path, node])
    return
  }
  if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) walk(node[k], path ? `${path}.${k}` : k, out)
  }
}

const compilerPath = path.join(
  __dirname,
  '..',
  'node_modules',
  '.pnpm',
  '@intlify+message-compiler@11.4.10',
  'node_modules',
  '@intlify',
  'message-compiler',
  'dist',
  'message-compiler.mjs'
)

;(async () => {
  const { baseCompile, CompileErrorCodes } = await import('file://' + compilerPath.replace(/\\/g, '/'))
  const codes = Object.fromEntries(Object.entries(CompileErrorCodes).map(([k, v]) => [v, k]))

  for (const file of [zhPath, enPath]) {
    const messages = loadTs(file)
    const flat = []
    walk(messages, '', flat)
    console.log('\n===== ' + path.basename(file) + ' =====')
    let bad = 0
    for (const [key, text] of flat) {
      try {
        baseCompile(text, { onError: (e) => { throw e } })
      } catch (e) {
        bad++
        console.log(`  [${codes[e.code] || e.code}] ${key} => ${JSON.stringify(text).slice(0, 90)}`)
      }
    }
    console.log(`  共 ${flat.length} 条，失败 ${bad} 条`)
  }
})()
