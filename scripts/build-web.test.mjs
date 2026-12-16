import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { archiveSourcemaps, buildWeb, parseMode } from './build-web.mjs'
import {
  lookupSourceMap,
  parseCliArgs,
  resolveTelemetryLocation,
} from './resolve-telemetry-location.mjs'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ompdesktop-build-web-'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '2.2.1' }))
  return root
}

test('两端构建共享显式 BUILD_ID，并先桌面后移动端', async () => {
  const root = await fixture()
  const calls = []
  try {
    const id = buildWeb({
      root,
      env: { BUILD_ID: ' release-sha ' },
      exec: (command, args, options) => {
        calls.push({ command, args, buildId: options.env.BUILD_ID })
        return { status: 0 }
      },
    })
    assert.equal(id, 'release-sha')
    assert.deepEqual(calls.map((call) => call.args), [
      ['exec', 'vite', 'build'],
      ['exec', 'vite', 'build', '--config', 'vite.mobile.config.ts'],
    ])
    assert.ok(calls.every((call) => call.buildId === 'release-sha'))
    assert.equal(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version, '2.2.1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('测试包统一走 buildWeb --mode test，双端带 --mode test 且 buildId 带 test 标记', async () => {
  const root = await fixture()
  const calls = []
  try {
    assert.equal(parseMode(['--mode', 'test']), 'test')
    assert.equal(parseMode([]), undefined)
    assert.throws(() => parseMode(['--mode', 'production']), /不支持的构建模式/)
    const id = buildWeb({
      root,
      env: {},
      mode: 'test',
      exec: (_command, args) => {
        calls.push(args)
        return { status: 0 }
      },
    })
    assert.match(id, /^2\.2\.1-test-\d+$/)
    assert.deepEqual(calls, [
      ['exec', 'vite', 'build', '--mode', 'test'],
      ['exec', 'vite', 'build', '--config', 'vite.mobile.config.ts', '--mode', 'test'],
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('构建后自动把双端 SourceMap 移出 dist 私有归档，并可按 buildId 反解原始坐标', async () => {
  const root = await fixture()
  const sampleMap = {
    version: 3,
    sources: ['../../src/views/Workbench.vue'],
    names: ['sendPrompt'],
    // 第 1 行第 0 列 -> sources[0] 第 10 行(0-based 9, S) 第 4 列(0-based 3, G) name[0]
    // 第 1 行第 12 列 -> 同文件第 20 行(0-based 19, +10, U) 第 2 列(0-based 1, -2, F)
    mappings: 'AASGA,YAUF',
  }
  try {
    const id = buildWeb({
      root,
      env: { BUILD_ID: '2.8.3-test' },
      exec: (_command, args, options) => {
        assert.equal(options.env.OMP_SOURCEMAP, '1')
        const isMobile = args.includes('vite.mobile.config.ts')
        const assets = join(root, isMobile ? 'dist-mobile' : 'dist', 'assets')
        mkdirSync(assets, { recursive: true })
        const file = isMobile ? 'index-xyz.js' : 'Workbench-abc.js'
        writeFileSync(join(assets, file), 'console.log(1)')
        writeFileSync(join(assets, `${file}.map`), JSON.stringify(sampleMap))
        return { status: 0 }
      },
    })
    assert.equal(id, '2.8.3-test')

    // 产物目录不得残留 .map，私有归档目录应存在对应 .map
    assert.equal(existsSync(join(root, 'dist', 'assets', 'Workbench-abc.js.map')), false)
    assert.equal(existsSync(join(root, 'dist-mobile', 'assets', 'index-xyz.js.map')), false)
    assert.equal(existsSync(join(root, '.sourcemaps', '2.8.3-test', 'desktop', 'assets', 'Workbench-abc.js.map')), true)
    assert.equal(existsSync(join(root, '.sourcemaps', '2.8.3-test', 'mobile', 'assets', 'index-xyz.js.map')), true)

    const resolved = resolveTelemetryLocation({
      root,
      buildId: '2.8.3-test',
      location: 'assets/Workbench-abc.js:1:13',
      target: 'desktop',
    })
    assert.deepEqual(
      { source: resolved?.source, line: resolved?.line, column: resolved?.column },
      { source: 'src/views/Workbench.vue', line: 20, column: 2 },
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('剥离构建 hash 的遥测坐标可按归档 map 的 hash 文件名反解', async () => {
  const root = await fixture()
  const sampleMap = {
    version: 3,
    sources: ['../../src/views/Workbench.vue'],
    names: ['sendPrompt'],
    mappings: 'AASGA,YAUF',
  }
  try {
    const targetDir = join(root, '.sourcemaps', '2.8.3-test', 'desktop', 'assets')
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, 'Workbench-BNBX9-Ys.js.map'), JSON.stringify(sampleMap))

    const resolved = resolveTelemetryLocation({
      root,
      buildId: '2.8.3-test',
      location: 'assets/Workbench.js:1:13',
      target: 'desktop',
    })
    assert.deepEqual(
      { source: resolved?.source, line: resolved?.line, column: resolved?.column },
      { source: 'src/views/Workbench.vue', line: 20, column: 2 },
    )
    assert.equal(resolved?.mapPath.endsWith('Workbench-BNBX9-Ys.js.map'), true)

    // 多个候选必须报歧义，不能随意挑一个
    writeFileSync(join(targetDir, 'Workbench-ABCDEFGH.js.map'), JSON.stringify(sampleMap))
    assert.throws(
      () =>
        resolveTelemetryLocation({
          root,
          buildId: '2.8.3-test',
          location: 'assets/Workbench.js:1:13',
        }),
      /多个候选归档 SourceMap/,
    )

    // 原名 map 存在时优先使用原名
    writeFileSync(join(targetDir, 'Workbench.js.map'), JSON.stringify(sampleMap))
    const direct = resolveTelemetryLocation({
      root,
      buildId: '2.8.3-test',
      location: 'assets/Workbench.js:1:13',
    })
    assert.equal(direct?.mapPath.endsWith('Workbench.js.map'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('移动端构建失败时立即清理桌面端已生成的 SourceMap，避免产物残留', async () => {
  const root = await fixture()
  try {
    assert.throws(
      () =>
        buildWeb({
          root,
          env: { BUILD_ID: '2.8.3-fail' },
          exec: (_command, args) => {
            if (args.includes('vite.mobile.config.ts')) return { status: 1 }
            const assets = join(root, 'dist', 'assets')
            mkdirSync(assets, { recursive: true })
            writeFileSync(join(assets, 'app-123.js'), 'console.log(1)')
            writeFileSync(join(assets, 'app-123.js.map'), '{"version":3,"sources":[],"mappings":""}')
            return { status: 0 }
          },
        }),
      /vite\.mobile\.config\.ts/,
    )
    assert.equal(existsSync(join(root, 'dist', 'assets', 'app-123.js.map')), false)
    assert.equal(existsSync(join(root, '.sourcemaps', '2.8.3-fail')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('构建与反解脚本拒绝非法 buildId、异常坐标、超长 VLQ 及错误 CLI 参数', async () => {
  const root = await fixture()
  try {
    for (const badId of ['.', '../escape', 'feat/branch', 'a\\b']) {
      assert.throws(() => archiveSourcemaps({ root, buildId: badId }), /非法 BUILD_ID/)
      assert.throws(() => buildWeb({ root, env: { BUILD_ID: badId }, exec: () => ({ status: 0 }) }), /非法 BUILD_ID/)
      assert.throws(
        () => resolveTelemetryLocation({ root, buildId: badId, location: 'assets/a.js:1:1' }),
        /非法 buildId/,
      )
    }

    for (const badLoc of ['assets//a.js:1:1', 'assets/./a.js:1:1', 'assets/../a.js:1:1']) {
      assert.throws(
        () => resolveTelemetryLocation({ root, buildId: '2.8.3', location: badLoc }),
        /非法前端坐标格式/,
      )
    }

    // 超长 VLQ 续传位必须抛溢出错误而不是静默 32 位回绕
    assert.throws(
      () => lookupSourceMap({ sources: ['a.ts'], mappings: 'gggggggA' }, 1, 1),
      /数值溢出/,
    )

    assert.deepEqual(parseCliArgs(['2.8.3', 'assets/a.js:1:2', '--target=mobile']), {
      buildId: '2.8.3',
      location: 'assets/a.js:1:2',
      target: 'mobile',
    })
    assert.throws(() => parseCliArgs(['2.8.3', 'assets/a.js:1:2', '--target']), /缺少值/)
    assert.throws(() => parseCliArgs(['2.8.3', 'assets/a.js:1:2', '--unknown']), /不支持的参数/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('移动端构建失败时立即停止，不返回成功构建号', async () => {
  const root = await fixture()
  try {
    assert.throws(
      () => buildWeb({
        root,
        env: {},
        exec: (_command, args) => ({ status: args.includes('vite.mobile.config.ts') ? 1 : 0 }),
      }),
      /vite.mobile.config.ts.*退出码 1/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
