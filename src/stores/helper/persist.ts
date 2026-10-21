/**
 * pinia 持久化配置封装
 * @param key 存储到 localStorage 的 key
 */
const piniaPersistConfig = (key: string) => ({
  key,
  storage: localStorage,
})

export default piniaPersistConfig
