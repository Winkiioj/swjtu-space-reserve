#!/usr/bin/env node
/**
 * check-pages.js — 页面注册完整性检查
 *
 * 为什么需要：`app.json` 里页面可以写在主包 `pages`，也可以写在 `subPackages`
 * 里（分包）。两者的**完整路径都是 `root + '/' + page`**，所以页面"搬家"后
 * 看 `pages` 数组会以为页面消失了——实际上只是注册位置变了。
 *
 * 本脚本做四件事：
 *   ① 汇总所有注册页面（主包 + 分包），输出完整路径
 *   ② 校验每个注册页面都有 js/json/wxml/wxss 四件套
 *   ③ 扫描所有跳转（navigateTo/redirectTo/reLaunch/switchTab），确认目标已注册
 *   ④ 反向扫描：页面目录存在但未注册（说明漏注册）
 *
 * 用法：node scripts/check-pages.js
 * 退出码：0 = 全部正常，1 = 有问题
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const MP = path.join(ROOT, 'miniprogram')
const APP_JSON = path.join(MP, 'app.json')

const problems = []

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

const app = readJson(APP_JSON)

// ---------- ① 汇总注册页面 ----------
const registered = new Map() // 完整路径 -> 所属包

for (const p of app.pages || []) {
  registered.set(p.replace(/^\//, ''), '主包')
}

const subPackages = app.subPackages || app.subpackages || []
for (const sp of subPackages) {
  const root = sp.root.replace(/\/$/, '')
  for (const p of sp.pages || []) {
    const full = `${root}/${p}`.replace(/^\//, '')
    if (registered.has(full)) {
      problems.push(`页面重复注册：${full}（${registered.get(full)} 与分包 ${root}）`)
    }
    registered.set(full, `分包 ${root}${sp.name ? ` (${sp.name})` : ''}`)
  }
}

console.log('=== 已注册页面 ===')
for (const [p, pkg] of [...registered.entries()].sort()) {
  console.log(`  ${p.padEnd(48)} [${pkg}]`)
}
console.log(`\n合计 ${registered.size} 个页面（主包 ${(app.pages || []).length}，分包 ${registered.size - (app.pages || []).length}）\n`)

// ---------- ② 四件套完整性 ----------
console.log('=== 四件套检查 ===')
const EXTS = ['.js', '.json', '.wxml', '.wxss']
for (const p of registered.keys()) {
  const base = path.join(MP, p)
  const missing = EXTS.filter(ext => !fs.existsSync(base + ext))
  if (missing.length > 0) {
    problems.push(`页面 ${p} 缺少文件：${missing.join(' ')}`)
  }
}
const missingCount = problems.filter(x => x.includes('缺少文件')).length
console.log(missingCount === 0 ? `  ✓ ${registered.size} 个页面四件套齐全` : `  ✗ ${missingCount} 个页面缺文件`)

// ---------- ③ 跳转目标是否已注册 ----------
console.log('\n=== 跳转目标检查 ===')
const navRe = /(navigateTo|redirectTo|reLaunch|switchTab)\s*\(\s*\{[^}]*?url\s*:\s*[`'"]([^`'"]+)[`'"]/g
const navTargets = new Map() // 目标路径 -> 出现位置[]

function walk(dir, out = []) {
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (d.name === 'node_modules') continue
    const full = path.join(dir, d.name)
    if (d.isDirectory()) walk(full, out)
    else if (d.name.endsWith('.js')) out.push(full)
  }
  return out
}

for (const file of walk(MP)) {
  const src = fs.readFileSync(file, 'utf8')
  let m
  // 重置 lastIndex（正则带 g）
  navRe.lastIndex = 0
  while ((m = navRe.exec(src)) !== null) {
    let url = m[2].split('?')[0] // 去掉 query
    url = url.replace(/^\//, '')
    if (!url) continue
    const loc = `${path.relative(ROOT, file).replace(/\\/g, '/')}`
    if (!navTargets.has(url)) navTargets.set(url, [])
    navTargets.get(url).push(loc)
  }
}

let navOk = 0
for (const [url, locs] of [...navTargets.entries()].sort()) {
  if (registered.has(url)) {
    navOk++
  } else {
    problems.push(`跳转目标未注册：/${url}（在 ${locs.join(', ')}）`)
  }
}
console.log(`  ${navOk}/${navTargets.size} 个跳转目标已注册`)

// ---------- ④ 目录存在但未注册 ----------
console.log('\n=== 未注册页面目录检查 ===')
const pagesDir = path.join(MP, 'pages')
const unregistered = []

/**
 * 页面目录的命名约定：目录 `pages/foo` 内的 `foo.js`（或 `index.js`）
 * 对应注册路径 `pages/foo/foo`（或 `pages/foo/index`）。
 * 所以判断"是否注册"要用【目录 + 文件名】，不是只用目录。
 */
function findPageDirs(dir, rel) {
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    const full = path.join(dir, d.name)
    const relPath = `${rel}/${d.name}`
    const jsName = path.join(full, `${d.name}.js`)
    const indexName = path.join(full, 'index.js')

    if (fs.existsSync(jsName)) {
      const expected = `${relPath}/${d.name}`
      if (!registered.has(expected)) unregistered.push(expected)
    } else if (fs.existsSync(indexName)) {
      const expected = `${relPath}/index`
      if (!registered.has(expected)) unregistered.push(expected)
    }
    findPageDirs(full, relPath)
  }
}
findPageDirs(pagesDir, 'pages')

if (unregistered.length === 0) {
  console.log('  ✓ 没有"文件存在但未注册"的页面')
} else {
  for (const u of unregistered) {
    console.log(`  ! ${u} 存在但未在 app.json 注册`)
  }
}

// ---------- 结论 ----------
console.log('\n=== 结论 ===')
if (problems.length === 0) {
  console.log(`  ✓ 全部正常：${registered.size} 个页面均已注册且文件齐全，${navTargets.size} 个跳转目标全部可解析`)
  process.exit(0)
} else {
  console.log('  ✗ 发现以下问题：')
  problems.forEach(p => console.log(`    - ${p}`))
  process.exit(1)
}
