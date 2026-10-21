/**
 * 量价分布 / 筹码分布纯计算（源自 Sequoia-X volumeProfile.ts，解耦为框架工具）。
 * 三角分布近似：每根 K 线的成交量按典型价格 (H+L+C)/3 加权分摊到价格区间。
 */

import type { KLineBar } from './kline'

export interface VolumeBin {
  priceLow: number
  priceHigh: number
  volume: number
  isPoc: boolean
}

export interface VolumeProfileResult {
  bins: VolumeBin[]
  maxVolume: number
  pocPrice: number
  priceLow: number
  priceHigh: number
}

export function calcVolumeProfile(bars: KLineBar[], binCount = 50): VolumeProfileResult {
  if (!bars.length) {
    return { bins: [], maxVolume: 0, pocPrice: 0, priceLow: 0, priceHigh: 0 }
  }

  let globalLow = Infinity
  let globalHigh = -Infinity
  for (const bar of bars) {
    if (bar.low < globalLow) globalLow = bar.low
    if (bar.high > globalHigh) globalHigh = bar.high
  }

  if (globalHigh <= globalLow) {
    const bin: VolumeBin = { priceLow: globalLow, priceHigh: globalHigh, volume: 0, isPoc: true }
    for (const bar of bars) bin.volume += bar.volume
    return { bins: [bin], maxVolume: bin.volume, pocPrice: globalLow, priceLow: globalLow, priceHigh: globalHigh }
  }

  const binSize = (globalHigh - globalLow) / binCount
  const volumes = new Float64Array(binCount)

  for (const bar of bars) {
    if (bar.volume <= 0) continue
    if (bar.high <= bar.low) {
      const index = Math.min(Math.floor((bar.low - globalLow) / binSize), binCount - 1)
      volumes[index] += bar.volume
      continue
    }
    const mu = (bar.high + bar.low + bar.close) / 3
    const startIdx = Math.max(0, Math.floor((bar.low - globalLow) / binSize))
    const endIdx = Math.min(binCount - 1, Math.floor((bar.high - globalLow) / binSize))

    let totalWeight = 0
    const weights = new Float64Array(endIdx - startIdx + 1)
    for (let i = startIdx; i <= endIdx; i++) {
      const bLow = globalLow + i * binSize
      const bHigh = bLow + binSize
      const weight = triangleOverlap(bar.low, bar.high, mu, bLow, bHigh)
      weights[i - startIdx] = weight
      totalWeight += weight
    }
    if (totalWeight > 0) {
      for (let i = startIdx; i <= endIdx; i++) {
        volumes[i] += bar.volume * (weights[i - startIdx] / totalWeight)
      }
    }
  }

  let maxVolume = 0
  let pocIdx = 0
  for (let i = 0; i < binCount; i++) {
    if (volumes[i] > maxVolume) {
      maxVolume = volumes[i]
      pocIdx = i
    }
  }

  const bins: VolumeBin[] = []
  for (let i = 0; i < binCount; i++) {
    bins.push({
      priceLow: +(globalLow + i * binSize).toFixed(4),
      priceHigh: +(globalLow + (i + 1) * binSize).toFixed(4),
      volume: Math.round(volumes[i]),
      isPoc: i === pocIdx,
    })
  }

  return {
    bins,
    maxVolume: Math.round(maxVolume),
    pocPrice: +(globalLow + (pocIdx + 0.5) * binSize).toFixed(4),
    priceLow: globalLow,
    priceHigh: globalHigh,
  }
}

function triangleOverlap(lo: number, hi: number, mu: number, bLow: number, bHigh: number): number {
  const clampLow = Math.max(lo, bLow)
  const clampHigh = Math.min(hi, bHigh)
  if (clampLow >= clampHigh) return 0
  const peak = 2 / (hi - lo)
  if (clampHigh <= mu) return integrateRising(clampLow, clampHigh, lo, mu, peak)
  if (clampLow >= mu) return integrateFalling(clampLow, clampHigh, hi, mu, peak)
  return integrateRising(clampLow, mu, lo, mu, peak) + integrateFalling(mu, clampHigh, hi, mu, peak)
}

function integrateRising(a: number, b: number, lo: number, mu: number, peak: number): number {
  if (mu === lo) return 0
  const k = peak / (mu - lo)
  return k * ((b * b - a * a) / 2 - lo * (b - a))
}

function integrateFalling(a: number, b: number, hi: number, mu: number, peak: number): number {
  if (hi === mu) return 0
  const k = peak / (hi - mu)
  return k * (hi * (b - a) - (b * b - a * a) / 2)
}

export interface ChipDistributionInfo {
  currentPrice: number
  profitRatio: number
  avgCost: number
  cost90Low: number
  cost90High: number
  concentration90: number
  cost70Low: number
  cost70High: number
  concentration70: number
}

export function calcChipDistribution(bins: VolumeBin[], currentPrice: number): ChipDistributionInfo | null {
  if (!bins.length) return null

  let totalVolume = 0
  let weightedSum = 0
  for (const bin of bins) {
    const midPrice = (bin.priceLow + bin.priceHigh) / 2
    totalVolume += bin.volume
    weightedSum += midPrice * bin.volume
  }
  if (totalVolume === 0) return null

  const avgCost = weightedSum / totalVolume

  let profitVolume = 0
  for (const bin of bins) {
    if (bin.priceHigh <= currentPrice) {
      profitVolume += bin.volume
    } else if (bin.priceLow < currentPrice) {
      const ratio = (currentPrice - bin.priceLow) / (bin.priceHigh - bin.priceLow)
      profitVolume += bin.volume * ratio
    }
  }

  const sortedBins = [...bins].sort((a, b) => a.priceLow - b.priceLow)

  function calcCostRange(targetRatio: number): { low: number; high: number; concentration: number } {
    const targetVolume = totalVolume * targetRatio
    let bestLow = sortedBins[0].priceLow
    let bestHigh = sortedBins[sortedBins.length - 1].priceHigh
    let minRange = Infinity
    for (let i = 0; i < sortedBins.length; i++) {
      let sum = 0
      for (let j = i; j < sortedBins.length; j++) {
        sum += sortedBins[j].volume
        if (sum >= targetVolume) {
          const rangeLow = sortedBins[i].priceLow
          const rangeHigh = sortedBins[j].priceHigh
          if (rangeHigh - rangeLow < minRange) {
            minRange = rangeHigh - rangeLow
            bestLow = rangeLow
            bestHigh = rangeHigh
          }
          break
        }
      }
    }
    const concentration = bestHigh + bestLow > 0 ? (bestHigh - bestLow) / (bestHigh + bestLow) : 0
    return { low: bestLow, high: bestHigh, concentration }
  }

  const cost90 = calcCostRange(0.9)
  const cost70 = calcCostRange(0.7)

  return {
    currentPrice,
    profitRatio: profitVolume / totalVolume,
    avgCost,
    cost90Low: cost90.low,
    cost90High: cost90.high,
    concentration90: cost90.concentration,
    cost70Low: cost70.low,
    cost70High: cost70.high,
    concentration70: cost70.concentration,
  }
}
