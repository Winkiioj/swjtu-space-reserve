#!/usr/bin/env node
/**
 * build-seed-package.js — 把 testdata/ 打包进云函数 bulkSeed 的 data 目录
 *
 * 【为什么要把数据塞进云函数】
 * 云函数只能读自己目录下的文件，也无法访问开发者电脑上的 testdata/。
 * 把数据随函数一起上传，是"零额外组件"实现批量导入的最简方式：
 *   bulkSeed 直接 require 同目录的 data/*.jsonl，不需要云存储、不需要公网接口。
 *
 * 【格式】JSON Lines（每行一个 JSON），便于按行切片、按偏移续跑。
 *
 * 【幂等键】为 applications / reservations 注入 `_seedKey`。
 * 这两类没有天然唯一键，重复导入会产生重复记录；带 `_seedKey` 后
 * 导入器可以"已存在则跳过"，从而支持断点续跑与重复执行。
 *
 * 用法：node scripts/build-seed-package.js [--src=testdata] [--out=cloudfunctions/bulkSeed/data]
 */

const fs = require('fs')
const path = require('path')

const args = {}
for (const raw of process.argv.slice(2)) {
  const m = /^--([a-zA-Z]+)(?:=(.*))?$/.exec(raw)
  if (m) args[m[1]] = m[2]
}

const ROOT = path.resolve(__dirname, '..')
const SRC = path.resolve(ROOT, args.src || 'testdata')
const OUT = path.resolve(ROOT, args.out || 'cloudfunctions/bulkSeed/data')

const COLLECTIONS = ['classrooms', 'seats', 'users', 'courses', 'applications', 'reservations']

function readShards(name) {
  const files = fs.readdirSync(SRC)
    .filter(f => f === `${name}.json` || new RegExp(`^${name}-\\d+\\.json$`).test(f))
    .sort()
  const rows = []
  for (const f of files) {
    const arr = JSON.parse(fs.readFileSync(path.join(SRC, f), 'utf8'))
    rows.push(...arr)
  }
  return { rows, files: files.length }
}

function main() {
  if (!fs.existsSync(SRC)) {
    console.error(`✗ 找不到数据目录：${SRC}\n  请先运行 node scripts/gen-test-data.js`)
    process.exit(1)
  }
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true })

  const manifestPath = path.join(SRC, 'manifest.json')
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : null

  console.log('=== 打包种子数据 ===')
  console.log(`  源目录: ${SRC}`)
  console.log(`  目标  : ${OUT}\n`)

  const meta = {
    builtAt: new Date().toISOString(),
    source: path.relative(ROOT, SRC),
    seed: manifest ? manifest.seed : null,
    today: manifest ? manifest.today : null,
    counts: {},
    bytes: {}
  }

  let totalBytes = 0

  for (const name of COLLECTIONS) {
    const { rows, files } = readShards(name)
    if (rows.length === 0) {
      console.warn(`  ! ${name}: 无数据，跳过`)
      continue
    }

    // 为无天然唯一键的集合注入幂等键
    if (name === 'applications') {
      rows.forEach((r, i) => { r._seedKey = `seed_app_${String(i + 1).padStart(6, '0')}` })
    } else if (name === 'reservations') {
      rows.forEach((r, i) => { r._seedKey = `seed_res_${String(i + 1).padStart(7, '0')}` })
    }

    const lines = rows.map(r => JSON.stringify(r))
    const buf = Buffer.from(lines.join('\n') + '\n', 'utf8')
    fs.writeFileSync(path.join(OUT, `${name}.jsonl`), buf)

    meta.counts[name] = rows.length
    meta.bytes[name] = buf.length
    totalBytes += buf.length

    console.log(
      `  ${name.padEnd(14)} ${String(rows.length).padStart(6)} 条  ` +
      `${String(files).padStart(2)} 分片 → ${(buf.length / 1024).toFixed(0)} KB`
    )
  }

  fs.writeFileSync(path.join(OUT, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')

  console.log(`\n合计 ${(totalBytes / 1024 / 1024).toFixed(2)} MB`)
  console.log(`已写入 ${OUT}`)
  console.log('\n下一步：把 bulkSeed 云函数连同 data/ 一起上传，然后调用 { "action": "status" } 查看清单。')
}

main()
