/**
 * `invokeCommand` 的失败分级：预期性失败（未配置 / 未登录）不得按 ERROR 落盘。
 *
 * 背景（2026-11-19 日志取证）：配额与登录态类命令每 30s 一轮全源查询，
 * 「尚未获取 X 的 MiniMax 登录信息」「未配置查询地址」是用户尚未完成配置的
 * **正常状态**，此前一律按 ERROR 写进 app-error.log，一天刷出 1782 + 538 + 100 条，
 * 真正的故障被埋没。
 *
 * 做法：把被测逻辑（分级判据 + 限流）从 bridge.ts 导出成纯函数直接测，
 * 不 mock Tauri 的模块加载链——那条链在 happy-dom 下不可靠（isTauriRuntime
 * 依赖 window 注入，动态 import 在 resetModules 后行为难控），而它本身不是
 * 本用例要验证的东西。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  EXPECTED_FAILURE_COMMANDS,
  EXPECTED_FAILURE_PATTERNS,
  isExpectedFailure,
  resetExpectedFailureThrottleForTests,
  shouldLogExpectedFailure,
  shouldLogFailure,
} from '@/api/omp/bridge'

/** 限流表是模块级 Map：用例之间必须清空，否则先跑的用例挡住了后面的 */
beforeEach(() => {
  resetExpectedFailureThrottleForTests()
})

/** 基准时刻。不能用 0：`上次 + 窗口 > now` 在 now=0 时恒真，首次也会被压掉 */
const T0 = 1_700_000_000_000

describe('isExpectedFailure：失败性质判定', () => {
  it('配额类的「未登录」是预期性失败', () => {
    expect(
      isExpectedFailure('minimax_reset_status', '尚未获取 stepfun 的 MiniMax 登录信息，请先登录该账号（积分与重置券只在控制台登录态下可见）'),
    ).toBe(true)
  })

  it('配额类的「未配置查询地址」「请先填写 API Key」「未订阅套餐」是预期性失败', () => {
    expect(isExpectedFailure('quota_query_test', '未配置查询地址')).toBe(true)
    expect(isExpectedFailure('quota_query_test', '请先填写 API Key')).toBe(true)
    expect(
      isExpectedFailure(
        'quota_query_test',
        'MiniMax 接口错误（code 2062）：no active token plan subscription',
      ),
    ).toBe(true)
    expect(
      isExpectedFailure(
        'quota_query_test',
        '响应里没有编程套餐（general）额度：该 Key 可能未订阅 Coding Plan',
      ),
    ).toBe(true)
  })

  it('带接口名前缀的未配置文案同样命中（Rust 侧会带「接口「self」的」前缀）', () => {
    expect(
      isExpectedFailure('quota_query_test', '全部接口查询失败：self：接口「self」的查询地址不是合法的 URL'),
    ).toBe(true)
  })

  it('配额类的真故障（网络错误）不是预期性失败，仍按 ERROR', () => {
    expect(
      isExpectedFailure('quota_query_test', '配额请求失败：error sending request for url (https://relay.example.com/api)'),
    ).toBe(false)
  })

  it('配额类的 HTTP 5xx 不是预期性失败', () => {
    expect(isExpectedFailure('quota_query_test', '配额响应缺少 data（code=Some(500)）')).toBe(false)
  })

  it('配额轮询的凭据失效（API 返回 1000 身份验证失败 / 401 登录过期）是预期性失败', () => {
    expect(
      isExpectedFailure('quota_query_test', '配额响应缺少 data（code=Some(1000) msg=Some("身份验证失败。")）'),
    ).toBe(true)
    expect(isExpectedFailure('quota_refresh_all', '配额请求失败：HTTP 401 登录已过期')).toBe(true)
    // 只对配额轮询命令生效，其它命令同类文案仍按 ERROR
    expect(isExpectedFailure('minimax_reset_status', '身份验证失败')).toBe(false)
  })

  it('非配额命令的同类文案不是预期性失败（分级只对白名单命令生效）', () => {
    expect(isExpectedFailure('agent_start', '未配置查询地址')).toBe(false)
  })

  it('命令名与文案两个维度都要满足，任一不满足即按 ERROR', () => {
    // 白名单命令 + 无关文案
    expect(isExpectedFailure('quota_query_test', '工作区目录不存在或不可访问：F:/gone')).toBe(false)
    // 非白名单命令 + 预期文案
    expect(isExpectedFailure('agent_send', '尚未登录')).toBe(false)
  })

  it('非 git 目录或已删除工作区下的 git 读命令是预期性失败', () => {
    const message = 'fatal: not a git repository (or any of the parent directories): .git'
    const missing = '工作区目录不存在或不可访问：C:\\Users\\example\\.omp\\wt\\main-123'
    for (const cmd of ['git_status', 'git_branches', 'git_worktree_list']) {
      expect(isExpectedFailure(cmd, message)).toBe(true)
      expect(isExpectedFailure(cmd, missing)).toBe(true)
    }
    // 仓库损坏等真故障仍按 ERROR
    expect(isExpectedFailure('git_status', 'fatal: bad object HEAD')).toBe(false)
    // 分级只对白名单命令生效（会话启动遇到缺失目录仍是真故障）
    expect(isExpectedFailure('git_push', message)).toBe(false)
    expect(isExpectedFailure('agent_start', missing)).toBe(false)
  })

  it('列不存在的项目子目录是预期性失败（文件树按空态/未拿到处理），其它失败仍是 ERROR', () => {
    expect(isExpectedFailure('list_project_dir', '目录不存在或不可访问：docs')).toBe(true)
    expect(isExpectedFailure('list_project_dir', '项目根目录不可访问：拒绝访问')).toBe(false)
    expect(isExpectedFailure('list_project_dir', '路径指向项目根目录之外：C:/secret')).toBe(false)
    // 只对 list_project_dir 生效，别的命令同样的缺失目录文案不降级
    expect(isExpectedFailure('agent_start', '目录不存在或不可访问：docs')).toBe(false)
  })

  it('daemon 探针超时与空输出是可选增强项失败', () => {
    expect(isExpectedFailure('omp_daemon_units', '读取 omp daemon 探针超时')).toBe(true)
    expect(isExpectedFailure('omp_daemon_units', 'omp daemon 探针未返回有效数据')).toBe(true)
    expect(isExpectedFailure('omp_daemon_units', 'omp daemon 探针未返回有效数据：cannot find module')).toBe(true)
    // 探针写入失败是真故障（目录不可写）
    expect(isExpectedFailure('omp_daemon_units', '写入 omp daemon 探针失败：拒绝访问')).toBe(false)
  })

  it('白名单覆盖全部轮询类命令', () => {
    for (const cmd of ['quota_query_test', 'quota_refresh_all', 'minimax_reset_status', 'zcode_reset_status']) {
      expect(EXPECTED_FAILURE_COMMANDS[cmd]).toBe(true)
    }
  })

  it('文案模式不含会把真故障误判进来的宽泛词', () => {
    // 只匹配"未配置/未登录"这一族：失败、错误、超时这类词都不在其中，
    // 否则网络故障会被降级成 WARN 而无人发现
    for (const pattern of EXPECTED_FAILURE_PATTERNS) {
      expect(pattern.test('error sending request for url (https://x)')).toBe(false)
      expect(pattern.test('HTTP status client error (404 Not Found)')).toBe(false)
      expect(pattern.test('omp models 超时')).toBe(false)
    }
  })
})

