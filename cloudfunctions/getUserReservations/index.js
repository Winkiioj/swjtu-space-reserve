const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { todayCN } = require('./date')

exports.main = async (event, context) => {
  try {
    const wxContext = cloud.getWXContext()
    const userId = wxContext.OPENID
    if (!userId) {
      return { code: 400, message: '身份获取失败，请重新登录' }
    }
    // 北京时间日期（云函数运行时区为 UTC，用 toISOString 会取到昨天，
    // 导致昨天的预约仍被当作「今天及以后」返回）
    const todayStr = todayCN()

    // 只返回今天及以后的活跃预约，过去日期的预约不展示
    const res = await db.collection('Reservations')
      .where({
        userId,
        status: 'active',
        date: db.command.gte(todayStr)
      })
      .orderBy('createdAt', 'desc')
      .get()

    return { code: 0, data: res.data }
  } catch (err) {
    console.error(err)
    return { code: 500, message: '查询失败', error: err.message }
  }
}
