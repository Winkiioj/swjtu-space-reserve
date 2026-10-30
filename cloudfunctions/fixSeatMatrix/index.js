/**
 * fixSeatMatrix — 修复座位矩阵的脏数据（管理工具）
 *
 * 【修复策略：只归一化形状，绝不清空已有数据】
 * 历史版本对「长度 ≠ 13」的矩阵直接 `Array(13).fill(0)`，等于把当天的真实占用
 * 静默抹掉（记录还在、矩阵变空 → 座位被重复预约）。现在改为按形状归一化：
 *   - JSON 字符串  → 解析
 *   - 5×13 二维    → 取首行（历史上误用教室矩阵工厂写入的形状）
 *   - 长度 < 13    → 补 0 到 13（保留已有占用）
 *   - 长度 > 13    → 截断到 13（保留前 13 个讲次）
 *
 * 【入参】
 *   preview: true  → 只统计将要变更的记录与前后样例，不写库（建议先跑一次）
 *   currentUserID  → 管理员身份（必填）
 *
 * 【返回】
 *   { scanned, fixed, changed: [{ seatID, field, before, after }], preview }
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { requireAdmin } = require('./auth')
const { SEAT_MATRIX_LEN, normalizeSeatMatrix } = require('./date')

const MAX_LIMIT = 100

function sameMatrix(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

exports.main = async (event = {}) => {
  const { currentUserID, preview = false } = event

  if (!currentUserID) {
    return { code: 400, message: '未提供用户标识' }
  }
  try {
    await requireAdmin(db, currentUserID)
  } catch (err) {
    return err
  }

  // 分页获取所有座位
  let allSeats = []
  let skip = 0
  while (true) {
    const res = await db.collection('Seats').skip(skip).limit(MAX_LIMIT).get()
    allSeats = allSeats.concat(res.data)
    if (res.data.length < MAX_LIMIT) break
    skip += MAX_LIMIT
  }

  let fixedCount = 0
  const changed = []
  const unrepairable = []

  for (const seat of allSeats) {
    const updateData = {}

    for (const field of ['thisDayStatusMatrix', 'nextDayStatusMatrix']) {
      const normalized = normalizeSeatMatrix(seat[field])

      if (normalized === null) {
        // 无法解析（既不是数组也不是合法 JSON）→ 建为空矩阵，属于必要修复
        updateData[field] = new Array(SEAT_MATRIX_LEN).fill(0)
        unrepairable.push({ seatID: seat.seatID, field, before: seat[field] })
        continue
      }

      // 形状/取值确实需要变更时才写库
      if (!sameMatrix(seat[field], normalized)) {
        updateData[field] = normalized
      }
    }

    if (Object.keys(updateData).length === 0) continue

    for (const field of Object.keys(updateData)) {
      changed.push({
        seatID: seat.seatID,
        field,
        before: seat[field],
        after: updateData[field]
      })
    }

    if (!preview) {
      await db.collection('Seats').doc(seat._id).update({ data: updateData })
    }
    fixedCount++
  }

  return {
    code: 0,
    message: preview
      ? `预览完成：${fixedCount} 条记录需要修复（未写入）`
      : `处理完成，共修复 ${fixedCount} 条记录`,
    scanned: allSeats.length,
    fixed: fixedCount,
    preview: !!preview,
    // 最多回报 20 条变更明细，便于人工核对
    changed: changed.slice(0, 20),
    unrepairableCount: unrepairable.length,
    unrepairableSamples: unrepairable.slice(0, 10)
  }
}
