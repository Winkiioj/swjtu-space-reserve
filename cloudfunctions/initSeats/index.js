/**
 * initSeats — 初始化/扩容座位数据
 *
 * 修复项：
 *   BUG-09 幂等：按 seatID 判重，重复调用不再翻倍（原实现 180 → 360）
 *   R-A   参数化：支持 { floors, areas, seatsPerArea }，默认值等价于原硬编码
 *         （[1..6] × [A..E] × 6 = 180）→ 后续"加一层/每区加座"只需传参，无需改代码
 *   BUG-10 清库连带：clean 时同步把活跃预约置为 cancelled，避免孤儿预约
 *   BUG-17 空数组改用共享的 createEmptyDayMatrix()
 *   BUG-08 写入 floor 字段（供查询与前端使用，不再依赖字符串解析）
 *   并发 写入 version: 0，为 P3 的乐观锁做准备
 *
 * ⚠️ 跨模块约束（计划 §0.4 X1）：
 *   本函数被管理员页面 pages/admin/init-data/init-data.js 以 { clean: true } 直调，
 *   因此**不得**新增必填的身份/确认参数，否则会打破该页面。鉴权见 BUG-15b（P6 处理）。
 *
 * 依赖：./seatConstants、./seatLogic（部署前执行 node scripts/sync-seat-shared.js）
 */

const cloud = require('wx-server-sdk')

