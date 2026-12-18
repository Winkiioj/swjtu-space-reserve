#!/usr/bin/env node
/**
 * sync-shared.js — 把 cloudfunctions/_shared/ 下的共享模块同步到各云函数目录
 *
 * 【为什么需要】
 * 微信云函数按目录独立打包，`require('../_shared/xxx')` 会超出函数根目录而失败，
 * 因此每个需要共享模块的云函数目录下都必须有一份**同名拷贝**。
 * 手工复制极易漏改、漂移（本项目已出现 constants.js 分裂成 4 个版本）。
 *
 * 【用法】
 *   node scripts/sync-shared.js          # 同步全部
 *   node scripts/sync-shared.js --check  # 只检查是否一致，不写入（可用于提交前校验）
 *
 * 【真源】
 *   cloudfunctions/_shared/  ——  只在这里修改共享模块
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const CF_DIR = path.join(ROOT, 'cloudfunctions')
const SHARED_DIR = path.join(CF_DIR, '_shared')

/**
 * 需要同步的模块名
 *
 * 已纳入：
 *   date.js      —— 北京时间换算 + 座位矩阵形状工具
 *   auth.js      —— 管理员鉴权（真实 openid 优先 + 渐进迁移）
 *   guard.js     —— 定时任务/运维工具的访问控制
 *   course.js    —— 课表真源（Courses）与派生矩阵
 *   subscribe.js —— 微信订阅消息推送（模板 ID 由环境变量注入）
 *   response.js  —— 统一响应格式（13 份原本已完全一致）
 *   constants.js —— 状态枚举与矩阵常量
 *                  （_shared 版本是其余各版本的**严格超集**，已逐个核对
 *                    所有函数的解构需求都能满足，因此可安全统一）
 *
 * 尚未纳入：audit.js / dbutils.js
 * 原因：两者仍有多处副本，统一前需逐函数核对其调用签名（如 getAllDocs 的
 *      参数顺序在各副本间是否一致），留待后续逐个收敛。
 *
 * ⚠️ 教训：新增共享模块后**必须**把它加进下面的 MODULES，
 *    否则 require 该模块的云函数会因为目录里没有副本而在加载时直接失败。
 *    sync-shared.js --check 现在也会检查这一点（见 checkMissingCopies）。
 */
const MODULES = ['date.js', 'auth.js', 'guard.js', 'course.js', 'subscribe.js', 'response.js', 'constants.js']

/** 需要跳过、不作为云函数目录处理的目录名 */
const SKIP_DIRS = new Set(['_shared', 'node_modules'])

const checkOnly = process.argv.includes('--check')

/**
 * 生成带「自动生成」标记的文件头
 * @param {string} moduleName
 * @param {string} body
 */
function withBanner(moduleName, body) {
  // 跟随正文的换行风格：部分机器/检出（core.autocrlf=true）是 CRLF，
  // 若文件头写死 LF，会与副本整体 CRLF 产生逐字节不一致，导致 --check 误报。
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const banner = [
    '/* ============================================================================',
    ` * ⚠️ 自动生成文件 — 请勿直接修改`,
    ` * 真源：cloudfunctions/_shared/${moduleName}`,
    ` * 同步：node scripts/sync-shared.js`,
    ' * ========================================================================== */',
    ''
  ].join(eol)
  return banner + body
}

