/**
 * getAppTrends — 获取近30天申请趋势数据
 *
 * 返回每日的申请提交量（按状态分组），用于前端趋势折线图。
 *
 * === 性能优化 ===
 * 旧版：30天 × 3状态 = 90次 count 查询，云函数3秒超时 → 降级到 mock。
 * 新版：1次 where 查询拉回30天内全部申请，内存按天+状态分组。
 *
 * === 调用参数 ===
 * 无参数
 *
 * === 返回示例 ===
 * {
 *   code: 0,
 *   data: {
 *     dates: ['05-25', '05-26', ...],
 *     series: {
 *       pending: [3, 5, 2, ...],
 *       approved: [1, 3, 4, ...],
 *       rejected: [0, 1, 2, ...]
 *     }
 *   }
 * }
 */

const cloud = require('wx-server-sdk')
cloud.init()
const db = cloud.database()
const _ = db.command
const { CN_OFFSET_MS, dateStrCN } = require('./date')
const { requireAdmin } = require('./auth')

const MAX_QUERY_LIMIT = 500   // 微信云开发单次查询上限 1000，留余量

exports.main = async (event = {}) => {
  // 访问控制：全站申请趋势属于管理端数据，仅管理员可读
  try {
    await requireAdmin(db, event.currentUserID)
  } catch (err) {
    if (err && err.code && err.message) return err
    return { code: 403, message: '无权限' }
  }

  try {
    const days = 30

    // 计算 30 天窗口的起止时间戳（毫秒）。
    // 必须按**北京时间**切分自然日：云函数运行时区为 UTC，若直接用
    // new Date(y,m,d) 会以 UTC 零点为界，导致凌晨 0-8 点提交的申请被归到前一天。
    const todayStr = dateStrCN()                       // 北京今天 YYYY-MM-DD
    const startStr = dateStrCN(null, -(days - 1))      // 30 天前
    const startTs = Date.parse(startStr + 'T00:00:00.000Z') - CN_OFFSET_MS
    const endTs = Date.parse(todayStr + 'T00:00:00.000Z') - CN_OFFSET_MS + 24 * 60 * 60 * 1000

    // ---- 1 次查询拉回 30 天内全部申请 ----
    const res = await db.collection('Applications')
      .where({ appliedAt: _.gte(startTs).lt(endTs) })
      .limit(MAX_QUERY_LIMIT)
      .get()

    // ---- 初始化 30 天分组表 ----
    const dateMap = {}
    for (let i = days - 1; i >= 0; i--) {
      dateMap[dateStrCN(null, -i)] = { pending: 0, approved: 0, rejected: 0 }
    }

    // ---- 内存分组统计 ----
    for (const app of res.data) {
      const key = dateStrCN(app.appliedAt)
      const bucket = dateMap[key]
      if (!bucket) continue            // 时间窗口外的记录，跳过

      if (app.rentalStatus === 0) bucket.pending++
      else if (app.rentalStatus === 1) bucket.approved++
      else if (app.rentalStatus === 2) bucket.rejected++
    }

    // ---- 组装输出数组（从旧到新，与旧版顺序一致） ----
    const dates = []
    const pending = []
    const approved = []
    const rejected = []

    for (let i = days - 1; i >= 0; i--) {
      const key = dateStrCN(null, -i)
      const entry = dateMap[key]
      dates.push(key)
      pending.push(entry.pending)
      approved.push(entry.approved)
      rejected.push(entry.rejected)
    }

    return {
      code: 0,
      message: 'success',
      data: { dates, series: { pending, approved, rejected }, truncated: res.data.length >= MAX_QUERY_LIMIT }
    }
  } catch (err) {
    console.error('getAppTrends 错误:', err)
    return { code: 500, message: '获取趋势数据失败', error: err.message }
  }
}
