import { useLocale } from '@/composables/useLocale'
import { PROJECT_TYPE_LABEL_KEYS } from '@/config/ompPrompts'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'

/**
 * 业务类型显示名：用户自定义名称优先 → 内置类型的 i18n 词条 → 编码兜底。
 *
 * 业务类型的**编码**（store.businessTypes 里的字符串）是稳定标识：项目引用、
 * 排序登记、内置提示词 key 前缀都按它来，创建后不再改动；界面各处
 * （设置页、侧栏项目徽标、项目类型下拉、重选弹窗）统一走这里，避免各写一套
 * 导致有的地方露编码、有的地方露名称。
 */
export function useBusinessTypeLabel() {
  const { t } = useLocale()
  const promptsStore = useOmpPromptsStore()

  function typeLabel(type: string): string {
    const custom = promptsStore.businessTypeNames[type]?.trim()
    if (custom) return custom
    return defaultTypeLabel(type)
  }

  /** 未设置自定义名称时的名称（内置类型走 i18n，自建类型回退到编码） */
  function defaultTypeLabel(type: string): string {
    const key = PROJECT_TYPE_LABEL_KEYS[type as keyof typeof PROJECT_TYPE_LABEL_KEYS]
    return key ? t(key) : type
  }

  return { typeLabel, defaultTypeLabel }
}
