/**
 * extractPetSlug：宠物导入时从用户输入提取 slug（链接 / 裸 slug 各种形态）。
 */
import { describe, expect, it } from 'vitest'
import { extractPetSlug } from '@/services/omp/petdex'

describe('extractPetSlug', () => {
  it('裸 slug 原样返回（小写化）', () => {
    expect(extractPetSlug('nezukocoder')).toBe('nezukocoder')
    expect(extractPetSlug('  NezukoCoder ')).toBe('nezukocoder')
  })

  it('宠物主页链接取最后一段路径', () => {
    expect(extractPetSlug('https://petdex.dev/pet/boba')).toBe('boba')
    expect(extractPetSlug('https://petdex.dev/pet/boba/')).toBe('boba')
    expect(extractPetSlug('petdex.dev/pet/homelander')).toBe('homelander')
  })

  it('去掉查询串与哈希', () => {
    expect(extractPetSlug('https://petdex.dev/pet/boba?ref=gallery')).toBe('boba')
    expect(extractPetSlug('https://petdex.dev/pet/boba#top')).toBe('boba')
  })

  it('空输入返回空串', () => {
    expect(extractPetSlug('')).toBe('')
    expect(extractPetSlug('   ')).toBe('')
  })
})
