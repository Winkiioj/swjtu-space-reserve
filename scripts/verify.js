const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const commands = [
  ['scripts/check-cloud-manifests.js'], ['scripts/check-requires.js'],
  ['scripts/sync-shared.js', '--check'], ['scripts/sync-seat-shared.js', '--check'], ['scripts/check-pages.js'],
  ['scripts/test-date.js'], ['scripts/test-course.js'], ['scripts/test-lectures.js'], ['scripts/test-loadtest.js'],
  ['--test', ...fs.readdirSync(path.join(root, 'test')).filter(f => f.endsWith('.test.js')).map(f => `test/${f}`)]
]
for (const args of commands) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status || 1)
}
console.log('✓ 所有本地校验完成；真实微信及 Cloud Studio 验收需另行运行')
