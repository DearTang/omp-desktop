/**
 * omp 会话启动失败时的提示上下文。
 *
 * 这里曾有一个「版本兼容守卫」：拿一个手工常量 `OMP_KNOWN_GOOD_MAX`（本仓库验证过的
 * omp 版本上界）去比对当前 omp 版本，超界就常驻一条横幅。它已被整体删除，原因有三：
 *
 * 1. **上界是手工常量，注定过期。** 用户在应用内把 omp 更新到 18.3.5 之后，
 *    横幅立刻变成「18.3.5 比验证过的 18.3.4 更新，兼容性尚未验证，可回退到 18.3.4」——
 *    而 18.3.4 恰恰是刚刚还在正常跑会话的版本。抬界只是把下一次误报推迟一个版本。
 * 2. **它提示不了任何可执行的动作。** 「可回退到 18.3.4」对正在用 18.3.4 之前的版本
 *    且一切正常的用户是纯噪音，对真有问题的用户也没有诊断价值。
 * 3. **它建立在一个已被推翻的假设上。** 早先「会话秒退 code=1」被归因为
 *    「omp 在 rpc 分支无条件读 Bun.stdin、`cmd /C` 的 npm shim 切断 stdin」。
 *    实测已推翻：同一条命令分别用 `cmd /C omp`、裸 `CreateProcessW` 直启 bun、
 *    `std::process::Command` 三种方式启动，前两者同样 ENOTCONN，只有
 *    `std::process::Command` 正常。故障是 ompDesktop 自己用
 *    `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 手工接管管道时把子进程的 stdin 弄断了，
 *    与 omp 版本、cmd、shim 都无关。修复见 `session_process.rs` 模块头。
 *
 * 保留本文件只为给 stdin 断开这一失败分支提供版本号作为诊断上下文——它陈述事实，
 * 不再据此建议用户回退版本。
 */

/** 会话因 stdin 通道断开而退出时的提示上下文 */
export interface StdinDisconnectNotice {
  /** 实际检测到的版本；空串表示探测失败，由调用方翻成「未知版本」 */
  version: string
}

/**
 * 组装 stdin 断开提示的上下文。
 *
 * 该分支按 stderr 文本特征进入，与 omp 版本无关（见文件头第 3 点），
 * 因此这里只回传版本号供排查，不再输出任何「版本过新、可回退」的引导。
 */
export function stdinDisconnectNotice(version: string): StdinDisconnectNotice {
  return { version: version.trim() }
}
