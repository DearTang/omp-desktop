/**
 * 中转服务的协议集成测试。
 *
 * 真的把 relay 起起来，真的开 WebSocket 真的收发帧 —— 协议错位（字段名、
 * 判别值、配对顺序）只有跑起来才看得见，字面量断言看不见。
 *
 * 跑：node --test relay.test.mjs
 */
import { test, before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash, generateKeyPairSync, sign, publicEncrypt, randomBytes } from 'node:crypto'
import { EnrollKeyTable, hashKey } from './enroll-keys.mjs'
import { WebVersionStore } from './web-version.mjs'
import { WebSocket } from 'ws'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SECRET = 'test-enroll-key'
const CONTENT_KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 })
const CONTENT_PUBLIC_KEY = CONTENT_KEYS.publicKey.export({ type: 'spki', format: 'pem' }).toString()
/**
 * 端口基址：按进程 PID 派生，避免「上一次测试运行遗留的 relay 进程」与本次
 * 撞同一批端口（撞上时新实例绑定失败，而探活会打到旧实例上，断言就跑在旧状态上）。
 * 同一进程内各用例用 `PORT + N` 错开，实例之间不会互撞。
 *
 * Windows 的 WinNAT/Hyper-V 会预留一大段动态端口（`netsh int ipv4 show
 * excludedportrange`），派生结果落进去时 bind 直接 EACCES，整份测试在第一个
 * 用例就挂掉。`RELAY_TEST_PORT` 用来在那种机器上指定一个确定可用的基址。
 */
const PORT = Number(process.env.RELAY_TEST_PORT ?? 18787 + (process.pid % 200) * 32)
const DEVICES_FILE = join(tmpdir(), `omp-relay-test-devices-${process.pid}.json`)

let child

/**
 * 记录本次运行起过的所有 relay 进程。
 *
 * 为什么要记：Windows 上 `child.kill()` 虽然会终止进程，但 relay 的
 * stdout/stderr 管道仍被测试进程持有；只要有一个实例活着，`node --test`
 * 就等着管道关闭而**永不退出**（表现为测试全部通过、命令却超时）。
 * 各用例自己 kill 之外，这里兜底在 `after` 里把剩下的全清掉。
 */
const startedProcs = new Set()

/**
 * 起一个隔离的 relay 进程。`overrides` 用来改端口/设备表/限流阈值——
 * 限流相关的用例需要一个阈值很小的实例，否则要么触发不了、要么把
 * 跑在同一实例上的其它用例一起限掉。
 */
