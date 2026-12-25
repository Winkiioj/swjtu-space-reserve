const fs = require('node:fs')
const path = require('node:path')
let count = 0
for (const dir of fs.readdirSync(path.join(__dirname, '../cloudfunctions'))) {
  const file = path.join(__dirname, '../cloudfunctions', dir, 'package.json')
  if (!fs.existsSync(file)) continue
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (manifest.dependencies?.sax !== '1.8.1' || manifest.overrides?.sax !== '1.8.1') {
    throw new Error(`${dir}: 请显式固定 sax 1.8.1，兼容 Node.js 16 和旧云端安装器`)
  }
  if (manifest.dependencies['wx-server-sdk'] === 'latest') throw new Error(`${dir}: SDK 不应使用 latest`)
  count++
}
console.log(`✓ ${count} 个云函数依赖均已固定兼容版本`)
