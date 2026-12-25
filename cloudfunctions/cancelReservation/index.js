/**
 * cancelReservation — 取消座位预约（并发安全版）
 *
 * 并发方案：
 *   1. **状态迁移 CAS**：只有 status 仍为 active 时才能迁为 cancelled，
 *      解决竞态 C4（取消与过期并发导致状态倒流）
 *   2. **座位数组 CAS**：释放槽位走乐观锁，解决竞态 C3（释放覆盖他人新占用）
 *
 * 修复项：
 *   BUG-01 本地日期；BUG-03 不再依赖事务；BUG-04 座位缺失时只改状态并标 orphaned；
 *   BUG-05 已过期分支改为只读判定（失败操作不再产生副作用）；BUG-16/17
 *
 * 失败方向的安全性：先迁状态、再释放座位。若释放失败，留下的是
 * "数组有占用、账本无记录"（orphanOccupancy），可由 seatAudit 检出、seatRepair 修正；
 * 反之（先释放再迁状态）会出现"座位已放开但预约仍有效"，风险更高。
 *
 * 依赖：./seatConstants、./seatLogic、./seatDb（部署前执行 sync 脚本）
 */

const cloud = require('wx-server-sdk')
const { seatMatrixFieldOfCN } = require('./date')

let S = null
let L = null
let D = null
try {
  S = require('./seatConstants')
  L = require('./seatLogic')
  D = require('./seatDb')
} catch (err) {
  console.error('[cancelReservation] 共享模块缺失，请先执行 sync-seat-shared')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const NOT_READY = {
  code: 500,
  message: '服务未就绪：缺少 seatConstants/seatLogic/seatDb，请运行 sync-seat-shared 后重新部署',
  data: null
}

exports.main = async (event = {}) => {
  if (!S || !L || !D) return NOT_READY

  const { reservationId } = event
  if (!reservationId || typeof reservationId !== 'string') {
    return { code: 400, message: '缺少预约ID', data: null }
  }

  try {
    const userId = cloud.getWXContext().OPENID
    if (!userId) {
      return { code: 401, message: '未获取到用户身份', data: null }
    }

    // ===== 读取预约 =====
    let reservation = null
    try {
      const res = await db.collection('Reservations').doc(reservationId).get()
      reservation = res && res.data
    } catch (e) {
      reservation = null
    }
    if (!reservation) return { code: 404, message: '预约记录不存在', data: null }
    if (reservation.userId !== userId) return { code: 403, message: '无权操作此预约', data: null }
    if (reservation.status !== S.RESERVATION_STATUS.ACTIVE) {
      return { code: 400, message: '该预约已取消或已过期', data: null }
    }

    // ===== 已过期：只读判定，不写库（BUG-05）=====
    if (L.isReservationEnded(reservation.date, reservation.lectures, new Date())) {
      return {
        code: 400,
        message: '该预约已过期，无法取消（过期状态由系统定时任务统一处理）',
        data: null
      }
    }

    // 昨天预约的“明天”在日轮转后已是今天，不能继续释放 nextDay 数组。
    const field = seatMatrixFieldOfCN(reservation.date)
    if (!field) {
      return { code: 400, message: '预约日期不在有效范围内，请刷新后重试', data: null }
    }

    // ===== 1) 状态迁移 CAS =====
    const cancelReason = typeof event.cancelReason === 'string' ? event.cancelReason : ''
    const st = await D.casReservationStatus(
      db, reservationId,
      S.RESERVATION_STATUS.ACTIVE,
      S.RESERVATION_STATUS.CANCELLED,
      { cancelReason }
    )
    if (!st.ok) {
      return { code: 409, message: '预约状态已变更，请刷新后重试', data: null }
    }

    // ===== 2) 释放座位 =====
    let seat = null
    try {
      const res = await db.collection('Seats').doc(reservation.seatId).get()
      seat = res && res.data
    } catch (e) {
      seat = null
    }

    if (!seat) {
      try {
        await db.collection('Reservations').doc(reservationId).update({
          data: { orphaned: true, cancelReason: 'seat_missing', updatedAt: Date.now() }
        })
      } catch (e) { /* ignore */ }
      console.warn(`[cancelReservation] 座位 ${reservation.seatId} 不存在，仅更新预约状态`)
      return {
        code: 0,
        message: '取消成功（该座位已不存在，已标记为孤儿预约）',
        data: { reservationId, seatReleased: false, orphaned: true }
      }
    }

    const cas = await D.casUpdateSeat(db, reservation.seatId, (s) => {
      const matrix = s[field]
      if (!S.isValidSlotArray(matrix)) return { ok: false, error: 'SEAT_ARRAY_INVALID' }
      const rel = L.releaseSlots(matrix, reservation.lectures)
      if (!rel.ok) return { ok: false, error: rel.error }
      return { ok: true, data: { [field]: rel.matrix } }
    })

    if (!cas.ok) {
      console.error('[cancelReservation] 座位释放失败，需 seatRepair 介入:',
        reservation.seatId, cas.reason || cas.error)
      return {
        code: 0,
        message: '预约已取消（座位释放待修复）',
        data: { reservationId, seatReleased: false, releaseFailed: true, reason: cas.reason || cas.error }
      }
    }

    return {
      code: 0,
      message: '取消成功',
      data: { reservationId, seatReleased: true, orphaned: false }
    }
  } catch (err) {
    console.error('cancelReservation 错误:', err)
    return { code: 500, message: '取消失败，请重试', error: err.message }
  }
}