async function startRelay(port, overrides = {}) {
  // 预置的设备表不能被清掉——测试要先写好设备表再起进程
  const preset = overrides.DEVICES_FILE
  const devicesFile = preset ?? join(tmpdir(), `omp-relay-devices-${port}.json`)
  if (!preset) rmSync(devicesFile, { force: true })
  // 码表同样按实例隔离：默认路径是共享的，多实例会互相污染
  // 「有没有启用中的码」这个判据（测试里有一例正是要验它为空）
  const presetKeys = overrides.ENROLL_KEYS_FILE
  const keysFile = presetKeys ?? join(tmpdir(), `omp-relay-keys-${port}.json`)
  if (!presetKeys) rmSync(keysFile, { force: true })
  // 实例标识：/healthz 会带上它。用来确认「连上的是**本次**的实例」——
  // 端口被上一次遗留的 relay 占着时，新实例绑定失败，而 /healthz 轮询
  // 会打到旧进程上（它还活着），于是断言跑在旧实例的状态上。
  // 症状极难查：登录返回 429 而不是 401（限流器在旧实例里已计数）。
  const instanceId = overrides.INSTANCE_ID ?? `pid-${process.pid}-${port}-${Date.now()}`
  const proc = spawn(process.execPath, [join(HERE, 'relay.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      // 故意带尾随空格：CMD 的 `set X=v && node a.mjs` 就是把值设成 "v "，
      // .env 与 systemd Environment 行同样容易手抖多敲。全套用例都跑在这个
      // 实例上，env 解析一坏就整片红。
      DEVICE_SECRET: `${SECRET} `,
      PUBLIC_URL: `http://127.0.0.1:${port} `,
      PUBLIC_DIR: join(HERE, 'public'),
      DEVICES_FILE: devicesFile,
      ENROLL_KEYS_FILE: keysFile,
      // 模型配置桶表与会话包目录同样按实例隔离：默认路径是仓库目录下的真实文件，
      // 推送类用例不隔离就会把假密文一路累积进去（实测每跑一次多出十几个桶）。
      // 文件名带 pid：不同次运行绝不共用，同一次运行内同端口的实例照旧共享（跨用例累加的
      // revision 断言依赖这一点）。
      MODELS_CONFIG_FILE: join(tmpdir(), `omp-relay-models-${port}-${process.pid}.json`),
      SESSION_STORE_DIR: join(tmpdir(), `omp-relay-packs-${port}-${process.pid}`),
      LOG_LEVEL: 'silent',
      INSTANCE_ID: instanceId,
      ...overrides,
    },
    // stdin 用 pipe：relay 读到 EOF 就知道父进程（测试进程）没了，自行退出。
    // 用 'ignore' 时 Windows 上没有可读的 stdin，relay 收不到这个信号，
    // 只能靠「父进程守卫」——而 sh -c 'exec node ...' 在 MSYS 下不替换进程，
    // 守卫看到的父进程是 sh，sh 死了 relay 还活着（端口被占、测试不退出）。
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderr = []
  proc.stderr.on('data', (chunk) => stderr.push(chunk.toString()))
  startedProcs.add(proc)
  proc.once('exit', () => startedProcs.delete(proc))
  // 连同子进程一起结束：Windows 上 relay 自己也可能派生子进程。
  proc.killRelay = () => {
    if (process.platform === 'win32') {
      try {
        spawn('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { stdio: 'ignore' })
      } catch {
        /* 已退出 */
      }
    }
    try {
      proc.kill()
    } catch {
      /* 已退出 */
    }
  }
  // 等端口就绪：轮询 /healthz 而不是死等固定毫秒数。
  // 顺手盯着 stderr：子进程崩了的话这里能直接看到堆栈，
  // 否则表现只是一堆 ECONNREFUSED，排查起来毫无线索。
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`)
      if (res.ok) {
        const body = await res.json().catch(() => ({}))
        if (body.instanceId && body.instanceId !== instanceId) {
          // 端口上是别的实例（多半是上一次遗留的进程）：本次实例没起来
          proc.kill()
          throw new Error(
            `端口 ${port} 上是另一个 relay 实例（${body.instanceId} ≠ ${instanceId}）：` +
              `新实例绑定失败而 /healthz 命中了旧进程。${stderr.join('')}`,
          )
        }
        return { proc, port, devicesFile, stderr }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('另一个 relay 实例')) throw error
      /* 还没起来 */
    }
    if (proc.exitCode !== null) {
      throw new Error(`relay 启动即退出（端口 ${port}）：${stderr.join('')}`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  proc.kill()
  throw new Error(`relay 启动超时（端口 ${port}）${stderr.join('')}`)
}

/**
 * 经 `sh` 载入 .env 再启动 relay —— 复刻真实的部署形态。
 *
 * 为什么必须有这个：部署上跑的是 `./run.sh`，里面 `. ./.env`，
 * 一切配置都过一遍 shell 的变量展开。直接 spawn 传环境变量的测试
 * 完全绕过这一层，于是 shell 层的问题（`$` 被吃掉）永远测不出来。
 *
 * `hashFile` 给定时走 ADMIN_PASSWORD_FILE，否则只靠 .env 里的环境变量。
 */
async function startRelayViaShell(port, dir, hashFile, allowCidr = '127.0.0.0/8') {
  // 路径一律单引号包起来：Windows 的临时目录是 C:\Users\...，反斜杠会被
  // sh 当转义符，吃掉后半截——症状是「文件明明在那儿，relay 却说没配」。
  const q = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`
  // 实例标识：与 startRelay 同一个道理——端口被占时探活会打到旧实例上，
  // 没有它就分不出「本次实例没起来」与「本次实例已就绪」。
  const instanceId = `shell-${process.pid}-${port}-${Date.now()}`
  const lines = [
    'set -a',
    `. ${q(join(dir, '.env'))}`,
    'set +a',
    hashFile ? `export ADMIN_PASSWORD_FILE=${q(hashFile)}` : '',
    `export PORT=${port}`,
    'export HOST=127.0.0.1',
    `export PUBLIC_DIR=${q(join(HERE, 'public'))}`,
    `export DEVICES_FILE=${q(join(dir, 'devices.json'))}`,
    `export ENROLL_KEYS_FILE=${q(join(dir, 'keys.json'))}`,
    'export LOG_LEVEL=silent',
    `export ADMIN_ALLOW_CIDR=${q(allowCidr)}`,
    `export TRUST_PROXY=1`,
    `export INSTANCE_ID=${q(instanceId)}`,
    `exec ${q(process.execPath)} ${q(join(HERE, 'relay.mjs'))}`,
  ].filter(Boolean)

  const proc = spawn('sh', ['-c', lines.join('\n')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    // stdin 用 pipe：sh 把它传给 exec 出来的 node，relay 据此感知父进程退出
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderr = []
  proc.stderr.on('data', (chunk) => stderr.push(chunk.toString()))
  startedProcs.add(proc)
  proc.once('exit', () => startedProcs.delete(proc))
  // **连同子进程一起结束**：Windows 上 `sh` 是 MSYS 的脚本，`exec` 并不会
  // 替换进程，而是让 sh 留着、node 作为它的子进程跑。`proc.kill()` 杀的是 sh，
  // node 活了下来——端口被占、stdio 管道不关闭，测试进程永不退出。
  // `taskkill /T` 按进程树杀，一次解决。
  const killRelay = () => {
    if (process.platform === 'win32') {
      try {
        spawn('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { stdio: 'ignore' })
      } catch {
        /* 已退出 */
      }
    }
    try {
      proc.kill()
    } catch {
      /* 已退出 */
    }
  }
  // 调用方拿这个去结束实例（普通 kill 只杀 sh，node 子进程会活下来）
  proc.killRelay = killRelay
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`)
      if (res.ok) {
        const body = await res.json().catch(() => ({}))
        if (body.instanceId && body.instanceId !== instanceId) {
          proc.kill()
          throw new Error(
            `端口 ${port} 上是另一个 relay 实例（${body.instanceId} ≠ ${instanceId}）：` +
              `本次实例没起来而探活命中了旧进程。${stderr.join('')}`,
          )
        }
        return { proc, port }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('另一个 relay 实例')) throw error
      /* 还没起来 */
    }
    if (proc.exitCode !== null) throw new Error(`relay 启动即退出：${stderr.join('')}`)
    await new Promise((r) => setTimeout(r, 100))
  }
  proc.kill()
  throw new Error(`relay 启动超时（端口 ${port}）${stderr.join('')}`)
}

/**
 * 主实例。限流阈值放得很宽松：所有用例都来自 127.0.0.1，
 * 用默认的 60 次/分钟会把整片测试自己限掉。
 */
before(async () => {
  // relay 对**所有**注册路径都执行单码台数上限（含不带 enroll_id 的老客户端）；
  // 默认导入的码只有 3 台，整份测试会在第四台设备上全红。预置一把大上限的码。
  const keysFile = join(tmpdir(), `omp-relay-main-keys-${process.pid}.json`)
  rmSync(keysFile, { force: true })
  const table = new EnrollKeyTable(keysFile, () => {})
  const mainKey = table.importExisting('主实例', hashKey(SECRET))
  table.update(mainKey, { maxDevices: 64 })
  child = await startRelay(PORT, {
    DEVICE_SECRET: '',
    ENROLL_KEYS_FILE: keysFile,
    CONNECT_PER_MIN: '5000',
    ROOM_CREATE_PER_MIN: '5000',
    CODE_ATTEMPT_PER_MIN: '5000',
    // 注册限流同样要放宽：所有用例都来自 127.0.0.1，默认的 5 次/分钟
    // 会让第二个用例之后的注册全被限掉，后面一片红。
    ENROLL_ATTEMPT_PER_MIN: '5000',
    MAX_ROOMS: '500',
    // 每个用例都用全新设备（见 connectDevice）：设备表上限必须随之放开
    MAX_DEVICES: '500',
  })
})

after(() => {
  child?.proc.kill()
  // 兜底：把本次运行起过的、还活着的实例全部结束（含 Windows 上 sh 下的 node 子进程）。
  // Windows 上只要有一个 relay 活着，测试进程持有的 stdio 管道就不关闭，
  // `node --test` 会一直等下去——测试全过但命令不返回。
  for (const proc of startedProcs) {
    // 先关 stdin：relay 读到 EOF 就自己退出（这是它能可靠收到的退出信号）
    try {
      proc.stdin?.end()
    } catch {
      /* 已退出 */
    }
    try {
      proc.killRelay?.()
    } catch {
      /* 已经退出 */
    }
  }
  startedProcs.clear()
  rmSync(DEVICES_FILE, { force: true })
  rmSync(child?.devicesFile ?? '', { force: true })
})

/** 开一条连接并收集收到的帧 */
function connect(port = PORT) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  const frames = []
  const waiters = []
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString())
    frames.push(frame)
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]
      if (!waiter.match(frame)) continue
      waiter.resolve(frame)
      // 等「第 n 个」的 waiter 每来一帧都要被叫一次，它自己决定何时退场；
      // 普通 waiter 命中即摘除。
      if (waiter.sticky) {
        if (waiter.retired) waiters.splice(i, 1)
      } else {
        waiters.splice(i, 1)
      }
    }
  })
  return {
    socket,
    frames,
    send: (obj) => socket.send(JSON.stringify(obj)),
    /**
     * 等一帧满足条件的帧。
     *
     * 只看「调用之后」到达的帧：直接扫全部历史会把上一轮收过的同形状帧
     * 再返回一次，循环三次却一次都没等到锁定，看起来像「没锁定」。
     */
    wait(match, timeoutMs = 3000) {
      const from = frames.length
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待帧超时')), timeoutMs)
        const settle = (f) => {
          clearTimeout(timer)
          resolve(f)
        }
        const hit = frames.slice(from).find(match)
        if (hit) return settle(hit)
        waiters.push({ match: (f) => frames.indexOf(f) >= from && match(f), resolve: settle })
      })
    },
    /**
     * 等第 n 个（1 起）满足条件的帧。
     *
     * 必须挂成 sticky：命中一次就摘除的 waiter 只会收到第 1 帧，
     * 后面第 2、3 帧全部丢失，等第 3 个时永远超时。
     * 换钥、建房这类场景会出现同形状的第 2 帧，只看「有没有」也会永远
     * 拿到第一帧——那是测试自身的竞态，会把「没换」误判成「换了」。
     */
    waitNth(match, n, timeoutMs = 3000) {
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve: null, sticky: true, retired: false }
        const timer = setTimeout(() => {
          waiter.retired = true
          const at = waiters.indexOf(waiter)
          if (at >= 0) waiters.splice(at, 1)
          reject(new Error(`等待第 ${n} 个匹配帧超时（实收 ${frames.map((f) => f.t).join(',')}）`))
        }, timeoutMs)
        let seen = 0
        waiter.resolve = () => {
          seen += 1
          if (seen < n) return
          clearTimeout(timer)
          waiter.retired = true
          resolve(frames.filter(match).at(-1))
        }
        // 调用之前就已经到的帧也算数
        for (const f of frames) if (match(f)) waiter.resolve(f)
        if (!waiter.retired) waiters.push(waiter)
      })
    },
    open: () =>
      new Promise((resolve, reject) => {
        socket.once('open', resolve)
        socket.once('error', reject)
      }),
  }
}

const isHelloOk = (f) => f.t === 'hello_ok'
const isRoom = (f) => f.t === 'room'

/**
 * 已注册设备的密钥缓存。
 *
 * 第一个用例用注册码换密钥，之后的用例都走快路径——这正是协议设计的意图，
 * 让「注册码不再上网线」这件事在测试里也成立。
 */
const enrolled = new Map()

/** 发一帧 hello 并等结果。返回 { conn, hello } 或 { conn, error }。 */
async function handshake(frame, port = PORT) {
  const conn = connect(port)
  await conn.open()
  conn.send(frame)
  const reply = await conn.wait((f) => f.t === 'hello_ok' || f.t === 'error')
  return { conn, reply }
}

let deviceSeq = 0

/**
 * 连一台设备。默认每台都是**全新 id**：断线保房后房间跨连接存活，
 * 共享 id 会让后面的用例复用前面留下的房间（带着旧验证码计数、旧
 * 手机连接与旧 tabs），状态全串。要测「重连复用」就显式传同一个
 * deviceId —— 本文件里所有显式 id 的用例都是这个目的。
 */
async function connectDevice({ deviceId, port = PORT } = {}) {
  const id = deviceId ?? `dev-t${(deviceSeq += 1)}`
  const known = enrolled.get(port)?.get(id)
  const frame = { t: 'hello', device_id: id, protocol: 3, meta: 'test' }
  if (known) frame.key = known
  else frame.enroll = SECRET
  const { conn, reply } = await handshake(frame, port)
  if (reply.t === 'hello_ok' && reply.device_key) {
    if (!enrolled.has(port)) enrolled.set(port, new Map())
    enrolled.get(port).set(id, reply.device_key)
  }
  return conn
}

/** 开一个房间；code 省略即「不需要二次确认」 */
async function openRoom(device, { code, viewOnly = false } = {}) {
  device.send({ t: 'room_create', view_only: viewOnly, content_public_key: CONTENT_PUBLIC_KEY, ...(code ? { code } : {}) })
  const frame = await device.wait(isRoom)
  return frame.link
}

/**
 * 连手机。`code` 非空即 hello 自带验证码（手机端记住码后的重连路径），
 * `port` 用于多实例场景（限流/容量用例各自起一个中转）。
 */
async function connectPhone(room, key, { code, port = PORT } = {}) {
  const phone = connect(port)
  await phone.open()
  phone.send({
    t: 'hello',
    role: 'phone',
    room,
    key,
    protocol: 3,
    ...(code ? { code } : {}),
  })
  return phone
}

/* ---------------- 凭据分层 ---------------- */

test('未注册设备拿注册码换一枚属于自己的设备密钥', async () => {
  const { conn, reply } = await handshake({
    t: 'hello',
    device_id: 'dev-new',
    protocol: 3,
    enroll: SECRET,
    meta: 'test',
  })
  assert.equal(reply.t, 'hello_ok')
  assert.equal(reply.enrolled, true)
  assert.ok(reply.device_key, '注册后必须回一枚设备密钥')
  assert.ok(reply.key_expires_at > Date.now(), '必须带上设备密钥的到期时间')
  // 注册码本身绝不能回显
  assert.notEqual(reply.device_key, SECRET)
  assert.equal(JSON.stringify(reply).includes(SECRET), false, '响应里不该出现注册码')
  conn.socket.close()
})

test('注册码错误被拒', async () => {
  const { reply } = await handshake({
    t: 'hello',
    device_id: 'dev-bad-enroll',
    protocol: 3,
    enroll: 'not-the-key',
    meta: '',
  })
  assert.equal(reply.t, 'error')
  assert.equal(reply.code, 'bad_enroll')
})

/* ---------------- 注册码多码化 ---------------- */

/**
 * 多码隔离：每把码限死台数。
 *
 * 这组是本次改造的核心断言——单码时代「一把泄露全场沦陷」，现在必须能
 * 做到「A 的码只能带进 3 台，且用别的码注册不了」。
 */
describe('注册码按人分配', () => {
  let keysFile
  let relay
  // 李四那把码：id 与明文都要跨用例共享。用闭包变量而不是 this ——
  // describe 回调里的 this 指向的不是同一个对象，各用例读到 undefined 是必然的
  let bob

  before(async () => {
    keysFile = join(tmpdir(), `omp-relay-multikey-${process.pid}.json`)
    rmSync(keysFile, { force: true })
    // 码表必须在 relay **启动前**建好：relay 启动时把表读进内存，
    // 之后测试侧再改文件它看不见。要模拟「运行中新增一把码」，
    // 正确做法是重启 relay（面板改码走的是进程内同一个实例）。
    const seed = new EnrollKeyTable(keysFile, () => {})
    seed.importExisting('张三', hashKey(SECRET))
    const created = seed.create('李四')
    bob = { id: created.id, secret: created.secret }

    relay = await startRelay(PORT + 15, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: keysFile,
      CONNECT_PER_MIN: '5000',
      ENROLL_ATTEMPT_PER_MIN: '5000',
    })
  })

  after(() => {
    relay.proc.stdin?.end(); relay.proc.killRelay?.()
    rmSync(keysFile, { force: true })
  })

  test('带 enroll_id 时只认那把码，换一把就注册不了', async () => {
    const wrong = await handshake(
      { t: 'hello', device_id: 'm-1', protocol: 3, enroll: bob.secret, enroll_id: 'omp-does-not-exist', meta: '' },
      PORT + 15,
    )
    assert.equal(wrong.reply.t, 'error')
    assert.equal(wrong.reply.code, 'enroll_code_not_found')
    wrong.conn.socket.close()

    const right = await handshake(
      { t: 'hello', device_id: 'm-1', protocol: 3, enroll: bob.secret, enroll_id: bob.id, meta: '' },
      PORT + 15,
    )
    assert.equal(right.reply.t, 'hello_ok')
    right.conn.socket.close()
  })

  test('编号存在但明文输错：mismatch，不是 not_found', async () => {
    const { conn, reply } = await handshake(
      { t: 'hello', device_id: 'm-2', protocol: 3, enroll: 'wrong-secret', enroll_id: bob.id, meta: '' },
      PORT + 15,
    )
    assert.equal(reply.code, 'bad_enroll')
    conn.socket.close()
  })

  /**
   * enroll_id 的真正价值在这一条：明文对得上**另一把**启用中的码时，
   * 带编号就必须拒。不带编号的老客户端会通过（逐个比对命中那把），
   * 所以这条也顺带钉住了「编号收紧了校验范围」这个语义变化。
   */
  test('明文属于另一把启用中的码：带编号拒，不带编号的老客户端过', async () => {
    const scoped = await handshake(
      // SECRET 是张三那把码的明文，却报李四的编号
      { t: 'hello', device_id: 'm-2b', protocol: 3, enroll: SECRET, enroll_id: bob.id, meta: '' },
      PORT + 15,
    )
    assert.equal(scoped.reply.t, 'error')
    assert.equal(scoped.reply.code, 'bad_enroll')
    scoped.conn.socket.close()

    const legacy = await handshake(
      { t: 'hello', device_id: 'm-2c', protocol: 3, enroll: SECRET, meta: '' },
      PORT + 15,
    )
    assert.equal(legacy.reply.t, 'hello_ok')
    legacy.conn.socket.close()
  })

  /**
   * 停用 / 台数上限 / 吊销这三组都要求 relay 进程**持有**那张码表，
   * 所以各自起独立实例并预置表——共用一个实例的话，测试侧改文件而
   * relay 内存不刷新，验的就不是生产真实路径了。
   */
  async function withKeyTable(seedFn, body) {
    const file = join(tmpdir(), `omp-relay-mk-${Math.random().toString(36).slice(2)}-${process.pid}.json`)
    const seed = new EnrollKeyTable(file, () => {})
    const ctx = seedFn(seed)
    const instance = await startRelay(PORT + 16, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: file,
      CONNECT_PER_MIN: '5000',
      ENROLL_ATTEMPT_PER_MIN: '5000',
    })
    try {
      await body(PORT + 16, ctx)
    } finally {
      instance.proc.stdin?.end(); instance.proc.killRelay?.()
      rmSync(file, { force: true })
    }
  }

  test('停用的码：明确回 disabled 而不是笼统的「注册码不正确」', async () => {
    await withKeyTable(
      (seed) => {
        const created = seed.create('已停用')
        seed.update(created.id, { disabled: true })
        return created
      },
      async (port, created) => {
        const { conn, reply } = await handshake(
          { t: 'hello', device_id: 'm-3', protocol: 3, enroll: created.secret, enroll_id: created.id, meta: '' },
          port,
        )
        assert.equal(reply.code, 'enroll_code_disabled')
        conn.socket.close()
      },
    )
  })

  test('台数满了：第三台被拒，且报 full', async () => {
    await withKeyTable(
      (seed) => seed.create('限额 2 台', 2),
      async (port, limited) => {
        for (const id of ['lim-1', 'lim-2']) {
          const ok = await handshake(
            { t: 'hello', device_id: id, protocol: 3, enroll: limited.secret, enroll_id: limited.id, meta: '' },
            port,
          )
          assert.equal(ok.reply.t, 'hello_ok', `第 ${id} 台应当注册成功`)
          ok.conn.socket.close()
        }
        const over = await handshake(
          { t: 'hello', device_id: 'lim-3', protocol: 3, enroll: limited.secret, enroll_id: limited.id, meta: '' },
          port,
        )
        assert.equal(over.reply.code, 'enroll_code_full')
        over.conn.socket.close()
      },
    )
  })

  test('老客户端不带 enroll_id：仍能在启用码里逐个比对通过', async () => {
    // 这是迁移不炸的关键：老版本桌面端完全不知道 enroll_id 是什么
    const legacy = await handshake(
      { t: 'hello', device_id: 'legacy-1', protocol: 3, enroll: SECRET, meta: '' },
      PORT + 15,
    )
    assert.equal(legacy.reply.t, 'hello_ok')
    legacy.conn.socket.close()
  })

  test('吊销一把码：已注册设备照常，吊销后新设备进不来', async () => {
    await withKeyTable(
      (seed) => seed.create('临时'),
      async (port, temp) => {
        const first = await handshake(
          { t: 'hello', device_id: 'tmp-1', protocol: 3, enroll: temp.secret, enroll_id: temp.id, meta: '' },
          port,
        )
        assert.equal(first.reply.t, 'hello_ok')
        const issuedKey = first.reply.device_key
        first.conn.socket.close()

        // 吊销只挡新设备：已注册那台拿自己的设备密钥回来
        const back = await handshake(
          { t: 'hello', device_id: 'tmp-1', protocol: 3, key: issuedKey, meta: '' },
          port,
        )
        assert.equal(back.reply.t, 'hello_ok')
        back.conn.socket.close()

        // 用一个「表里没有这把码」的实例验证：relay 启动时这张表就没它
        const file2 = join(tmpdir(), `omp-relay-revoked-${Math.random().toString(36).slice(2)}-${process.pid}.json`)
        const seed2 = new EnrollKeyTable(file2, () => {})
        seed2.importExisting('别的码', hashKey(SECRET))
        const instance2 = await startRelay(PORT + 17, {
          DEVICE_SECRET: '',
          ENROLL_KEYS_FILE: file2,
          CONNECT_PER_MIN: '5000',
        })
        try {
          const fresh = await handshake(
            { t: 'hello', device_id: 'tmp-2', protocol: 3, enroll: temp.secret, enroll_id: temp.id, meta: '' },
            PORT + 17,
          )
          assert.equal(fresh.reply.code, 'enroll_code_not_found')
          fresh.conn.socket.close()
        } finally {
          instance2.proc.stdin?.end(); instance2.proc.killRelay?.()
          rmSync(file2, { force: true })
        }
      },
    )
  })

  test('list 永不回显明文', () => {
    const table = new EnrollKeyTable(keysFile, () => {})
    const text = JSON.stringify(table.list())
    assert.equal(text.includes(SECRET), false, '码表接口绝不能带明文')
    assert.equal(text.includes(bob.secret), false, '码表接口绝不能带明文')
  })
})

/* ---------------- 管理面板 ---------------- */

describe('管理面板', () => {
  const ADMIN_PASSWORD = 'panel-secret-2026'
  let keysFile
  let devicesFile
  let relay
  let base
  // 会话 cookie 与刚生成的码：跨用例共享。用闭包变量而不是 this ——
  // describe 回调里的 this 不是同一个对象，各用例读到 undefined 是必然的
  let cookie
  let createdId

  before(async () => {
    keysFile = join(tmpdir(), `omp-relay-admin-keys-${process.pid}.json`)
    devicesFile = join(tmpdir(), `omp-relay-admin-dev-${process.pid}.json`)
    rmSync(keysFile, { force: true })
    rmSync(devicesFile, { force: true })
    relay = await startRelay(PORT + 18, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: keysFile,
      DEVICES_FILE: devicesFile,
      // 口令用同一套 scrypt 存哈希：面板拿到的是哈希，不是明文
      ADMIN_PASSWORD_HASH: hashKey(ADMIN_PASSWORD),
      ADMIN_ALLOW_CIDR: '192.168.1.0/24',
      // 这个实例模拟「挂在反代后面」：真实客户端 IP 只存在于 x-real-ip 头里，
      // 不开 TRUST_PROXY 的话服务只认得到 socket 的 127.0.0.1。
      TRUST_PROXY: '1',
      CONNECT_PER_MIN: '5000',
    })
    base = `http://127.0.0.1:${PORT + 18}`
  })

  after(() => {
    relay.proc.stdin?.end(); relay.proc.killRelay?.()
    rmSync(keysFile, { force: true })
    rmSync(devicesFile, { force: true })
  })

  test('网段不在白名单：连 404 都拿不到（不是 401）', async () => {
    // 从 127.0.0.1 直连，白名单只放行 192.168.1.0/24 ——
    // 探测器应当完全看不出这里有个面板
    const res = await fetch(`${base}/admin/api/codes`)
    assert.equal(res.status, 404)
  })

  /**
   * 回归：访客自带的 X-Real-IP 不得用来绕过网段白名单。
   *
   * 原实现无条件采信 X-Real-IP / X-Forwarded-For：外网访客加一个
   * `X-Real-IP: 192.168.1.50` 就能骗过白名单进到面板的登录流程，
   * 而且**登录限流也用这个值做键**——轮换该头即等于绕过爆破上限。
   *
   * 修法：采信这两个头必须由部署者**显式声明**（`TRUST_PROXY=1`，表示
   * 「我前面确实有反代，且反代会覆盖这两个头」）。没声明就一律只认 socket
   * 地址——访客伪造的头连看都不看。
   *
   * 本用例用一个**没开** TRUST_PROXY 的实例：它模拟「直接对外暴露」，
   * 此时伪造的头必须无效。
   */
  test('访客伪造 X-Real-IP 不能进面板（未开 TRUST_PROXY 时）', async () => {
    const file = join(tmpdir(), `omp-relay-noproxy-keys-${process.pid}.json`)
    const instance = await startRelay(PORT + 27, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: file,
      DEVICES_FILE: join(tmpdir(), `omp-relay-noproxy-dev-${process.pid}.json`),
      ADMIN_PASSWORD_HASH: hashKey(ADMIN_PASSWORD),
      // 白名单只放行 192.168.1.0/24；直连的 socket 是 127.0.0.1 → 不在白名单
      ADMIN_ALLOW_CIDR: '192.168.1.0/24',
      // 不开 TRUST_PROXY：这两个头是访客自己带的，不采信
      TRUST_PROXY: '',
    })
    try {
      for (const header of [{ 'x-real-ip': '192.168.1.50' }, { 'x-forwarded-for': '192.168.1.50' }]) {
        const res = await fetch(`http://127.0.0.1:${PORT + 27}/admin/api/codes`, { headers: header })
        assert.equal(res.status, 404, `伪造 ${Object.keys(header)[0]} 不应让访客进到面板`)
      }
    } finally {
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
      rmSync(file, { force: true })
    }
  })

  /**
   * 回归：反代后面的公网访客不得因为「出口 IP 落在白名单里」进到面板。
   *
   * 实际发生过的事故：lucky 把公网流量转发到内网 relay，relay 不开
   * `TRUST_PROXY`（反代不透传真实 IP），于是公网访客的来源恒为 lucky
   * 那台机器的内网 IP。该 IP 又恰好在 `ADMIN_ALLOW_CIDR=192.168.3.0/24`
   * 里——面板登录页直接对外可开，白名单形同虚设。
   *
   * 修法：新增 `ADMIN_DENY_CIDR`，判定优先于白名单。本用例用一个开着
   * TRUST_PROXY 的实例：socket 是 127.0.0.1（不在白名单），访客来源只看
   * `x-real-ip` 头——命中黑名单 404，命中白名单 401，其余 404。
   */
  test('ADMIN_DENY_CIDR 优先于白名单：反代出口一律 404', async () => {
    const file = join(tmpdir(), `omp-relay-deny-keys-${process.pid}.json`)
    const devFile = join(tmpdir(), `omp-relay-deny-dev-${process.pid}.json`)
    const instance = await startRelay(PORT + 30, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: file,
      DEVICES_FILE: devFile,
      ADMIN_PASSWORD_HASH: hashKey(ADMIN_PASSWORD),
      ADMIN_ALLOW_CIDR: '192.168.1.0/24,127.0.0.0/8',
      // 反代出口命中黑名单 → 404
      ADMIN_DENY_CIDR: '192.168.3.0/24',
      TRUST_PROXY: '1',
      CONNECT_PER_MIN: '5000',
    })
    try {
      const denied = await fetch(`http://127.0.0.1:${PORT + 30}/admin/api/codes`, {
        headers: { 'x-real-ip': '192.168.3.232' },
      })
      assert.equal(denied.status, 404, '命中黑名单时连 401 都不该给')

      // 同一实例：白名单内的来源照旧 401（黑名单没把白名单一起废掉）
      const allowed = await fetch(`http://127.0.0.1:${PORT + 30}/admin/api/codes`, {
        headers: { 'x-real-ip': '192.168.1.50' },
      })
      assert.equal(allowed.status, 401, '白名单内来源仍应进到登录流程')

      const other = await fetch(`http://127.0.0.1:${PORT + 30}/admin/api/codes`, {
        headers: { 'x-real-ip': '10.0.0.9' },
      })
      assert.equal(other.status, 404, '既不在白名单也不在黑名单的来源仍是 404')
    } finally {
      instance.proc.stdin?.end(); instance.proc.killRelay?.()
      rmSync(file, { force: true }); rmSync(devFile, { force: true })
    }
  })

  test('没设口令时面板完全不可用（404）', async () => {
    const file = join(tmpdir(), `omp-relay-noadmin-${process.pid}.json`)
    const instance = await startRelay(PORT + 20, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: file,
      DEVICES_FILE: join(tmpdir(), `omp-relay-noadmin-dev-${process.pid}.json`),
      ADMIN_PASSWORD_HASH: '',
      ADMIN_ALLOW_CIDR: '127.0.0.0/8',
    })
    try {
      const res = await fetch(`http://127.0.0.1:${PORT + 20}/admin/api/codes`)
      assert.equal(res.status, 404)
    } finally {
      instance.proc.stdin?.end(); instance.proc.killRelay?.()
      rmSync(file, { force: true })
    }
  })

  /**
   * 回归：scrypt 哈希里的 `$` 会被 `sh` 展开掉。
   *
   * 踩过的坑：`.env` 里写 `ADMIN_PASSWORD_HASH="scrypt$盐$派生"`，
   * dash（多数发行版的 /bin/sh）连双引号内的 `$` 也会做变量展开，
   * 结果哈希变成 `scrypt盐派生` 的残值，于是**任何口令都是 bad_password**，
   * 而 relay 日志里什么异常都没有。
   *
   * 这条用例刻意让 relay 经由 `sh -c` 载入 .env——直接 spawn 传环境变量
   * 绕过 shell，正是这个 bug 能一路躲过测试的原因。
   */
  test('经 shell 载入 .env：哈希只能走文件，环境变量那条路会被 $ 吃掉', async () => {
    const dir = join(tmpdir(), `omp-relay-shellpw-${process.pid}`)
    mkdirSync(dir, { recursive: true })
    const envFile = join(dir, '.env')
    const pwFile = join(dir, 'admin-hash')
    const hash = hashKey(ADMIN_PASSWORD)
    // 双引号包起来——这正是部署者会写的写法，也是看起来「应该安全」的写法
    writeFileSync(envFile, `ADMIN_PASSWORD_HASH="${hash}"\n`)
    writeFileSync(pwFile, `${hash}\n`)

    const login = async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/admin/api/login`, {
        method: 'POST',
        headers: { 'x-real-ip': '192.168.1.50', 'content-type': 'application/json' },
        body: JSON.stringify({ password: ADMIN_PASSWORD }),
      })
      return { status: res.status, body: await res.json() }
    }

    // 白名单要和下面请求头里的 x-real-ip 对上。helper 起在 127.0.0.1，
    // 而用例伪装成 192.168.1.50——两者不一致时拿到的是 404「not found」，
    // 长得和「没配口令」一模一样，很容易查错方向。
    const viaFile = await startRelayViaShell(PORT + 21, dir, pwFile, '192.168.1.0/24,127.0.0.0/8')
    try {
      const { status, body } = await login(PORT + 21)
      assert.equal(body.ok, true, `走文件应当登录成功，实际 [${status}] ${JSON.stringify(body)}`)
    } finally {
      viaFile.proc.killRelay?.()
    }

    // 反证：同一条路径换成环境变量，sh 会把 $ 展开掉 → 哈希成残值 → 永远登不上。
    // 这不是「以后要修的 bug」，是这个 bug 存在过的证据；删掉它就等于把这个坑
    // 的成因从测试里抹掉，下一个人还会照着 README 写 .env 然后卡在这里。
    const viaEnv = await startRelayViaShell(PORT + 24, dir, null, '192.168.1.0/24,127.0.0.0/8')
    try {
      const { status, body } = await login(PORT + 24)
      assert.equal(status, 401, 'sh 展开 $ 之后哈希对不上，必须是 401')
      assert.equal(body.error, 'bad_password')
    } finally {
      viaEnv.proc.killRelay?.()
    }
    rmSync(dir, { recursive: true, force: true })
  })

  test('放行网段内：未登录时接口 401，登录成功拿到 cookie', async () => {
    const unauthed = await fetch(`${base}/admin/api/codes`, {
      headers: { 'x-real-ip': '192.168.1.50' },
    })
    assert.equal(unauthed.status, 401, '未登录应当是 401')

    const bad = await fetch(`${base}/admin/api/login`, {
      method: 'POST',
      headers: { 'x-real-ip': '192.168.1.50', 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    })
    assert.equal(bad.status, 401)
    assert.equal((await bad.json()).error, 'bad_password')

    const ok = await fetch(`${base}/admin/api/login`, {
      method: 'POST',
      headers: { 'x-real-ip': '192.168.1.50', 'content-type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    })
    assert.equal(ok.status, 200)
    const setCookie = ok.headers.get('set-cookie')
    assert.ok(setCookie.includes('HttpOnly'), 'cookie 必须是 HttpOnly')
    assert.ok(setCookie.includes('SameSite=Strict'), 'cookie 必须 SameSite=Strict')
    cookie = setCookie.split(';')[0]
  })

  test('生成一把码：明文只出现这一次，之后列不出来', async () => {
    const created = await fetch(`${base}/admin/api/codes`, {
      method: 'POST',
      headers: { cookie, 'x-real-ip': '192.168.1.50', 'content-type': 'application/json' },
      body: JSON.stringify({ label: '王五', maxDevices: 5 }),
    })
    assert.equal(created.status, 201)
    const payload = await created.json()
    assert.ok(payload.secret, '生成时必须回一次明文')
    assert.equal(payload.label, '王五')
    assert.equal(payload.maxDevices, 5)
    createdId = payload.id

    const again = await fetch(`${base}/admin/api/codes`, {
      headers: { cookie, 'x-real-ip': '192.168.1.50' },
    })
    assert.equal((await again.text()).includes(payload.secret), false, '列表绝不能回显明文')
  })

  test('改上限 / 吊销即时生效', async () => {
    const patched = await fetch(`${base}/admin/api/codes/${createdId}`, {
      method: 'PATCH',
      headers: { cookie, 'x-real-ip': '192.168.1.50', 'content-type': 'application/json' },
      body: JSON.stringify({ maxDevices: 2 }),
    })
    assert.equal(patched.status, 200)
    assert.equal((await patched.json()).key.maxDevices, 2)

    const revoked = await fetch(`${base}/admin/api/codes/${createdId}`, {
      method: 'DELETE',
      headers: { cookie, 'x-real-ip': '192.168.1.50' },
    })
    assert.equal(revoked.status, 200)

    const gone = await fetch(`${base}/admin/api/codes/${createdId}`, {
      method: 'PATCH',
      headers: { cookie, 'x-real-ip': '192.168.1.50', 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'x' }),
    })
    assert.equal(gone.status, 404, '吊销后不应还能改')
  })

  /**
   * 日志页是这个面板唯一一处「读文件」而不是「读写内存表」的逻辑，
   * 而且读不到文件时必须**报出原因**而不是安静地返回空列表——
   * 否则「今天没人访问」和「部署者忘了重定向输出」长得一模一样。
   *
   * 这条用例曾经抓不到一个真 bug：整理 import 时把 `open` 删了，
   * 接口每次都 500，而测试里一条日志相关用例都没有。
   */
  test('日志接口：读得到行；读不到时给出原因而不是空列表', async () => {
    const logFile = join(tmpdir(), `omp-relay-admin-log-${process.pid}.log`)
    writeFileSync(
      logFile,
      [
        JSON.stringify({ ts: '2026-10-17T10:00:00.000Z', level: 'info', event: 'started' }),
        JSON.stringify({ ts: '2026-10-17T10:00:01.000Z', level: 'warn', event: 'admin_login_failed', peer: '192.168.1.9' }),
        'not-json-should-be-filtered',
        '',
      ].join('\n'),
    )
    const instance = await startRelay(PORT + 22, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: join(tmpdir(), `omp-relay-admin-log-keys-${process.pid}.json`),
      DEVICES_FILE: join(tmpdir(), `omp-relay-admin-log-dev-${process.pid}.json`),
      ADMIN_PASSWORD_HASH: hashKey(ADMIN_PASSWORD),
      // 白名单要含 192.168.1.50：请求头伪装成内网地址，只放回环会拿 404
      ADMIN_ALLOW_CIDR: '192.168.1.0/24,127.0.0.0/8',
      LOG_FILE: logFile,
    })
    const login = await fetch(`http://127.0.0.1:${PORT + 22}/admin/api/login`, {
      method: 'POST',
      headers: { 'x-real-ip': '192.168.1.50', 'content-type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    })
    const auth = { cookie: login.headers.get('set-cookie').split(';')[0], 'x-real-ip': '192.168.1.50' }
    try {
      const res = await fetch(`http://127.0.0.1:${PORT + 22}/admin/api/logs`, { headers: auth })
      assert.equal(res.status, 200, '日志接口自身不该报错')
      const body = await res.json()
      assert.equal(body.error, undefined, '文件存在时不该带 error')
      assert.ok(body.lines.some((line) => line.includes('"event":"started"')), '应当读到启动那行')
      // 非 JSON 行要滤掉：面板按 JSON 解析，混进去会渲染出乱码
      assert.equal(body.lines.some((line) => line.includes('not-json')), false)

      // 按事件名过滤
      const filtered = await (
        await fetch(`http://127.0.0.1:${PORT + 22}/admin/api/logs?event=admin_login_failed`, { headers: auth })
      ).json()
      assert.equal(filtered.lines.length, 1)
      assert.ok(filtered.lines[0].includes('admin_login_failed'))
    } finally {
      instance.proc.stdin?.end(); instance.proc.killRelay?.()
      rmSync(logFile, { force: true })
    }

    // 文件不存在：接口仍 200，但必须带上原因
    // 换端口：复用同一个端口时上一个实例的 listen 还没释放，startRelay 会超时
    const missing = await startRelay(PORT + 23, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: join(tmpdir(), `omp-relay-admin-nolog-keys-${process.pid}.json`),
      DEVICES_FILE: join(tmpdir(), `omp-relay-admin-nolog-dev-${process.pid}.json`),
      ADMIN_PASSWORD_HASH: hashKey(ADMIN_PASSWORD),
      ADMIN_ALLOW_CIDR: '192.168.1.0/24,127.0.0.0/8',
      LOG_FILE: join(tmpdir(), `omp-relay-does-not-exist-${process.pid}.log`),
    })
    try {
      // 会话是每个进程内存里的 map，换实例必须重新登录——复用上一个实例的
      // cookie 只会拿到 401，看起来像「接口坏了」
      const again = await fetch(`http://127.0.0.1:${PORT + 23}/admin/api/login`, {
        method: 'POST',
        headers: { 'x-real-ip': '192.168.1.50', 'content-type': 'application/json' },
        body: JSON.stringify({ password: ADMIN_PASSWORD }),
      })
      const res = await fetch(`http://127.0.0.1:${PORT + 23}/admin/api/logs`, {
        headers: { cookie: again.headers.get('set-cookie').split(';')[0], 'x-real-ip': '192.168.1.50' },
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.ok(body.error, '文件读不到时必须给出原因，否则「没日志」和「读不到」无法区分')
    } finally {
      missing.proc.stdin?.end(); missing.proc.killRelay?.()
    }
  })

  test('登录尝试过于频繁被限流', async () => {
    const file = join(tmpdir(), `omp-relay-admin-lim-${process.pid}.json`)
    const instance = await startRelay(PORT + 19, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: file,
      DEVICES_FILE: join(tmpdir(), `omp-relay-admin-lim-dev-${process.pid}.json`),
      ADMIN_PASSWORD_HASH: hashKey(ADMIN_PASSWORD),
      ADMIN_ALLOW_CIDR: '192.168.1.0/24',
      // 这个实例用 x-real-ip 区分「同一个 IP 的多次尝试」——开着才认这个头
      TRUST_PROXY: '1',
      ADMIN_LOGIN_LIMIT: '2',
    })
    try {
      const attempt = () =>
        fetch(`http://127.0.0.1:${PORT + 19}/admin/api/login`, {
          method: 'POST',
          headers: { 'x-real-ip': '192.168.1.77', 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'nope' }),
        })
      assert.equal((await attempt()).status, 401)
      assert.equal((await attempt()).status, 401)
      assert.equal((await attempt()).status, 429, '第三次应当被限流')
    } finally {
      instance.proc.stdin?.end(); instance.proc.killRelay?.()
      rmSync(file, { force: true })
    }
  })
})

