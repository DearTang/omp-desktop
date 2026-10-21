/**
 * 会话启动参数里的模型 / 思考等级。
 *
 * 关键约束（2026-10-13 实测 omp 18.10.3）：
 * - **只带 `--resume`**：omp 会从会话文件恢复该会话最后一次使用的模型与思考等级
 *   （取最后一条 `model_change`；思考等级取 `thinking_level_change`，
 *   都没有时回退最后一条 assistant 消息的 provider/model）；
 * - **`--resume` + `--model` / `--thinking`**：命令行值**覆盖**会话记录。
 *
 * 所以恢复历史会话时绝不能带上全局默认——那正是「每次打开旧会话都被换成默认模型」
 * 的成因。反过来，新会话没有会话记录可恢复，必须显式给默认值。
 *
 * 纯函数：调用方（工作台）负责把设置读出来传进去，逻辑本身可单测。
 */

export interface SessionSpawnModelInput {
  /** 恢复的历史会话 id（空 = 新会话） */
  resumeId?: string
  /** 设置里的默认模型选择器（`provider/id`；空 = 交给 omp 自己挑） */
  defaultModel: string
  /** 设置里的默认思考等级（空 = 不传该 flag） */
  defaultThinking: string
  /**
   * 强制指定模型（仅用于「会话记录的模型已失效」的自动重试）：
   * omp 因 `Could not restore model ...` 退出后，改用它重开一次。
   */
  forceModel?: string
}

export interface SessionSpawnModelArgs {
  model?: string
  thinking?: string
}

/** 计算 `start()` 要传的 model / thinking（见文件头：恢复会话一律留空给 omp 还原） */
export function sessionSpawnModelArgs(input: SessionSpawnModelInput): SessionSpawnModelArgs {
  if (!input.resumeId) {
    return {
      model: input.defaultModel || undefined,
      thinking: input.defaultThinking || undefined,
    }
  }
  // 恢复会话：只覆盖「会话模型已失效」这一种已知失败，其余交给 omp 自己还原
  return input.forceModel ? { model: input.forceModel } : {}
}
