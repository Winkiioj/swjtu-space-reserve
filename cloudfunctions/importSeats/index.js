const cloud = require('wx-server-sdk')
cloud.init()
const db = cloud.database()
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { logAudit } = require('./audit')
// 座位矩阵工厂来自共享模块（一维 13 长度）。
// ⚠️ 切勿使用教室的 createEmptyMatrix()：它返回 5×13 的「周×讲次」二维数组，
//    写入座位字段后 occupySeat 会因取到「行数组」而把每个座位都判为已占用。
//    详见 docs/代码审查与优化方案.md C6。
const { createEmptySeatMatrix } = require('./date')

/**
 * 由座位数据解析楼层。
 * 优先使用显式 floor 字段；否则从 areaBelong（形如 "2A"）首字符推导。
 * searchAvailableSeats 按 floor 查询，缺少该字段会导致导入的座位永远搜不到。
 * @param {object} seat
 * @returns {number|null}
 */
function resolveFloor(seat) {
  if (Number.isInteger(seat.floor)) return seat.floor
  const n = parseInt(seat.floor, 10)
  if (Number.isInteger(n)) return n
  if (typeof seat.areaBelong === 'string' && seat.areaBelong.length > 0) {
    const m = parseInt(seat.areaBelong.charAt(0), 10)
    if (Number.isInteger(m)) return m
  }
  return null
}

exports.main = async (event) => {
  const { seats, currentUserID } = event
  if (!currentUserID) return fail(400, '未提供用户标识')

  try {
    await requireAdmin(db, currentUserID)
  } catch (err) {
    return err
  }

  if (!seats || !Array.isArray(seats) || seats.length === 0) {
    return fail(400, '座位数据不能为空')
  }

  // 幂等性：检查已存在的座位
  const existingIds = seats.map(s => s.seatID).filter(Boolean)
  const existRes = await db.collection('Seats')
    .where({ seatID: db.command.in(existingIds) })
    .get()
  const existingSet = new Set(existRes.data.map(s => s.seatID))

  let added = 0
  let skipped = 0
  const invalid = []

  for (let seat of seats) {
    if (existingSet.has(seat.seatID)) {
      skipped++
      continue
    }

    // 入参校验：缺失关键字段的座位直接跳过并回报，避免写入脏数据
    const floor = resolveFloor(seat)
    if (!seat.seatID || !seat.areaBelong || !Number.isInteger(floor)) {
      invalid.push({ seatID: seat.seatID || '(空)', areaBelong: seat.areaBelong || '(空)', floor })
      skipped++
      continue
    }

    try {
      await db.collection('Seats').add({
        data: {
          areaBelong: seat.areaBelong,
          floor,
          seatID: seat.seatID,
          seatType: seat.seatType || 'standard',
          thisDayStatusMatrix: createEmptySeatMatrix(),
          nextDayStatusMatrix: createEmptySeatMatrix(),
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
      })
      added++
    } catch (e) {
      console.error('导入座位失败:', seat.seatID, e.message)
      skipped++
    }
  }

  logAudit(db, {
    action: 'import_seats',
    targetType: 'seat',
    targetId: `batch_${Date.now()}`,
    adminId: currentUserID,
    details: { added, skipped, total: seats.length, invalidCount: invalid.length }
  })

  return success({
    added,
    skipped,
    total: seats.length,
    invalidCount: invalid.length,
    // 最多回报 10 条无效样例，便于管理员定位数据格式问题
    invalidSamples: invalid.slice(0, 10)
  })
}
