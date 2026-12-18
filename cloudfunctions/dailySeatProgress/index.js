/**
 * dailySeatProgress — 定时任务：座位数组按日轮转（明天 → 今天）
 *
 * 并发方案：
 *   每个座位的"今天 ← 明天、明天 ← 空"改为**座位文档 CAS**，
 *   这样与用户占座（同样走 CAS）互斥，不会覆盖期间新产生的占用（竞态 C6）；
 *   冲突时自动重读重试，因此新占用会被正确带上。
 *
 * 幂等保护（重要）：
 *   轮转是"覆盖式"操作，同一天执行两次会把今天清空。
 *   用 SeatOpsLogs 里 `_id = rotation_<date>` 的固定主键做互斥标记（V2 实测：重复 add 抛错），
 *   保证一天最多轮转一次；失败时删除标记以便下一轮重试。
 *
 * 修复项：BUG-01 本地日期；BUG-17 空数组走共享工厂；分批并发写（原为 180 次串行）
 *
 * 依赖：./seatConstants、./seatLogic、./seatDb（部署前执行 sync 脚本）
 */

const cloud = require('wx-server-sdk')

let S = null
let L = null
let D = null
try {
  S = require('./seatConstants')
  L = require('./seatLogic')
  D = require('./seatDb')
} catch (err) {
  console.error('[dailySeatProgress] 共享模块缺失，请先执行 sync-seat-shared')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const { requireTimerOrAdmin } = require('./guard')

const WRITE_CONCURRENCY = 20
const OPS_LOG = 'SeatOpsLogs'

const NOT_READY = {
  code: 500,
  message: '服务未就绪：缺少 seatConstants/seatLogic/seatDb',
  data: null
}

function isDuplicateError(e) {
  const msg = (e && (e.message || e.errMsg || String(e))) || ''
  return msg.includes('-502001') || msg.includes('duplicate') || msg.includes('已存在')
}

/** 尽力写运维日志（集合不存在时忽略，不影响主流程） */
async function appendOpsLog(payload) {
  try {
    await db.collection(OPS_LOG).add({ data: Object.assign({ ts: Date.now() }, payload) })
  } catch (e) {
    // 忽略：SeatOpsLogs 可能尚未创建
  }
}

exports.main = async (event = {}, context = {}) => {
  if (!S || !L || !D) return NOT_READY

  // 访问控制：仅允许定时触发或管理员手动触发（develop 上的 guard，2026-12 合并时补回）。
  // 否则任意用户都能反复调用把座位矩阵「推进一天」，导致次日已预约的
  // 座位占用被覆盖清空。
  const denied = await requireTimerOrAdmin(db, event, context)
  if (denied) return denied

  const startedAt = Date.now()
  const now = new Date()
  const todayStr = L.getLocalDateStr(now)
  const markerId = `rotation_${todayStr}`
  const errors = []

  // ===== 幂等标记 =====
  let markerAcquired = false
  try {
    await db.collection(OPS_LOG).add({
      data: { _id: markerId, action: 'daily_rotation', date: todayStr, status: 'running', ts: Date.now() }
    })
    markerAcquired = true
  } catch (e) {
    if (isDuplicateError(e)) {
      return {
        code: 0,
        message: `${todayStr} 已完成轮转，本次跳过（幂等保护）`,
        data: { skipped: true, reason: 'already_rotated', todayStr }
      }
    }
    // 集合不存在等其它原因：不加幂等保护，照常执行（并在响应中说明）
    console.warn('[dailySeatProgress] 幂等标记不可用，继续执行:', e.message)
  }

  let rotated = 0
  let invalidNext = 0
  let conflicts = 0
  let expiredReservations = 0
  let statusConflicts = 0
  let staleLocks = 0

  try {
    // ===== 1) 座位轮转（CAS）=====
    const seats = await D.getAllDocs(db, 'Seats')

    await D.runWithConcurrency(seats, WRITE_CONCURRENCY, async (seat) => {
      const wasInvalid = !S.isValidSlotArray(seat[S.MATRIX_FIELD.next])

      const cas = await D.casUpdateSeat(db, seat._id, (s) => {
        const nextArr = s[S.MATRIX_FIELD.next]
        if (!S.isValidSlotArray(nextArr)) {
          // 形状异常：以空数组覆盖（不把坏数据搬到"今天"）
          return {
            ok: true,
            data: {
              [S.MATRIX_FIELD.this]: S.createEmptyDayMatrix(),
              [S.MATRIX_FIELD.next]: S.createEmptyDayMatrix()
            }
          }
        }
        return {
          ok: true,
          data: {
            [S.MATRIX_FIELD.this]: nextArr.slice(),
            [S.MATRIX_FIELD.next]: S.createEmptyDayMatrix()
          }
        }
      })

      if (cas.ok) {
        rotated++
        if (wasInvalid) invalidNext++
      } else if (cas.reason === 'seat_not_found') {
        errors.push({ seatID: seat.seatID, reason: 'seat_not_found' })
      } else {
        conflicts++
        errors.push({ seatID: seat.seatID, reason: cas.reason, error: cas.error })
      }
    })

    // ===== 2) 昨日及更早的活跃预约 → 过期 =====
    // 用按条件批量更新：这类预约的数组已被本轮轮转清空，只需改状态；
    // 实测环境曾有近 6000 条活跃预约，逐条 CAS 会超时。
    // 取舍：批量更新放弃了逐条 CAS，但这些记录都是"日期已过"的终态迁移
    // （cancelled / expired 都是终态），并发下最坏只是终态不同，不影响一致性。
    for (let round = 0; round < 40; round++) {
      const res = await db.collection('Reservations')
        .where({ status: S.RESERVATION_STATUS.ACTIVE, date: _.lt(todayStr) })
        .update({ data: { status: S.RESERVATION_STATUS.EXPIRED, updatedAt: Date.now() } })
      const n = (res && res.stats && res.stats.updated) || 0
      expiredReservations += n
      if (n === 0) break
    }

    // ===== 3) 清理残留锁（进程崩溃留下的）=====
    try {
      staleLocks = await D.cleanStaleLocks(db)
    } catch (e) {
      console.warn('[dailySeatProgress] 残留锁清理失败（SeatLocks 可能未创建）:', e.message)
    }
  } catch (err) {
    console.error('dailySeatProgress 错误:', err)
    // 失败则释放幂等标记，允许下一轮重试
    if (markerAcquired) {
      try { await db.collection(OPS_LOG).doc(markerId).remove() } catch (e) { /* ignore */ }
    }
    return { code: 500, message: '日推进失败', data: { error: err.message, todayStr } }
  }

  const summary = {
    todayStr,
    seatsTotal: (await D.getAllDocs(db, 'Seats')).length,
    rotated,
    invalidNext,
    conflicts,
    expiredReservations,
    statusConflicts,
    staleLocks,
    durationMs: Date.now() - startedAt
  }

  // 标记完成 + 追加摘要日志
  if (markerAcquired) {
    try {
      await db.collection(OPS_LOG).doc(markerId).update({
        data: { status: 'done', summary, updatedAt: Date.now() }
      })
    } catch (e) { /* ignore */ }
  }
  await appendOpsLog({ action: 'daily_rotation_summary', summary })

  return {
    code: 0,
    message: `轮转 ${rotated} 个座位（异常 ${invalidNext}、冲突 ${conflicts}），过期预约 ${expiredReservations} 条`,
    data: Object.assign({ idempotencyGuard: markerAcquired }, summary, {
      errors: errors.length ? errors.slice(0, 20) : undefined
    })
  }
}
