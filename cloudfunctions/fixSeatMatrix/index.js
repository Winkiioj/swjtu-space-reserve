/**
 * fixSeatMatrix — 修复座位数组形状（历史遗留工具）
 *
 * @deprecated 建议改用 seatRepair（以账本为准重算数组，dry-run 优先）。
 *             本函数前端无调用方，仅保留以兼容旧的运维习惯。
 *
 * 行为：把"字符串形式"或"长度不等于 SLOT_COUNT"的数组重置为全 0。
 * ⚠️ 重置会丢失原有占用信息，因此必须显式传 confirm，并且需要管理员身份。
 *
 * 修复项：BUG-17 长度判断改用 SLOT_COUNT（原为硬编码 13）；
 *         BUG-15a 增加 confirm + 管理员校验；返回结构统一为 {code,message,data}
 *
 * 依赖：./seatConstants、./seatDb（部署前执行 sync 脚本）
 */

const cloud = require('wx-server-sdk')

let S = null
let D = null
try {
  S = require('./seatConstants')
  D = require('./seatDb')
} catch (err) {
  console.error('[fixSeatMatrix] 共享模块缺失，请先执行 sync-seat-shared')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const NOT_READY = { code: 500, message: '服务未就绪：缺少 seatConstants/seatDb', data: null }

const FIELDS = ['thisDayStatusMatrix', 'nextDayStatusMatrix']

function looksLikeString(v) {
  return typeof v === 'string'
}

exports.main = async (event = {}) => {
  if (!S || !D) return NOT_READY

  if (event.confirm !== true) {
    return {
      code: 400,
      message: '必须传 confirm: true（会重置形状异常的数组，可能丢失占用信息；建议优先用 seatRepair）',
      data: null
    }
  }
  const authz = await D.checkAdminByOpenid(db, cloud.getWXContext().OPENID)
  if (!authz.ok) {
    return { code: 403, message: '仅管理员可调用', data: { mode: authz.mode } }
  }

  try {
    const seats = await D.getAllDocs(db, 'Seats')
    const updates = []
    const errors = []

    for (const seat of seats) {
      const data = {}

      for (const field of FIELDS) {
        const v = seat[field]

        // 字符串形式：尝试解析
        if (looksLikeString(v)) {
          try {
            const parsed = JSON.parse(v)
            data[field] = S.isValidSlotArray(parsed) ? parsed : S.createEmptyDayMatrix()
          } catch (e) {
            data[field] = S.createEmptyDayMatrix()
            errors.push({ seatID: seat.seatID, field, error: 'JSON 解析失败，已重置为空' })
          }
          continue
        }

        // 数组但长度/取值不对 → 重置（BUG-17：用 SLOT_COUNT 而非硬编码 13）
        if (Array.isArray(v) && !S.isValidSlotArray(v)) {
          data[field] = S.createEmptyDayMatrix()
          errors.push({ seatID: seat.seatID, field, error: '形状异常，已重置为空' })
        }
      }

      if (Object.keys(data).length > 0) {
        updates.push({ _id: seat._id, seatID: seat.seatID, data })
      }
    }

    let fixed = 0
    await D.runWithConcurrency(updates, 50, async (u) => {
      try {
        await db.collection('Seats').doc(u._id).update({
          data: Object.assign({}, u.data, { updatedAt: Date.now() })
        })
        fixed++
      } catch (e) {
        errors.push({ seatID: u.seatID, error: e.message })
      }
    })

    return {
      code: 0,
      message: `处理完成：检查 ${seats.length} 个座位，修复 ${fixed} 个`,
      data: {
        checked: seats.length,
        fixed,
        errors: errors.length ? errors.slice(0, 20) : undefined,
        slotCount: S.SLOT_COUNT,
        deprecated: '建议改用 seatRepair（dry-run 优先，且以账本为准重算）'
      }
    }
  } catch (err) {
    console.error('fixSeatMatrix 错误:', err)
    return { code: 500, message: '修复失败', data: { error: err.message } }
  }
}
