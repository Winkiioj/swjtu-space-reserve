const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const CF = path.join(ROOT, 'cloudfunctions')
const MP = path.join(ROOT, 'miniprogram')
const SHOTS = ['date', 'auth', 'guard', 'course', 'subscribe', 'response', 'constants']

// ---- 1. 共享副本传递依赖 ----
const deps = {}
for (const m of SHOTS) {
  const p = path.join(CF, '_shared', m + '.js')
  if (!fs.existsSync(p)) continue
  const src = fs.readFileSync(p, 'utf8')
  deps[m] = new Set()
  const re = /require\(\s*['"]\.\/([A-Za-z0-9_]+)['"]\s*\)/g
  let x
  while ((x = re.exec(src))) if (SHOTS.includes(x[1])) deps[m].add(x[1])
}
function closure(m) {
  const out = new Set(); const st = [m]
  while (st.length) {
    const c = st.pop()
    if (out.has(c)) continue
    out.add(c)
    for (const d of deps[c] || []) st.push(d)
  }
  return out
}
const dirs = fs.readdirSync(CF).filter(d => d !== '_shared' && fs.statSync(path.join(CF, d)).isDirectory())
const unusedShared = []
for (const d of dirs) {
  const ip = path.join(CF, d, 'index.js')
  if (!fs.existsSync(ip)) continue
  const src = fs.readFileSync(ip, 'utf8')
  const needed = new Set()
  for (const m of SHOTS) {
    const re = new RegExp(`require\\(\\s*['"]\\./${m}['"]\\s*\\)`)
    if (re.test(src)) for (const x of closure(m)) needed.add(x)
  }
  for (const m of SHOTS) {
    if (fs.existsSync(path.join(CF, d, m + '.js')) && !needed.has(m)) unusedShared.push(`${d}/${m}.js`)
  }
}
console.log('=== 真正未被需要的共享副本 ===')
console.log('  数量:', unusedShared.length)
unusedShared.forEach(u => console.log('   ', u))

// ---- 2. 小程序 utils 引用 ----
const mpJs = []
;(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (e.name !== 'scripts') walk(p) }
    else if (e.name.endsWith('.js')) mpJs.push(p)
  }
})(MP)
const modNames = new Set()
for (const f of mpJs) {
  const src = fs.readFileSync(f, 'utf8')
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g
  let x
  while ((x = re.exec(src))) modNames.add(x[1].split('/').pop().replace(/\.js$/, ''))
}
console.log('\n=== miniprogram/utils 引用情况 ===')
for (const u of fs.readdirSync(path.join(MP, 'utils'))) {
  const n = u.replace(/\.js$/, '')
  console.log('  ', u.padEnd(18), modNames.has(n) ? '在用' : '★ 未引用')
}

// ---- 3. 小程序 images 引用 ----
console.log('\n=== miniprogram/images 引用情况 ===')
const allText = mpJs.concat(
  fs.readdirSync(path.join(MP, 'pages'), { recursive: true })
    .filter(f => f.endsWith('.wxml') || f.endsWith('.wxss'))
    .map(f => path.join(MP, 'pages', f))
).map(f => fs.readFileSync(f, 'utf8')).join('\n')
;(function walkImg(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkImg(p)
    else {
      const rel = '/images/' + path.relative(path.join(MP, 'images'), p).replace(/\\/g, '/')
      console.log('  ', path.relative(MP, p).padEnd(36), allText.includes(rel) ? '在用' : '★ 未引用')
    }
  }
})(path.join(MP, 'images'))

// ---- 4. docs 引用情况 ----
console.log('\n=== docs 中未被任何其它文档引用的文件 ===')
const docsDir = path.join(ROOT, 'docs')
const docs = fs.readdirSync(docsDir)
for (const d of docs) {
  if (d === '内部试用问题台账.xlsx') continue
  let hit = 0
  for (const o of docs) {
    if (o === d) continue
    if (!/\.(md|txt)$/.test(o)) continue
    const src = fs.readFileSync(path.join(docsDir, o), 'utf8')
    if (src.includes(d)) hit++
  }
  console.log('  ', d.padEnd(40), hit > 0 ? `被 ${hit} 份引用` : '★ 无引用')
}
