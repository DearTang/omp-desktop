import assert from 'node:assert/strict'
import test from 'node:test'

import { authScheme, ghAssetName, parseGithubRemote, shouldSkipAsset } from './publish-github-release.mjs'

test('ghAssetName 按 GitHub 的空白替换规则取名', () => {
  // GitHub 会把附件名里的空格换成点，清单必须用同一个名字，否则下载方按名校验失败
  assert.equal(ghAssetName('G:/x/OMP Desktop_2.9.0_x64-setup.exe'), 'OMP.Desktop_2.9.0_x64-setup.exe')
  assert.equal(ghAssetName('remote-web-2.9.0.tar.gz'), 'remote-web-2.9.0.tar.gz')
  assert.equal(ghAssetName('a  b_c.deb'), 'a.b_c.deb')
})

test('parseGithubRemote 支持 https / ssh 三种远端写法', () => {
  const cases = [
    'https://github.com/DearTang/omp-desktop.git',
    'https://github.com/DearTang/omp-desktop',
    'git@github.com:DearTang/omp-desktop.git',
    'ssh://git@github.com/DearTang/omp-desktop.git',
    '  https://github.com/DearTang/omp-desktop/  ',
  ]
  for (const url of cases) {
    assert.deepEqual(parseGithubRemote(url), { owner: 'DearTang', repo: 'omp-desktop' }, url)
  }
})

test('parseGithubRemote 拒绝非 GitHub 远端', () => {
  assert.equal(parseGithubRemote('https://gitee.com/argustang/omp-desktop.git'), null)
  assert.equal(parseGithubRemote(''), null)
  assert.equal(parseGithubRemote(undefined), null)
})

test('authScheme 按令牌种类选认证方案', () => {
  assert.equal(authScheme('github_pat_11ABCDEFG'), 'Bearer')
  assert.equal(authScheme('ghp_classicToken'), 'token')
  assert.equal(authScheme(''), 'token')
})

test('shouldSkipAsset 只在同名同体积时跳过', () => {
  const assets = [
    { name: 'OMP Desktop_2.9.0_x64-setup.exe', size: 15135526 },
    { name: 'remote-web-2.9.0.tar.gz', size: 812345 },
  ]
  assert.equal(shouldSkipAsset(assets, 'OMP Desktop_2.9.0_x64-setup.exe', 15135526), true)
  // 同名不同体积：必须覆盖上传，不能当成已上传
  assert.equal(shouldSkipAsset(assets, 'OMP Desktop_2.9.0_x64-setup.exe', 42), false)
  assert.equal(shouldSkipAsset(assets, 'SHA256SUMS', 88), false)
  assert.equal(shouldSkipAsset([], 'SHA256SUMS', 88), false)
  assert.equal(shouldSkipAsset(undefined, 'SHA256SUMS', 88), false)
})
