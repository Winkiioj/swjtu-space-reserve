/**
 * searchAvailableSeats — 查询指定讲次的可用座位
 *
 * 修复项：
 *   BUG-11 去掉「硬编码 6 层循环 + 每层 limit(100)」的写法，改为**全量分页拉取**。
 *          原实现只要楼层数变化或单层座位数 > 100 就会静默漏数据
 *          （P0 实测：单次 .get() 默认上限 100 条）
 *   BUG-16 参数校验：dayType 非法时明确报错，而不是静默当作 'next'
 *   BUG-17 数组形状判断改用 SLOT_COUNT 派生，不再硬编码 13
 *
 * 扩展性说明：当前为全量分页拉取，座位规模在数百级时最优。
 * 若未来单馆座位数超过约 2000，应改为"按区域/楼层分批查询"，避免单次调用过长。
 * （按计划 §5.5，单次调用需控制在平台默认 3 秒内）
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
  console.error('[searchAvailableSeats] 共享模块缺失，请先执行 node scripts/sync-seat-shared.js')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const PAGE_SIZE = 100

/**
 * 分页拉取全部座位（突破单次查询上限）
 * @returns {Promise<Array>}
 */
async function fetchAllSeats() {
  const all = []
  let skip = 0
  while (true) {
    const res = await db.collection('Seats').skip(skip).limit(PAGE_SIZE).get()
    all.push(...res.data)
    if (res.data.length < PAGE_SIZE) break
    skip += PAGE_SIZE
  }
  return all
}

exports.main = async (event = {}) => {
  if (!S || !L) {
    return {
      code: 500,
      message: '服务未就绪：缺少 seatConstants/seatLogic，请运行 node scripts/sync-seat-shared.js 后重新部署',
      data: null
    }
  }

  try {
    // dayType 缺省按 'this'（与前端默认一致），但非法值必须报错（BUG-16）
    const dayType = (event.dayType === undefined || event.dayType === null) ? 'this' : event.dayType
    if (!L.isValidDayType(dayType)) {
      return { code: 400, message: "dayType 必须为 'this' 或 'next'", data: null }
    }

    const normalized = L.normalizeLectures(event.lectures)
    if (!normalized.ok) {
      return { code: 400, message: normalized.error, data: null }
    }
    const lectures = normalized.lectures

    const matrixField = L.matrixFieldOf(dayType)
    const seats = await fetchAllSeats()

    const available = []
    let invalidMatrix = 0

    for (const seat of seats) {
      const matrix = seat[matrixField]
      if (!S.isValidSlotArray(matrix)) {
        invalidMatrix++ // 形状异常：跳过并计数，便于数据自检发现
        continue
      }
      if (!L.isSlotsFree(matrix, lectures)) continue

      available.push({
        _id: seat._id,
        seatID: seat.seatID,
        areaBelong: seat.areaBelong,
        seatType: seat.seatType,
        floor: seat.floor
      })
    }

    return {
      code: 0,
      message: `找到 ${available.length} 个可用座位`,
      data: available,
      meta: {
        dayType,
        lectures,
        totalSeats: seats.length,
        invalidMatrixSkipped: invalidMatrix
      }
    }
  } catch (err) {
    console.error('searchAvailableSeats 错误:', err)
    return { code: 500, message: '查询失败', error: err.message }
  }
}