function main() {
  if (!fs.existsSync(SHARED_DIR)) {
    console.error(`✗ 找不到真源目录：${SHARED_DIR}`)
    process.exit(1)
  }

  const fnDirs = fs.readdirSync(CF_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && !SKIP_DIRS.has(d.name))
    .map(d => path.join(CF_DIR, d.name))

  // 预读真源内容
  const sources = {}
  for (const m of MODULES) {
    const p = path.join(SHARED_DIR, m)
    if (fs.existsSync(p)) sources[m] = withBanner(m, fs.readFileSync(p, 'utf8'))
  }

  // ===== 共享模块之间的依赖关系 =====
  //
  // 关键：云函数按目录独立打包，require 是**逐层**解析的。
  // 例如 initSeats/index.js 只 require('./guard')，但 guard.js 内部又
  // require('./auth')——若不把 auth.js 一并分发，函数在加载时就会
  // `Cannot find module './auth'`，属于部署后才暴露的致命错误。
  // 因此这里要做**传递闭包**，而不是只分发 index.js 直接 require 的模块。
  const depMap = {} // 模块名(不含扩展) -> 依赖的模块名(不含扩展)
  for (const m of Object.keys(sources)) {
    const base = m.replace(/\.js$/, '')
    const src = sources[m]
    const deps = new Set()
    const re = /require\(\s*['"]\.\/([A-Za-z0-9_]+)['"]\s*\)/g
    let mm
    while ((mm = re.exec(src)) !== null) {
      const dep = mm[1]
      // 只关心本目录内会分发的共享模块（跳过 wx-server-sdk 等外部依赖）
      if (Object.prototype.hasOwnProperty.call(sources, `${dep}.js`)) deps.add(dep)
    }
    depMap[base] = deps
  }

  /**
   * 求某个共享模块的传递依赖闭包（含自身）
   * @param {string} base 模块名（不含 .js）
   * @returns {Set<string>}
   */
  function collectWithDeps(base) {
    const out = new Set()
    const stack = [base]
    while (stack.length > 0) {
      const cur = stack.pop()
      if (out.has(cur)) continue
      out.add(cur)
      const deps = depMap[cur]
      if (deps) for (const d of deps) stack.push(d)
    }
    return out
  }

  let copied = 0
  let skipped = 0
  const drifted = []
  const missing = []

  for (const dir of fnDirs) {
    const fnName = path.basename(dir)

    // 该函数实际 require 了哪些共享模块
    const indexPath = path.join(dir, 'index.js')
    if (!fs.existsSync(indexPath)) continue
    const indexSrc = fs.readFileSync(indexPath, 'utf8')

    // 该函数需要的共享模块 = index.js 直接 require 的 + 这些模块的传递依赖
    const neededBases = new Set()
    for (const m of Object.keys(sources)) {
      const b = m.replace(/\.js$/, '')
      const re = new RegExp(`require\\(\\s*['"]\\./${b}(\\.js)?['"]\\s*\\)`)
      if (re.test(indexSrc)) {
        for (const x of collectWithDeps(b)) neededBases.add(x)
      }
    }

    for (const m of Object.keys(sources)) {
      const base = m.replace(/\.js$/, '')
      // 匹配 require('./date') / require("./date") 及带 .js 的写法
      const re = new RegExp(`require\\(\\s*['"]\\./${base}(\\.js)?['"]\\s*\\)`)
      // 已在 neededBases 里（直接或传递依赖）才分发
      if (!neededBases.has(base)) continue

      const dest = path.join(dir, m)
      const content = sources[m]
      const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null

      if (existing === content) {
        skipped++
        continue
      }

      // 区分「不存在」与「存在但内容不同」：
      // 不存在的副本会让云函数加载时直接失败，是最严重的情况，
      // 必须单独记录，否则 --check 会把它当作「无需处理」而静默放过。
      if (existing === null) {
        missing.push(`${fnName}/${m}`)
      } else {
        drifted.push(`${fnName}/${m}`)
      }

      if (checkOnly) continue

      fs.writeFileSync(dest, content, 'utf8')
      copied++
    }
  }

  if (checkOnly) {
    let failed = false
    if (missing.length > 0) {
      console.error(`✗ 以下共享模块副本**缺失**（云函数部署后会加载失败）：`)
      missing.forEach(d => console.error(`    - ${d}`))
      failed = true
    }
    if (drifted.length > 0) {
      console.error(`✗ 以下共享模块副本与真源不一致：`)
      drifted.forEach(d => console.error(`    - ${d}`))
      failed = true
    }
    if (failed) {
      console.error(`  请运行 node scripts/sync-shared.js 修复。`)
      process.exit(1)
    }
    // 一致性之外再查一件事：有没有函数 require 了某个共享模块，
    // 但该目录里既没有副本、该模块也不在 MODULES 清单里。
    // 这类问题不会体现为「副本漂移」，却会让云函数加载时直接失败。
    const undeclared = findUndeclaredRequires(fnDirs)
    if (undeclared.length > 0) {
      console.error(`✗ 以下云函数 require 了既无本地副本、也未纳入清单的共享模块（部署后会加载失败）：`)
      undeclared.forEach(d => console.error(`    - ${d}`))
      console.error(`  请把对应模块名加入 scripts/sync-shared.js 的 MODULES 后重新同步。`)
      process.exit(1)
    }
    console.log(`✓ 全部共享模块副本与真源一致（已检查 ${skipped} 个），且无未纳入清单的引用`)
    return
  }

  console.log(`✓ 同步完成：写入 ${copied} 个文件，已是最新 ${skipped} 个`)
  if (drifted.length > 0) {
    console.log(`  已覆盖以下曾漂移的副本：`)
    drifted.forEach(d => console.log(`    - ${d}`))
  }

  const undeclared = findUndeclaredRequires(fnDirs)
  if (undeclared.length > 0) {
    console.warn(`⚠ 以下云函数 require 了未纳入 MODULES 的共享模块，请补进清单：`)
    undeclared.forEach(d => console.warn(`    - ${d}`))
  }
}

/**
 * 找出「require 了共享模块，但该目录下既没有副本、也不在 MODULES 清单里」的调用点。
 *
 * 只有这种组合才会让云函数**在加载时直接失败**（require 找不到文件）。
 * 若目录里已有可用副本（例如 audit.js / dbutils.js 目前各自维护），
 * 即使未纳入同步清单也能正常工作，不算错误。
 * @param {string[]} fnDirs
 * @returns {string[]}
 */
function findUndeclaredRequires(fnDirs) {
  if (!fs.existsSync(SHARED_DIR)) return []
  const declared = new Set(MODULES.map(m => m.replace(/\.js$/, '')))
  const sharedModules = fs.readdirSync(SHARED_DIR)
    .filter(f => f.endsWith('.js'))
    .map(f => f.replace(/\.js$/, ''))

  const problems = []
  for (const dir of fnDirs) {
    const indexPath = path.join(dir, 'index.js')
    if (!fs.existsSync(indexPath)) continue
    const src = fs.readFileSync(indexPath, 'utf8')
    for (const mod of sharedModules) {
      if (declared.has(mod)) continue
      const re = new RegExp(`require\\(\\s*['"]\\./${mod}['"]\\s*\\)`)
      if (!re.test(src)) continue
      // 目录里已有本地副本 → 能正常加载，不报
      if (fs.existsSync(path.join(dir, `${mod}.js`))) continue
      problems.push(`${path.basename(dir)} requires './${mod}' but has no local copy and it is not in MODULES`)
    }
  }
  return problems
}

main()
