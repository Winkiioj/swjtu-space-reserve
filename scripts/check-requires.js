#!/usr/bin/env node
/**
 * check-requires.js — 静态检查每个云函数里 `require('./xxx')` 能否解析到真实文件
 *
 * 为什么需要：`node --check` 只做语法检查，**不会**验证 require 的目标是否存在。
 * 而微信云函数按目录独立打包，缺一个副本就会在部署后运行时报
 * `Cannot find module './xxx'` —— 这类问题在本地语法检查里完全看不出来。
 *
 * 用法：node scripts/check-requires.js
 * 退出码：0 = 全部可解析，1 = 有缺失
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const CF = path.join(ROOT, 'cloudfunctions')

const SKIP = new Set(['_shared', 'node_modules'])
const problems = []
const checked = new Set() // 记录被引用的本地模块总数

function checkDir(dir, label) {
  const indexPath = path.join(dir, 'index.js')
  if (!fs.existsSync(indexPath)) return
  const src = fs.readFileSync(indexPath, 'utf8')

  // 只处理相对路径 require：require('./x') 或 require("./x.js")
  const re = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g
  let m
  while ((m = re.exec(src)) !== null) {
    const spec = m[1]
    const base = path.resolve(dir, spec)
    const candidates = [base, `${base}.js`, path.join(base, 'index.js')]
    checked.add(`${label}:${spec}`)
    if (!candidates.some(c => fs.existsSync(c) && fs.statSync(c).isFile())) {
      problems.push(`${label}  require('${spec}')  → 找不到文件（尝试过：${path.basename(base)}[.js]）`)
    }
  }
}

for (const d of fs.readdirSync(CF, { withFileTypes: true })) {
  if (!d.isDirectory() || SKIP.has(d.name)) continue
  checkDir(path.join(CF, d.name), d.name)
}

// 顺带检查 _shared 内部互相引用
checkDir(path.join(CF, '_shared'), '_shared')

if (problems.length > 0) {
  console.error('✗ 以下 require 无法解析（云函数部署后会报 Cannot find module）：')
  problems.forEach(p => console.error(`    - ${p}`))
  console.error('\n  修复：运行 node scripts/sync-shared.js')
  process.exit(1)
}

console.log(`✓ 全部 ${checked.size} 处相对 require 均可解析`)
