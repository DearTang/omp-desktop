/**
 * 一次性迁移：把环境变量里那把全局注册码收进「注册码表」，并给已在册设备回填归属。
 *
 * ## 为什么需要这一步
 *
 * 迁移前只有一把 `DEVICE_SECRET`，哈希存在 `devices.json` 构造参数里；
 * 迁移后注册码是一张独立的表（`enroll-keys.json`），一把一把分开管理。
 * 不做这一步的话，升级后老设备还能连（走兼容路径），但**新设备无法注册**——
 * 因为码表是空的。
 *
 * ## 为什么复用现有哈希而不是重算
 *
 * 重算需要 `DEVICE_SECRET` 明文。而这次迁移的立意正是「不再依赖全局明文」，
 * 所以这里只搬运已经在设备表构造过程里算好的那份哈希。
 *
 * ## 安全
 *
 * - 幂等：码表里已经有启用中的码就什么都不做（可以放心重跑）
 * - 覆盖前先备份 `devices.json` 与 `enroll-keys.json`
 * - 不打印任何明文
 *
 * 用法（部署目录下）：
 * ```bash
 * node tools/migrate-enroll-keys.mjs            # 预演：只打印将要做什么
 * node tools/migrate-enroll-keys.mjs --apply    # 真做
 * ```
 * 需要 `DEVICE_SECRET` 在环境变量里（.env 由 run.sh 载入）。
 */
import { readFileSync, renameSync, writeFileSync, existsSync, copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { hashEnrollKey } from '../devices.mjs'
import { EnrollKeyTable } from '../enroll-keys.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

const env = (name, fallback = '') => String(process.env[name] ?? fallback).trim()
/** .env 里给的是相对路径（相对部署目录），resolve 到 ROOT 上才对 */
const DEVICES_FILE = resolve(ROOT, env('DEVICES_FILE', 'devices.json'))
const KEYS_FILE = resolve(ROOT, env('ENROLL_KEYS_FILE', 'enroll-keys.json'))
/** 迁移进来的这把码叫什么。面板上按这个名字找它。 */
const DEFAULT_LABEL = env('MIGRATE_LABEL', '默认')
const APPLY = process.argv.includes('--apply')

function backup(path) {
  if (!existsSync(path)) return
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = `${path}.bak-${stamp}`
  copyFileSync(path, target)
  console.log(`  已备份 → ${target}`)
}

function main() {
  const secret = env('DEVICE_SECRET')
  if (!secret) {
    console.error('DEVICE_SECRET 为空：没有要迁移的码。')
    console.error('（这本身不是错误——如果这台 relay 从不开放注册，就无需迁移）')
    process.exit(0)
  }

  const devices = existsSync(DEVICES_FILE) ? JSON.parse(readFileSync(DEVICES_FILE, 'utf8')) : { version: 1, devices: {} }
  const deviceIds = Object.keys(devices.devices ?? {})

  if (existsSync(KEYS_FILE)) {
    const existing = new EnrollKeyTable(KEYS_FILE, () => {})
    if (existing.anyEnabled()) {
      console.log(`码表里已有 ${existing.count()} 把码且至少一把启用中，跳过迁移（幂等）。`)
      console.log('如确实要重新迁移，先备份并移走 enroll-keys.json 再重跑。')
      return
    }
  }

  const devicesWithoutOwner = deviceIds.filter((id) => !devices.devices[id].enrollId)

  console.log(`迁移计划${APPLY ? '（--apply）' : '（预演，加 --apply 才执行）'}：`)
  console.log(`  设备表：${DEVICES_FILE}（${deviceIds.length} 台，其中 ${devicesWithoutOwner.length} 台未标归属）`)
  console.log(`  码表：  ${KEYS_FILE}`)
  console.log(`  新增一把码：label=${DEFAULT_LABEL}，默认 ${3} 台上限`)

  if (!APPLY) {
    console.log('\n预演结束。确认无误后加 --apply 重跑。')
    return
  }

  backup(DEVICES_FILE)
  backup(KEYS_FILE)

  const table = new EnrollKeyTable(KEYS_FILE, (event, detail) => console.warn(' ', event, JSON.stringify(detail)))
  const id = table.importExisting(DEFAULT_LABEL, hashEnrollKey(secret))
  console.log(`  已创建注册码：${id}`)

  // 回填归属：存量设备全部记在这把「默认」码名下。
  // 不回填的后果是它们不计入任何一把码的台数——上限对存量设备形同虚设。
  let patched = 0
  for (const deviceId of devicesWithoutOwner) {
    devices.devices[deviceId].enrollId = id
    patched += 1
  }
  if (patched > 0) {
    const temp = `${DEVICES_FILE}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(devices, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, DEVICES_FILE)
    console.log(`  已回填 ${patched} 台设备的归属码`)
  }

  console.log('\n完成。')
  console.log('注意：DEVICE_SECRET 请**不要**立刻从 .env 删掉——')
  console.log('  老版本桌面端不带 enroll_id，仍走「逐个比对启用码」的兼容路径，')
  console.log('  它需要码表里有那把码；删掉 .env 不影响（码已落库），但保留一个月更稳妥。')
  console.log('  管理面板：http://<本机内网 IP>:<端口>/admin')
}

main()
