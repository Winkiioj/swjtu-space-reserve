/**
 * clearSeats — 清空全部座位数据（破坏性，开发/管理工具）
 *
 * 修复项：
 *   BUG-10 清库连带：默认同时把活跃预约置为 cancelled（可用 cleanReservations:false 关闭），
 *          避免残留孤儿预约（原实现只删 Seats，留下指向已删座位的预约）
 *   分页：删除循环显式分页（P0 实测单次 .get() 上限 100 条）
 *
 * 注意：调用需要 confirm: true + 管理员身份（BUG-15a）。
 *       定时触发器与开发者工具无微信上下文，走 no-context 放行路径。
 *
 * 依赖：./seatConstants、./seatDb（部署前执行 node scripts/sync-seat-shared.js）
 */

const cloud = require('wx-server-sdk')

let S = null
let D = null
try {
  S = require('./seatConstants')
  D = require('./seatDb')
} catch (err) {
  console.error('[clearSeats] 共享模块缺失，请先执行 node scripts/sync-seat-shared.js')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const PAGE_SIZE = 100
const WRITE_CONCURRENCY = 50

const NOT_READY = { code: 500, message: '服务未就绪：缺少 seatConstants', data: null }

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

exports.main = async (event = {}) => {
  if (!S || !D) return NOT_READY

  // BUG-15a：破坏性操作需要 confirm + 管理员校验
  if (event.confirm !== true) {
    return { code: 400, message: '必须传 confirm: true 才会清空座位数据', data: null }
  }
  const authz = await D.checkAdminByOpenid(db, cloud.getWXContext().OPENID)
  if (!authz.ok) {
    return { code: 403, message: '仅管理员可调用', data: { mode: authz.mode } }
  }

  try {
    const cleanReservations = event.cleanReservations !== false

    // ===== 1) 先处理活跃预约（BUG-10）=====
    // 用按条件批量更新：实测环境曾有近 6000 条活跃预约，逐条 doc().update() 会超时
    let cancelledReservations = 0
    if (cleanReservations) {
      for (let round = 0; round < 40; round++) {
        const res = await db.collection('Reservations')
          .where({ status: S.RESERVATION_STATUS.ACTIVE })
          .update({
            data: {
              status: S.RESERVATION_STATUS.CANCELLED,
              cancelReason: S.SEAT_RESET_REASON,
              updatedAt: Date.now()
            }
          })
        const n = (res && res.stats && res.stats.updated) || 0
        cancelledReservations += n
        if (n === 0) break
      }
    }

    // ===== 2) 分页删除全部座位 =====
    let totalDeleted = 0
    while (true) {
      const res = await db.collection('Seats').limit(PAGE_SIZE).get()
      if (res.data.length === 0) break
      const ids = res.data.map(s => s._id)
      await db.collection('Seats').where({ _id: _.in(ids) }).remove()
      totalDeleted += ids.length
    }

    return {
      code: 0,
      message: `已删除 ${totalDeleted} 条座位数据，取消 ${cancelledReservations} 条活跃预约`,
      data: { deletedSeats: totalDeleted, cancelledReservations }
    }
  } catch (err) {
    console.error('clearSeats 错误:', err)
    return { code: 500, message: '清空失败', data: { error: err.message } }
  }
}
