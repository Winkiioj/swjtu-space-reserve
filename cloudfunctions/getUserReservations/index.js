/**
 * getUserReservations — 查询当前用户的活跃座位预约
 *
 * 修复项：
 *   BUG-01 用**本地日期**取"今天"（原实现用 toISOString() 取 UTC 日期，
 *          本地 00:00–08:00 期间会差一天）
 *   BUG-06 为每条记录返回实时状态 computedStatus / remainingMinutes（只读计算，不写库），
 *          使定时任务漏跑时前端展示仍然正确
 *   BUG-12 显式分页（P0 实测：单次 .get() 默认上限 100 条，无 limit 会静默截断）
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
  console.error('[getUserReservations] 共享模块缺失，请先执行 node scripts/sync-seat-shared.js')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

exports.main = async (event = {}) => {
  if (!S || !L) {
    return {
      code: 500,
      message: '服务未就绪：缺少 seatConstants/seatLogic，请运行 node scripts/sync-seat-shared.js 后重新部署',
      data: null
    }
  }

  try {
    const userId = cloud.getWXContext().OPENID
    if (!userId) {
      return { code: 401, message: '未获取到用户身份', data: null }
    }

    const now = new Date()
    const todayStr = L.getLocalDateStr(now)

    // 分页参数（显式分页，避免默认 100 条上限造成静默截断）
    let limit = Number(event.limit)
    if (!Number.isInteger(limit) || limit <= 0) limit = DEFAULT_LIMIT
    limit = Math.min(limit, MAX_LIMIT)

    let skip = Number(event.skip)
    if (!Number.isInteger(skip) || skip < 0) skip = 0

    const where = {
      userId,
      status: S.RESERVATION_STATUS.ACTIVE,
      date: _.gte(todayStr)
    }

    const [listRes, countRes] = await Promise.all([
      db.collection('Reservations')
        .where(where)
        .orderBy('createdAt', 'desc')
        .skip(skip)
        .limit(limit)
        .get(),
      db.collection('Reservations').where(where).count()
    ])

    // 实时状态标注：不改库，仅覆盖展示（BUG-06）
    const data = listRes.data.map(r => {
      const cs = L.getReservationComputedStatus(r.date, r.lectures, now)
      return {
        ...r,
        computedStatus: cs.status,        // 'active' | 'ended'
        remainingMinutes: cs.remainingMinutes
      }
    })

    const total = countRes.total
    return {
      code: 0,
      message: '查询成功',
      data,
      pagination: { total, skip, limit, hasMore: skip + data.length < total }
    }
  } catch (err) {
    console.error('getUserReservations 错误:', err)
    return { code: 500, message: '查询失败', error: err.message }
  }
}