let S = null
let L = null
try {
  S = require('./seatConstants')
  L = require('./seatLogic')
} catch (err) {
  console.error('[initSeats] 共享模块缺失，请先执行 node scripts/sync-seat-shared.js')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const { requireTestTool } = require('./guard')

const PAGE_SIZE = 100
const WRITE_CONCURRENCY = 50

const DEFAULT_FLOORS = [1, 2, 3, 4, 5, 6]
const DEFAULT_AREAS = ['A', 'B', 'C', 'D', 'E']
const DEFAULT_SEATS_PER_AREA = 6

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

async function getAllSeats() {
  const all = []
  let skip = 0
  while (true) {
    const res = await db.collection('Seats').skip(skip).limit(PAGE_SIZE).get()
    all.push(...res.data)
    if (res.data.length < PAGE_SIZE) break
    skip += PAGE_SIZE
  }
  return all
}

async function dropAllSeats() {
  let total = 0
  while (true) {
    const res = await db.collection('Seats').limit(PAGE_SIZE).get()
    if (res.data.length === 0) break
    const ids = res.data.map(s => s._id)
    await db.collection('Seats').where({ _id: _.in(ids) }).remove()
    total += ids.length
  }
  return total
}

/**
 * 把活跃预约置为已取消（清库前调用，避免孤儿预约）
 *
 * ⚠️ 必须用「按条件批量更新」而不是逐条 doc().update()：
 *    实测环境有近 6000 条活跃预约，逐条更新会直接触发超时。
 *    where().update() 一次往返即可改完所有匹配文档；若平台单次有上限，
 *    循环到 updated === 0 为止。
 *
 * @returns {Promise<{cancelled:number, remaining:number}>}
 */
async function cancelActiveReservations(reason) {
  let cancelled = 0
  for (let round = 0; round < 40; round++) {
    const res = await db.collection('Reservations')
      .where({ status: S.RESERVATION_STATUS.ACTIVE })
      .update({
        data: {
          status: S.RESERVATION_STATUS.CANCELLED,
          cancelReason: reason,
          updatedAt: Date.now()
        }
      })
    const n = (res && res.stats && res.stats.updated) || 0
    cancelled += n
    if (n === 0) break
  }

  let remaining = 0
  try {
    const cnt = await db.collection('Reservations')
      .where({ status: S.RESERVATION_STATUS.ACTIVE })
      .count()
    remaining = (cnt && cnt.total) || 0
  } catch (e) { /* ignore */ }

  return { cancelled, remaining }
}

exports.main = async (event = {}) => {
  if (!S || !L) return NOT_READY

  // 访问控制（develop 上的 guard，2026-12 合并时补回）：本函数可删除全部座位并重建
  // （会切断 Reservations 的外键关联），因此必须是管理员，且需在环境变量中显式开启运维工具开关。
  const denied = await requireTestTool(db, event)
  if (denied) return denied

  try {
    // ===== 参数（R-A：默认值等价于原硬编码 6×5×6=180）=====
    let floors = DEFAULT_FLOORS
    if (Array.isArray(event.floors) && event.floors.length > 0) {
      floors = event.floors.map(Number).filter(n => Number.isInteger(n) && n >= 1)
      if (floors.length === 0) return { code: 400, message: 'floors 必须是非空的正整数数组', data: null }
    }

    let areas = DEFAULT_AREAS
    if (Array.isArray(event.areas) && event.areas.length > 0) {
      areas = event.areas.map(a => String(a).toUpperCase()).filter(a => /^[A-Z]$/.test(a))
      if (areas.length === 0) return { code: 400, message: 'areas 必须是单个字母组成的非空数组', data: null }
    }

    let seatsPerArea = Number(event.seatsPerArea)
    if (!Number.isInteger(seatsPerArea) || seatsPerArea < 1) seatsPerArea = DEFAULT_SEATS_PER_AREA
    if (seatsPerArea > 99) {
      return { code: 400, message: 'seatsPerArea 不得超过 99（seatID 序号为 3 位）', data: null }
    }

    const clean = event.clean === true || event.phase === 'clean'
    const cleanReservations = event.cleanReservations !== false

    /**
     * 分段执行（平台默认超时 3 秒，一次性删 180 + 写 180 可能超时）：
     *   phase:'clean' 只清理（删座位 + 取消活跃预约），不重建
     *   phase:'fill'  只重建（幂等 upsert），不清理
     *   phase:'all'   默认：按 clean 标志决定是否先清，然后重建
     * 被管理员页面直调时（只传 {clean:true}）走 all 分支，行为与原来一致。
     */
    const phase = event.phase === 'clean' || event.phase === 'fill' ? event.phase : 'all'
    const doFill = phase !== 'clean'

    // ===== 期望的座位集合（确定性生成）=====
    const desired = []
    for (const floor of floors) {
      for (const area of areas) {
        for (let seq = 1; seq <= seatsPerArea; seq++) {
          desired.push(L.buildSeatIdentity(floor, area, seq))
        }
      }
    }

    // ===== 清理 =====
    let deletedSeats = 0
    let cancelledReservations = 0
    let remainingActive = 0
    if (clean) {
      deletedSeats = await dropAllSeats()
      if (cleanReservations) {
        const cancelResult = await cancelActiveReservations(S.SEAT_RESET_REASON)
        cancelledReservations = cancelResult.cancelled
        remainingActive = cancelResult.remaining
      }
    }

    // phase:'clean' 只做清理就返回，避免与重建叠加超时
    if (!doFill) {
      return {
        code: 0,
        message: `清理完成：删除 ${deletedSeats} 个座位，取消 ${cancelledReservations} 条活跃预约` +
          (remainingActive ? `，仍有 ${remainingActive} 条未取消（可再调一次）` : ''),
        data: {
          phase,
          deletedSeats,
          cancelledReservations,
          remainingActive,
          next: '再调用 initSeats({ phase:"fill" }) 重建座位'
        }
      }
    }

    // ===== 幂等：按 seatID 判重（BUG-09）=====
    const existingSet = new Set()
    if (!clean) {
      const existing = await getAllSeats()
      for (const s of existing) {
        if (s.seatID) existingSet.add(s.seatID)
      }
    }

    const toAdd = desired.filter(x => !existingSet.has(x.seatID))
    const skipped = desired.length - toAdd.length

    let added = 0
    let failed = 0
    await runWithConcurrency(toAdd, WRITE_CONCURRENCY, async (x) => {
      try {
        await db.collection('Seats').add({
          data: {
            seatID: x.seatID,
            areaBelong: x.areaBelong,
            floor: x.floor,
            seatType: 'standard',
            [S.MATRIX_FIELD.this]: S.createEmptyDayMatrix(),
            [S.MATRIX_FIELD.next]: S.createEmptyDayMatrix(),
            version: 0,
            dataSource: 'init',
            createdAt: Date.now(),
            updatedAt: Date.now()
          }
        })
        added++
      } catch (e) {
        failed++
        console.warn(`[initSeats] 写入座位失败 ${x.seatID}:`, e.message)
      }
    })

    // BUG-15b：本函数被管理员页面 pages/admin/init-data 以 {clean:true} 直调，
    // 受计划 §0.4 约束 X1 不能新增必填身份参数，因此本期只写审计日志（不改变鉴权行为）。
    try {
      await db.collection('SeatOpsLogs').add({
        data: {
          action: 'init_seats',
          spec: { floors, areas, seatsPerArea, expected: desired.length },
          added,
          skipped,
          failed,
          deletedSeats,
          cancelledReservations,
          clean,
          callerOpenid: cloud.getWXContext().OPENID || null,
          ts: Date.now()
        }
      })
    } catch (e) {
      // SeatOpsLogs 可能尚未创建，忽略
    }

    return {
      code: 0,
      message: `座位就绪：期望 ${desired.length} 个，新增 ${added} 个，跳过 ${skipped} 个${failed ? `，失败 ${failed} 个` : ''}`,
      data: {
        phase,
        spec: { floors, areas, seatsPerArea, expected: desired.length },
        added,
        skipped,
        failed,
        deletedSeats,
        cancelledReservations: clean ? cancelledReservations : 0,
        slotCount: S.SLOT_COUNT
      }
    }
  } catch (err) {
    console.error('initSeats 错误:', err)
    return { code: 500, message: '初始化失败', data: { error: err.message } }
  }
}