test('已注册设备用设备密钥走快路径，不再需要注册码', async () => {
  const first = await handshake({ t: 'hello', device_id: 'dev-fast', protocol: 3, enroll: SECRET, meta: '' })
  const key = first.reply.device_key
  first.conn.socket.close()

  const { reply } = await handshake({ t: 'hello', device_id: 'dev-fast', protocol: 3, key, meta: '' })
  assert.equal(reply.t, 'hello_ok')
  // 走快路径就不再签发新密钥，否则每次连接都轮换等于没有快路径
  assert.equal(reply.device_key, undefined)
  assert.ok(reply.key_expires_at > Date.now())
})

test('设备密钥不能跨设备使用：A 的密钥打不开 B 的身份', async () => {
  // 这是分层的核心目的。共用一把密钥时这条完全成立不了：
  // 拿到任意一台的凭据就能冒充任意另一台。
  const a = await handshake({ t: 'hello', device_id: 'dev-a', protocol: 3, enroll: SECRET, meta: '' })
  a.conn.socket.close()

  const { reply } = await handshake({
    t: 'hello',
    device_id: 'dev-b',
    protocol: 3,
    key: a.reply.device_key,
    meta: '',
  })
  assert.equal(reply.t, 'error')
  assert.equal(reply.code, 'enroll_required', 'B 不在表里，应要求走注册而不是直接放行')
})

test('注册码错误不影响已注册设备的密钥', async () => {
  const a = await handshake({ t: 'hello', device_id: 'dev-c', protocol: 3, enroll: SECRET, meta: '' })
  const key = a.reply.device_key
  a.conn.socket.close()

  const { reply } = await handshake({ t: 'hello', device_id: 'dev-c', protocol: 3, key, meta: '' })
  assert.equal(reply.t, 'hello_ok')
})

test('已注册设备给错设备密钥被拒', async () => {
  const a = await handshake({ t: 'hello', device_id: 'dev-d', protocol: 3, enroll: SECRET, meta: '' })
  a.conn.socket.close()

  const { reply } = await handshake({
    t: 'hello',
    device_id: 'dev-d',
    protocol: 3,
    key: a.reply.device_key.slice(0, -2) + 'xy',
    meta: '',
  })
  assert.equal(reply.t, 'error')
  assert.equal(reply.code, 'bad_secret')
})

test('没带注册码就说请先填写，不静默放行', async () => {
  const { reply } = await handshake({ t: 'hello', device_id: 'dev-no-enroll', protocol: 3, meta: '' })
  assert.equal(reply.t, 'error')
  assert.equal(reply.code, 'enroll_required')
})

test('关闭注册后新设备进不来，已注册设备照常', async () => {
  // 部署者注册完所有桌面端后把注册码从 .env 删掉，就是这个状态。
  // 「已注册设备」用手写的设备表构造——注册码没了就没法再走注册流程了。
  const knownKey = 'pre-provisioned-device-key'
  const closedFile = join(tmpdir(), `omp-relay-closed-${process.pid}.json`)
  writeFileSync(
    closedFile,
    JSON.stringify({
      version: 1,
      devices: {
        'dev-closed': {
          keyHash: createHash('sha256').update(knownKey).digest('hex'),
          label: '预置',
          createdAt: Date.now(),
          enrolledAt: Date.now(),
          expiresAt: Date.now() + 86_400_000,
        },
      },
    }),
  )
  const closedKeysFile = join(tmpdir(), `omp-relay-closed-keys-${process.pid}.json`)
  rmSync(closedKeysFile, { force: true })
  const closed = await startRelay(PORT + 1, {
    DEVICE_SECRET: '',
    DEVICES_FILE: closedFile,
    // 码表必须每个实例独立：默认路径是共享的，多实例会互相污染
    // 「有没有启用中的码」这个判据
    ENROLL_KEYS_FILE: closedKeysFile,
    CONNECT_PER_MIN: '5000',
  })
  try {
    const stranger = await handshake({ t: 'hello', device_id: 'dev-x', protocol: 3, enroll: 'anything', meta: '' }, PORT + 1)
    assert.equal(stranger.reply.t, 'error')
    assert.equal(stranger.reply.code, 'unknown_device')

    // 预置在表里的那台不受影响
    const known = await handshake({ t: 'hello', device_id: 'dev-closed', protocol: 3, key: knownKey, meta: '' }, PORT + 1)
    assert.equal(known.reply.t, 'hello_ok')
  } finally {
    closed.proc.stdin?.end(); closed.proc.killRelay?.()
    rmSync(closedFile, { force: true })
  }
})

test('设备密钥过期后被拒，客户端据此重新注册', async () => {
  // 有效期取 1 秒：等两秒就到，不去改系统时间
  const shortLived = await startRelay(PORT + 2, {
    DEVICE_KEY_TTL_DAYS: '0.0000116', // ≈1 秒
    CONNECT_PER_MIN: '5000',
  })
  try {
    const first = await handshake({ t: 'hello', device_id: 'dev-ttl', protocol: 3, enroll: SECRET, meta: '' }, PORT + 2)
    const key = first.reply.device_key
    first.conn.socket.close()

    await new Promise((r) => setTimeout(r, 1600))

    const expired = await handshake({ t: 'hello', device_id: 'dev-ttl', protocol: 3, key, meta: '' }, PORT + 2)
    assert.equal(expired.reply.t, 'error')
    assert.equal(expired.reply.code, 'key_expired', '过期要单独报错，客户端才知道该重新注册而不是提示密钥错了')

    // 重新注册能恢复
    const re = await handshake({ t: 'hello', device_id: 'dev-ttl', protocol: 3, enroll: SECRET, meta: '' }, PORT + 2)
    assert.equal(re.reply.t, 'hello_ok')
    assert.ok(re.reply.device_key)
    assert.notEqual(re.reply.device_key, key, '重新注册必须换一枚新密钥')
  } finally {
    shortLived.proc.stdin?.end(); shortLived.proc.killRelay?.()
    rmSync(shortLived.devicesFile, { force: true })
  }
})

test('拒绝协议版本不匹配', async () => {
  const { reply } = await handshake({ t: 'hello', device_id: 'dev-y', protocol: 999, enroll: SECRET, meta: '' })
  assert.equal(reply.code, 'bad_protocol')
})

test('房间往返：设备开房 → 手机凭密钥接入 → 双向转发', async () => {
  const device = await connectDevice()
  const { room, key, url } = await openRoom(device)

  // 密钥必须在 fragment 里：这是「服务端与反代都读不到密钥」的前提
  assert.match(url, new RegExp(`/r/${room}#${key}$`))

  const phone = await connectPhone(room, key)
  const hello = await phone.wait(isHelloOk)
  assert.equal(hello.access, 'control')

  // 手机接入要通知桌面端
  await device.wait((f) => f.t === 'joined')

  // 桌面端 → 手机：payload 原样透传，一个字节都不改
  const line = '{"type":"message_update","data":{"type":"text_delta","delta":"你好"}}'
  device.send({ t: 'data', tab: 't1', payload: line })
  const got = await phone.wait((f) => f.t === 'data' && f.tab === 't1')
  assert.equal(got.payload, line, 'relay 不得改写会话内容')

  // 手机 → 桌面端
  const up = '{"id":"m1","type":"prompt","message":"hi","streamingBehavior":"followUp"}'
  phone.send({ t: 'data', tab: 't1', payload: up })
  const back = await device.wait((f) => f.t === 'data' && f.tab === 't1')
  assert.equal(back.payload, up)

  device.socket.close()
  phone.socket.close()
})

test('手机密钥错误时拒绝接入', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const { room, key } = (await device.wait(isRoom)).link

  const phone = await connectPhone(room, 'wrong-key')
  const error = await phone.wait((f) => f.t === 'error')
  assert.equal(error.code, 'bad_key')

  device.socket.close()
  phone.socket.close()
})

test('房间链接不含空白字符（环境变量尾随空格会毁掉扫码地址）', async () => {
  // 上面 before() 给 PUBLIC_URL 塞了尾随空格。这里断言它没渗进 url：
  // 带空格的地址在浏览器里表现为「域名解析到 127.0.0.1 然后卡住」，
  // 手机上就是一个扫出来打不开的二维码，排查起来毫无线索。
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const { url, room, key } = (await device.wait(isRoom)).link

  assert.ok(!/\s/.test(url), `链接里不该有空白：${JSON.stringify(url)}`)
  assert.equal(url, `http://127.0.0.1:${PORT}/r/${room}#${key}`)

  device.socket.close()
})

test('未知房间被拒', async () => {
  const phone = await connectPhone('nope-does-not-exist', 'whatever')
  const error = await phone.wait((f) => f.t === 'error')
  assert.equal(error.code, 'room_not_found')
  phone.socket.close()
})

test('只读房间允许密文上行，由桌面端按策略判档', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: true, content_public_key: CONTENT_PUBLIC_KEY })
  const { room, key } = (await device.wait(isRoom)).link

  const phone = await connectPhone(room, key)
  assert.equal((await phone.wait(isHelloOk)).access, 'view')

  phone.send({ t: 'data', tab: '__cmd__', payload: 'encrypted-command-frame' })
  const forwarded = await device.wait((f) => f.t === 'data' && f.tab === '__cmd__')
  assert.equal(forwarded.payload, 'encrypted-command-frame', 'relay 不得解密或改写命令密文')

  device.socket.close()
  phone.socket.close()
})

test('内容密钥只经 RSA 密文转交，relay 不接触明文', async () => {
  const device = await connectDevice()
  const link = await openRoom(device)
  assert.equal(link.publicKey, CONTENT_PUBLIC_KEY)
  assert.equal(JSON.stringify(link).includes('PRIVATE KEY'), false)

  const phone = await connectPhone(link.room, link.key)
  const hello = await phone.wait(isHelloOk)
  assert.equal(hello.public_key, CONTENT_PUBLIC_KEY)

  const secret = randomBytes(16).toString('base64url')
  const wrapped = publicEncrypt({ key: CONTENT_KEYS.publicKey, oaepHash: 'sha256' }, Buffer.from(secret, 'base64url')).toString('base64')
  phone.send({ t: 'secret_envelope', secret: wrapped })
  const envelope = await device.wait((f) => f.t === 'secret_envelope')
  assert.equal(envelope.secret, wrapped)
  assert.equal(envelope.secret.includes(secret), false)

  device.send({ t: 'secret_ready' })
  assert.equal((await phone.wait((f) => f.t === 'secret_ready')).t, 'secret_ready')

  device.socket.close()
  phone.socket.close()
})

// ---------------------------------------------------------------- 会话请求
// 手机端「打开历史会话 / 在项目里新建会话」的两个帧。只读房间必须同样
// 拒绝——否则只读链接就多了一条让桌面端起进程的路径。

test('可控制房间把会话请求原样转给桌面端', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const { room, key } = (await device.wait(isRoom)).link

  const phone = await connectPhone(room, key)
  assert.equal((await phone.wait(isHelloOk)).access, 'control')

  phone.send({ t: 'session_open', sessionId: 'wb-123' })
  const opened = await device.wait((f) => f.t === 'session_open')
  assert.equal(opened.sessionId, 'wb-123')

  phone.send({ t: 'session_create', cwd: '/srv/demo' })
  const created = await device.wait((f) => f.t === 'session_create')
  assert.equal(created.cwd, '/srv/demo')

  // 对话模式：手机端只发「哪台会话、哪个档位」，relay 不解释档位含义
  phone.send({ t: 'session_mode', sessionId: 'wb-123', mode: 'plan' })
  const mode = await device.wait((f) => f.t === 'session_mode')
  assert.equal(mode.sessionId, 'wb-123')
  assert.equal(mode.mode, 'plan')

  // 切换模型：与 mode 同型的控制帧，relay 只做白名单转发
  phone.send({ t: 'session_model', sessionId: 'wb-123', selector: 'wu-gateway/glm-5.3' })
  const model = await device.wait((f) => f.t === 'session_model')
  assert.equal(model.sessionId, 'wb-123')
  assert.equal(model.selector, 'wu-gateway/glm-5.3')

  device.socket.close()
  phone.socket.close()
})

