/**
 * 流程库检索：多词 OR + 中文二元组相似度。
 *
 * 为什么不用子串匹配：用户记得的是「服务器自动化分发执行」，
 * 条目叫「批量部署」，两者没有共同子串。这里把查询拆成词，
 * 词命中给满分，中文二元组只给部分分——够把候选捞出来，不假装语义搜索。
 *
 * 不引入嵌入模型（项目既有约束，见 docs/agent-evolution.md）。
 */

/** 分隔符：中英文标点、空白、常见代码符号 */
const SEPARATOR_PATTERN = /[\s,，。；;、:：!！?？'"“”‘’()（）\[\]【】<>《》/\\|_+=*#~`]+/gu

/** 归一化：小写 + 分隔符折叠为单空格 */
export function normalizeFlowText(text: string): string {
  return text.toLowerCase().replace(SEPARATOR_PATTERN, ' ').replace(/\s+/g, ' ').trim()
}

/** 字符二元组（中文无空格分词，用 2-gram 兜底） */
function charBigrams(token: string): string[] {
  const chars = Array.from(token)
  if (chars.length < 2) return chars
  const grams: string[] = []
  for (let index = 0; index < chars.length - 1; index += 1) {
    grams.push(chars[index] + chars[index + 1])
  }
  return grams
}

/**
 * 条目匹配分：0 = 不显示；>0 越大越靠前。
 * 空查询返回 1（不过滤，由调用方排序规则接管）。
 */
export function flowMatchScore(query: string, fields: Array<string | undefined>): number {
  const normalizedQuery = normalizeFlowText(query)
  if (!normalizedQuery) return 1
  const haystack = normalizeFlowText(fields.filter((field): field is string => !!field).join(' '))
  if (!haystack) return 0

  const tokens = normalizedQuery.split(' ').filter(Boolean)
  let tokenHits = 0
  for (const token of tokens) {
    if (haystack.includes(token)) {
      tokenHits += 1
      continue
    }
    const grams = charBigrams(token)
    if (grams.length && grams.some((gram) => haystack.includes(gram))) {
      tokenHits += 0.5
    }
  }

  const queryGrams = new Set(charBigrams(normalizedQuery.replace(/\s/g, '')))
  let overlap = 0
  if (queryGrams.size) {
    for (const gram of queryGrams) {
      if (haystack.includes(gram)) overlap += 1
    }
    overlap /= queryGrams.size
  }

  const score = tokenHits * 10 + overlap * 20
  // 只看 2-gram 的偶然重叠（<0.5）不进结果，避免「服务器」命中所有运维条目
  return score >= 10 ? score : 0
}
