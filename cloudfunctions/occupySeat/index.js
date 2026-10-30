const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { todayCN, minutesOfDayCN, dayTypeOfCN, isValidSeatMatrix } = require('./date')

// 讲次开始时间（当天分钟数），用于拦截已开始的讲次
const LECTURE_START_MINUTES = [
  8 * 60,       // 第1讲  08:00
  8 * 60 + 55,  // 第2讲  08:55
  9 * 60 + 50,  // 第3讲  09:50
  10 * 60 + 45, // 第4讲  10:45
  11 * 60 + 40, // 第5讲  11:40
  14 * 60,      // 第6讲  14:00
  14 * 60 + 50, // 第7讲  14:50
  15 * 60 + 40, // 第8讲  15:40
  16 * 60 + 40, // 第9讲  16:40
  17 * 60 + 30, // 第10讲 17:30
  19 * 60 + 30, // 第11讲 19:30
  20 * 60 + 20, // 第12讲 20:20
  21 * 60 + 10  // 第13讲 21:10
]

exports.main = async (event, context) => {
  const { seatId, lectures, date } = event
  let { dayType } = event

  try {
    const wxContext = cloud.getWXContext()
    const userId = wxContext.OPENID

    // OPENID 为空时必须立刻拒绝：后续 where({ userId: undefined }) 会被 SDK
    // 从查询条件中剔除，导致「该用户是否已有预约」退化为全表按日期判断，
    // 从而误报 409，并写入 userId 为空的幽灵预约。
    if (!userId) {
      return { code: 400, message: '身份获取失败，请重新登录' }
    }

    if (!seatId || !Array.isArray(lectures) || lectures.length === 0) {
      return { code: 400, message: '参数缺失' }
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
          return { code: 402, message: '您已被加入黑名单，无法预约座位' }
        }
        if (!u.userID) {
          return { code: 403, message: '请先绑定学号后再预约座位' }
        }
      }
    } catch (e) {
      console.warn('用户状态校验失败，放行:', e.message)
    }

    // 日期与 dayType 均由服务端校验/推导，不信任客户端传入的 dayType
    // （非法 dayType 此前会静默落到「次日」矩阵，造成矩阵与记录错位）
    const derivedDayType = dayTypeOfCN(date)
    if (!derivedDayType) {
      return { code: 400, message: '仅可预约今天或明天的座位' }
    }
    dayType = derivedDayType

    const matrixField = dayType === 'this' ? 'thisDayStatusMatrix' : 'nextDayStatusMatrix'

    // 防止预约已过去的时间段（北京时间）
    const todayStr = todayCN()
    if (date === todayStr) {
      const nowMinutes = minutesOfDayCN()
      const earliestLecture = Math.min(...lectures)
      if (earliestLecture >= 0 && earliestLecture < LECTURE_START_MINUTES.length) {
        if (nowMinutes >= LECTURE_START_MINUTES[earliestLecture]) {
          return { code: 400, message: '该时段已开始，不可预约' }
        }
      }
    }

    const transaction = await db.startTransaction()

    // 1. 检查同一用户同一日期是否已有活跃预约（防止同一人多占座位）
    const existingRes = await transaction.collection('Reservations')
      .where({
        userId: userId,
        date: date,
        status: 'active'
      })
      .get()
    for (let existing of existingRes.data) {
      const hasOverlap = lectures.some(lec => existing.lectures.includes(lec))
      if (hasOverlap) {
        await transaction.rollback()
        return {
          code: 409,
          message: `您在该时段已有预约（座位 ${existing.seatID}，讲次 ${existing.lectures.map(l => l + 1).join(',')}）`
        }
      }
    }

    // 2. 检查目标座位是否已被占用
    const seatRes = await transaction.collection('Seats').doc(seatId).get()
    const seat = seatRes.data
    if (!seat) {
      await transaction.rollback()
      return { code: 404, message: '座位不存在' }
    }
    const currentMatrix = seat[matrixField]
    if (!isValidSeatMatrix(currentMatrix)) {
      // 矩阵缺字段、长度不足，或形状不对（例如历史脏数据的 5×13 嵌套数组）。
      // 注意：5×13 的 length 是 5，必须用 isValidSeatMatrix 排除嵌套数组，
      // 否则 currentMatrix[lec] 取到「行数组」、`!== 0` 恒为真，会把所有
      // 座位都判为已占用。此处拒绝服务而非静默误判。
      await transaction.rollback()
      console.error(`座位 ${seatId} 的 ${matrixField} 形状非法:`, JSON.stringify(currentMatrix))
      return { code: 500, message: '座位数据异常，请联系管理员' }
    }

    for (let lec of lectures) {
      if (currentMatrix[lec] !== 0) {
        await transaction.rollback()
        return { code: 409, message: `座位已被占用（讲次 ${lec+1}）` }
      }
    }

    // 3. 用户级写点：并发抢「不同座位」时，若没有共享的写入文档，
    //    两个事务会因写不同 Seats 文档而双双提交，绕过「一人一时段一座」。
    //    这里在 Users 文档上维护已占讲次，使同一用户的并发预约必然产生写冲突。
    //    注意：Users.openid 必须已建唯一索引，否则 .where() 可能命中多条。
    const userRes = await transaction.collection('Users')
      .where({ openid: userId })
      .limit(1)
      .get()
    const userDoc = userRes.data && userRes.data[0]

    if (userDoc) {
      const bookings = userDoc.seatBookings || {}
      const bookedLectures = Array.isArray(bookings[date]) ? bookings[date] : []
      const overlap = lectures.filter(l => bookedLectures.includes(l))
      if (overlap.length > 0) {
        await transaction.rollback()
        return {
          code: 409,
          message: `您在该时段已有预约（讲次 ${overlap.map(l => l + 1).join(',')}）`
        }
      }
      bookings[date] = [...bookedLectures, ...lectures].sort((a, b) => a - b)
      await transaction.collection('Users').doc(userDoc._id).update({
        data: { seatBookings: bookings, updatedAt: Date.now() }
      })
    } else {
      // 前面已校验过 Users 记录存在（含黑名单/绑定状态），走到这里说明
      // 校验被 catch 跳过（集合异常等），记录告警以便排查
      console.warn(`未找到 openid=${userId} 的 Users 文档，跳过用户级并发锁`)
    }

    // 4. 更新座位矩阵
    const newMatrix = [...currentMatrix]
    for (let lec of lectures) {
      newMatrix[lec] = 1
    }
    await transaction.collection('Seats').doc(seatId).update({
      data: {
        [matrixField]: newMatrix,
        updatedAt: Date.now()
      }
    })

    // 5. 创建预约记录
    const now2 = Date.now()
    const reservationResult = await transaction.collection('Reservations').add({
      data: {
        userId,
        seatId,
        seatID: seat.seatID,
        areaBelong: seat.areaBelong,
        date,
        dayType,
        lectures,
        status: 'active',
        createdAt: now2,
        updatedAt: now2
      }
    })

    await transaction.commit()
    return {
      code: 0,
      message: '预约成功',
      reservationId: reservationResult._id
    }
  } catch (err) {
    console.error(err)
    return { code: 500, message: '预约失败，请重试' }
  }
}
