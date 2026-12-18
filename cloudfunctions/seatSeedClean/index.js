/**
 * seatSeedClean — 清理测试数据（只删带 seed 标记的数据 + 重算数组）
 *
 * 安全设计：
 *   - **永不** `where({})` 全表删除；只删 dataSource:'seed' 的预约
 *   - 只动 Reservations 中带标记的记录；Seats 只做"按剩余账本重算数组"
 *   - 不删除座位文档（座位是基础设施，用 initSeats / clearSeats 管理）
 *
 * 参数：
 *   { mode: 'batch' | 'all-seed', seedBatch?, confirm: true, reconcile: true }
 *   mode=batch   只删指定 seedBatch
 *   mode=all-seed 删除所有 dataSource:'seed' 的预约（默认）
 *   reconcile=false 跳过数组重算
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
  console.error('[seatSeedClean] 共享模块缺失，请先执行 sync-seat-shared')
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
    return { code: 400, message: '必须传 confirm: true 才会删除数据', data: null }
  }

  const mode = event.mode === 'batch' ? 'batch' : 'all-seed'
  const seedBatch = event.seedBatch
  const doReconcile = event.reconcile !== false

  if (mode === 'batch' && !seedBatch) {
    return { code: 400, message: 'mode=batch 时必须提供 seedBatch', data: null }
  }

  const startedAt = Date.now()
  const now = new Date()
  const today = L.getLocalDateStr(now)
  const tomorrow = L.getLocalDateStr(new Date(now.getTime() + 24 * 60 * 60 * 1000))

  try {
    // ===== 1) 删除带标记的预约 =====
    // 用按条件批量删除（where().remove() 一次删完所有匹配），避免逐页删除导致超时
    const query = mode === 'batch'
      ? { seedBatch }
      : { dataSource: S.DATA_SOURCE_SEED }

    let deleted = 0
    for (let round = 0; round < 40; round++) {
      const cnt = await db.collection('Reservations').where(query).count()
      if (!cnt || !cnt.total) break
      const res = await db.collection('Reservations').where(query).remove()
      const n = (res && res.stats && res.stats.removed) || 0
      deleted += n
      if (n === 0) break
    }

    // ===== 2) 按剩余活跃预约重算两天数组 =====
    let seatUpdates = 0
    if (doReconcile) {
      const seats = await getAllDocs('Seats')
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

      const updates = []
      for (const s of seats) {
        const t = target.get(s._id)
        if (!t) continue
        const changed = [S.MATRIX_FIELD.this, S.MATRIX_FIELD.next].filter(field => {
          const cur = s[field]
          return !(S.isValidSlotArray(cur) && cur.every((v, i) => v === t[field][i]))
        })
        if (changed.length > 0) updates.push({ _id: s._id, fields: changed, target: t })
      }

      await runWithConcurrency(updates, CONC, async (u) => {
        try {
          const data = { version: _.inc(1), updatedAt: Date.now() }
          for (const f of u.fields) data[f] = u.target[f]
          await db.collection('Seats').doc(u._id).update({ data })
          seatUpdates++
        } catch (e) {
          console.warn('[seatSeedClean] 座位数组重算失败', u._id, e.message)
        }
      })
    }

    return {
      code: 0,
      message: `已删除 ${deleted} 条种子预约，重算 ${seatUpdates} 个座位数组`,
      data: {
        mode,
        seedBatch: seedBatch || null,
        deletedReservations: deleted,
        recomputedSeats: seatUpdates,
        dates: { today, tomorrow },
        durationMs: Date.now() - startedAt
      }
    }
  } catch (err) {
    console.error('seatSeedClean 错误:', err)
    return { code: 500, message: '清理失败', data: { error: err.message } }
  }
}
