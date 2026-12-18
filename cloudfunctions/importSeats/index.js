/**
 * importSeats — 批量导入座位数据
 *
 * @deprecated 建议改用 initSeats（确定性生成 + 幂等 + 支持扩容参数化）。
 *             本函数前端已无调用方，仅保留以兼容历史脚本。
 *
 * 修复项：
 *   BUG-07 数组形状：原实现复用教室模块的 createEmptyMatrix()（5×13 二维），
 *          导致导入的座位数组长度不是 SLOT_COUNT，查询时被整体跳过 → 座位"导入成功但永不可见"。
 *          现改用共享的 createEmptyDayMatrix()（一维 SLOT_COUNT）
 *   BUG-08 写入 floor（原实现缺失 → searchAvailableSeats 的 where({ floor }) 查不到）
 *   BUG-09 去重查询改为分页（原实现单次 .get() 受 100 条上限影响，批量导入会重复插入）
 *   BUG-17 形状/长度由共享常量派生
 *
 * 依赖：./seatConstants、./seatLogic、./auth、./response、./audit（部署前执行 sync 脚本）
 */

const cloud = require('wx-server-sdk')

let S = null
let L = null
try {
  S = require('./seatConstants')
  L = require('./seatLogic')
} catch (err) {
  console.error('[importSeats] 共享模块缺失，请先执行 node scripts/sync-seat-shared.js')
}

const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { logAudit } = require('./audit')

cloud.init()
const db = cloud.database()
const _ = db.command

const PAGE_SIZE = 100
const WRITE_CONCURRENCY = 50

async function runWithConcurrency(items, limit, worker) {
  let cursor = 0
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const idx = cursor++
      if (idx >= items.length) return
      await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
}

/** 分页查询已存在的 seatID 集合 */
async function fetchExistingSeatIds(seatIds) {
  const set = new Set()
  // 单次 in 查询数量不宜过大，分批处理
  const CHUNK = 50
  for (let i = 0; i < seatIds.length; i += CHUNK) {
    const chunk = seatIds.slice(i, i + CHUNK)
    let skip = 0
    while (true) {
      const res = await db.collection('Seats')
        .where({ seatID: _.in(chunk) })
        .skip(skip).limit(PAGE_SIZE).get()
      for (const s of res.data) if (s.seatID) set.add(s.seatID)
      if (res.data.length < PAGE_SIZE) break
      skip += PAGE_SIZE
    }
  }
  return set
}

exports.main = async (event = {}) => {
  if (!S || !L) {
    return fail(500, '服务未就绪：缺少 seatConstants/seatLogic，请运行 node scripts/sync-seat-shared.js 后重新部署')
  }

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

  // ===== 结构校验（面积标识必须可解析）=====
  const normalized = []
  const rejected = []
  for (const raw of seats) {
    const parsed = L.parseAreaBelong(raw && raw.areaBelong)
    if (!parsed) {
      rejected.push({ seatID: raw && raw.seatID, reason: 'areaBelong 不合法（应形如 3C / 10A）' })
      continue
    }
    const seatID = raw.seatID ? String(raw.seatID) : null
    if (!seatID) {
      rejected.push({ areaBelong: raw.areaBelong, reason: '缺少 seatID' })
      continue
    }
    normalized.push({
      seatID,
      areaBelong: `${parsed.floor}${parsed.area}`,
      floor: parsed.floor,
      seatType: raw.seatType || 'standard'
    })
  }

  if (normalized.length === 0) {
    return fail(400, `没有可导入的有效座位（${rejected.length} 条被拒绝）`)
  }

  // ===== 幂等：分页查询已存在 seatID（BUG-09）=====
  const existingSet = await fetchExistingSeatIds(normalized.map(s => s.seatID))

  const toAdd = normalized.filter(s => !existingSet.has(s.seatID))
  const skipped = normalized.length - toAdd.length

  let added = 0
  let failed = 0
  await runWithConcurrency(toAdd, WRITE_CONCURRENCY, async (seat) => {
    try {
      await db.collection('Seats').add({
        data: {
          seatID: seat.seatID,
          areaBelong: seat.areaBelong,
          floor: seat.floor,
          seatType: seat.seatType,
          [S.MATRIX_FIELD.this]: S.createEmptyDayMatrix(),
          [S.MATRIX_FIELD.next]: S.createEmptyDayMatrix(),
          version: 0,
          dataSource: 'import',
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
      })
      added++
    } catch (e) {
      failed++
      console.error('[importSeats] 写入失败:', seat.seatID, e.message)
    }
  })

  try {
    await logAudit(db, {
      action: 'import_seats',
      targetType: 'seat',
      targetId: `batch_${Date.now()}`,
      adminId: currentUserID,
      details: { added, skipped, failed, rejected: rejected.length, total: seats.length }
    })
  } catch (e) {
    console.warn('[importSeats] 审计日志写入失败:', e.message)
  }

  return success({
    added,
    skipped,
    failed,
    rejected: rejected.length,
    total: seats.length,
    slotCount: S.SLOT_COUNT
  })
}
