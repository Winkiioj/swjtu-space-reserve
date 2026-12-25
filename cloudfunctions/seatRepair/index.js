/**
 * seatRepair — 座位数据修复（默认 dry-run，只报告不改动）
 *
 * 核心思路：**以账本为准重算数组**。对于今天的预约，谁持有哪个座位/讲次由
 * Reservations 决定，Seats 里的数组是它的投影。因此 reconcile 能一次修好：
 *   - 数组形状异常（badShape）
 *   - 账本有、数组没有（missingOccupancy）
 *   - 数组有、账本没有（orphanOccupancy）
 *
 * 可修项：
 *   reconcile  按活跃预约重算两天的数组（默认开启）
 *   floor      补 floor 字段（从 areaBelong 解析）
 *   version    补 version: 0（P3 乐观锁前置）
 *   orphan     把指向不存在座位的 active 预约标记为 cancelled + orphaned
 *
 * 刻意不做：把"形状异常但账本无记录"的座位猜测成某种占用——一律置空，
 *           因为没有任何依据推断历史占用。
 *
 * 用法：
 *   { confirm: true }                              只报告（dryRun=true）
 *   { confirm: true, dryRun: false }               实际执行
 *   { confirm: true, dryRun: false, fix: { floor: false } }
 *
 * 依赖：./seatConstants、./seatLogic（部署前执行 sync 脚本）
 */

const cloud = require('wx-server-sdk')