describe('shouldLogExpectedFailure：限流', () => {
  it('首次出现放行', () => {
    expect(shouldLogExpectedFailure('quota_query_test', '未配置查询地址', T0)).toBe(true)
  })

  it('窗口内重复被压掉（10 分钟）', () => {
    expect(shouldLogExpectedFailure('quota_query_test', '未配置查询地址', T0)).toBe(true)
    expect(shouldLogExpectedFailure('quota_query_test', '未配置查询地址', T0 + 5 * 60_000)).toBe(false)
    expect(shouldLogExpectedFailure('quota_query_test', '未配置查询地址', T0 + 9 * 60_000)).toBe(false)
  })

  it('窗口过后放行（下一条能反映"仍在失败"）', () => {
    expect(shouldLogExpectedFailure('quota_query_test', '未配置查询地址', T0)).toBe(true)
    expect(shouldLogExpectedFailure('quota_query_test', '未配置查询地址', T0 + 10 * 60_000 + 1)).toBe(true)
  })

  it('不同文案各自限流（两种未登录原因都要有记录）', () => {
    expect(shouldLogExpectedFailure('zcode_reset_status', '尚未获取 ZCode 登录信息', T0)).toBe(true)
    expect(shouldLogExpectedFailure('minimax_reset_status', '尚未获取 MiniMax 登录信息', T0)).toBe(true)
    // 各自第二次仍被压
    expect(shouldLogExpectedFailure('zcode_reset_status', '尚未获取 ZCode 登录信息', T0 + 60_000)).toBe(false)
    expect(shouldLogExpectedFailure('minimax_reset_status', '尚未获取 MiniMax 登录信息', T0 + 60_000)).toBe(false)
  })

  it('不同错误文案持续出现时限流表仍有上限', () => {
    for (let i = 0; i < 2000; i += 1) {
      expect(shouldLogFailure('quota_query_test', `request-${i}`, T0 + i)).toBe(true)
    }
    expect(shouldLogFailure('quota_query_test', 'request-0', T0 + 1)).toBe(true)
  })

  it('非预期真故障（网络错误）共用限流表：10 分钟内只落第一条', () => {
    const message = '配额请求失败：error sending request for url (https://relay.example.com/api)'
    expect(shouldLogFailure('quota_query_test', message, T0)).toBe(true)
    expect(shouldLogFailure('quota_query_test', message, T0 + 5 * 60_000)).toBe(false)
    expect(shouldLogFailure('quota_query_test', message, T0 + 10 * 60_000 + 1)).toBe(true)
    // 不同命令的同文案各自计数
    expect(shouldLogFailure('quota_refresh_all', message, T0 + 60_000)).toBe(true)
  })
})