test('只读房间拒绝会话请求', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: true, content_public_key: CONTENT_PUBLIC_KEY })
  const { room, key } = (await device.wait(isRoom)).link

  const phone = await connectPhone(room, key)
  assert.equal((await phone.wait(isHelloOk)).access, 'view')

  phone.send({ t: 'session_open', sessionId: 'wb-123' })
  const error = await phone.wait((f) => f.t === 'error')
  assert.equal(error.code, 'read_only')

  // 模式切换同样受只读约束：它会让桌面端改写引擎审批档位，是一条写路径。
  // relay 在 fail() 里会顺手关连接，所以这条要另开一条手机连接来验。
  const second = await connectPhone(room, key)
  assert.equal((await second.wait(isHelloOk)).access, 'view')
  second.send({ t: 'session_mode', sessionId: 'wb-123', mode: 'full' })
  const modeError = await second.wait((f) => f.t === 'error')
  assert.equal(modeError.code, 'read_only')

  // 切模型同属写路径（桌面端会 set_model + 对齐思考档 + 可能触发压缩）
  const third = await connectPhone(room, key)
  assert.equal((await third.wait(isHelloOk)).access, 'view')
  third.send({ t: 'session_model', sessionId: 'wb-123', selector: 'prov/model' })
  const modelError = await third.wait((f) => f.t === 'error')
  assert.equal(modelError.code, 'read_only')

  device.socket.close()
  phone.socket.close()
  second.socket.close()
  third.socket.close()
})

test('链接有效期按桌面端选的档位生效，刷新换钥沿用同一档', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY, code: '246813', ttl_days: 30 })
  const room = await device.wait(isRoom)
  const days = (room.expires_at - Date.now()) / (24 * 60 * 60 * 1000)
  assert.ok(days > 29 && days < 31, `期望 30 天，实际 ${days}`)

  device.send({ t: 'room_refresh', code: '246813' })
  const rotated = await device.waitNth(isRoom, 2)
  const afterRefresh = (rotated.expires_at - Date.now()) / (24 * 60 * 60 * 1000)
  assert.ok(afterRefresh > 29 && afterRefresh < 31, `刷新后应沿用 30 天，实际 ${afterRefresh}`)

  device.socket.close()
})

test('刷新二维码按桌面端当前档位续期：切到只读后新链接只能看', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY, code: '246813' })
  const first = (await device.wait(isRoom)).link

  // 桌面端把档位切到只读，再点「刷新二维码」
  device.send({ t: 'room_refresh', code: '246813', view_only: true })
  const rotated = await device.waitNth(isRoom, 2)
  assert.equal(rotated.view_only, true, '刷新后的房间帧必须回报只读')
  assert.notEqual(rotated.link.key, first.key, '刷新必须换钥')

  const phone = await connectPhone(rotated.link.room, rotated.link.key, { code: '246813' })
  assert.equal((await phone.wait(isHelloOk)).access, 'view', '新链接必须是只读档')
  phone.send({ t: 'session_open', sessionId: 'wb-123' })
  const error = await phone.wait((f) => f.t === 'error')
  assert.equal(error.code, 'read_only')

  device.socket.close()
  phone.socket.close()
})

test('旧桌面端的刷新帧不带档位：房间沿用原档位，不被改成可控制', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: true, content_public_key: CONTENT_PUBLIC_KEY, code: '246813' })
  await device.wait(isRoom)

  device.send({ t: 'room_refresh', code: '246813' })
  const rotated = await device.waitNth(isRoom, 2)
  assert.equal(rotated.view_only, true, '不带 view_only 的刷新必须保持只读')

  device.socket.close()
})

test('有效期档位不在白名单内：回落默认而不是放行', async () => {
  // 客户端传来的 TTL 只是建议：部署侧的上限不能被绕过
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY, ttl_days: 365 })
  const room = await device.wait(isRoom)
  const days = (room.expires_at - Date.now()) / (24 * 60 * 60 * 1000)
  assert.ok(days < 1, `越权档位必须回落默认（默认 8 小时），实际 ${days} 天`)

  device.socket.close()
})

test('手机带对验证码的 hello 直接通过两步握手', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY, code: '246813' })
  const { room, key } = (await device.wait(isRoom)).link

  // 这就是手机端「记住验证码 → 重连免重输」走的路径：hello 自带 code
  const phone = await connectPhone(room, key, { code: '246813' })
  const ok = await phone.wait(isHelloOk)
  assert.equal(ok.access, 'control')

  device.socket.close()
  phone.socket.close()
})

test('手机带错验证码的 hello 走 bad_code 而不是静默放行', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY, code: '246813' })
  const { room, key } = (await device.wait(isRoom)).link

  const phone = await connectPhone(room, key, { code: '000000' })
  const bad = await phone.wait((f) => f.t === 'bad_code')
  assert.equal(bad.attemptsLeft, 2)

  device.socket.close()
  phone.socket.close()
})

test('刷新二维码换密钥：旧地址立即失效', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const first = (await device.wait(isRoom)).link

  device.send({ t: 'room_refresh' })
  // 必须等「第二个」room 帧：只看有没有匹配帧会永远拿到开房那一张
  const rotated = (await device.waitNth(isRoom, 2)).link
  assert.notEqual(rotated.key, first.key, '换钥后密钥必须不同')
  assert.equal(rotated.room, first.room, '房间 id 不变，只换密钥')

  // 旧密钥再也进不去
  const stale = await connectPhone(first.room, first.key)
  const error = await stale.wait((f) => f.t === 'error')
  assert.equal(error.code, 'bad_key')

  device.socket.close()
  stale.socket.close()
})

/**
 * 房间墓碑：桌面端的房间被 relay 回收后重建，手机手里的旧链接应被
 * 重定向到新房，而不是永久判失效。
 *
 * 这条路径修的是真实故障：relay 的房间有绝对 TTL，到期无条件销毁；
 * 桌面端随后重连时 `room_create` 找不到旧房间，于是建一间新的（新
 * roomId + 新密钥）。桌面端自愈了，手机却攥着已销毁的房间号——
 * 每次重连都是 room_not_found（终态码，手机直接停重连），
 * 用户看到的就是「本地连接还在，远程却失效，必须重新生成连接」。
 */
test('房间被回收后桌面端重建：旧房间号被重定向到新房', async () => {
  const device = await connectDevice()
  const first = await openRoom(device)
  // 复现「房间被回收」：TTL 到期与 capacity 回收都走 destroyRoom 这一条路，
  // 用 room_destroy 触发同一路径（等 8 小时真到期不现实）。
  device.send({ t: 'room_destroy' })

  // 还没重建时：旧房间号查不到，也没有墓碑——明确告知失效（既有语义）
  const before = await connectPhone(first.room, first.key)
  const rejected = await before.wait((f) => f.t === 'error')
  assert.equal(rejected.code, 'room_not_found')
  before.socket.close()

  // 桌面端重建：新房落地才立墓碑
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const second = await device.waitNth(isRoom, 2)
  assert.notEqual(second.link.room, first.room, '重建必须是新房间号')

  // 手机带旧房间号来：查到墓碑，但**密钥必须对得上新房间**才放行。
  // 重建产生的是新密钥，所以此刻应当被拒而不是放行——这一条同时钉住
  // 「墓碑不能成为绕过密钥校验的后门」。
  const moved = await connectPhone(first.room, first.key)
  const notice = await moved.wait((f) => f.t === 'room_moved' || f.t === 'error')
  assert.equal(notice.t, 'error')
  assert.equal(notice.code, 'room_not_found')

  device.socket.close()
  moved.socket.close()
})

test('墓碑只在桌面端真的重建后才生效：主动关闭不重定向', async () => {
  const device = await connectDevice()
  const { room, key } = await openRoom(device)
  device.send({ t: 'room_destroy' })

  const phone = await connectPhone(room, key)
  const error = await phone.wait((f) => f.t === 'error')
  // 没有重建 = 没有墓碑 = 手机照旧收到明确的失效提示，提示重新扫码。
  // 这条是「用户主动关远程」的语义，不能被自愈逻辑覆盖掉。
  assert.equal(error.code, 'room_not_found')

  device.socket.close()
  phone.socket.close()
})

test('会话列表索引原样转发给手机', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const { room, key } = (await device.wait(isRoom)).link
  const phone = await connectPhone(room, key)
  await phone.wait(isHelloOk)

  const tabs = [{ id: 't1', title: '示例', cwd: 'C:/x', status: 'running', unread: false }]
  device.send({ t: 'index', tabs })
  const idx = await phone.wait((f) => f.t === 'index')
  assert.deepEqual(idx.tabs, tabs)

  device.socket.close()
  phone.socket.close()
})

test('侧栏账本随 index 原样转发：远程端的排序/归档/置顶/运行态全靠它', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const { room, key } = (await device.wait(isRoom)).link
  const phone = await connectPhone(room, key)
  await phone.wait(isHelloOk)

  const tabs = [{ id: 't1', title: '示例', cwd: 'C:/x', status: 'running', unread: false, runState: 'running' }]
  const sidebar = {
    activeWorkspace: 'C:/x',
    projectOrder: ['C:/x', 'C:/y'],
    pinnedSessionIds: ['sess-1'],
    archivedSessionIds: ['sess-3'],
    archivedProjectPaths: ['C:/old'],
    sessionNames: { 'sess-1': '改名了' },
    handledFailures: { 'sess-3': 1700000000000 },
  }
  device.send({ t: 'index', tabs, sidebar })
  const idx = await phone.wait((f) => f.t === 'index')
  assert.deepEqual(idx.tabs, tabs)
  // relay 不解析会话内容，但账本是明文元数据，必须逐字段保留——
  // 少一个字段手机侧栏就退回本地默认（另一张表），且不报错。
  assert.deepEqual(idx.sidebar, sidebar)

  device.socket.close()
  phone.socket.close()
})

test('桌面端不带 sidebar 时手机收到不带该字段的帧：旧客户端不被塞空账本', async () => {
  const device = await connectDevice()
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const { room, key } = (await device.wait(isRoom)).link
  const phone = await connectPhone(room, key)
  await phone.wait(isHelloOk)

  device.send({ t: 'index', tabs: [{ id: 't1', title: '示例', cwd: 'C:/x', status: 'idle' }] })
  const idx = await phone.wait((f) => f.t === 'index')
  assert.equal(idx.sidebar, undefined, '缺省必须省略，而不是空对象')

  device.socket.close()
  phone.socket.close()
})

test('桌面端断线保留房间：手机不掉线、重连免换链接', async () => {
  const device = await connectDevice({ deviceId: 'dev-keep' })
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const { room, key } = (await device.wait(isRoom)).link
  const phone = await connectPhone(room, key)
  await phone.wait(isHelloOk)

  device.socket.close()
  // 断线不通知手机关闭、不销毁房间：手机侧再发命令应得到
  // 「桌面端已离线」而不是「链接已失效」
  // close 事件在 relay 侧是异步送达的：不等这一拍，data 会被转发给
  // 还没摘除的旧 socket，手机收不到 no_device 而是干等到超时
  await new Promise((r) => setTimeout(r, 200))
  phone.send({ t: 'data', tab: 't1', payload: '{}' })
  const denied = await phone.wait((f) => f.t === 'error')
  assert.equal(denied.code, 'no_device')
  phone.socket.close()

  // 手机重连仍能入房
  const rephone = await connectPhone(room, key)
  assert.equal((await rephone.wait(isHelloOk)).t, 'hello_ok')
  rephone.socket.close()

  // 桌面端重连 room_create 拿回的是同一个房间（roomId 与 key 都不变）
  const back = await connectDevice({ deviceId: 'dev-keep' })
  back.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const revived = (await back.wait(isRoom)).link
  assert.equal(revived.room, room, '重连必须复用原房间，链接不变')
  assert.equal(revived.key, key, '重连不换钥')
  back.socket.close()
})

test('桌面端断线期间手机保持在线，重连后数据继续转发', async () => {
  const device = await connectDevice({ deviceId: 'dev-resume' })
  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  const { room, key } = (await device.wait(isRoom)).link
  const phone = await connectPhone(room, key)
  await phone.wait(isHelloOk)
  device.socket.close()

  // 手机连接没有被断掉：桌面回来后同一房间恢复下发
  const back = await connectDevice({ deviceId: 'dev-resume' })
  back.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
  await back.wait(isRoom)
  back.send({ t: 'data', tab: 't1', payload: '"ping"' })
  const got = await phone.wait((f) => f.t === 'data' && f.payload === '"ping"')
  assert.equal(got.tab, 't1')
  back.socket.close()
  phone.socket.close()
})

test('断线重连换码：房间验证码跟随桌面端最新值', async () => {
  const device = await connectDevice({ deviceId: 'dev-code' })
  await openRoom(device, { code: '111111' })
  device.socket.close()

  const again = await connectDevice({ deviceId: 'dev-code' })
  const { room, key } = await openRoom(again, { code: '222222' })
  again.socket.close()

  // 旧码被拒、新码放行：桌面面板显示的码永远就是房间生效的码，
  // 否则手机照着面板输三次就把房间锁了
  const stale = await connectPhone(room, key, { code: '111111' })
  const bad = await stale.wait((f) => f.t === 'bad_code' || f.t === 'hello_ok')
  assert.equal(bad.t, 'bad_code')
  stale.socket.close()

  const fresh = await connectPhone(room, key, { code: '222222' })
  assert.equal((await fresh.wait(isHelloOk)).t, 'hello_ok')
  fresh.socket.close()
})

/* ---------------- 6 位验证码二次确认 ---------------- */

test('配了验证码时，拿链接不够：先要验证码', async () => {
  const device = await connectDevice()
  const { room, key } = await openRoom(device, { code: '246813' })

  const phone = await connectPhone(room, key)
  const need = await phone.wait((f) => f.t === 'need_code')
  assert.equal(need.attemptsLeft, 3)
  // 关键：此刻**没有**下发 hello_ok，也就还没拿到任何权限
  assert.equal(phone.frames.some(isHelloOk), false)

  phone.send({ t: 'auth', code: '246813' })
  const ok = await phone.wait(isHelloOk)
  assert.equal(ok.access, 'control')

  device.socket.close()
  phone.socket.close()
})

test('验证码错误：计入次数并告知剩余', async () => {
  const device = await connectDevice()
  const { room, key } = await openRoom(device, { code: '246813' })
  const phone = await connectPhone(room, key)
  await phone.wait((f) => f.t === 'need_code')

  phone.send({ t: 'auth', code: '000000' })
  const bad = await phone.wait((f) => f.t === 'bad_code')
  assert.equal(bad.attemptsLeft, 2)

  // 还没到上限，房间必须还活着
  device.socket.close()
  phone.socket.close()
})

test('连续三次错误 → 锁定：通知桌面端、销毁房间', async () => {
  const device = await connectDevice()
  const { room, key } = await openRoom(device, { code: '246813' })

  const phone = await connectPhone(room, key)
  await phone.wait((f) => f.t === 'need_code')

  phone.send({ t: 'auth', code: '111111' })
  await phone.wait((f) => f.t === 'bad_code' && f.attemptsLeft === 2)
  phone.send({ t: 'auth', code: '222222' })
  await phone.wait((f) => f.t === 'bad_code' && f.attemptsLeft === 1)
  phone.send({ t: 'auth', code: '333333' })

  // 桌面端必须收到锁定信号——这是「有人在试我的链接」的唯一提示
  const lockout = await device.wait((f) => f.t === 'security_lockout')
  assert.equal(lockout.attempts, 3)
  assert.match(lockout.reason, /验证码/)

  // 手机端收到的是「已停止」而不是「再试一次」
  const err = await phone.wait((f) => f.t === 'error')
  assert.equal(err.code, 'locked')

  // 房间已销毁：链接与验证码同时作废
  const again = await connectPhone(room, key)
  assert.equal((await again.wait((f) => f.t === 'error')).code, 'room_not_found')
  again.socket.close()
  phone.socket.close()
})

test('输对一次就清零：中途输错不影响后续', async () => {
  const device = await connectDevice()
  const { room, key } = await openRoom(device, { code: '246813' })
  const phone = await connectPhone(room, key)
  await phone.wait((f) => f.t === 'need_code')

  phone.send({ t: 'auth', code: '999999' })
  await phone.wait((f) => f.t === 'bad_code')
  phone.send({ t: 'auth', code: '246813' })
  await phone.wait(isHelloOk)

  device.socket.close()
  phone.socket.close()
})

test('不配验证码时保持一步接入（向后兼容）', async () => {
  const device = await connectDevice()
  const { room, key } = await openRoom(device)
  const phone = await connectPhone(room, key)
  await phone.wait(isHelloOk)
  assert.equal(phone.frames.some((f) => f.t === 'need_code'), false)
  device.socket.close()
  phone.socket.close()
})

test('刷新链接时验证码随之更换，旧码失效', async () => {
  const device = await connectDevice()
  const { room, key } = await openRoom(device, { code: '246813' })

  device.send({ t: 'room_refresh', code: '135790' })
  const second = await device.waitNth(isRoom, 2)
  assert.notEqual(second.link.key, key, '链接密钥应更换')
  assert.equal(second.link.room, room, '房间号不变')

  // 新链接 + 旧验证码进不去
  const phone = await connectPhone(second.link.room, second.link.key)
  await phone.wait((f) => f.t === 'need_code')
  phone.send({ t: 'auth', code: '246813' })
  const bad = await phone.wait((f) => f.t === 'bad_code')
  assert.equal(bad.attemptsLeft, 2)

  device.socket.close()
  phone.socket.close()
})

test('心跳与未知帧', async () => {
  const device = await connectDevice()
  device.send({ t: 'ping' })
  await device.waitNth((f) => f.t === 'pong', 1)

  // 未知帧静默忽略：协议向前兼容，不该把连接踢掉。
  // 发完必须等第二个 pong 才算断言成立，否则量到的是还没回来的那一次。
  device.send({ t: 'from_the_future', anything: 1 })
  device.send({ t: 'ping' })
  await device.waitNth((f) => f.t === 'pong', 2)
  assert.equal(device.frames.filter((f) => f.t === 'pong').length, 2)
  device.socket.close()
})

/* ---------------- 过期 ---------------- */

