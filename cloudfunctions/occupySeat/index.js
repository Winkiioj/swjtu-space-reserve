/**
 * occupySeat — 预约座位（并发安全版）
 *
 * 并发方案（见实施计划 §5.3）：
 *   1. **同人互斥锁**（SeatLocks，讲次级、全有或全无）：把"同人重叠判定"从读-判-写
 *      变成原子操作，解决竞态 C2（同一人并发下重复预约）
 *   2. **座位数组乐观锁 CAS**（version）：解决竞态 C1（超卖与丢更新）
 *   3. **补偿**：建账失败则反向释放刚占的槽位，避免"占座成功但无账"
 *
 * 平台依据（P0 实测）：V1 CAS 原子性成立；V2 固定 _id 的 add 重复抛错可用作锁
 *
 * 修复项：
 *   BUG-01 本地日期、BUG-02 date 必填、BUG-03 不再依赖事务（原回滚代码是坏的）、
 *   BUG-16 参数校验、BUG-17 形状与占位逻辑走共享模块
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
  console.error('[occupySeat] 共享模块缺失，请先执行 sync-seat-shared')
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

  const { seatId, dayType, date } = event

  // ===== 入参校验 =====
  if (!seatId || typeof seatId !== 'string') {
    return { code: 400, message: '缺少座位标识 seatId', data: null }
  }
  if (!L.isValidDayType(dayType)) {
    return { code: 400, message: "dayType 必须为 'this' 或 'next'", data: null }
  }
  const normalized = L.normalizeLectures(event.lectures)
  if (!normalized.ok) {
    return { code: 400, message: normalized.error, data: null }
  }
  if (!L.isValidDateStr(date)) {
    return { code: 400, message: 'date 必须为 YYYY-MM-DD 格式', data: null }
  }

  const lectures = normalized.lectures

  try {
    const userId = cloud.getWXContext().OPENID
    if (!userId) {
      return { code: 401, message: '未获取到用户身份', data: null }
    }

    const now = new Date()
    const field = seatMatrixFieldOfCN(date)
    if (!field) return { code: 400, message: '仅支持预约今天或明天的座位，请刷新日期后重试', data: null }
    if (field !== L.matrixFieldOf(dayType)) {
      return { code: 400, message: '预约日期与时段不匹配，请返回重新选择', data: null }
    }

    // 校验用户状态：黑名单用户与未绑定学号的用户此前都能直接预约
    // （黑名单只在 wechatLogin / submitApplication 生效，绑定只在前端拦截）
    try {
      const userCheck = await db.collection('Users')
        .where({ openid: userId })
        .limit(1)
        .get()
      const u = userCheck.data && userCheck.data[0]
      if (u) {
        if (u.isBlacklisted) {
          return { code: 402, message: '您已被加入黑名单，无法预约座位', data: null }
        }
        if (!u.userID) {
          return { code: 403, message: '请先绑定学号后再预约座位', data: null }
        }
      }
    } catch (e) {
      console.warn('用户状态校验失败，放行:', e.message)
    }

    // 已开始时段拦截
    if (date === L.getLocalDateStr(now)) {
      const earliest = Math.min(...lectures)
      if (L.isLectureStarted(earliest, now)) {
        return { code: 400, message: '该时段已开始，不可预约', data: null }
      }
    }

    // ===== 1) 抢同人互斥锁（全有或全无）=====
    const lock = await D.acquireLocks(db, userId, date, lectures)
    if (!lock.ok) {
      return {
        code: 409,
        message: `您正在处理另一个包含第${lock.lecture + 1}讲的预约，请稍后重试`,
        data: null
      }
    }

    try {
      // ===== 2) 同人重叠检查（已被锁串行化，读取结果可靠）=====
      const existing = await D.getAllDocs(db, 'Reservations', {
        userId,
        date,
        status: S.RESERVATION_STATUS.ACTIVE
      })
      for (const r of existing) {
        if (L.lecturesOverlap(r.lectures, lectures)) {
          return {
            code: 409,
            message: `您在该时段已有预约（座位 ${r.seatID}，${L.summarizeLectures(r.lectures)}）`,
            data: null
          }
        }
      }

      // ===== 3) 座位数组 CAS 占位 =====
      const cas = await D.casUpdateSeat(db, seatId, (seat) => {
        const matrix = seat[field]
        if (!S.isValidSlotArray(matrix)) {
          return { ok: false, error: 'SEAT_ARRAY_INVALID' }
        }
        const occ = L.occupySlots(matrix, lectures)
        if (!occ.ok) {
          return { ok: false, error: occ.error, conflictIndex: occ.conflictIndex }
        }
        return { ok: true, data: { [field]: occ.matrix } }
      })

      if (!cas.ok) {
        if (cas.reason === 'seat_not_found') {
          return { code: 404, message: '座位不存在', data: null }
        }
        if (cas.reason === 'op_failed' && cas.error === 'SEAT_ARRAY_INVALID') {
          return { code: 500, message: '座位数据异常，请联系管理员', data: null }
        }
        if (cas.reason === 'op_failed') {
          const lec = Number.isInteger(cas.conflictIndex) ? cas.conflictIndex : null
          return {
            code: 409,
            message: lec === null ? '座位已被占用' : `座位已被占用（第${lec + 1}讲）`,
            data: null
          }
        }
        // cas_conflict：重试预算耗尽
        return { code: 409, message: '座位状态已变更，请重试', data: null }
      }

      const seat = cas.seat

      // ===== 4) 建账；失败则补偿释放 =====
      let added = null
      try {
        added = await db.collection('Reservations').add({
          data: {
            userId,
            seatId,
            seatID: seat.seatID,
            areaBelong: seat.areaBelong,
            date,
            dayType,
            lectures,
            status: S.RESERVATION_STATUS.ACTIVE,
            dataSource: 'app',
            createdAt: Date.now(),
            updatedAt: Date.now()
          }
        })
      } catch (addErr) {
        console.error('[occupySeat] 建账失败，开始补偿释放座位:', addErr.message)
        const comp = await D.casUpdateSeat(db, seatId, (s) => {
          const m = s[field]
          if (!S.isValidSlotArray(m)) return { ok: false, error: 'SEAT_ARRAY_INVALID' }
          const rel = L.releaseSlots(m, lectures)
          if (!rel.ok) return { ok: false, error: rel.error }
          return { ok: true, data: { [field]: rel.matrix } }
        })
        if (!comp.ok) {
          console.error('[occupySeat] 补偿失败，需 seatRepair 介入:', seatId, comp.reason || comp.error)
        }
        return { code: 500, message: '预约失败，请重试', data: { compensated: comp.ok } }
      }

      return {
        code: 0,
        message: '预约成功',
        data: {
          reservationId: added && added._id,
          seatID: seat.seatID,
          areaBelong: seat.areaBelong,
          date,
          dayType,
          lectures
        }
      }
    } finally {
      // ===== 5) 释放锁（无论成功失败）=====
      await D.releaseLocks(db, lock.acquired)
    }
  } catch (err) {
    console.error('occupySeat 错误:', err)
    return { code: 500, message: '预约失败，请重试', error: err.message }
  }
}
