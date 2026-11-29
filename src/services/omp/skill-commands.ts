/**
 * 技能斜杠命令兜底：欢迎态 / 会话尚未上报命令清单时，
 * 内置命令（BUILTIN_SLASH_COMMANDS）本身不含技能 —— 技能命令由 omp
 * 在会话建立后经 available_commands_update 上报，欢迎态拿不到。
 * 这里用 list_capabilities 的技能清单（~/.omp/agent/skills 等）生成
 * source='skill' 的命令条目并入兜底清单，使 `/` 补全在任何阶段都能看到技能。
 * 会话建立后仍以 omp 上报的真实清单为准（含技能 / 扩展 / MCP 提示词）。
 */
import { ref } from 'vue'
import { listCapabilities } from '@/api/omp/commands'
import type { OmpSlashCommand } from '@/api/omp/types'
import { BUILTIN_SLASH_COMMANDS } from '@/config/ompCommands'

/** 技能 → 斜杠命令（omp 侧技能即可用 /技能名 调用，与上报形态一致） */
function skillToCommand(skill: { name: string; description: string }): OmpSlashCommand {
  return {
    name: skill.name,
    aliases: [],
    description: skill.description,
    hint: '',
    subcommands: [],
    source: 'skill',
  }
}

const skillCommands = ref<OmpSlashCommand[]>([])
let loadedFor: string | null = null
let generation = 0

/** 技能命令清单（响应式，加载完成后菜单自动补上技能分组） */
export function skillSlashCommands() {
  return skillCommands
}

/** 拉取一次技能清单（按项目幂等；失败可重试，不影响会话可用性） */
export async function loadSkillCommands(cwd?: string): Promise<void> {
  const key = cwd || ''
  // 清单含项目级技能：必须按项目分别加载，切项目后不能继续用上一个项目的清单
  if (loadedFor === key) return
  const current = ++generation
  try {
    const snapshot = await listCapabilities(key || undefined)
    // 期间又切了项目：丢掉这次结果，由最后一次请求写清单
    if (current !== generation) return
    skillCommands.value = snapshot.skills.filter((skill) => !skill.disabled).map(skillToCommand)
    loadedFor = key
  } catch {
    // loadedFor 未更新，下次调用会重试
  }
}

/** 内置 + 技能的完整兜底清单（欢迎态与无命令上报的会话共用） */
export function fallbackSlashCommands(): OmpSlashCommand[] {
  return [...BUILTIN_SLASH_COMMANDS, ...skillCommands.value]
}