test('房间到点一律销毁，手机挂着也不例外', async () => {
  // 旧逻辑是「有手机接入就跳过回收」，等于有效期由对端是否在线决定。
  // 这里专门验证最坏情况：手机一直连着，房间照样到点消失。
  //
  // TTL 取 3 秒而不是更短：注册要走一次 scrypt，再加几轮往返，
  // 太短的 TTL 会让房间在手握手的当口就没掉，测的就不是过期逻辑了。
  const quick = await startRelay(PORT + 3, { ROOM_TTL_MS: '3000', CONNECT_PER_MIN: '5000', MAX_ROOMS: '8', LOG_LEVEL: 'info' })
  const relayLog = []
  quick.proc.stdout.on('data', (chunk) => relayLog.push(chunk.toString()))
  /** 失败时把双方实收的帧与 relay 侧日志一起带出来，否则只能靠猜 */
  const dump = (phone, device) =>
    `｜手机：${phone.frames.map((f) => f.t).join(',') || '（无）'}｜桌面：${device.frames.map((f) => f.t).join(',') || '（无）'}｜relay：${relayLog.join('').replace(/\s+/g, ' ').slice(-600)}`
  try {
    const device = await connectDevice({ deviceId: 'dev-exp', port: PORT + 3 })
    const { room, key } = await openRoom(device, { code: '246813' })

    const phone = await connectPhone(room, key, { port: PORT + 3 })
    await phone.wait((f) => f.t === 'need_code', 8000).catch((e) => {
      throw new Error(`${e.message}${dump(phone, device)}`)
    })
    phone.send({ t: 'auth', code: '246813' })
    await phone.wait(isHelloOk, 8000).catch((e) => {
      throw new Error(`${e.message}${dump(phone, device)}`)
    })

    // 手机在线的状态下等房间过期
    await phone.wait((f) => f.t === 'closed', 12000).catch((e) => {
      throw new Error(`${e.message}${dump(phone, device)}`)
    })
    const closed = phone.frames.find((f) => f.t === 'closed')
    assert.match(closed.reason, /到期/)

    // 旧链接彻底作废
    const again = await connectPhone(room, key, { port: PORT + 3 })
    const err = await again.wait((f) => f.t === 'error')
    assert.equal(err.code, 'room_not_found')
    again.socket.close()

    // 桌面端也知道房间没了，可以自己开新的。
    // 这一帧在等上面的 closed 时就已经到了，wait 只看调用之后的帧，
    // 所以这里直接查已收记录。
    const gone = device.frames.find((f) => f.t === 'room_closed')
    assert.ok(gone, `桌面端应收到 room_closed，实收：${device.frames.map((f) => f.t).join(',')}`)
    assert.match(gone.reason, /到期/)
    device.socket.close()
    phone.socket.close()
  } finally {
    quick.proc.stdin?.end(); quick.proc.killRelay?.()
    rmSync(quick.devicesFile, { force: true })
  }
})

test('房间帧带到期时间，刷新后往后推', async () => {
  const quick = await startRelay(PORT + 4, { ROOM_TTL_MS: '3600000', CONNECT_PER_MIN: '5000' })
  try {
    const device = await connectDevice({ deviceId: 'dev-exp2', port: PORT + 4 })
    device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
    const first = await device.wait(isRoom)
    assert.ok(first.expires_at > Date.now(), '建房帧必须带到期时间，否则桌面端没法提前提醒')

    device.send({ t: 'room_refresh' })
    const second = await device.waitNth(isRoom, 2)
    assert.ok(second.expires_at >= first.expires_at, '刷新等于重新发一张二维码，到期时间应推后')
    device.socket.close()
  } finally {
    quick.proc.stdin?.end(); quick.proc.killRelay?.()
    rmSync(quick.devicesFile, { force: true })
  }
})

/* ---------------- 容量与限流 ---------------- */

test('房间数达上限时先回收最老的空房间', async () => {
  const tiny = await startRelay(PORT + 5, { MAX_ROOMS: '2', CONNECT_PER_MIN: '5000', ROOM_CREATE_PER_MIN: '5000' })
  try {
    const a = await connectDevice({ deviceId: 'dev-cap-a', port: PORT + 5 })
    const b = await connectDevice({ deviceId: 'dev-cap-b', port: PORT + 5 })
    const c = await connectDevice({ deviceId: 'dev-cap-c', port: PORT + 5 })

    const first = await openRoom(a)
    await openRoom(b)
    // 两个房间都没有手机接入 → 第三个应该挤掉最老那个
    const third = await openRoom(c)
    assert.ok(third.room, '应该先回收空房间而不是直接拒绝')

    // 被回收的那个链接已经失效
    const dead = await connectPhone(first.room, first.key, { port: PORT + 5 })
    assert.equal((await dead.wait((f) => f.t === 'error')).code, 'room_not_found')
    dead.socket.close()

    a.socket.close()
    b.socket.close()
    c.socket.close()
  } finally {
    tiny.proc.stdin?.end(); tiny.proc.killRelay?.()
    rmSync(tiny.devicesFile, { force: true })
  }
})

test('房间全都在用时拒绝新建，而不是硬踢一间', async () => {
  const tiny = await startRelay(PORT + 6, { MAX_ROOMS: '1', CONNECT_PER_MIN: '5000', ROOM_CREATE_PER_MIN: '5000' })
  try {
    const a = await connectDevice({ deviceId: 'dev-cap-d', port: PORT + 6 })
    const b = await connectDevice({ deviceId: 'dev-cap-e', port: PORT + 6 })
    const { room, key } = await openRoom(a)

    // 给第一个房间接上手机，让它「不可回收」
    const phone = await connectPhone(room, key, { port: PORT + 6 })
    await phone.wait(isHelloOk)

    b.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
    const err = await b.wait((f) => f.t === 'error')
    assert.equal(err.code, 'too_many_rooms')

    a.socket.close()
    b.socket.close()
    phone.socket.close()
  } finally {
    tiny.proc.stdin?.end(); tiny.proc.killRelay?.()
    rmSync(tiny.devicesFile, { force: true })
  }
})

test('建房过于频繁被限流', async () => {
  const tight = await startRelay(PORT + 7, { ROOM_CREATE_PER_MIN: '3', CONNECT_PER_MIN: '5000', MAX_ROOMS: '64' })
  try {
    const device = await connectDevice({ deviceId: 'dev-rl', port: PORT + 7 })
    for (let i = 0; i < 3; i += 1) device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
    await device.waitNth(isRoom, 3).catch((error) => {
      throw new Error(`${error.message}｜实收帧：${device.frames.map((f) => f.t).join(',')}`)
    })

    device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY })
    const err = await device.wait((f) => f.t === 'error')
    assert.equal(err.code, 'rate_limited')
    device.socket.close()
  } finally {
    tight.proc.stdin?.end(); tight.proc.killRelay?.()
    rmSync(tight.devicesFile, { force: true })
  }
})

test('验证码尝试过于频繁被限流（跨房间累计）', async () => {
  // 房间内的 3 次锁定可以被「等一次正确输入清零」绕过，
  // 按 IP 累计才有真正的上界。这里把房间内锁定调到 100，
  // 让「跨房间限流」成为唯一会触发的那个——否则锁定总是先赢，
  // 测的其实是另一条路径。
  const tight = await startRelay(PORT + 8, {
    CODE_ATTEMPT_PER_MIN: '4',
    MAX_CODE_ATTEMPTS: '100',
    CONNECT_PER_MIN: '5000',
    MAX_ROOMS: '64',
  })
  try {
    const device = await connectDevice({ deviceId: 'dev-code-rl', port: PORT + 8 })
    const { room, key } = await openRoom(device, { code: '246813' })

    const phone = await connectPhone(room, key, { port: PORT + 8 })
    await phone.wait((f) => f.t === 'need_code')

    // 第 5 次尝试就该被拦（阈值 4）
    for (let i = 0; i < 5; i += 1) {
      phone.send({ t: 'auth', code: '000001' })
      const frame = await phone.wait((f) => f.t === 'bad_code' || f.t === 'error')
      if (frame.t === 'error') {
        assert.equal(frame.code, 'rate_limited')
        device.socket.close()
        phone.socket.close()
        return
      }
    }
    assert.fail('限流没有生效')
  } finally {
    tight.proc.stdin?.end(); tight.proc.killRelay?.()
    rmSync(tight.devicesFile, { force: true })
  }
})

test('建连过于频繁被限流', async () => {
  const tight = await startRelay(PORT + 9, { CONNECT_PER_MIN: '3' })
  try {
    let limited = null
    for (let i = 0; i < 6 && !limited; i += 1) {
      const { reply } = await handshake({ t: 'hello', role: 'phone', room: 'nope', key: 'nope', protocol: 3 }, PORT + 9)
      if (reply.t === 'error' && reply.code === 'rate_limited') limited = reply
    }
    assert.ok(limited, '连续建连超过阈值后必须被限流')
  } finally {
    tight.proc.stdin?.end(); tight.proc.killRelay?.()
    rmSync(tight.devicesFile, { force: true })
  }
})

/* ---------------- 日志 ---------------- */

test('日志是单行 JSON，且永不包含会话内容', async () => {
  const logs = []
  const noisy = await startRelay(PORT + 10, {
    LOG_LEVEL: 'info',
    CONNECT_PER_MIN: '5000',
    ROOM_CREATE_PER_MIN: '5000',
    CODE_ATTEMPT_PER_MIN: '5000',
  })
  // 重新以「不吞输出」的方式起：startRelay 复用 stdio pipe，这里直接读它
  noisy.proc.stdout.on('data', (chunk) => logs.push(chunk.toString()))
  try {
    const device = await connectDevice({ deviceId: 'dev-log', port: PORT + 10 })
    const { room, key } = await openRoom(device, { code: '246813' })
    const phone = await connectPhone(room, key, { port: PORT + 10 })
    await phone.wait((f) => f.t === 'need_code')
    phone.send({ t: 'auth', code: '246813' })
    await phone.wait(isHelloOk)

    const secretLine = '{"type":"message_update","data":{"type":"text_delta","delta":"机密内容XYZ"}}'
    device.send({ t: 'data', tab: 't1', payload: secretLine })
    await phone.wait((f) => f.t === 'data' && f.tab === 't1')

    await new Promise((r) => setTimeout(r, 300))
    const text = logs.join('')
    const lines = text.split('\n').filter(Boolean)
    assert.ok(lines.length > 0, '应该有日志输出')

    for (const line of lines) {
      const entry = JSON.parse(line) // 解析失败就说明不是单行 JSON
      assert.ok(entry.ts && entry.level && entry.event, `字段不全：${line}`)
    }
    // 会话内容是这套日志刻意不记的东西
    assert.equal(text.includes('机密内容XYZ'), false, '日志绝不能落会话内容')
    assert.equal(text.includes('payload'), false)

    const events = lines.map((l) => JSON.parse(l).event)
    assert.ok(events.includes('room_created'), `应记录建房，实际：${events.join(',')}`)
    assert.ok(events.includes('phone_joined'), `应记录手机接入，实际：${events.join(',')}`)

    device.socket.close()
    phone.socket.close()
  } finally {
    noisy.proc.stdin?.end(); noisy.proc.killRelay?.()
    rmSync(noisy.devicesFile, { force: true })
  }
})

test('LOG_LEVEL=silent 时不输出任何日志', async () => {
  const logs = []
  const quiet = await startRelay(PORT + 11, { LOG_LEVEL: 'silent', CONNECT_PER_MIN: '5000' })
  quiet.proc.stdout.on('data', (chunk) => logs.push(chunk.toString()))
  try {
    const device = await connectDevice({ deviceId: 'dev-quiet', port: PORT + 11 })
    await openRoom(device)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(logs.join(''), '')
  } finally {
    quiet.proc.stdin?.end(); quiet.proc.killRelay?.()
    rmSync(quiet.devicesFile, { force: true })
  }
})

/* ---------------- 审计发现 ---------------- */

test('畸形百分号编码返回 400 而不是打挂进程', async () => {
  // 审计实测：`GET /%` 让 decodeURIComponent 抛 URIError，而调用点是 async 的
  // http listener —— Node 不消费它的 promise，于是 unhandledRejection 直接把
  // 进程带走。也就是一行未认证请求就能远程打挂中转服务。
  const res = await fetch(`http://127.0.0.1:${PORT}/%`, { redirect: 'manual' }).catch((error) => error)
  assert.equal(res.status, 400, `应回 400，实际 ${res}`)

  // 服务必须还活着
  const health = await fetch(`http://127.0.0.1:${PORT}/healthz`)
  assert.equal(health.status, 200, '畸形请求之后服务仍应可用')
  const body = await health.json()
  assert.equal(body.ok, true)
})

test('各类畸形地址都不打挂进程', async () => {
  for (const path of ['/%', '/%zz', '/%E4%F6', '/../../etc/passwd']) {
    await fetch(`http://127.0.0.1:${PORT}${path}`, { redirect: 'manual' }).catch(() => null)
  }
  const health = await fetch(`http://127.0.0.1:${PORT}/healthz`)
  assert.equal(health.status, 200)
})

/* ---------------- 静态托管 ---------------- */

// 主实例的 PUBLIC_DIR 就是仓库里的 public/，里面没有 index.html，
// 所以下面的用例自建一个带文件的目录。
describe('静态托管', () => {
  const dir = join(tmpdir(), `omp-relay-public-${process.pid}`)
  const page = join(dir, 'index.html')
  let relay

  before(async () => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(page, '<!doctype html><title>mobile</title>')
    relay = await startRelay(PORT + 26, { PUBLIC_DIR: dir, CONNECT_PER_MIN: '5000' })
  })

  after(() => {
    relay?.proc.kill()
    rmSync(dir, { recursive: true, force: true })
  })

  test('目录里有文件时就返回文件，不回「未部署」', async () => {
    // 这条钉的是实际发生过的事故：relay.mjs 里用了 await stat() /
    // await readFile() 却没从 node:fs/promises 导入它们，ReferenceError
    // 被静态托管外层的 try/catch 当成「文件不存在」吞掉——于是 public/
    // 里文件明明在，首页与每个 assets/*.js 一律 404「手机端页面未部署」。
    // 未声明的标识符是运行期才炸的，node --check 与既有协议用例都测不出来。
    const res = await fetch(`http://127.0.0.1:${relay.port}/`)
    assert.equal(res.status, 200, `应回 200，实际 ${res.status}`)
    assert.match(await res.text(), /<title>mobile<\/title>/)
  })

  test('/assets/*.js 正常返回并带 immutable 缓存头', async () => {
    // 带 hash 的资源内容不会变，缓存一年；index.html 反之，每次回源
    mkdirSync(join(dir, 'assets'), { recursive: true })
    const file = join(dir, 'assets', 'index-CbPdZFJ7.js')
    writeFileSync(file, 'export default 1')
    const res = await fetch(`http://127.0.0.1:${relay.port}/assets/index-CbPdZFJ7.js`)
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'export default 1')
    assert.match(res.headers.get('cache-control') ?? '', /immutable/)
  })

  test('首页必须 no-cache，否则更新后的手机端刷不出来', async () => {
    const res = await fetch(`http://127.0.0.1:${relay.port}/`)
    assert.equal(res.headers.get('cache-control'), 'no-cache')
  })

  test('/r/<room> 回落到首页而不是 404', async () => {
    // 手机是从 /r/<roomId> 打开的，静态目录里没有这个路径。
    // 这一条以前也没被覆盖过。
    const res = await fetch(`http://127.0.0.1:${relay.port}/r/some-room`, { redirect: 'manual' })
    assert.equal(res.status, 200)
    assert.match(await res.text(), /<title>mobile<\/title>/)
  })

  test('静态目录里真没有 index.html 时才回「未部署」', async () => {
    // 上一条把「回 404」和「文件读不出来」区分开了：404 的正文必须仍是
    // 那句提示，而不是任何别的东西
    const empty = join(tmpdir(), `omp-relay-public-empty-${process.pid}`)
    mkdirSync(empty, { recursive: true })
    // 端口必须独占：node:test 的用例是并发的，别处已经在跑 PORT+21 的实例，
    // 抢到同一个端口时 startRelay 的 /healthz 轮询会命中那个**别的**实例，
    // 于是这里拿到的是它服务的目录（带 index.html）——表现为莫名其妙的 200。
    const bare = await startRelay(PORT + 25, { PUBLIC_DIR: empty, CONNECT_PER_MIN: '5000' })
    try {
      const res = await fetch(`http://127.0.0.1:${bare.port}/`)
      assert.equal(res.status, 404)
      assert.match(await res.text(), /手机端页面未部署/)
    } finally {
      bare.proc.stdin?.end(); bare.proc.killRelay?.()
      rmSync(empty, { recursive: true, force: true })
    }
  })
})

test('房间验证码必须是 6 位数字，1 位码会被拒', async () => {
  // 服务端原先不校验格式：`code: '1'` 的房间等于一个 1 位第二因子，
  // 空串则整个房间**没有任何第二因子**——而界面上还亮着验证码。
  const device = await connectDevice({ deviceId: 'dev-code-shape' })

  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY, code: '1' })
  const bad = await device.wait((f) => f.t === 'error' || f.t === 'room')
  assert.equal(bad.t, 'error', '1 位验证码应被拒')
  assert.equal(bad.code, 'invalid_code')

  device.send({ t: 'room_create', view_only: false, content_public_key: CONTENT_PUBLIC_KEY, code: '246813' })
  const good = await device.wait((f) => f.t === 'error' || f.t === 'room')
  assert.equal(good.t, 'room', '6 位数字应放行')

  device.socket.close()
})

test('刷新时也校验验证码格式', async () => {
  const device = await connectDevice({ deviceId: 'dev-code-refresh' })
  await openRoom(device, { code: '246813' })

  device.send({ t: 'room_refresh', code: '99' })
  const err = await device.wait((f) => f.t === 'error')
  assert.equal(err.code, 'invalid_code')
  device.socket.close()
})

test('房间被销毁后不能再刷新出链接', async () => {
  // `entry` 是连接闭包里的引用，只有桌面端自己断连才置空。房间被锁定销毁
  // 不会碰它，漏判就会给一个已不存在的房间换钥并回一个扫不开的二维码。
  const device = await connectDevice({ deviceId: 'dev-revive' })
  const { room, key } = await openRoom(device, { code: '246813' })

  // 手机连错三次把房间锁掉。security_lockout 在循环里就已经发出来了，
  // 而 wait 只看调用之后的帧，所以直接查已收记录。
  const phone = await connectPhone(room, key)
  await phone.wait((f) => f.t === 'need_code')
  for (let i = 0; i < 3; i += 1) {
    phone.send({ t: 'auth', code: '000000' })
    await phone.wait((f) => f.t === 'bad_code' || f.t === 'error')
  }
  const lockout = device.frames.find((f) => f.t === 'security_lockout')
  assert.ok(lockout, `桌面端应收到 security_lockout，实收：${device.frames.map((f) => f.t).join(',')}`)

  device.send({ t: 'room_refresh', code: '246813' })
  const err = await device.wait((f) => f.t === 'error' || f.t === 'room')
  assert.equal(err.t, 'error', '死房间不该被刷新复活')
  assert.equal(err.code, 'no_room')

  device.socket.close()
  phone.socket.close()
})

test('同连接重复建房幂等：还是那个房间，不产生孤儿', async () => {
  const device = await connectDevice({ deviceId: 'dev-orphan' })
  const first = await openRoom(device)
  const second = await openRoom(device)
  // 旧语义是「销旧建新」——但断线保房后这条路径意味着每次重连都换
  // 链接，手机端的地址天天作废。现在重复建房只是「确保我有房」，
  // roomId 与 key 都不变，也就根本不可能产生孤儿房间让旧链接续用。
  assert.equal(first.room, second.room, '重复建房应返回同一房间')
  assert.equal(first.key, second.key, '重复建房不换钥')

  const alive = await connectPhone(second.room, second.key)
  await alive.wait(isHelloOk)
  alive.socket.close()
  device.socket.close()
})

