/**
 * 部署后冒烟检查：对着**真实部署**的那台 relay 走一遍手机端协议。
 *
 * 为什么不靠浏览器：内嵌浏览器未必能路由到局域网地址（实测 IAB 访问
 * <内网 IP> 会卡在导航超时），而 relay 又是无公网出口的内网机。
 * 协议层走一遍能把「文件传错目录 / 忘了重建前端 / 帧字段对不上」这些
 * 肉眼看不出来的错全钉住。
 *
 * 用法（先在服务器上起一个带验证码的假桌面端拿地址）：
 *   node tools/probe.mjs --url http://<relay-host>:8787 \
 *                        --room <room> --key <key> --code 837194
 *
 * 也认环境变量 RELAY_URL / ROOM / ROOM_KEY / ROOM_CODE。
 * 跑完会**销毁房间**（锁定是终态），这是预期的。
 *
 * 不是产品代码，只在部署/换域名后手工跑。
 */
import ws from 'ws'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const HERE = fileURLToPath(new URL('.', import.meta.url))

const env = (name, fallback = '') => String(process.env[name] ?? fallback).trim()
// 注意：matchAll 的每项是 [整段, 组1, 组2]，直接喂给 Object.fromEntries
// 会把「--room xxx」整段当成键名，取值全空。只认组 1/2。
const args = Object.fromEntries(
  [...process.argv.slice(2).join(' ').matchAll(/--([\w-]+)(?:[= ]([^\s-][^\s]*))?/g)].map((m) => [m[1], m[2]]),
)
// 凭据优先取命令行，其次取同名环境变量（服务器上 . ./.env 就能用）
const ENROLL = args.enroll || env('ENROLL', '')
const DEVICE_KEY = args['device-key'] || args.deviceKey || env('DEVICE_KEY')

const BASE = (args.url || env('RELAY_URL') || 'http://127.0.0.1:8787').replace(/\/+$/, '')
const WS = BASE.replace(/^http/, 'ws') + '/ws'
const ROOM = args.room || env('ROOM')
const KEY = args.key || env('ROOM_KEY')
const CODE = args.code || env('ROOM_CODE')

if (!ROOM || !KEY) {
  console.error('用法：node tools/probe.mjs --url <base> --room <room> --key <key> [--code <6位验证码>]')
  process.exit(2)
}

const failures = []
function check(name, ok, detail = '') {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures.push(name)
}

/* ---------- 1. 设备登记：确认部署用的是分层凭据而不是旧的共享密钥 ---------- */

/** 开一条手机/桌面通用连接。wait 只认调用之后到达的帧。 */
function phone(room, key) {
  const socket = new ws(WS)
  const frames = []
  const waiters = []
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString())
    frames.push(frame)
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].match(frame)) {
        waiters[i].resolve(frame)
        waiters.splice(i, 1)
      }
    }
  })
  const wait = (match, timeout = 8000) => {
    const from = frames.length
    return new Promise((resolve, reject) => {
      const hit = frames.slice(from).find(match)
      if (hit) return resolve(hit)
      const timer = setTimeout(() => reject(new Error('等待帧超时')), timeout)
      waiters.push({
        match: (f) => frames.indexOf(f) >= from && match(f),
        resolve: (f) => (clearTimeout(timer), resolve(f)),
      })
    })
  }
  const opened = new Promise((resolve) => socket.once('open', resolve))
  return { socket, frames, wait, opened, send: (o) => socket.send(JSON.stringify(o)) }
}

if (!ENROLL && !DEVICE_KEY) {
  // 少了凭据就发一帧空 hello，relay 会回 enroll_required —— 那是 relay 的正确行为，
  // 但读起来像「部署坏了」。先说清楚要什么，别让人去查错方向。
  console.error('需要凭据才能验证桌面端握手，二选一：')
  console.error('  --enroll <注册码>    走注册路径（没在设备表里的设备）')
  console.error('  --device-key <密钥>  走快路径（已登记的设备）')
  console.error('注册码是中转服务的 DEVICE_SECRET。在服务器上跑可以直接 . ./.env 让它进环境。')
  process.exit(2)
}

