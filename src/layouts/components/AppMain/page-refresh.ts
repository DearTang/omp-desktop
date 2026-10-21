export interface PageRefreshContext {
  routeName: string
  cachedNames: readonly string[]
  removeCache: (name: string) => void
  restoreCache: (name: string) => void
  setVisible: (visible: boolean) => void
  tick: () => Promise<void>
}

/** 驱逐当前 keep-alive 实例后再挂载，确保触发 unmounted → mounted。 */
export async function remountCurrentPage(context: PageRefreshContext) {
  const shouldRestore = !!context.routeName && context.cachedNames.includes(context.routeName)
  if (shouldRestore) context.removeCache(context.routeName)

  context.setVisible(false)
  await context.tick()
  await context.tick()
  context.setVisible(true)
  await context.tick()

  if (shouldRestore) context.restoreCache(context.routeName)
}