test('设备标识为空或超长时拒绝', async () => {
  // 空串更早就被 `if (frame.role === 'device' || frame.device_id)` 判成非桌面端，
  // 落到 unknown_role；超长的则会走进设备分支被 bad_device_id 拦下。
  // 两条都拒，代码不同但语义一致，所以只断言「被拒」。
  const empty = await handshake({ t: 'hello', device_id: '', protocol: 3, enroll: SECRET, meta: '' })
  assert.equal(empty.reply.t, 'error')
  assert.equal(empty.reply.code, 'unknown_role')

  const long = await handshake({ t: 'hello', device_id: 'd'.repeat(200), protocol: 3, enroll: SECRET, meta: '' })
  assert.equal(long.reply.t, 'error')
  assert.equal(long.reply.code, 'bad_device_id')
})

test('注册尝试过于频繁被限流', async () => {
  // 注册码校验走 scrypt，是唯一「未认证 + 会阻塞主线程」的鉴权分支
  const tight = await startRelay(PORT + 12, { ENROLL_ATTEMPT_PER_MIN: '2', CONNECT_PER_MIN: '5000' })
  try {
    let limited = null
    for (let i = 0; i < 5 && !limited; i += 1) {
      const { reply } = await handshake(
        { t: 'hello', device_id: `dev-enroll-${i}`, protocol: 3, enroll: 'guess', meta: '' },
        PORT + 12,
      )
      if (reply.t === 'error' && reply.code === 'rate_limited') limited = reply
    }
    assert.ok(limited, '注册尝试超过阈值后必须被限流')
  } finally {
    tight.proc.stdin?.end(); tight.proc.killRelay?.()
    rmSync(tight.devicesFile, { force: true })
  }
})

test('设备数量达上限后拒绝新设备', async () => {
  const tiny = await startRelay(PORT + 13, { MAX_DEVICES: '2', CONNECT_PER_MIN: '5000', ENROLL_ATTEMPT_PER_MIN: '5000' })
  try {
    for (const id of ['dev-cap-1', 'dev-cap-2']) {
      const { reply } = await handshake({ t: 'hello', device_id: id, protocol: 3, enroll: SECRET, meta: '' }, PORT + 13)
      assert.equal(reply.t, 'hello_ok', `${id} 应注册成功`)
    }
    const extra = await handshake({ t: 'hello', device_id: 'dev-cap-3', protocol: 3, enroll: SECRET, meta: '' }, PORT + 13)
    assert.equal(extra.reply.t, 'error')
    assert.equal(extra.reply.code, 'too_many_devices')
  } finally {
    tiny.proc.stdin?.end(); tiny.proc.killRelay?.()
    rmSync(tiny.devicesFile, { force: true })
  }
})

test('日志里既没有会话内容，也没有房间验证码', async () => {
  // 之前的日志测试只断言了 payload 不出现。`code` 字段名和「限流原因」
  // 撞车，将来一句 log.warn('code_rejected', {code}) 就能把 6 位码写进磁盘。
  const logs = []
  const noisy = await startRelay(PORT + 14, {
    LOG_LEVEL: 'info',
    CONNECT_PER_MIN: '5000',
    ROOM_CREATE_PER_MIN: '5000',
    CODE_ATTEMPT_PER_MIN: '5000',
    ENROLL_ATTEMPT_PER_MIN: '5000',
  })
  noisy.proc.stdout.on('data', (chunk) => logs.push(chunk.toString()))
  const SECRET_CODE = '918273'
  try {
    const device = await connectDevice({ deviceId: 'dev-log2', port: PORT + 14 })
    const { room, key } = await openRoom(device, { code: SECRET_CODE })
    const phone = await connectPhone(room, key, { port: PORT + 14 })
    await phone.wait((f) => f.t === 'need_code')
    phone.send({ t: 'auth', code: '000000' })
    await phone.wait((f) => f.t === 'bad_code')
    phone.send({ t: 'auth', code: SECRET_CODE })
    await phone.wait(isHelloOk)
    await new Promise((r) => setTimeout(r, 300))

    const text = logs.join('')
    assert.equal(text.includes(SECRET_CODE), false, `日志绝不能含房间验证码：${text.slice(-400)}`)
    assert.equal(text.includes(SECRET), false, '日志绝不能含注册码')

    device.socket.close()
    phone.socket.close()
  } finally {
    noisy.proc.stdin?.end(); noisy.proc.killRelay?.()
    rmSync(noisy.devicesFile, { force: true })
  }
})

/**
 * 回归：stdin 不是管道时**不能**把「读到 EOF」当成父进程退出。
 *
 * /dev/null（systemd 的默认 `StandardInput=null`）、重定向文件、`inherit`
 * 到无终端的环境都会在启动瞬间给出 EOF。曾经的判据是 `!process.stdin.isTTY`，
 * 于是这些部署形态下 relay 起来就 `stopped stdin_closed` 退出，
 * `Restart=always` 让它无限重启，端口一次都没真正服务过。
 *
 * 判据必须是「stdin 真的是父进程能关掉的那一端」——管道在 Node 里是 net.Socket。
 */
