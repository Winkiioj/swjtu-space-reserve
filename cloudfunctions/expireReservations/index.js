const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { todayCN, minutesOfDayCN, seatMatrixFieldOfCN, isValidSeatMatrix } = require('./date')
const { requireTimerOrAdmin } = require('./guard')
// 讲次过期阈值（结束 + 签到宽限）：唯一真源在 _shared/constants.js
// 注意：第 2/4/5 节曾按错误的结束时间（09:40 / 11:30 / 12:25）推算，已修正
const { LECTURE_EXPIRY_MINUTES } = require('./constants')

/**
 * 分页获取集合中全部匹配文档
 */
async function getAllDocs(db, collection, query = {}, batch = 100) {
  let all = []
  let skip = 0
  while (true) {
    const res = await db.collection(collection)
      .where(query)
      .skip(skip)
      .limit(batch)
      .get()
    all = all.concat(res.data)
    if (res.data.length < batch) break
    skip += batch
  }
  return all
}

/**
 * 根据业务日期确定应更新的矩阵字段
 * 注意：矩阵字段一律由服务端从 date 推导，**不信任预约文档里的 dayType**
 *      （dayType 由客户端传入，可被构造以清除他人的占用）
 * @param {string} reservationDate - 预约日期 YYYY-MM-DD
 * @param {string} todayStr - 今天 YYYY-MM-DD（北京时间）
 * @returns {string|null} 矩阵字段名，null 表示矩阵已轮转无需恢复
 */
function getMatrixField(reservationDate, todayStr) {
  return seatMatrixFieldOfCN(reservationDate)
}

exports.main = async (event, context) => {
  // 访问控制：仅允许定时触发或管理员手动触发
  const denied = await requireTimerOrAdmin(db, event, context)
  if (denied) return denied

  const nowMinutes = minutesOfDayCN()

  // 北京时间日期。云函数运行时区为 UTC，此处不能使用 toISOString()
  const todayStr = todayCN()

  // 查询所有活跃且日期不晚于今天的预约（未来日期不处理）
  const activeReservations = await getAllDocs(db, 'Reservations', {
    status: 'active',
    date: db.command.lte(todayStr)
  })

  let expiredCount = 0
  const errors = []

  for (let reservation of activeReservations) {
    // 防御：确保 lectures 是有效数组
    if (!Array.isArray(reservation.lectures) || reservation.lectures.length === 0) {
      continue
    }

    // 取最大讲次索引，判断是否已过过期阈值
    const maxLecture = Math.max(...reservation.lectures)

    // 防御：讲次索引越界
    if (maxLecture < 0 || maxLecture >= LECTURE_EXPIRY_MINUTES.length) {
      continue
    }

    if (nowMinutes < LECTURE_EXPIRY_MINUTES[maxLecture]) {
      // 还未到过期时间
      continue
    }

    const matrixField = getMatrixField(reservation.date, todayStr)

    if (matrixField) {
      // 需要同时更新矩阵 → 使用事务保证原子性
      // 注意：transaction 必须在 try 之外声明，否则 catch 中引用会抛
      // ReferenceError 并被内层 catch 吞掉，导致事务永不回滚。
      let transaction = null
      try {
        transaction = await db.startTransaction()

        // 更新预约状态
        await transaction.collection('Reservations').doc(reservation._id).update({
          data: {
            status: 'expired',
            updatedAt: Date.now()
          }
        })

        // 恢复座位矩阵
        const seatRes = await transaction.collection('Seats').doc(reservation.seatId).get()
        if (seatRes.data && isValidSeatMatrix(seatRes.data[matrixField])) {
          const matrix = seatRes.data[matrixField]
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

        await transaction.commit()
        transaction = null
        expiredCount++
      } catch (err) {
        // 单条失败不影响其他预约的处理
        if (transaction) {
          try { await transaction.rollback() } catch (_) { /* 忽略回滚错误 */ }
        }
        errors.push({ reservationId: reservation._id, error: err.message || String(err) })
      }
    } else {
      // 矩阵已被午夜轮转清除，只需更新状态
      try {
        await db.collection('Reservations').doc(reservation._id).update({
          data: {
            status: 'expired',
            updatedAt: Date.now()
          }
        })
        expiredCount++
      } catch (err) {
        errors.push({ reservationId: reservation._id, error: err.message || String(err) })
      }
    }
  }

  return {
    code: 0,
    message: `已过期 ${expiredCount} 条预约`,
    expired: expiredCount,
    errors: errors.length > 0 ? errors : undefined
  }
}
