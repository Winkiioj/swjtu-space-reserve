/**
 * expireReservations — 定时任务：过期预约 + 释放座位
 *
 * 分两段处理（实测环境曾有近 6000 条活跃预约，必须区别对待）：
 *
 *   1) **昨日及更早**：数组已被午夜轮转清空，只需把状态批量置为 expired
 *      → 用 where().update() 一次改完（逐条 CAS 会超时）
 *   2) **今天**：需要真正释放座位数组，逐条走状态 CAS + 座位 CAS
 *      → 今天的数据量小，逐条 CAS 才有意义，也不需要批量
 *
 * 并发保障：
 *   - 状态迁移 CAS：只有 status 仍为 active 才能迁为 expired（防与"取消"竞争导致状态倒流）
 *   - 座位数组 CAS：释放槽位走乐观锁（防覆盖期间新增的占用）
 *
 * 修复项：
 *   BUG-01 本地日期；BUG-03 不再用事务（原 rollback 是坏代码）；BUG-04 形状守卫；
 *   BUG-17 阈值走共享常量；BUG-15a 需管理员或定时触发器
 *
 * 平台约束（P0 实测）：单次 .get() 上限 100 → 分页；默认超时 3 秒 → 今天最多处理 30 条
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
  console.error('[expireReservations] 共享模块缺失，请先执行 sync-seat-shared')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const MAX_PER_RUN = 30        // 今天逐条处理的上限（每条 2 次 CAS，需控制在超时内）
const WRITE_CONCURRENCY = 10
const MAX_BULK_ROUNDS = 20    // 批量更新的最大轮数（以防平台单次有上限）

const NOT_READY = {
  code: 500,
  message: '服务未就绪：缺少 seatConstants/seatLogic/seatDb',
  data: null
}

exports.main = async (event = {}) => {
  if (!S || !L || !D) return NOT_READY

  // BUG-15a：小程序端调用需管理员；定时触发器/开发者工具无 openid → no-context 放行
  const authz = await D.checkAdminByOpenid(db, cloud.getWXContext().OPENID)
  if (!authz.ok) {
    return { code: 403, message: '仅管理员或定时触发器可调用', data: { mode: authz.mode } }
  }

  const startedAt = Date.now()
  const now = new Date()
  const todayStr = L.getLocalDateStr(now)
  const nowMinutes = L.getLocalMinutes(now)

  const errors = []
  let pastExpired = 0
  let todayScanned = 0
  let todayExpired = 0
  let released = 0
  let alreadyHandled = 0
  let deferred = 0

  try {
    // ===== 1) 昨日及更早：批量置过期（数组已轮转，无需释放）=====
    for (let round = 0; round < MAX_BULK_ROUNDS; round++) {
      const res = await db.collection('Reservations')
        .where({ status: S.RESERVATION_STATUS.ACTIVE, date: _.lt(todayStr) })
        .update({ data: { status: S.RESERVATION_STATUS.EXPIRED, updatedAt: Date.now() } })
      const n = (res && res.stats && res.stats.updated) || 0
      pastExpired += n
      if (n === 0) break
    }

    // ===== 2) 今天：逐条 CAS + 释放座位 =====
    const todayActive = await D.getAllDocs(db, 'Reservations', {
      status: S.RESERVATION_STATUS.ACTIVE,
      date: todayStr
    })
    todayScanned = todayActive.length

    const candidates = []
    for (const r of todayActive) {
      if (!Array.isArray(r.lectures) || r.lectures.length === 0) continue
      const maxLec = Math.max(...r.lectures)
      if (!Number.isInteger(maxLec) || maxLec < 0 || maxLec >= S.SLOT_COUNT) continue
      if (nowMinutes >= S.SLOT_EXPIRY_MINUTES[maxLec]) candidates.push(r)
    }

    const batch = candidates.slice(0, MAX_PER_RUN)
    deferred = Math.max(0, candidates.length - batch.length)
    const field = S.MATRIX_FIELD.this

    await D.runWithConcurrency(batch, WRITE_CONCURRENCY, async (r) => {
      // 2.1 状态 CAS
      const st = await D.casReservationStatus(
        db, r._id,
        S.RESERVATION_STATUS.ACTIVE,
        S.RESERVATION_STATUS.EXPIRED
      )
      if (!st.ok) {
        alreadyHandled++ // 已被取消或其它任务处理
        return
      }
      todayExpired++

      // 2.2 释放座位数组
      const cas = await D.casUpdateSeat(db, r.seatId, (seat) => {
        const matrix = seat[field]
        if (!S.isValidSlotArray(matrix)) return { ok: false, error: 'SEAT_ARRAY_INVALID' }
        const rel = L.releaseSlots(matrix, r.lectures)
        if (!rel.ok) return { ok: false, error: rel.error }
        return { ok: true, data: { [field]: rel.matrix } }
      })

      if (cas.ok) {
        released++
      } else if (cas.reason === 'seat_not_found') {
        try {
          await db.collection('Reservations').doc(r._id).update({
            data: { orphaned: true, updatedAt: Date.now() }
          })
        } catch (e) { /* ignore */ }
        errors.push({ reservationId: r._id, reason: 'seat_not_found' })
      } else {
        errors.push({ reservationId: r._id, seatId: r.seatId, reason: cas.reason, error: cas.error })
      }
    })
  } catch (err) {
    console.error('expireReservations 错误:', err)
    return { code: 500, message: '过期处理失败', data: { error: err.message } }
  }

  const totalExpired = pastExpired + todayExpired
  return {
    code: 0,
    message: `过期 ${totalExpired} 条（昨日及更早 ${pastExpired}，今天 ${todayExpired}），释放座位 ${released} 条` +
      (alreadyHandled ? `，已由其它路径处理 ${alreadyHandled} 条` : '') +
      (deferred ? `，今天余 ${deferred} 条下轮处理` : ''),
    data: {
      todayStr,
      pastExpired,
      todayScanned,
      todayExpired,
      released,
      alreadyHandled,
      deferred,
      durationMs: Date.now() - startedAt,
      errors: errors.length ? errors.slice(0, 20) : undefined
    }
  }
}
