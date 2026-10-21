/**
 * 栅格 class 生成纯函数（MyRow / MyCol 内部使用，独立导出便于单元测试）。
 */

export type GridBreakpoint = 'xs' | 'sm' | 'md' | 'lg' | 'xl'

/** 断点对应的响应式列尺寸 class（span 1-12） */
export type ColSize = number | { span?: number; offset?: number }

/** 校验 span：1-12 整数 */
function validSpan(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 12
}

/** 校验 offset：0-11 整数 */
function validOffset(n: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= 11
}

export interface ColClassProps {
  /** 全尺寸列宽（生成 xs 基础 class） */
  span?: number
  /** 全尺寸右移（生成 xs 偏移 class） */
  offset?: number
  xs?: ColSize
  sm?: ColSize
  md?: ColSize
  lg?: ColSize
  xl?: ColSize
}

/** 生成 MyCol 的栅格 class 列表（非法值直接忽略，开发期由 typecheck 兜底） */
export function buildColClasses(props: ColClassProps): string[] {
  const cls: string[] = []

  if (props.span !== undefined && validSpan(props.span)) {
    cls.push(`myui-col-xs-${props.span}`)
  }
  if (props.offset !== undefined && validOffset(props.offset)) {
    cls.push(`myui-col-xs-offset-${props.offset}`)
  }

  const bps: GridBreakpoint[] = ['xs', 'sm', 'md', 'lg', 'xl']
  for (const bp of bps) {
    const size = props[bp]
    if (size === undefined) continue
    if (typeof size === 'number') {
      if (validSpan(size)) cls.push(`myui-col-${bp}-${size}`)
    } else {
      if (size.span !== undefined && validSpan(size.span)) cls.push(`myui-col-${bp}-${size.span}`)
      if (size.offset !== undefined && validOffset(size.offset)) cls.push(`myui-col-${bp}-offset-${size.offset}`)
    }
  }

  return cls
}

export interface RowClassProps {
  /** 垂直对齐 */
  align?: 'top' | 'middle' | 'bottom'
  /** 水平排布 */
  justify?: 'start' | 'center' | 'end' | 'space-around' | 'space-between'
}

/** 生成 MyRow 的布局 class 列表 */
export function buildRowClasses(props: RowClassProps): string[] {
  const cls: string[] = []
  if (props.align) cls.push(`myui-row-${props.align}`)
  if (props.justify) cls.push(`myui-row-${props.justify}`)
  return cls
}

/** layui 同款合法列间距集合 */
export const SPACE_SIZES = [1, 2, 4, 5, 6, 8, 10, 12, 14, 15, 16, 18, 20, 22, 24, 25, 26, 28, 30, 32] as const

/** 生成列间距 class；非法值（含奇数非白名单）回退到 undefined */
export function buildSpaceClass(space: number): string | undefined {
  return (SPACE_SIZES as readonly number[]).includes(space) ? `myui-col-space${space}` : undefined
}
