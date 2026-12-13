/**
 * 从 CHANGELOG.md 抽取指定版本小节，写成 release notes 文件。
 * 用法：node scripts/extract-release-notes.mjs <version>
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const version = process.argv[2]
if (!version) {
  console.error('用法：node scripts/extract-release-notes.mjs <version>')
  process.exit(1)
}

const text = readFileSync('CHANGELOG.md', 'utf8')
const heading = `## ${version} `
const start = text.indexOf(heading)
if (start < 0) {
  console.error(`CHANGELOG.md 里找不到 ${version} 小节`)
  process.exit(1)
}
// 从标题行起点开始找「下一个版本标题」，本节才完整（含标题行本身）
const rest = text.slice(start + heading.length)
const next = rest.indexOf('\n## ')
const section = (next < 0 ? rest : rest.slice(0, next)).trim()

mkdirSync('docs/release-notes', { recursive: true })
const out = `docs/release-notes/v${version}.md`
writeFileSync(out, `${heading}${section}\n`)
console.log(`[extract] ${out}  (${section.length + heading.length} 字符)`)
