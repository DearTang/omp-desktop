/** SHA-256 哈希（用于密码传输加密） */
export async function sha256(message: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(message)
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 菜单路由工具函数
 * 从静态路由中提取菜单列表
 */

/** 扁平化菜单列表 (一维数组，用于 keepalive 等) */
export function getFlatMenuList(menuList: Menu.MenuOptions[]): Menu.MenuOptions[] {
  return menuList.flatMap(item => [
    item,
    ...(item.children ? getFlatMenuList(item.children) : []),
  ])
}

/** 菜单列表 (过滤 isHide 的项，用于侧边栏渲染) */
export function getShowMenuList(menuList: Menu.MenuOptions[]): Menu.MenuOptions[] {
  return menuList
    .filter(item => !item.meta.isHide)
    .map(item => ({
      ...item,
      children: item.children ? getShowMenuList(item.children) : undefined,
    }))
}

/** 所有面包屑导航列表 (递归) */
export function getAllBreadcrumbList(menuList: Menu.MenuOptions[]): Map<string, Menu.MenuOptions[]> {
  const breadcrumbMap = new Map<string, Menu.MenuOptions[]>()
  const walk = (list: Menu.MenuOptions[], parents: Menu.MenuOptions[]) => {
    for (const item of list) {
      breadcrumbMap.set(item.path, [...parents, item])
      if (item.children) walk(item.children, [...parents, item])
    }
  }
  walk(menuList, [])
  return breadcrumbMap
}
