const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { isValidSeatMatrix, normalizeSeatMatrix } = require('./date')

exports.main = async (event, context) => {
  const { areaBelong, dayType, selectedLectures } = event

  if (!areaBelong) {
    return { code: 400, message: '请选择区域' }
  }

  if (!Array.isArray(selectedLectures) || selectedLectures.length === 0) {
    return { code: 400, message: '请选择讲次' }
  }

  const matrixField = dayType === 'this' ? 'thisDayStatusMatrix' : 'nextDayStatusMatrix'

  try {
    const res = await db.collection('Seats')
      .where({ areaBelong })
      .limit(100)
      .get()

    const seats = res.data.map(seat => {
      const raw = seat[matrixField]
      // 形状非法的矩阵（如历史脏数据 5×13）先归一化再判断，
      // 避免把嵌套数组当作一维使用而得出错误结论
      const matrix = isValidSeatMatrix(raw)
        ? raw
        : (normalizeSeatMatrix(raw) || [])
      const usable = Array.isArray(matrix) && matrix.length >= 13

      let isAvailable = usable
      if (usable) {
        for (const lec of selectedLectures) {
          if (matrix[lec] !== 0) {
            isAvailable = false
            break
          }
        }
      }
      return {
        _id: seat._id,
        seatID: seat.seatID,
        areaBelong: seat.areaBelong,
        seatType: seat.seatType,
        isAvailable,
        statusMatrix: usable ? matrix : null
      }
    })

    // 按座位编号排序
    seats.sort((a, b) => a.seatID.localeCompare(b.seatID))

    return { code: 0, data: seats }
  } catch (err) {
    console.error(err)
    return { code: 500, message: '查询失败', error: err.message }
  }
}