let S = null
let L = null
try {
  S = require('./seatConstants')
  L = require('./seatLogic')
} catch (err) {
  console.error('[seatRepair] 共享模块缺失，请先执行 sync-seat-shared')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const PAGE = 100
const CONC = 50

const NOT_READY = { code: 500, message: '服务未就绪：缺少 seatConstants/seatLogic', data: null }

async function runWithConcurrency(items, limit, worker) {
  let cursor = 0
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const idx = cursor++
      if (idx >= items.length) return
      await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
}

async function getAllDocs(collection, query = {}) {
  const all = []
  let skip = 0
  while (true) {
    const res = await db.collection(collection).where(query).skip(skip).limit(PAGE).get()
    all.push(...res.data)
    if (res.data.length < PAGE) break
    skip += PAGE
  }
  return all
}

exports.main = async (event = {}) => {
  if (!S || !L) return NOT_READY

  if (event.confirm !== true) {
    return { code: 400, message: '必须传 confirm: true 才会执行（默认 dryRun，不会写入）', data: null }
  }

  const dryRun = event.dryRun !== false
  const fix = Object.assign({ reconcile: true, floor: true, version: true, orphan: true }, event.fix || {})
  const maxSamples = Number.isInteger(event.maxSamples) ? Math.min(event.maxSamples, 50) : 10

  const startedAt = Date.now()
  const now = new Date()
  const today = L.getLocalDateStr(now)
  const tomorrow = L.getLocalDateStr(new Date(now.getTime() + 24 * 60 * 60 * 1000))

  try {
    const seats = await getAllDocs('Seats')
    const seatMap = new Map()
    for (const s of seats) seatMap.set(s._id, s)

    const plan = {
      reconcile: [],   // { seatID, changes: [field] }
      floor: [],       // { seatID, from, to }
      version: [],     // { seatID, to }
      shapeOnly: [],   // 形状异常但 reconcile 关闭时的提示
      orphan: []       // { _id, seatID }
    }

    // ===== 1) floor =====
    if (fix.floor) {
      for (const s of seats) {
        if (typeof s.floor === 'number') continue
        const parsed = L.parseAreaBelong(s.areaBelong)
        if (!parsed) continue
        plan.floor.push({ _id: s._id, seatID: s.seatID, from: s.floor, to: parsed.floor })
      }
    }

    // ===== 2) version =====
    if (fix.version) {
      for (const s of seats) {
        if (Number.isInteger(s.version)) continue
        plan.version.push({ _id: s._id, seatID: s.seatID, to: 0 })
      }
    }

    // ===== 3) 孤儿预约 =====
    if (fix.orphan) {
      const activeAll = await getAllDocs('Reservations', { status: S.RESERVATION_STATUS.ACTIVE })
      for (const r of activeAll) {
        if (seatMap.has(r.seatId)) continue
        plan.orphan.push({ _id: r._id, seatID: r.seatID, seatId: r.seatId, date: r.date })
      }
    }

    // ===== 4) reconcile：以账本为准重算两天数组 =====
    if (fix.reconcile) {
      const active = await getAllDocs('Reservations', {
        status: S.RESERVATION_STATUS.ACTIVE,
        date: _.in([today, tomorrow])
      })

      const target = new Map()
      for (const s of seats) {
        target.set(s._id, {
          [S.MATRIX_FIELD.this]: S.createEmptyDayMatrix(),
          [S.MATRIX_FIELD.next]: S.createEmptyDayMatrix()
        })
      }
      for (const r of active) {
        const t = target.get(r.seatId)
        if (!t) continue
        const field = r.date === today ? S.MATRIX_FIELD.this : S.MATRIX_FIELD.next
        if (!Array.isArray(r.lectures)) continue
        for (const lec of r.lectures) {
          if (Number.isInteger(lec) && lec >= 0 && lec < S.SLOT_COUNT) t[field][lec] = S.SLOT_VALUE.OCCUPIED
        }
      }

      for (const s of seats) {
        const t = target.get(s._id)
        if (!t) continue
        const changedFields = []
        for (const field of [S.MATRIX_FIELD.this, S.MATRIX_FIELD.next]) {
          const cur = s[field]
          const want = t[field]
          const same = S.isValidSlotArray(cur) && cur.every((v, i) => v === want[i])
          if (!same) changedFields.push(field)
        }
        if (changedFields.length > 0) {
          plan.reconcile.push({
            _id: s._id,
            seatID: s.seatID,
            fields: changedFields,
            wasInvalidShape: !S.isValidSlotArray(s[S.MATRIX_FIELD.this]) || !S.isValidSlotArray(s[S.MATRIX_FIELD.next]),
            target: t
          })
        }
      }
    } else {
      for (const s of seats) {
        if (!S.isValidSlotArray(s[S.MATRIX_FIELD.this]) || !S.isValidSlotArray(s[S.MATRIX_FIELD.next])) {
          plan.shapeOnly.push({ seatID: s.seatID, hint: 'reconcile 已关闭，未修复形状；可设 fix.reconcile=true' })
        }
      }
    }

    // ===== 执行 =====
    let applied = { seatArrays: 0, floor: 0, version: 0, orphan: 0 }

    if (!dryRun) {
      await runWithConcurrency(plan.reconcile, CONC, async (item) => {
        try {
          const data = { version: _.inc(1), updatedAt: Date.now() }
          for (const field of item.fields) data[field] = item.target[field]
          await db.collection('Seats').doc(item._id).update({ data })
          applied.seatArrays++
        } catch (e) {
          console.warn('[seatRepair] 座位数组修复失败', item.seatID, e.message)
        }
      })

      await runWithConcurrency(plan.floor, CONC, async (item) => {
        try {
          await db.collection('Seats').doc(item._id).update({ data: { floor: item.to, updatedAt: Date.now() } })
          applied.floor++
        } catch (e) {
          console.warn('[seatRepair] floor 修复失败', item.seatID, e.message)
        }
      })

      await runWithConcurrency(plan.version, CONC, async (item) => {
        try {
          await db.collection('Seats').doc(item._id).update({ data: { version: item.to, updatedAt: Date.now() } })
          applied.version++
        } catch (e) {
          console.warn('[seatRepair] version 修复失败', item.seatID, e.message)
        }
      })

      await runWithConcurrency(plan.orphan, CONC, async (item) => {
        try {
          await db.collection('Reservations').doc(item._id).update({
            data: {
              status: S.RESERVATION_STATUS.CANCELLED,
              orphaned: true,
              cancelReason: 'seat_missing',
              updatedAt: Date.now()
            }
          })
          applied.orphan++
        } catch (e) {
          console.warn('[seatRepair] 孤儿预约处理失败', item._id, e.message)
        }
      })
    }

    return {
      code: 0,
      message: dryRun
        ? `[dry-run] 待修复：数组 ${plan.reconcile.length}、floor ${plan.floor.length}、version ${plan.version.length}、孤儿预约 ${plan.orphan.length}`
        : `已修复：数组 ${applied.seatArrays}、floor ${applied.floor}、version ${applied.version}、孤儿预约 ${applied.orphan}`,
      data: {
        dryRun,
        fix,
        dates: { today, tomorrow },
        planned: {
          reconcile: plan.reconcile.length,
          floor: plan.floor.length,
          version: plan.version.length,
          orphan: plan.orphan.length,
          shapeOnly: plan.shapeOnly.length
        },
        applied,
        samples: {
          reconcile: plan.reconcile.slice(0, maxSamples).map(x => ({ seatID: x.seatID, fields: x.fields, wasInvalidShape: x.wasInvalidShape })),
          floor: plan.floor.slice(0, maxSamples),
          orphan: plan.orphan.slice(0, maxSamples),
          shapeOnly: plan.shapeOnly.slice(0, maxSamples)
        },
        durationMs: Date.now() - startedAt
      }
    }
  } catch (err) {
    console.error('seatRepair 错误:', err)
    return { code: 500, message: '修复失败', data: { error: err.message } }
  }
}
