import { defineStore } from 'pinia'

export const useKeepAliveStore = defineStore('myui-keepAlive', {
  state: () => ({
    keepAliveName: [] as string[],
  }),
  actions: {
    addKeepAliveName(name: string) {
      if (!this.keepAliveName.includes(name)) {
        this.keepAliveName.push(name)
      }
    },
    removeKeepAliveName(name: string) {
      this.keepAliveName = this.keepAliveName.filter(item => item !== name)
    },
    setKeepAliveName(keepAliveName: string[]) {
      this.keepAliveName = keepAliveName
    },
  },
})