const enrolled = (() => {
  const device = phone(ROOM, KEY)
  return device.opened.then(() => {
    if (ENROLL) {
      device.send({ t: 'hello', device_id: 'probe-desktop', protocol: 2, enroll: ENROLL, meta: 'probe' })
    } else {
      device.send({ t: 'hello', device_id: 'probe-desktop', protocol: 2, key: DEVICE_KEY, meta: 'probe' })
    }
    return device.wait((f) => f.t === 'hello_ok' || f.t === 'error').then((reply) => ({ device, reply }))
  })
})()

const helloReply = await enrolled
if (helloReply.reply.t === 'hello_ok') {
  check('桌面端握手通过', true, `enrolled=${helloReply.reply.enrolled}`)
  check('握手回执里没有凭据明文', !JSON.stringify(helloReply.reply).includes(ENROLL || env('DEVICE_KEY')))
} else {
  check('桌面端握手通过', false, `收到 ${helloReply.reply.t}/${helloReply.reply.code ?? ''}`)
}
helloReply.device.socket.close()

/* ---------- 2. 静态资源：确认服务端跑的就是本地这份构建 ---------- */

const localHtmlPath = join(HERE, '..', '..', '..', 'dist-mobile', 'index.html')
let localHtml = ''
try {
  localHtml = readFileSync(localHtmlPath, 'utf8')
} catch {
  console.log('SKIP 静态资源比对（本地没有 dist-mobile，跳过）')
}

const remoteHtml = await (await fetch(`${BASE}/`)).text()
const assetOf = (html) => /src="\/assets\/([^"]+\.js)"/.exec(html)?.[1] ?? ''

if (localHtml) {
  check(
    '部署的 index.html 与本地构建一致',
    assetOf(localHtml) === assetOf(remoteHtml),
    `本地 ${assetOf(localHtml)} / 远端 ${assetOf(remoteHtml)}`,
  )
}

const entry = assetOf(remoteHtml)
if (entry) {
  const res = await fetch(`${BASE}/assets/${entry}`)
  const body = await res.text()
  check('入口脚本可访问且非空', res.ok && body.length > 1000, `${res.status}，${body.length} 字节`)
} else {
  check('index.html 引用了入口脚本', false, '没找到 /assets/*.js')
}

/* ---------- 2. 验证码两步握手 ---------- */

const hello = (p) => p.send({ t: 'hello', role: 'phone', room: ROOM, key: KEY, protocol: 2 })

const good = phone(ROOM, KEY)
await good.opened
hello(good)
const gate = await good.wait((f) => f.t === 'need_code' || f.t === 'hello_ok')

if (CODE) {
  check('配了验证码时先要验证码而不是直接放行', gate.t === 'need_code', `收到 ${gate.t}`)

  good.send({ t: 'auth', code: '000000' })
  const bad = await good.wait((f) => f.t === 'bad_code')
  check('错误验证码计入次数并告知剩余', typeof bad.attemptsLeft === 'number', `attemptsLeft=${bad.attemptsLeft}`)

  good.send({ t: 'auth', code: CODE })
  const ok = await good.wait((f) => f.t === 'hello_ok' || f.t === 'error')
  check('正确验证码放行并拿到会话列表', ok.t === 'hello_ok', `收到 ${ok.t}，${(ok.tabs ?? []).length} 个会话`)
} else {
  check('未配验证码时一步接入（向后兼容）', gate.t === 'hello_ok', `收到 ${gate.t}`)
}
good.socket.close()

/* ---------- 3. 三次锁定 ---------- */

if (CODE) {
  const attacker = phone(ROOM, KEY)
  await attacker.opened
  hello(attacker)
  await attacker.wait((f) => f.t === 'need_code')

  let locked = null
  for (let i = 0; i < 5 && !locked; i += 1) {
    attacker.send({ t: 'auth', code: '999999' })
    const frame = await attacker.wait((f) => f.t === 'bad_code' || f.t === 'error')
    if (frame.t === 'error') locked = frame
  }
  check('连续三次错误后锁定', locked?.code === 'locked', locked ? locked.message : '未锁定')

  const after = phone(ROOM, KEY)
  await after.opened
  hello(after)
  const dead = await after.wait((f) => f.t === 'error' || f.t === 'hello_ok')
  check('锁定后房间已销毁，旧链接不可再用', dead.t === 'error' && dead.code === 'room_not_found', `收到 ${dead.t}/${dead.code ?? ''}`)
  after.socket.close()
}

console.log(failures.length ? `\n${failures.length} 项失败：${failures.join('、')}` : '\n全部通过')
process.exit(failures.length ? 1 : 0)
