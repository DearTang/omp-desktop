import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'

export interface TabItem {
  path: string
  name?: string
  meta: { title: string; isAffix?: boolean; isKeepAlive?: boolean; [key: string]: unknown }
}

export const useTabsStore = defineStore('myui-tabs', {
  state: () => ({
    tabsMenuList: [] as TabItem[],
    tabsMenuValue: '',
  }),
  actions: {
    addTabs(item: TabItem) {
      if (this.tabsMenuList.some(tab => tab.path === item.path)) return
      this.tabsMenuList.push(item)
    },
    /** 移除指定 path 的标签，返回被移除标签的组件名（供 keepAlive 联动清缓存） */
    removeTabs(path: string): string | undefined {
      const removed = this.tabsMenuList.find(tab => tab.path === path)
      this.tabsMenuList = this.tabsMenuList.filter(tab => tab.path !== path)
      return removed?.name
    },
    setTabsMenuValue(path: string) {
      this.tabsMenuValue = path
    },
    /** 关闭其他/全部，返回被移除标签的组件名数组（供 keepAlive 联动清缓存） */
    closeMultipleTab(tabsMenuValue?: string): string[] {
      let removed: TabItem[]
      if (tabsMenuValue) {
        removed = this.tabsMenuList.filter(item => item.path !== tabsMenuValue)
        this.tabsMenuList = this.tabsMenuList.filter(item => item.path === tabsMenuValue)
      } else {
        removed = [...this.tabsMenuList]
        this.tabsMenuList = []
      }
      return removed.map(t => t.name).filter((n): n is string => !!n)
    },
  },
  persist: piniaPersistConfig('myui-tabs'),
})
