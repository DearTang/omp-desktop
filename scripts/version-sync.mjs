#!/usr/bin/env node
/**
 * 版本号单一来源检查 / 同步。
 *
 * `src-tauri/Cargo.toml` 的 `[package] version` 是唯一手写版本号：
 * - `--check` 只读比较 Cargo.toml、package.json、tauri.conf.json，不一致时失败；
 * - `--sync` 仅把来源版本传播到 package.json 与 src-tauri/tauri.conf.json。
 *
 * pnpm-lock.yaml 不记录根包版本，无需同步。
 */
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..')

function readJSON(text, source) {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`解析 ${source} 失败：${error.message}`)
  }
}

function readCargoPackageVersion(text) {
  let inPackageSection = false
  for (const line of text.split(/\r?\n/)) {
    const section = line.match(/^\s*\[([^\]]+)]\s*$/)
    if (section) {
      inPackageSection = section[1] === 'package'
      continue
    }
    if (!inPackageSection) continue
    const version = line.match(/^\s*version\s*=\s*"([^"]+)"\s*(?:#.*)?$/)
    if (version) return version[1]
  }
  throw new Error('在 src-tauri/Cargo.toml 的 [package] 中找不到 `version = "…"`')
}

function requireVersion(value, source) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${source} 缺少有效的 version 字段`)
  }
  return value
}

export async function readVersionState(root = DEFAULT_ROOT) {
  const [cargo, packageText, tauriText] = await Promise.all([
    readFile(join(root, 'src-tauri', 'Cargo.toml'), 'utf8'),
    readFile(join(root, 'package.json'), 'utf8'),
    readFile(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'),
  ])
  const packageJson = readJSON(packageText, 'package.json')
  const tauriConfig = readJSON(tauriText, 'src-tauri/tauri.conf.json')

  return {
    cargo: requireVersion(readCargoPackageVersion(cargo), 'src-tauri/Cargo.toml'),
    packageJson: requireVersion(packageJson.version, 'package.json'),
    tauriConfig: requireVersion(tauriConfig.version, 'src-tauri/tauri.conf.json'),
  }
}

export function findVersionMismatches(state) {
  return [
    { source: 'package.json', expected: state.cargo, actual: state.packageJson },
    { source: 'src-tauri/tauri.conf.json', expected: state.cargo, actual: state.tauriConfig },
  ].filter(({ expected, actual }) => expected !== actual)
}

/**
 * 原子写：同目录临时文件 + rename。
 *
 * 直接 writeFile 是「先截断再写」，进程被杀/磁盘满会留下半截的 package.json
 * （本机已经被 PowerShell 的 GBK 误读坑坏过两个文件，不能再冒这个险）。
 * 同文件系统内 rename 是原子的，失败时原文件完好。
 */
export async function atomicWrite(path, text) {
  const tempPath = `${path}.version-sync.tmp`
  await writeFile(tempPath, text, 'utf8')
  try {
    await rename(tempPath, path)
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
}

async function writeVersion(path, value) {
  await atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`)
}

export async function syncVersionState(root = DEFAULT_ROOT) {
  const state = await readVersionState(root)
  const changed = []

  // 先把两份都算好再落盘：原来写完第一个才处理第二个，
  // 中途失败会留下「三处版本号只同步了一半」的状态，比不同步更难排查
  const packagePath = join(root, 'package.json')
  const tauriPath = join(root, 'src-tauri', 'tauri.conf.json')
  const pending = []

  if (state.packageJson !== state.cargo) {
    const packageJson = readJSON(await readFile(packagePath, 'utf8'), 'package.json')
    packageJson.version = state.cargo
    pending.push([packagePath, packageJson, 'package.json'])
  }

  if (state.tauriConfig !== state.cargo) {
    const tauriConfig = readJSON(await readFile(tauriPath, 'utf8'), 'src-tauri/tauri.conf.json')
    tauriConfig.version = state.cargo
    pending.push([tauriPath, tauriConfig, 'src-tauri/tauri.conf.json'])
  }

  for (const [path, value, source] of pending) {
    await writeVersion(path, value)
    changed.push(source)
  }

  return changed
}

export async function runVersionCommand(mode, root = DEFAULT_ROOT) {
  if (mode !== '--check' && mode !== '--sync') {
    throw new Error('用法：node scripts/version-sync.mjs <--check|--sync>')
  }

  const state = await readVersionState(root)
  if (mode === '--check') {
    const mismatches = findVersionMismatches(state)
    if (mismatches.length) {
      const details = mismatches
        .map(({ source, expected, actual }) => `${source}: ${actual}（应为 ${expected}）`)
        .join('；')
      throw new Error(`版本号不一致：${details}`)
    }
    console.log(`[version-check] 已一致（${state.cargo}，Cargo.toml 为唯一来源）`)
    return { mode, version: state.cargo, changed: [] }
  }

  const changed = await syncVersionState(root)
  if (!changed.length) {
    console.log(`[version-sync] 已一致（${state.cargo}，Cargo.toml 为唯一来源）`)
  } else {
    for (const source of changed) console.log(`[version-sync] ${source} -> ${state.cargo}`)
  }
  return { mode, version: state.cargo, changed }
}

function isDirectInvocation() {
  return Boolean(process.argv[1]) && resolve(process.argv[1]) === SCRIPT_PATH
}

if (isDirectInvocation()) {
  runVersionCommand(process.argv[2]).catch((error) => {
    console.error(`[version-sync] ${error.message}`)
    process.exitCode = 1
  })
}
