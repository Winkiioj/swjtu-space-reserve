#!/usr/bin/env node
/**
 * sync-seat-shared.js — 把座位共享模块同步到各座位云函数目录
 *
 * 为什么需要它：微信云函数**不能跨目录 require**（每个函数独立打包），
 * 因此只能"一份源 + 多份副本"。本脚本负责在部署前把副本刷新，避免版本漂移。
 *
 * 安全约束（实施计划 §0.4）：
 *   - X5：必须使用**显式白名单**，禁止通配符 —— 防止误把文件写进教室函数目录
 *   - 只读取/写入下列 11 个座位函数；目录不存在则跳过并告警，绝不新建
 *
 * 用法：
 *   node scripts/sync-seat-shared.js             # 实际写入副本
 *   node scripts/sync-seat-shared.js --check     # 只校验是否一致；不一致退出码 1
 *   node scripts/sync-seat-shared.js --dry-run   # 只打印将要做什么
 */

const fs = require('fs')
const path = require('path')

/** 显式白名单：座位模块的 11 个云函数（不得增删通配） */
const SEAT_FUNCTIONS = [
  'searchAvailableSeats',
  'getAreaSeats',
  'occupySeat',
  'cancelReservation',
  'getUserReservations',
  'initSeats',
  'clearSeats',
  'fixSeatMatrix',
  'importSeats',
  'dailySeatProgress',
  'expireReservations',
  // 测试/运维工具（同样需要共享模块）
  'seatSeed',
  'seatSeedClean',
  'seatAudit',
  'seatRepair',
  'seatTestRunner'
]

/** 需要同步的共享文件（顺序无依赖：seatLogic 内部 require('./seatConstants')） */
const SHARED_FILES = ['seatConstants.js', 'seatLogic.js', 'seatDb.js']

const ROOT = path.join(__dirname, '..')
const SRC_DIR = path.join(ROOT, 'cloudfunctions', 'seat-shared')
const CF_DIR = path.join(ROOT, 'cloudfunctions')

const args = process.argv.slice(2)
const CHECK_ONLY = args.includes('--check')
const DRY_RUN = args.includes('--dry-run')

function readSource(file) {
  const p = path.join(SRC_DIR, file)
  if (!fs.existsSync(p)) {
    console.error(`✗ 源文件缺失：${p}`)
    process.exit(2)
  }
  return fs.readFileSync(p, 'utf8')
}

function main() {
  if (!fs.existsSync(SRC_DIR)) {
    console.error(`✗ 共享源目录不存在：${SRC_DIR}`)
    process.exit(2)
  }

  // 防御：源目录不能有 package.json，否则会被当成云函数部署
  if (fs.existsSync(path.join(SRC_DIR, 'package.json'))) {
    console.error('✗ cloudfunctions/seat-shared/ 不允许存在 package.json（会被当作云函数部署）')
    process.exit(2)
  }

  const sources = {}
  for (const f of SHARED_FILES) sources[f] = readSource(f)

  let same = 0
  const changed = []
  const missing = []
  const skipped = []

  for (const fn of SEAT_FUNCTIONS) {
    const dir = path.join(CF_DIR, fn)
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      skipped.push(fn)
      continue
    }
    for (const f of SHARED_FILES) {
      const target = path.join(dir, f)
      const exists = fs.existsSync(target)
      const current = exists ? fs.readFileSync(target, 'utf8') : null

      if (current === sources[f]) {
        same++
        continue
      }

      if (!exists) missing.push(`${fn}/${f}`)
      else changed.push(`${fn}/${f}`)

      if (!CHECK_ONLY && !DRY_RUN) {
        fs.writeFileSync(target, sources[f], 'utf8')
      }
    }
  }

  const label = CHECK_ONLY ? '[check]' : DRY_RUN ? '[dry-run]' : '[write]'
  console.log(`${label} 白名单函数 ${SEAT_FUNCTIONS.length} 个，共享文件 ${SHARED_FILES.length} 个`)
  console.log(`  已一致 : ${same}`)
  if (missing.length) console.log(`  待新建 : ${missing.length}  ${missing.join(', ')}`)
  if (changed.length) console.log(`  待更新 : ${changed.length}  ${changed.join(', ')}`)
  if (skipped.length) console.log(`  ⚠ 目录不存在，已跳过 : ${skipped.join(', ')}`)

  if (CHECK_ONLY && (missing.length || changed.length)) {
    console.error('✗ 副本与源不一致，请先执行 node scripts/sync-seat-shared.js')
    process.exit(1)
  }
  if (!CHECK_ONLY && !DRY_RUN && (missing.length || changed.length)) {
    console.log('✓ 同步完成')
  }
}

main()
