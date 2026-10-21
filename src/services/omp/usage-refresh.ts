/**
 * 「使用统计」刷新信号：入口（侧栏 / 命令面板 / 快捷操作 / 设置导航）点一下计数 +1，
 * 统计面板 watch 它重拉数据。
 *
 * 为什么需要：设置页被 keep-alive 缓存，切走再点「使用统计」不会重新挂载，
 * onMounted 只在首次进入时跑一次，之后看到的都是旧统计。
 */
import { ref } from 'vue'

export const usageRefreshTick = ref(0)

export function requestUsageRefresh(): void {
  usageRefreshTick.value += 1
}
