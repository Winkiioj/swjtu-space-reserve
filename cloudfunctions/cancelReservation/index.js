const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { todayCN, minutesOfDayCN, seatMatrixFieldOfCN, isValidSeatMatrix } = require('./date')

// 讲次过期阈值（结束时间 + 20分钟），用于判断是否已过期
const LECTURE_EXPIRY_MINUTES = [
  9 * 60 + 5,    // 第1讲  08:00-08:45 + 20min → 09:05
  10 * 60 + 0,   // 第2讲  08:55-09:40 + 20min → 10:00
  10 * 60 + 55,  // 第3讲  09:50-10:35 + 20min → 10:55
  11 * 60 + 50,  // 第4讲  10:45-11:30 + 20min → 11:50
  12 * 60 + 45,  // 第5讲  11:40-12:25 + 20min → 12:45
  15 * 60 + 5,   // 第6讲  14:00-14:45 + 20min → 15:05
  15 * 60 + 55,  // 第7讲  14:50-15:35 + 20min → 15:55
  16 * 60 + 45,  // 第8讲  15:40-16:25 + 20min → 16:45
  17 * 60 + 45,  // 第9讲  16:40-17:25 + 20min → 17:45
  18 * 60 + 35,  // 第10讲 17:30-18:15 + 20min → 18:35
  20 * 60 + 35,  // 第11讲 19:30-20:15 + 20min → 20:35
  21 * 60 + 25,  // 第12讲 20:20-21:05 + 20min → 21:25
  22 * 60 + 15   // 第13讲 21:10-21:55 + 20min → 22:15
]

/**
 * 判断预约是否已过期
 * @returns {boolean}
 */
function isReservationExpired(reservation) {
  // 北京时间日期与分钟数（云函数运行时区为 UTC，不可用 toISOString()/getHours()）
  const todayStr = todayCN()

  // 过去日期的预约一律视为过期
  if (reservation.date < todayStr) return true

  // 今天日期的预约，检查讲次时间
  if (reservation.date === todayStr) {
    if (!Array.isArray(reservation.lectures) || reservation.lectures.length === 0) return true
    const maxLecture = Math.max(...reservation.lectures)
    if (maxLecture < 0 || maxLecture >= LECTURE_EXPIRY_MINUTES.length) return true
    return minutesOfDayCN() >= LECTURE_EXPIRY_MINUTES[maxLecture]
  }

  // 未来日期 → 未过期
  return false
}

exports.main = async (event, context) => {
  const { reservationId } = event

  if (!reservationId) {
    return { code: 400, message: '缺少预约ID' }
  }

  try {
    const wxContext = cloud.getWXContext()
    const userId = wxContext.OPENID

    // 获取预约记录
    const reservationRes = await db.collection('Reservations').doc(reservationId).get()
    const reservation = reservationRes.data

    if (!reservation) {
      return { code: 404, message: '预约记录不存在' }
    }

    if (reservation.userId !== userId) {
      return { code: 403, message: '无权操作此预约' }
    }

    if (reservation.status !== 'active') {
      return { code: 400, message: '该预约已取消、已过期或已完成' }
    }

    // 检查预约是否已过期（日期已过 或 讲次时间已过20分钟）
    if (isReservationExpired(reservation)) {
      // 直接标记为过期，不允许取消
      await db.collection('Reservations').doc(reservationId).update({
        data: { status: 'expired', updatedAt: Date.now() }
      })
      return { code: 400, message: '该预约已过期，无法取消' }
    }

    // 矩阵字段一律由服务端从预约日期推导（今天→thisDay、明天→nextDay），
    // 绝不使用预约文档里的 dayType —— 该字段由客户端传入，可被构造以清除
    // 他人其他日期的占用（详见 docs/代码审查与优化方案.md D3/E6）
    const matrixField = seatMatrixFieldOfCN(reservation.date)

    const transaction = await db.startTransaction()

    // 更新预约状态为已取消
    await transaction.collection('Reservations').doc(reservationId).update({
      data: {
        status: 'cancelled',
        updatedAt: Date.now()
      }
    })

    // 恢复座位矩阵（将预约的讲次置为 0）
    // matrixField 为 null 表示预约日期既非今天也非明天（矩阵已轮转），无需恢复
    if (matrixField) {
      const seatRes = await transaction.collection('Seats').doc(reservation.seatId).get()
      if (seatRes.data) {
        const matrix = seatRes.data[matrixField]
        if (isValidSeatMatrix(matrix)) {
          const newMatrix = [...matrix]
          for (let lec of reservation.lectures) {
            if (lec >= 0 && lec < newMatrix.length) {
              newMatrix[lec] = 0
            }
          }
          await transaction.collection('Seats').doc(reservation.seatId).update({
            data: {
              [matrixField]: newMatrix,
              updatedAt: Date.now()
            }
          })
        }
      }
    }

    // 释放用户级并发锁（与 occupySeat 写入的 seatBookings 对应）
    try {
      const userRes = await transaction.collection('Users')
        .where({ openid: userId })
        .limit(1)
        .get()
      const userDoc = userRes.data && userRes.data[0]
      if (userDoc && userDoc.seatBookings && Array.isArray(userDoc.seatBookings[reservation.date])) {
        const bookings = { ...userDoc.seatBookings }
        const remaining = bookings[reservation.date]
          .filter(l => !reservation.lectures.includes(l))
        if (remaining.length > 0) {
          bookings[reservation.date] = remaining
        } else {
          delete bookings[reservation.date]
        }
        await transaction.collection('Users').doc(userDoc._id).update({
          data: { seatBookings: bookings, updatedAt: Date.now() }
        })
      }
    } catch (e) {
      // 锁释放失败不应阻断取消；记录以便排查
      console.warn('释放 seatBookings 失败:', e.message)
    }

    await transaction.commit()
    return { code: 0, message: '取消成功' }
  } catch (err) {
    console.error(err)
    return { code: 500, message: '取消失败，请重试' }
  }
}
