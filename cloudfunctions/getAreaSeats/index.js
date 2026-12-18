/**
 * getAreaSeats — 查询某个区域的全部座位及可用性（用于座位图渲染）
 *
 * 修复项：
 *   BUG-16 参数校验：dayType 非法报错；selectedLectures 必填（原实现为空时
 *          把全部座位标为"可用"，会在直接打开结果页时误导用户）
 *   BUG-17 形状判断改用 SLOT_COUNT 派生
 *   分页：区域查询改为分页拉取（P0 实测单次上限 100 条）
 *   BUG-14（配套）返回值补充结构化 floor / area，前端不必再用 charAt 解析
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
  console.error('[getAreaSeats] 共享模块缺失，请先执行 node scripts/sync-seat-shared.js')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const PAGE_SIZE = 100

/** 分页拉取某区域全部座位 */
async function fetchAreaSeats(areaBelong) {
  const all = []
  let skip = 0
  while (true) {
    const res = await db.collection('Seats')
      .where({ areaBelong })
      .skip(skip)
      .limit(PAGE_SIZE)
      .get()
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
    const areaBelong = typeof event.areaBelong === 'string' ? event.areaBelong.trim() : ''
    if (!areaBelong) {
      return { code: 400, message: '请选择区域', data: null }
    }
    const parsedArea = L.parseAreaBelong(areaBelong)
    if (!parsedArea) {
      return { code: 400, message: `区域标识不合法：${areaBelong}`, data: null }
    }

    const dayType = (event.dayType === undefined || event.dayType === null) ? 'this' : event.dayType
    if (!L.isValidDayType(dayType)) {
      return { code: 400, message: "dayType 必须为 'this' 或 'next'", data: null }
    }

    const normalized = L.normalizeLectures(event.selectedLectures)
    if (!normalized.ok) {
      return { code: 400, message: `未选择有效讲次：${normalized.error}`, data: null }
    }
    const lectures = normalized.lectures

    const matrixField = L.matrixFieldOf(dayType)
    const seats = await fetchAreaSeats(areaBelong)

    let invalidMatrix = 0
    const data = seats.map(seat => {
      const matrix = seat[matrixField]
      const valid = S.isValidSlotArray(matrix)
      if (!valid) invalidMatrix++

      return {
        _id: seat._id,
        seatID: seat.seatID,
        areaBelong: seat.areaBelong,
        floor: typeof seat.floor === 'number' ? seat.floor : parsedArea.floor,
        area: parsedArea.area,
        seatType: seat.seatType,
        isAvailable: valid ? L.isSlotsFree(matrix, lectures) : false,
        statusMatrix: matrix
      }
    })

    data.sort((a, b) => String(a.seatID).localeCompare(String(b.seatID)))

    return {
      code: 0,
      message: `区域 ${areaBelong} 共 ${data.length} 个座位`,
      data,
      meta: { dayType, lectures, invalidMatrixSkipped: invalidMatrix }
    }
  } catch (err) {
    console.error('getAreaSeats 错误:', err)
    return { code: 500, message: '查询失败', error: err.message }
  }
}