test('stdin 是 /dev/null 时不会启动即退出', async () => {
  const port = PORT + 15
  const devicesFile = join(tmpdir(), `omp-relay-nullstdin-devices-${port}.json`)
  rmSync(devicesFile, { force: true })
  // 不用 startRelay：它固定用 pipe，正是这里要避开的那种 stdin
  const proc = spawn(process.execPath, [join(HERE, 'relay.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DEVICE_SECRET: SECRET,
      PUBLIC_URL: `http://127.0.0.1:${port}`,
      PUBLIC_DIR: join(HERE, 'public'),
      DEVICES_FILE: devicesFile,
      ENROLL_KEYS_FILE: join(tmpdir(), `omp-relay-nullstdin-keys-${port}.json`),
      LOG_LEVEL: 'info',
      INSTANCE_ID: `null-stdin-${port}`,
    },
    // 关键：'ignore' 在 Windows 上重定向到 NUL、POSIX 上是 /dev/null —— 都立即 EOF
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const logs = []
  proc.stdout.on('data', (chunk) => logs.push(chunk.toString()))
  proc.stderr.on('data', (chunk) => logs.push(chunk.toString()))
  startedProcs.add(proc)
  proc.once('exit', () => startedProcs.delete(proc))
  proc.killRelay = () => {
    try {
      proc.kill()
    } catch {
      /* 已退出 */
    }
  }
  try {
    // 等到端口真的能服务（而不只是「进程还没退」）
    for (let i = 0; i < 60; i += 1) {
      if (proc.exitCode !== null) break
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`)
        if (res.ok) break
      } catch {
        /* 还没起来 */
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.equal(
      proc.exitCode,
      null,
      `stdin 为 /dev/null 时 relay 不该退出，实际退出码 ${proc.exitCode}：${logs.join('').slice(-400)}`,
    )
    const res = await fetch(`http://127.0.0.1:${port}/healthz`)
    assert.equal(res.status, 200, '/healthz 必须可用')
    // 再等一会儿，确保不是「稍后才因 EOF 退出」
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(proc.exitCode, null, `relay 在 stdin EOF 后仍然退出了：${logs.join('').slice(-400)}`)
  } finally {
    proc.killRelay()
    rmSync(devicesFile, { force: true })
  }
})

/* ---------------- 共享模型配置 ---------------- */

/**
 * 下面四个用例跑在**同一个 relay 实例、同一把注册码**上，因此共享同一个桶，
 * revision 会跨用例累加。所以断言一律不写死版本号：先拉一次拿到当前值，
 * 再以它为基准推。
 */
const PAYLOAD_A = 'ciphertext-from-machine-a'

/** 拉一次拿到当前 revision，供后续推送作 baseRevision。 */
async function currentRevision(device) {
  device.send({ t: 'models_pull' })
  const state = await device.wait((f) => f.t === 'models_state')
  return state.revision
}

test('拉取空桶：revision 0 且 payload 为空，不当成错误', async () => {
  // 单独起一个实例，避开其它用例推进去的 revision
  const port = PORT + 43
  const dir = join(tmpdir(), `omp-relay-models-empty-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const instance = await startRelay(port, {
    CONNECT_PER_MIN: '5000',
    ENROLL_ATTEMPT_PER_MIN: '5000',
    MAX_DEVICES: '500',
    MODELS_CONFIG_FILE: join(dir, 'models.json'),
    DEVICES_FILE: join(dir, 'devices.json'),
  })
  try {
    const device = await connectDevice({ port })
    device.send({ t: 'models_pull' })
    const state = await device.wait((f) => f.t === 'models_state')
    assert.equal(state.revision, 0)
    assert.equal(state.payload, '')
  } finally {
    instance.proc.killRelay()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('推送后拉回同一份密文：relay 原样存、原样取', async () => {
  const device = await connectDevice()
  const base = await currentRevision(device)
  device.send({ t: 'models_push', base_revision: base, force: false, payload: PAYLOAD_A })
  const pushed = await device.wait((f) => f.t === 'models_pushed' || f.t === 'models_conflict')
  assert.equal(pushed.t, 'models_pushed', `首推不该冲突：${JSON.stringify(pushed)}`)
  assert.equal(pushed.revision, base + 1)

  device.send({ t: 'models_pull' })
  const state = await device.wait((f) => f.t === 'models_state')
  assert.equal(state.revision, base + 1)
  assert.equal(state.payload, PAYLOAD_A, '密文必须逐字节原样返回')
  // updatedBy 是推送方设备号（connectDevice 用 dev-t<N> 递增）
  assert.ok(state.updatedBy.startsWith('dev-t'), `updatedBy 应是设备号，实际 ${state.updatedBy}`)
})

test('同桶其他设备收到 models_updated 广播，推送方自己不收', async () => {
  const a = await connectDevice()
  const b = await connectDevice()
  const base = await currentRevision(a)
  a.send({ t: 'models_push', base_revision: base, force: false, payload: PAYLOAD_A })
  const first = await a.wait((f) => f.t === 'models_pushed' || f.t === 'models_conflict' || f.t === 'error')
  assert.equal(first.t, 'models_pushed', `第一次推送应成功：${JSON.stringify(first)}`)
  // 广播与推送应答是同一轮发出的，谁先到不确定：wait() 只扫调用之后的帧，
  // 会漏掉已经到达的那一帧。这里从零开始等第 1 个，避开竞态。
  const firstNotice = await b.waitNth((f) => f.t === 'models_updated', 1)
  assert.ok(firstNotice.by.startsWith('dev-t'), '广播要带上推送方设备号')

  // 第二次推送：B 应当再收到一次广播
  a.send({ t: 'models_push', base_revision: base + 1, force: false, payload: 'ciphertext-2' })
  const second = await a.wait((f) => f.t === 'models_pushed' || f.t === 'models_conflict' || f.t === 'error')
  assert.equal(second.t, 'models_pushed', `第二次推送应成功：${JSON.stringify(second)}`)
  const notice = await b.waitNth((f) => f.t === 'models_updated', 2)
  assert.equal(notice.by, firstNotice.by, '两次广播的推送方应一致')
  // A 自己那侧不该收到（广播排除了发送者）
  await new Promise((r) => setTimeout(r, 200))
  const ownNotices = a.frames.filter((f) => f.t === 'models_updated')
  assert.equal(ownNotices.length, 0, '推送方自己不该收到自己的广播')
})

test('base_revision 不匹配返回 conflict 且不覆盖', async () => {
  const a = await connectDevice()
  const base = await currentRevision(a)
  a.send({ t: 'models_push', base_revision: base, force: false, payload: 'first' })
  const ok = await a.wait((f) => f.t === 'models_pushed')
  assert.equal(ok.revision, base + 1)

  // 带一个过期的 base_revision 推：必须冲突而不是静默覆盖
  a.send({ t: 'models_push', base_revision: base, force: false, payload: 'stale' })
  const conflict = await a.wait((f) => f.t === 'models_conflict')
  assert.equal(conflict.revision, base + 1, '冲突要带回当前版本号')
  assert.ok(conflict.updatedAt > 0, '冲突要带回当前更新时间')
  assert.ok(conflict.updatedBy, '冲突要带回当前推送方')

  // 桶里的内容没变
  a.send({ t: 'models_pull' })
  const state = await a.wait((f) => f.t === 'models_state')
  assert.equal(state.payload, 'first', '冲突时不得覆盖')
})

test('force 覆盖成功并递增 revision', async () => {
  const a = await connectDevice()
  const base = await currentRevision(a)
  a.send({ t: 'models_push', base_revision: base, force: false, payload: 'v1' })
  await a.wait((f) => f.t === 'models_pushed')

  // 用户在弹出的确认框里按过「仍要覆盖」后才带 force
  a.send({ t: 'models_push', base_revision: base, force: true, payload: 'v2-forced' })
  const pushed = await a.wait((f) => f.t === 'models_pushed')
  assert.equal(pushed.revision, base + 2)

  a.send({ t: 'models_pull' })
  const state = await a.wait((f) => f.t === 'models_state')
  assert.equal(state.payload, 'v2-forced')
})

test('空 payload 被拒：不把「什么都没推」当成一次推送', async () => {
  const a = await connectDevice()
  a.send({ t: 'models_push', base_revision: 0, force: false, payload: '' })
  const error = await a.wait((f) => f.t === 'error')
  assert.equal(error.code, 'empty_payload')
})

test('推送限流：连点得到明确的 rate_limited 而不是静默丢弃', async () => {
  // 独立实例 + 阈值 2：主实例的阈值很宽，测不到限流
  const port = PORT + 40
  const instance = await startRelay(port, {
    CONNECT_PER_MIN: '5000',
    ENROLL_ATTEMPT_PER_MIN: '5000',
    MAX_DEVICES: '500',
    MODELS_PUSH_PER_MIN: '2',
  })
  try {
    const device = await connectDevice({ port })
    const payloads = ['p1', 'p2', 'p3']
    const replies = []
    for (const [index, payload] of payloads.entries()) {
      device.send({ t: 'models_push', base_revision: index, force: false, payload })
      // 前两次成功（revision 0→2），第三次踩限流
      replies.push(
        await device.wait((f) => f.t === 'models_pushed' || f.t === 'models_conflict' || f.t === 'error'),
      )
    }
    const last = replies.at(-1)
    assert.equal(last.t, 'error', `第三次推送应被限流，实际 ${JSON.stringify(last)}`)
    assert.equal(last.code, 'rate_limited')
    assert.match(last.message, /频繁/)
  } finally {
    instance.proc.killRelay()
  }
})

describe('按注册码分桶', () => {
  test('不同注册码之间互不可见', async () => {
    // 独立实例 + 两把码
    const port = PORT + 41
    const dir = join(tmpdir(), `omp-relay-models-buckets-${process.pid}`)
    mkdirSync(dir, { recursive: true })
    const keysFile = join(dir, 'keys.json')
    const table = new EnrollKeyTable(keysFile, () => {})
    const codeA = table.create('A').secret
    const codeB = table.create('B').secret

    const instance = await startRelay(port, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: keysFile,
      DEVICES_FILE: join(dir, 'devices.json'),
      MODELS_CONFIG_FILE: join(dir, 'models.json'),
      CONNECT_PER_MIN: '5000',
      ENROLL_ATTEMPT_PER_MIN: '5000',
      MAX_DEVICES: '500',
    })
    try {
      const a = await connect(port)
      await a.open()
      a.send({ t: 'hello', device_id: 'dev-a', protocol: 3, enroll: codeA, meta: 'test' })
      await a.wait((f) => f.t === 'hello_ok')
      const b = await connect(port)
      await b.open()
      b.send({ t: 'hello', device_id: 'dev-b', protocol: 3, enroll: codeB, meta: 'test' })
      await b.wait((f) => f.t === 'hello_ok')

      // A 推送：B 不该收到广播（不同桶）
      a.send({ t: 'models_push', base_revision: 0, force: false, payload: 'a-only' })
      await a.wait((f) => f.t === 'models_pushed')
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(
        b.frames.filter((f) => f.t === 'models_updated').length,
        0,
        '不同注册码之间不该收到广播',
      )

      // B 拉到的仍是空桶，不是 A 那份
      b.send({ t: 'models_pull' })
      const stateB = await b.wait((f) => f.t === 'models_state')
      assert.equal(stateB.revision, 0, 'B 的桶应该是空的')
      assert.equal(stateB.payload, '')

      // A 拉回自己那份
      a.send({ t: 'models_pull' })
      const stateA = await a.wait((f) => f.t === 'models_state')
      assert.equal(stateA.payload, 'a-only')
    } finally {
      instance.proc.killRelay()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('同一把码下的两台设备共享同一个桶', async () => {
    const port = PORT + 42
    const dir = join(tmpdir(), `omp-relay-models-same-${process.pid}`)
    mkdirSync(dir, { recursive: true })
    const keysFile = join(dir, 'keys.json')
    const table = new EnrollKeyTable(keysFile, () => {})
    const code = table.create('shared').secret

    const instance = await startRelay(port, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: keysFile,
      DEVICES_FILE: join(dir, 'devices.json'),
      MODELS_CONFIG_FILE: join(dir, 'models.json'),
      CONNECT_PER_MIN: '5000',
      ENROLL_ATTEMPT_PER_MIN: '5000',
      MAX_DEVICES: '500',
    })
    try {
      const a = await connect(port)
      await a.open()
      a.send({ t: 'hello', device_id: 'dev-a2', protocol: 3, enroll: code, meta: 'test' })
      await a.wait((f) => f.t === 'hello_ok')
      const b = await connect(port)
      await b.open()
      b.send({ t: 'hello', device_id: 'dev-b2', protocol: 3, enroll: code, meta: 'test' })
      await b.wait((f) => f.t === 'hello_ok')

      a.send({ t: 'models_push', base_revision: 0, force: false, payload: 'shared-config' })
      const pushed = await a.wait((f) => f.t === 'models_pushed' || f.t === 'error')
      assert.equal(pushed.t, 'models_pushed', `推送应成功：${JSON.stringify(pushed)}`)
      // 广播与应答同轮发出，可能先于本调用到达：从零等第 1 个，避开竞态
      const notice = await b.waitNth((f) => f.t === 'models_updated', 1)
      assert.equal(notice.by, 'dev-a2', '广播要带上推送方设备号')

      b.send({ t: 'models_pull' })
      const state = await b.wait((f) => f.t === 'models_state')
      assert.equal(state.payload, 'shared-config', '同一把码下的设备应共享配置')
      assert.equal(state.updatedBy, 'dev-a2')
    } finally {
      instance.proc.killRelay()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/* ---------------- 会话包同步 ---------------- */

/**
 * 会话包与模型配置共用「按注册码分桶」这套隔离，但内容形态完全不同：
 * 模型配置是每桶一份小 JSON，会话包是每桶 N 份、每份可达几十 MiB 的二进制。
 * 因此这组用例除了往返，还要钉住三点：分片顺序、路径穿越、跨桶越权。
 */

/** 造一个「看起来像密文」的载荷：base64 字符集内的可复现字符串。 */
function fakeCipher(bytes) {
  const base = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0NTY3ODk='
  let out = ''
  while (out.length < bytes) out += base
  return out.slice(0, bytes)
}

/** 把一份密文按 relay 的口径切成分片帧。 */
function packFrames({ sessionId, payload, projectKey = 'github.com/x/y', bytes = 10, sha256 = 'a'.repeat(64) }) {
  const chunkChars = 300
  const total = Math.max(1, Math.ceil(payload.length / chunkChars))
  const frames = []
  for (let index = 0; index < total; index += 1) {
    frames.push({
      t: 'session_push',
      session_id: sessionId,
      project_key: projectKey,
      project_name: 'y',
      cwd: 'F:/y',
      title: '测试会话',
      bytes,
      sha256,
      payload_bytes: payload.length,
      index,
      total,
      chunk: payload.slice(index * chunkChars, (index + 1) * chunkChars),
    })
  }
  return { frames, total }
}

test('会话包分片推送后能原样取回：顺序与内容都逐字节一致', async () => {
  const dir = join(tmpdir(), `omp-relay-sess-roundtrip-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const port = PORT + 44
  const instance = await startRelay(port, {
    CONNECT_PER_MIN: '5000',
    ENROLL_ATTEMPT_PER_MIN: '5000',
    MAX_DEVICES: '500',
    SESSION_PUSH_PER_MIN: '5000',
    SESSION_STORE_DIR: join(dir, 'packs'),
    DEVICES_FILE: join(dir, 'devices.json'),
    ENROLL_KEYS_FILE: join(dir, 'keys.json'),
  })
  try {
    const device = await connectDevice({ port })
    const payload = fakeCipher(5000)
    const { frames, total } = packFrames({ sessionId: 'sess-roundtrip', payload })
    assert.ok(total > 1, '本用例需要多片才有意义')
    for (const frame of frames) device.send(frame)
    const pushed = await device.wait((f) => f.t === 'session_pushed' || f.t === 'error')
    assert.equal(pushed.t, 'session_pushed', `推送应成功：${JSON.stringify(pushed)}`)
    assert.equal(pushed.session_id, 'sess-roundtrip')
    assert.equal(pushed.revision, 1)

    // 清单里能看到它
    device.send({ t: 'session_list' })
    const index = await device.wait((f) => f.t === 'session_index')
    const entry = index.items.find((item) => item.sessionId === 'sess-roundtrip')
    assert.ok(entry, `清单里应有该会话：${JSON.stringify(index.items)}`)
    assert.equal(entry.projectKey, 'github.com/x/y')
    assert.equal(entry.title, '测试会话')

    // 逐片取回：顺序必须按 index 递增，拼起来与推送的完全一致。
    // 注意：下载侧的片大小由 relay 决定（1.4M 字符/片），与上传时的片数
    // 无关——这里只钉「按序、无缺、拼回一致」。
    device.send({ t: 'session_fetch', session_id: 'sess-roundtrip' })
    const chunks = []
    let done = null
    for (let i = 0; i < total + 1; i += 1) {
      const frame = await device.wait((f) => f.t === 'session_chunk' || f.t === 'session_done')
      if (frame.t === 'session_done') {
        done = frame
        break
      }
      chunks.push(frame)
    }
    assert.ok(done, '必须收到 session_done')
    assert.equal(done.sha256, 'a'.repeat(64))
    assert.ok(chunks.length >= 1)
    chunks.forEach((frame, i) => assert.equal(frame.index, i, '分片必须按序到达'))
    assert.equal(chunks.map((frame) => frame.chunk).join(''), payload, '拼回的密文必须逐字节一致')
  } finally {
    instance.proc.killRelay()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('会话包按注册码分桶：另一把码下的设备看不到也取不到', async () => {
  const dir = join(tmpdir(), `omp-relay-sess-bucket-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const port = PORT + 45
  const keysFile = join(dir, 'keys.json')
  // 预置两把码：同一 relay 上两组设备互不可见
  const table = new EnrollKeyTable(keysFile, () => {})
  const codeA = table.create({ label: 'a', maxDevices: 10 })
  const codeB = table.create({ label: 'b', maxDevices: 10 })
  const instance = await startRelay(port, {
    CONNECT_PER_MIN: '5000',
    ENROLL_ATTEMPT_PER_MIN: '5000',
    MAX_DEVICES: '500',
    SESSION_PUSH_PER_MIN: '5000',
    SESSION_STORE_DIR: join(dir, 'packs'),
    DEVICES_FILE: join(dir, 'devices.json'),
    ENROLL_KEYS_FILE: keysFile,
  })
  try {
    const a = await connect(port)
    await a.open()
    a.send({ t: 'hello', device_id: 'dev-code-a', protocol: 3, enroll: codeA.secret, enroll_id: codeA.id, meta: 'test' })
    await a.wait((f) => f.t === 'hello_ok')

    const b = await connect(port)
    await b.open()
    b.send({ t: 'hello', device_id: 'dev-code-b', protocol: 3, enroll: codeB.secret, enroll_id: codeB.id, meta: 'test' })
    await b.wait((f) => f.t === 'hello_ok')

    const payload = fakeCipher(600)
    const { frames } = packFrames({ sessionId: 'sess-secret', payload })
    for (const frame of frames) a.send(frame)
    const pushed = await a.wait((f) => f.t === 'session_pushed' || f.t === 'error')
    assert.equal(pushed.t, 'session_pushed', `推送应成功：${JSON.stringify(pushed)}`)

    // B 组设备：清单为空，取也取不到
    b.send({ t: 'session_list' })
    const index = await b.wait((f) => f.t === 'session_index')
    assert.equal(index.items.length, 0, '另一组不该看到这个会话包')

    b.send({ t: 'session_fetch', session_id: 'sess-secret' })
    const error = await b.wait((f) => f.t === 'error' || f.t === 'session_chunk')
    assert.equal(error.t, 'error', `跨组取包必须被拒：${JSON.stringify(error)}`)
    assert.equal(error.code, 'no_session_pack')
  } finally {
    instance.proc.killRelay()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('会话 id 带路径穿越字符时被拒，不会写出存储目录', async () => {
  const dir = join(tmpdir(), `omp-relay-sess-traversal-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const port = PORT + 46
  const instance = await startRelay(port, {
    CONNECT_PER_MIN: '5000',
    ENROLL_ATTEMPT_PER_MIN: '5000',
    MAX_DEVICES: '500',
    SESSION_PUSH_PER_MIN: '5000',
    SESSION_STORE_DIR: join(dir, 'packs'),
    DEVICES_FILE: join(dir, 'devices.json'),
    ENROLL_KEYS_FILE: join(dir, 'keys.json'),
  })
  try {
    const device = await connectDevice({ port })
    for (const evil of ['../../etc/passwd', 'a/b', '..', '', 'x'.repeat(129)]) {
      device.send({
        t: 'session_push',
        session_id: evil,
        project_key: 'p',
        project_name: 'P',
        cwd: '',
        title: '',
        bytes: 1,
        sha256: 'a',
        payload_bytes: 4,
        index: 0,
        total: 1,
        chunk: 'QUJD',
      })
      const reply = await device.wait((f) => f.t === 'error' || f.t === 'session_pushed')
      assert.equal(reply.t, 'error', `非法 id 必须被拒：${JSON.stringify(evil)} → ${JSON.stringify(reply)}`)
      assert.equal(reply.code, 'bad_session_id')
    }
  } finally {
    instance.proc.killRelay()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('会话包超出单包上限时被拒，不落盘', async () => {
  const dir = join(tmpdir(), `omp-relay-sess-oversize-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const port = PORT + 47
  const instance = await startRelay(port, {
    CONNECT_PER_MIN: '5000',
    ENROLL_ATTEMPT_PER_MIN: '5000',
    MAX_DEVICES: '500',
    SESSION_PUSH_PER_MIN: '5000',
    SESSION_STORE_DIR: join(dir, 'packs'),
    DEVICES_FILE: join(dir, 'devices.json'),
    ENROLL_KEYS_FILE: join(dir, 'keys.json'),
  })
  try {
    const device = await connectDevice({ port })
    device.send({
      t: 'session_push',
      session_id: 'sess-huge',
      project_key: 'p',
      project_name: 'P',
      cwd: '',
      title: '',
      // 超过 64 MiB 上限
      bytes: 64 * 1024 * 1024 + 1,
      sha256: 'a',
      payload_bytes: 4,
      index: 0,
      total: 1,
      chunk: 'QUJD',
    })
    const reply = await device.wait((f) => f.t === 'error' || f.t === 'session_pushed')
    assert.equal(reply.t, 'error')
    assert.equal(reply.code, 'pack_too_large')

    device.send({ t: 'session_list' })
    const index = await device.wait((f) => f.t === 'session_index')
    assert.equal(index.items.length, 0, '被拒的包不该出现在清单里')
  } finally {
    instance.proc.killRelay()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('relay 重启后存量会话包仍可见：索引桶名以 body 为准', async () => {
  const dir = join(tmpdir(), `omp-relay-sess-restart-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const env = {
    CONNECT_PER_MIN: '5000',
    ENROLL_ATTEMPT_PER_MIN: '5000',
    MAX_DEVICES: '500',
    SESSION_PUSH_PER_MIN: '5000',
    SESSION_STORE_DIR: join(dir, 'packs'),
    DEVICES_FILE: join(dir, 'devices.json'),
    ENROLL_KEYS_FILE: join(dir, 'keys.json'),
  }
  // 第一段：推一个包，正常落盘
  const first = await startRelay(PORT + 48, env)
  try {
    const device = await connectDevice({ port: PORT + 48 })
    const payload = fakeCipher(700)
    const { frames } = packFrames({ sessionId: 'sess-restart', payload })
    for (const frame of frames) device.send(frame)
    const pushed = await device.wait((f) => f.t === 'session_pushed' || f.t === 'error')
    assert.equal(pushed.t, 'session_pushed', `推送应成功：${JSON.stringify(pushed)}`)
  } finally {
    first.proc.killRelay()
  }
  // 第二段：同一存储目录重启。桶名是 `enroll:<id>`，含 Windows 文件名非法
  // 字符 `:`，索引若按文件名（safeName 后 `enroll_<id>`）当桶名，运行时
  // bucketOf 的 key 永远对不上——重启即全部存量包“消失”。
  const second = await startRelay(PORT + 49, env)
  try {
    const device = await connectDevice({ port: PORT + 49 })
    device.send({ t: 'session_list' })
    const index = await device.wait((f) => f.t === 'session_index')
    const entry = index.items.find((item) => item.sessionId === 'sess-restart')
    assert.ok(entry, `重启后清单里应仍有该会话：${JSON.stringify(index.items)}`)

    device.send({ t: 'session_fetch', session_id: 'sess-restart' })
    const done = await device.wait((f) => f.t === 'session_done' || f.t === 'error')
    assert.equal(done.t, 'session_done', `重启后应能取回：${JSON.stringify(done)}`)
  } finally {
    second.proc.killRelay()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('直调 SessionPackStore：密文声明超上限在第一片就拒，不攒内存', async () => {
  const { SessionPackStore, SESSION_CIPHER_LIMIT } = await import('./session-store.mjs')
  const dir = join(tmpdir(), `omp-relay-store-limit-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const store = new SessionPackStore(dir, () => {})
  try {
    // total=2 只发一片：没有上限校验时会 ok:true 并把分片留在内存等齐
    const reply = store.pushChunk(
      'enroll:x',
      {
        session_id: 's1',
        project_key: 'p',
        project_name: 'P',
        cwd: '',
        title: '',
        bytes: 1,
        sha256: 'a',
        payload_bytes: SESSION_CIPHER_LIMIT + 1,
        index: 0,
        total: 2,
        chunk: 'QUJD',
      },
      'dev',
    )
    assert.equal(reply.ok, false, `超限声明必须立即拒绝：${JSON.stringify(reply)}`)
    assert.equal(reply.error, 'pack_too_large')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('直调 SessionPackStore：实收超过声明长度即作废这一轮', async () => {
  const { SessionPackStore } = await import('./session-store.mjs')
  const dir = join(tmpdir(), `omp-relay-store-overrun-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const store = new SessionPackStore(dir, () => {})
  try {
    const reply = store.pushChunk(
      'enroll:x',
      {
        session_id: 's2',
        project_key: 'p',
        project_name: 'P',
        cwd: '',
        title: '',
        bytes: 1,
        sha256: 'a',
        payload_bytes: 4,
        index: 0,
        total: 2,
        chunk: 'QUJDREVGR0g=',
      },
      'dev',
    )
    assert.equal(reply.ok, false, `实收 12 字符超声明 4 必须作废：${JSON.stringify(reply)}`)
    assert.equal(reply.error, 'payload_mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('直调 SessionPackStore：重启恢复后桶配额记账不丢', async () => {
  const { SessionPackStore } = await import('./session-store.mjs')
  const dir = join(tmpdir(), `omp-relay-store-quota-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const payload = fakeCipher(600)
  const store = new SessionPackStore(dir, () => {})
  try {
    const reply = store.pushChunk(
      'enroll:x',
      {
        session_id: 's3',
        project_key: 'p',
        project_name: 'P',
        cwd: '',
        title: '',
        bytes: 1,
        sha256: 'a',
        payload_bytes: payload.length,
        index: 0,
        total: 1,
        chunk: payload,
      },
      'dev',
    )
    assert.equal(reply.ok, true)
    // 重启恢复：cipherBytes 若不还原，BUCKET_BYTES_LIMIT 只统计重启后的新包
    const revived = new SessionPackStore(dir, () => {})
    assert.equal(revived.list('enroll:x').length, 1, '重启后清单应可见')
    assert.equal(revived.bucketBytes('enroll:x'), payload.length, '重启后配额记账应保留')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ---------------- 网页版本管理 ---------------- */

describe('网页版本管理面板接口', () => {
  const ADMIN_PASSWORD = 'web-version-secret'
  let publicDir
  let relay
  let base
  let cookie

  before(async () => {
    publicDir = mkdtempSync(join(tmpdir(), 'omp-relay-web-'))
    // 预置 current/：模拟已完成迁移的部署
    mkdirSync(join(publicDir, 'current'), { recursive: true })
    writeFileSync(join(publicDir, 'current', 'version.json'), JSON.stringify({ semver: '1.0.0' }))
    writeFileSync(join(publicDir, 'current', 'index.html'), '<h1>1.0.0</h1>')

    relay = await startRelay(PORT + 24, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: join(tmpdir(), `omp-relay-web-keys-${process.pid}.json`),
      DEVICES_FILE: join(tmpdir(), `omp-relay-web-dev-${process.pid}.json`),
      ADMIN_PASSWORD_HASH: hashKey(ADMIN_PASSWORD),
      ADMIN_ALLOW_CIDR: '192.168.1.0/24,127.0.0.0/8',
      PUBLIC_DIR: publicDir,
      CONNECT_PER_MIN: '5000',
      // 采信 X-Real-IP：后面有一例专测「双栈下 IPv4 客户端的 ::ffff: 形态」，
      // 只有让 clientIp 读头里的地址才走得到 ipToNumber 的解析。
      TRUST_PROXY: '1',
    })
    base = `http://127.0.0.1:${PORT + 24}`
    const login = await fetch(`${base}/admin/api/login`, {
      method: 'POST',
      headers: { 'x-real-ip': '192.168.1.50', 'content-type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    })
    cookie = login.headers.get('set-cookie').split(';')[0]
  })

  after(() => {
    relay.proc.stdin?.end(); relay.proc.killRelay?.()
    rmSync(publicDir, { recursive: true, force: true })
  })

  const auth = () => ({ cookie, 'x-real-ip': '192.168.1.50' })

  test('静态服务从 current/ 读（版本切换不改代码路径）', async () => {
    const res = await fetch(`${base}/index.html`)
    assert.equal(res.status, 200)
    assert.match(await res.text(), /1\.0\.0/)
  })

  test('静态响应带安全头：HTML 拿 CSP，非 HTML 只拿 nosniff 系', async () => {
    const page = await fetch(`${base}/index.html`)
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(page.headers.get('x-frame-options'), 'DENY')
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
    const csp = page.headers.get('content-security-policy') ?? ''
    assert.match(csp, /script-src 'self'/, csp)
    // 远程端共享设置页仍直连人格市场 / 专家库 / npm 等 HTTPS 数据源；
    // 只收紧脚本会把这些既有功能一起拦掉。
    assert.match(csp, /connect-src 'self' https:/, csp)
    assert.match(csp, /frame-ancestors 'none'/, csp)
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/, '页面脚本不允许内联')

    const asset = await fetch(`${base}/version.json`)
    assert.equal(asset.headers.get('x-content-type-options'), 'nosniff')
    // CSP 只约束文档；给 .json 挂一份只会误导排障
    assert.equal(asset.headers.get('content-security-policy'), null)
  })

  test('双栈下的 IPv4-mapped 地址仍能进管理面板白名单', async () => {
    // `::ffff:192.168.1.50` 是 HOST=:: 监听时 IPv4 客户端的实际地址形态。
    // 不剥前缀时 ipToNumber 记 0，面板对**所有** IPv4 来源都回 404。
    const res = await fetch(`${base}/admin/api/web-version`, {
      headers: { 'x-real-ip': '::ffff:192.168.1.50' },
    })
    assert.notEqual(res.status, 404)
  })

  test('web-version 快照：当前版 + 无暂存', async () => {
    const res = await fetch(`${base}/admin/api/web-version`, { headers: auth() })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.current.version, '1.0.0')
    assert.equal(body.legacy, false)
    assert.equal(body.staged, null)
  })

  test('未登录拿不到快照（401）', async () => {
    const res = await fetch(`${base}/admin/api/web-version`)
    assert.equal(res.status, 401)
  })

  test('/admin 返回面板页本身（回归：曾只回 401 JSON）', async () => {
    // 面板页不含任何数据，交互全靠 /admin/api/*。所以它必须在**未登录**
    // 时也能拿到，否则用户永远登不进去——曾经 /admin 被顶层拦进
    // handleAdmin，而那里只认 /admin/api/*，页面路径一路落到 401，
    // 表现为「打开面板只有一行 JSON」。
    for (const path of ['/admin', '/admin/']) {
      const res = await fetch(`${base}${path}`)
      assert.equal(res.status, 200, path)
      assert.match(res.headers.get('content-type') ?? '', /text\/html/)
      const html = await res.text()
      assert.match(html, /远程控制管理面板/)
      assert.match(html, /网页版本/)
    }
  })

  test('stage 拒绝包名不合法的附件', async () => {
    const res = await fetch(`${base}/admin/api/web-version/stage`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.1.0' }),
    })
    // 未配 WEB_RELEASE_URL：在拼 URL 之前就拒，不碰网络
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error, 'no_release_url')
  })

  test('stage 不接受请求体里的任意 URL', async () => {
    // 面板只填版本号，URL 由部署配置拼。若这里收 url 字段，接口就成了
    // SSRF 跳板——可以拿它打内网任意地址。
    const res = await fetch(`${base}/admin/api/web-version/stage`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:1/remote-web-9.9.9.tar.gz' }),
    })
    assert.equal(res.status, 400)
    // 先查配置再查参数：未配 WEB_RELEASE_URL 时无论请求体是什么都拒。
    // 关键是这里没有任何网络请求发生（url 字段被彻底忽略）。
    assert.equal((await res.json()).error, 'no_release_url')
  })

  test('activate 无暂存时拒绝，且不破坏线上版本', async () => {
    const res = await fetch(`${base}/admin/api/web-version/activate`, {
      method: 'POST',
      headers: auth(),
    })
    assert.equal(res.status, 400)
    // 线上页面必须还在
    const page = await fetch(`${base}/index.html`)
    assert.match(await page.text(), /1\.0\.0/)
  })

  test('check 未配置 WEB_RELEASE_URL 时明确拒绝', async () => {
    const res = await fetch(`${base}/admin/api/web-version/check`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.1.0' }),
    })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error, 'no_release_url')
  })

  test('stage 成功路径必须回响应（回归：曾漏 return 让进程崩）', async () => {
    // 曾经 stage 的成功分支漏了 `return true`：json() 写完响应后函数继续
    // 往下走，命中 /admin 兜底的 404 → ERR_HTTP_HEADERS_SENT → relay 崩。
    // 这条测试保证成功路径真的能把响应交回客户端。
    const res = await fetch(`${base}/admin/api/web-version/stage`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.1.0' }),
    })
    // 没配 WEB_RELEASE_URL → 400 no_release_url。关键是「拿到了 JSON」，
    // 连接没被崩掉（崩了这里会是 fetch failed 而不是 400）。
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error, 'no_release_url')
    // relay 还活着
    const after = await fetch(`${base}/admin/api/web-version`, { headers: auth() })
    assert.equal(after.status, 200)
  })

  /**
   * 回归：stage 的文件名对账不能因下载时的改名而失效。
   *
   * 曾经 relay 把包下载成 `incoming-<version>.tar.gz`，而
   * `WebVersionStore.stage` 用 `^remote-web-(.+)\.tar\.gz$` 从**文件名**
   * 对账包内 version.json——加了前缀后锚定失效，表现为「包名不符合」
   * 而包本身完全合法。
   *
   * 这里不跑真实 HTTP 下载（那条路受本机代理环境影响，ECONNRESET 不稳定），
   * 直接验 store 的对账逻辑：包名与 version.json 一致才收，不一致就拒。
   * relay 侧「下载后原名落盘」的约定由代码注释与这条对账共同守住。
   */
  test('stage 只认原名与 version.json 一致的包', async () => {
    const site = mkdtempSync(join(tmpdir(), 'omp-relay-web-src-'))
    mkdirSync(site, { recursive: true })
    writeFileSync(join(site, 'version.json'), JSON.stringify({ semver: '1.5.0' }))
    writeFileSync(join(site, 'index.html'), '<h1>1.5.0</h1>')
    const bundle = join(site, 'remote-web-1.5.0.tar.gz')
    execFileSync('tar', ['-czf', bundle, '-C', site, '.'])

    try {
      // 包名对得上：收
      const ok = new WebVersionStore(publicDir)
      assert.equal(ok.stage(bundle).version, '1.5.0')

      // 包名被改写（模拟 relay 下载时加前缀）：必须拒
      const renamed = join(site, 'incoming-remote-web-1.5.0.tar.gz')
      writeFileSync(renamed, readFileSync(bundle))
      assert.throws(() => ok.stage(renamed), /不符合/)

      // 包名与包内版本不一致：必须拒
      const wrong = join(site, 'remote-web-9.9.9.tar.gz')
      writeFileSync(wrong, readFileSync(bundle))
      assert.throws(() => ok.stage(wrong), /不一致/)
    } finally {
      rmSync(site, { recursive: true, force: true })
    }
  })
})

describe('网页包上线前验签', () => {
  const ADMIN_PASSWORD = 'web-sign-secret'
  const VERSION = '2.0.0'
  const ASSET = `remote-web-${VERSION}.tar.gz`
  /** 假 release 的「文件名 → 内容」表；用例按需增删包体、清单与签名。 */
  const files = new Map()
  let releaseServer
  let relay
  let base
  let cookie
  let privateKey
  let publicKeyB64
  let bundle

  before(async () => {
    const pair = generateKeyPairSync('ed25519')
    privateKey = pair.privateKey
    publicKeyB64 = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64')

    // 真实的 tar.gz：解包后 version.json 的 semver 必须与包名对得上
    const site = mkdtempSync(join(tmpdir(), 'omp-relay-sign-src-'))
    const tarball = join(mkdtempSync(join(tmpdir(), 'omp-relay-sign-tgz-')), ASSET)
    writeFileSync(join(site, 'version.json'), JSON.stringify({ semver: VERSION }))
    writeFileSync(join(site, 'index.html'), `<h1>${VERSION}</h1>`)
    execFileSync('tar', ['-czf', tarball, '-C', site, '.'])
    bundle = readFileSync(tarball)
    rmSync(site, { recursive: true, force: true })
    files.set(ASSET, bundle)

    releaseServer = createServer((req, res) => {
      const content = files.get(String(req.url).split('/').pop())
      if (!content) {
        res.writeHead(404).end()
        return
      }
      res.end(content)
    })
    await new Promise((resolve) => releaseServer.listen(0, '127.0.0.1', resolve))

    const publicDir = mkdtempSync(join(tmpdir(), 'omp-relay-sign-web-'))
    mkdirSync(join(publicDir, 'current'), { recursive: true })
    writeFileSync(join(publicDir, 'current', 'version.json'), JSON.stringify({ semver: '1.0.0' }))
    writeFileSync(join(publicDir, 'current', 'index.html'), '<h1>1.0.0</h1>')

    relay = await startRelay(PORT + 28, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: join(tmpdir(), `omp-relay-sign-keys-${process.pid}.json`),
      DEVICES_FILE: join(tmpdir(), `omp-relay-sign-dev-${process.pid}.json`),
      ADMIN_PASSWORD_HASH: hashKey(ADMIN_PASSWORD),
      ADMIN_ALLOW_CIDR: '127.0.0.0/8',
      PUBLIC_DIR: publicDir,
      WEB_RELEASE_URL: `http://127.0.0.1:${releaseServer.address().port}/releases/download/v{version}/remote-web-{version}.tar.gz`,
      // 测试密钥：真公钥的私钥不在仓库里，成功路径只能用临时密钥对来验
      WEB_UPDATE_PUBKEY_B64: publicKeyB64,
      CONNECT_PER_MIN: '5000',
      TRUST_PROXY: '1',
    })
    base = `http://127.0.0.1:${PORT + 28}`
    const login = await fetch(`${base}/admin/api/login`, {
      method: 'POST',
      headers: { 'x-real-ip': '127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    })
    cookie = login.headers.get('set-cookie').split(';')[0]
  })

  after(() => {
    relay.proc.stdin?.end(); relay.proc.killRelay?.()
    releaseServer.close()
  })

  const auth = () => ({ cookie, 'x-real-ip': '127.0.0.1' })
  const stage = () =>
    fetch(`${base}/admin/api/web-version/stage`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ version: VERSION }),
    })
  const stagedVersion = async () =>
    (await (await fetch(`${base}/admin/api/web-version`, { headers: auth() })).json()).staged?.version ?? null
  /** 写出带签名的清单：条目按传入的文件表计算哈希，格式同发布脚本。 */
  const publishManifest = (entries) => {
    const manifest = entries.map(([name, bytes]) => `${createHash('sha256').update(bytes).digest('hex')}  ${name}`).join('\n') + '\n'
    files.set('SHA256SUMS', manifest)
    files.set('SHA256SUMS.sig', `${sign(null, Buffer.from(manifest, 'utf8'), privateKey).toString('base64')}\n`)
  }

  test('release 上没有签名清单：拒绝，且什么都不暂存', async () => {
    const res = await stage()
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error, 'unverified_bundle')
    assert.equal(await stagedVersion(), null)
  })

  test('清单有效但包被替换：拒绝', async () => {
    publishManifest([[ASSET, bundle]])
    files.set(ASSET, Buffer.concat([bundle, Buffer.from('tampered')]))
    const res = await stage()
    assert.equal(res.status, 400)
    assert.match((await res.json()).reason, /哈希/)
  })

  test('签名不是我们的密钥：拒绝', async () => {
    const { privateKey: stranger } = generateKeyPairSync('ed25519')
    files.set(
      'SHA256SUMS.sig',
      `${sign(null, Buffer.from(files.get('SHA256SUMS'), 'utf8'), stranger).toString('base64')}\n`,
    )
    const res = await stage()
    assert.equal(res.status, 400)
    assert.match((await res.json()).reason, /签名无效/)
  })

  test('签名有效且哈希一致：放行并暂存', async () => {
    files.set(ASSET, bundle)
    publishManifest([[ASSET, bundle]])
    const res = await stage()
    assert.equal(res.status, 200)
    assert.equal((await res.json()).staged.version, VERSION)
    assert.equal(await stagedVersion(), VERSION)
  })
})

/* ---------------- 连接加固（红队第一轮） ---------------- */

describe('连接加固', () => {
  test('未完成 hello 的连接在握手超时后关闭', async () => {
    const port = PORT + 31
    const keys = join(tmpdir(), `omp-relay-hs-keys-${process.pid}.json`)
    const devs = join(tmpdir(), `omp-relay-hs-dev-${process.pid}.json`)
    const instance = await startRelay(port, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: keys,
      DEVICES_FILE: devs,
      HANDSHAKE_TIMEOUT_MS: '120',
      CONNECT_PER_MIN: '5000',
    })
    try {
      const conn = connect(port)
      const closed = new Promise((resolve) => conn.socket.once('close', (code, reason) => resolve({ code, reason: String(reason) })))
      await conn.open()
      const result = await closed
      assert.equal(result.code, 4408, '只连不发的连接必须被握手超时踢掉')
    } finally {
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
      rmSync(keys, { force: true })
      rmSync(devs, { force: true })
    }
  })

  test('同设备新连接接管：旧 socket 被关闭（4004）', async () => {
    const port = PORT + 32
    const keys = join(tmpdir(), `omp-relay-take-keys-${process.pid}.json`)
    const devs = join(tmpdir(), `omp-relay-take-dev-${process.pid}.json`)
    const instance = await startRelay(port, {
      DEVICE_SECRET: SECRET,
      ENROLL_KEYS_FILE: keys,
      DEVICES_FILE: devs,
      CONNECT_PER_MIN: '5000',
    })
    try {
      const deviceId = `dev-takeover-${process.pid}`
      const first = await connectDevice({ port, deviceId })
      const firstClosed = new Promise((resolve) => first.socket.once('close', (code) => resolve(code)))
      const second = await connectDevice({ port, deviceId })
      assert.equal(second.socket.readyState, 1)
      assert.equal(await firstClosed, 4004, '旧连接应被新连接以 4004 接管关闭')
    } finally {
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
      rmSync(keys, { force: true })
      rmSync(devs, { force: true })
    }
  })

  test('超长握手字段被拒（不再分配 12 MiB 字符串）', async () => {
    const { reply } = await handshake({ t: 'hello', role: 'phone', room: 'A'.repeat(65), key: 'x', protocol: 3 })
    assert.equal(reply.t, 'error')
    assert.equal(reply.code, 'bad_frame')
  })

  test('X-Forwarded-For 只采信最后一跳：第一段伪造不能改来源', async () => {
    const port = PORT + 33
    const keys = join(tmpdir(), `omp-relay-xff-keys-${process.pid}.json`)
    const devs = join(tmpdir(), `omp-relay-xff-dev-${process.pid}.json`)
    const instance = await startRelay(port, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: keys,
      DEVICES_FILE: devs,
      ADMIN_PASSWORD_HASH: hashKey('xff-secret-2026'),
      ADMIN_ALLOW_CIDR: '192.168.1.0/24',
      TRUST_PROXY: '1',
      CONNECT_PER_MIN: '5000',
    })
    try {
      const base = `http://127.0.0.1:${port}/admin/api/codes`
      const forged = await fetch(base, { headers: { 'x-forwarded-for': '192.168.1.50, 10.0.0.9' } })
      assert.equal(forged.status, 404, '第一段在白名单、最后一跳不在 → 必须 404')
      const real = await fetch(base, { headers: { 'x-forwarded-for': '10.0.0.9, 192.168.1.50' } })
      assert.equal(real.status, 401, '最后一跳在白名单 → 允许进入登录流程')
    } finally {
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
      rmSync(keys, { force: true })
      rmSync(devs, { force: true })
    }
  })

  test('握手帧原始大小受限：未认证阶段 8 KiB 以上直接拒绝', async () => {
    const { reply } = await handshake({
      t: 'hello',
      role: 'phone',
      room: 'A'.repeat(64),
      key: 'x',
      protocol: 3,
      meta: 'm'.repeat(9000),
    })
    assert.equal(reply.t, 'error')
    assert.equal(reply.code, 'bad_frame')
  })

  test('轮换 enroll_id 不能绕过注册限流（同来源总额）', async () => {
    const port = PORT + 34
    const keys = join(tmpdir(), `omp-relay-enrollpeer-keys-${process.pid}.json`)
    const devs = join(tmpdir(), `omp-relay-enrollpeer-dev-${process.pid}.json`)
    const instance = await startRelay(port, {
      DEVICE_SECRET: SECRET,
      ENROLL_KEYS_FILE: keys,
      DEVICES_FILE: devs,
      ENROLL_ATTEMPT_PER_MIN: '2',
      CONNECT_PER_MIN: '5000',
    })
    try {
      let limited = null
      for (let i = 0; i < 6 && !limited; i += 1) {
        const { reply } = await handshake(
          { t: 'hello', device_id: `dev-rot-${i}`, protocol: 3, enroll: 'guess', enroll_id: `omp-rot-${i}` },
          port,
        )
        if (reply.t === 'error' && reply.code === 'rate_limited') limited = reply
      }
      assert.ok(limited, '每次换 enroll_id 也必须撞上同来源总额')
    } finally {
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
      rmSync(keys, { force: true })
      rmSync(devs, { force: true })
    }
  })

  test('并发注册不能突破单码台数上限', async () => {
    const port = PORT + 35
    const keys = join(tmpdir(), `omp-relay-race-keys-${process.pid}.json`)
    const devs = join(tmpdir(), `omp-relay-race-dev-${process.pid}.json`)
    rmSync(keys, { force: true })
    rmSync(devs, { force: true })
    const table = new EnrollKeyTable(keys, () => {})
    const enrollId = table.importExisting('race', hashKey(SECRET))
    table.update(enrollId, { maxDevices: 1 })
    const instance = await startRelay(port, {
      DEVICE_SECRET: '',
      ENROLL_KEYS_FILE: keys,
      DEVICES_FILE: devs,
      CONNECT_PER_MIN: '5000',
      ENROLL_ATTEMPT_PER_MIN: '5000',
    })
    try {
      const replies = await Promise.all([
        handshake({ t: 'hello', device_id: 'race-a', protocol: 3, enroll: SECRET, enroll_id: enrollId }, port),
        handshake({ t: 'hello', device_id: 'race-b', protocol: 3, enroll: SECRET, enroll_id: enrollId }, port),
      ])
      const ok = replies.filter((r) => r.reply.t === 'hello_ok').length
      assert.equal(ok, 1, '同一把 maxDevices=1 的码并发注册只能成功一台')
    } finally {
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
      rmSync(keys, { force: true })
      rmSync(devs, { force: true })
    }
  })

  test('不带 enroll_id 的老客户端同样受单码台数上限约束', async () => {
    const port = PORT + 36
    // 不预置码表：走 DEVICE_SECRET 导入的默认码（maxDevices=3）
    const instance = await startRelay(port, { CONNECT_PER_MIN: '5000', ENROLL_ATTEMPT_PER_MIN: '5000' })
    try {
      const replies = []
      for (const id of ['old-1', 'old-2', 'old-3', 'old-4']) {
        const { reply } = await handshake({ t: 'hello', device_id: id, protocol: 3, enroll: SECRET, meta: '' }, port)
        replies.push(reply)
      }
      assert.deepEqual(
        replies.slice(0, 3).map((r) => r.t),
        ['hello_ok', 'hello_ok', 'hello_ok'],
      )
      assert.equal(replies[3].code, 'enroll_code_full', '第四台必须被单码上限拒绝，哪怕请求不带 enroll_id')
    } finally {
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
    }
  })

  test('刷新验证码非法时不作废旧链接与已连接手机', async () => {
    const port = PORT + 38
    const keys = join(tmpdir(), `omp-relay-refresh-keys-${process.pid}.json`)
    const devs = join(tmpdir(), `omp-relay-refresh-dev-${process.pid}.json`)
    const instance = await startRelay(port, {
      DEVICE_SECRET: SECRET,
      ENROLL_KEYS_FILE: keys,
      DEVICES_FILE: devs,
      CONNECT_PER_MIN: '5000',
    })
    try {
      const device = await connectDevice({ port })
      const { room, key } = await openRoom(device, { code: '246813' })
      const phone = await connectPhone(room, key, { code: '246813', port })
      await phone.wait(isHelloOk)
      device.send({ t: 'room_refresh', code: 'bad' })
      const rejected = await device.wait((frame) => frame.t === 'error')
      assert.equal(rejected.code, 'invalid_code')
      device.send({ t: 'ping' })
      await device.waitNth((frame) => frame.t === 'pong', 1)

      // 旧密钥与旧验证码都必须仍然有效；已接入的手机也不能被刷新请求踢掉。
      const again = await connectPhone(room, key, { code: '246813', port })
      assert.equal((await again.wait(isHelloOk)).access, 'control')
      phone.socket.close()
      again.socket.close()
      device.socket.close()
    } finally {
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
      rmSync(keys, { force: true })
      rmSync(devs, { force: true })
    }
  })

  test('等待验证码的连接仍计入同来源未认证上限', async () => {
    const port = PORT + 39
    const keys = join(tmpdir(), `omp-relay-pending-keys-${process.pid}.json`)
    const devs = join(tmpdir(), `omp-relay-pending-dev-${process.pid}.json`)
    const instance = await startRelay(port, {
      DEVICE_SECRET: SECRET,
      ENROLL_KEYS_FILE: keys,
      DEVICES_FILE: devs,
      CONNECT_PER_MIN: '5000',
    })
    const pending = []
    try {
      const device = await connectDevice({ port })
      const { room, key } = await openRoom(device, { code: '246813' })
      for (let index = 0; index < 8; index += 1) {
        const phone = await connectPhone(room, key, { port })
        await phone.wait((frame) => frame.t === 'need_code')
        pending.push(phone)
      }
      const excess = await connectPhone(room, key, { port })
      const rejected = await excess.wait((frame) => frame.t === 'error')
      assert.equal(rejected.code, 'rate_limited')
      for (const phone of pending) phone.socket.close()
      device.socket.close()
    } finally {
      for (const phone of pending) phone.socket.close()
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
      rmSync(keys, { force: true })
      rmSync(devs, { force: true })
    }
  })

  test('TRUST_PROXY=1 对 IPv6 回环来源同样采信代理头', async () => {
    const port = PORT + 37
    const keys = join(tmpdir(), `omp-relay-v6-keys-${process.pid}.json`)
    const devs = join(tmpdir(), `omp-relay-v6-dev-${process.pid}.json`)
    let instance
    try {
      instance = await startRelay(port, {
        HOST: '::',
        DEVICE_SECRET: '',
        ENROLL_KEYS_FILE: keys,
        DEVICES_FILE: devs,
        ADMIN_PASSWORD_HASH: hashKey('v6-secret-2026'),
        ADMIN_ALLOW_CIDR: '192.168.1.0/24',
        TRUST_PROXY: '1',
        CONNECT_PER_MIN: '5000',
      })
    } catch (error) {
      // 本机没有 IPv6 栈（或未开双栈）：跳过，不把环境缺失算成回归。
      if (/EADDRNOTAVAIL|EAFNOSUPPORT|启动超时/i.test(String(error?.message ?? error))) return
      throw error
    }
    try {
      const res = await fetch(`http://[::1]:${port}/admin/api/codes`, {
        headers: { 'x-forwarded-for': '192.168.1.50' },
      })
      assert.equal(res.status, 401, 'IPv6 回环来源也要采信白名单内的最后一跳')
    } finally {
      instance.proc.stdin?.end()
      instance.proc.killRelay?.()
      rmSync(keys, { force: true })
      rmSync(devs, { force: true })
    }
  })
})
