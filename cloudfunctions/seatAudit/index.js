/**
 * seatAudit — 座位数据自检（只读，绝不写库）
 *
 * 用途：验证"账本（Reservations）"与"数组（Seats）"是否自洽，并发现脏数据。
 *       这是"别出bug"的核心手段：改完任何逻辑后跑一次，四类计数应为 0。
 *
 * 检查项：
 *   A. badShape            数组形状异常（非一维 / 长度 != SLOT_COUNT / 含非 0-1 值 / 字符串）
 *   B. missingFloor        缺少 floor 字段（会影响查询与前端楼层解析）
 *   C. missingVersion      缺少 version 字段（P3 乐观锁需要，旧文档会缺）
 *   D. missingOccupancy    active 预约存在，但对应槽位不是 1（账本有、数组没有）
 *   E. orphanOccupancy     槽位是 1，但没有任何 active 预约对应（数组有、账本没有）
 *   F. duplicateOccupancy  同一座位/同一天/同一讲次存在多条 active 预约
 *   G. orphanReservations  active 预约指向的座位文档不存在
 *   H. otherDateActive    日期既非今天也非明天的活跃预约（无法核对槽位，仅计数）
 *
 * 平台约束：单次 .get() 上限 100 条 → 全部走分页；默认输出样本数受限，避免响应过大。
 *
 * 依赖：./seatConstants、./seatLogic（部署前执行 sync 脚本）
 */

const cloud = require('wx-server-sdk')

let S = null
let L = null
try {
  S = require('./seatConstants')
  L = require('./seatLogic')
} catch (err) {
  console.error('[seatAudit] 共享模块缺失，请先执行 sync-seat-shared')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const PAGE = 100
const DEFAULT_MAX_SAMPLES = 10

const NOT_READY = { code: 500, message: '服务未就绪：缺少 seatConstants/seatLogic', data: null }

async function getAllDocs(collection, query = {}) {
  const all = []
  let skip = 0
  while (true) {
    const res = await db.collection(collection).where(query).skip(skip).limit(PAGE).get()
    all.push(...res.data)
    if (res.data.length < PAGE) break
    skip += PAGE
  }
  return all
}

/**
 * 限量拉取（平台默认超时 3 秒，全量扫描可能超时）
 * 用 count() 单独拿准确总数，扫描量按上限截断，并在结果里标记 truncated
 */
async function getAllDocsCapped(collection, query, max) {
  const all = []
  let skip = 0
  while (all.length < max) {
    const want = Math.min(PAGE, max - all.length)
    const res = await db.collection(collection).where(query).skip(skip).limit(want).get()
    all.push(...res.data)
    if (res.data.length < want) break
    skip += want
  }
  return all
}

exports.main = async (event = {}) => {
  if (!S || !L) return NOT_READY

  const maxSamples = Number.isInteger(event.maxSamples) && event.maxSamples > 0
    ? Math.min(event.maxSamples, 50)
    : DEFAULT_MAX_SAMPLES

  const startedAt = Date.now()
  const now = new Date()
  const today = L.getLocalDateStr(now)
  const tomorrow = L.getLocalDateStr(new Date(now.getTime() + 24 * 60 * 60 * 1000))

  try {
    // 扫描量上限：默认 500 + 500，足以覆盖 180 座位的常规场景，
    // 同时保证在平台默认 3 秒超时内完成（可用参数调大，或在控制台调高超时）
    const maxSeats = Number.isInteger(event.maxSeats) && event.maxSeats > 0 ? event.maxSeats : 500
    const maxReservations = Number.isInteger(event.maxReservations) && event.maxReservations > 0
      ? event.maxReservations
      : 500

    // 关键：只有"今天 / 明天"的预约能核对到数组，因此按日期过滤后再扫描。
    // 之前按 {status:'active'} 取前 500 条，会混入大量其它日期的预约，
    // 导致真正占座的预约没被扫到 → orphanOccupancy 大面积误报。
    const dateFilter = _.in([today, tomorrow])

    // 先用 count() 取准确总数（一次往返），再限量扫描
    const [seatsCountRes, scopedCountRes, activeCountRes] = await Promise.all([
      db.collection('Seats').count(),
      db.collection('Reservations').where({ status: S.RESERVATION_STATUS.ACTIVE, date: dateFilter }).count(),
      db.collection('Reservations').where({ status: S.RESERVATION_STATUS.ACTIVE }).count()
    ])
    const seatsTotal = (seatsCountRes && seatsCountRes.total) || 0
    const scopedTotal = (scopedCountRes && scopedCountRes.total) || 0
    const activeReservationsTotal = (activeCountRes && activeCountRes.total) || 0
    const otherDateActive = Math.max(0, activeReservationsTotal - scopedTotal)

    const seats = await getAllDocsCapped('Seats', {}, maxSeats)
    const activeReservations = await getAllDocsCapped('Reservations', {
      status: S.RESERVATION_STATUS.ACTIVE,
      date: dateFilter
    }, maxReservations)

    // 座位扫描不全 或 今天/明天的预约没扫完 → 反向核对（数组有、账本无）不可信
    const truncated = seats.length < seatsTotal || activeReservations.length < scopedTotal

    const seatMap = new Map()
    for (const s of seats) seatMap.set(s._id, s)

    // ===== 座位侧检查 =====
    const badShape = []
    const missingFloor = []
    const missingVersion = []

    for (const s of seats) {
      const thisArr = s[S.MATRIX_FIELD.this]
      const nextArr = s[S.MATRIX_FIELD.next]
      if (!S.isValidSlotArray(thisArr) || !S.isValidSlotArray(nextArr)) {
        badShape.push({
          seatID: s.seatID,
          thisShape: describe(thisArr),
          nextShape: describe(nextArr)
        })
      }
      if (typeof s.floor !== 'number') {
        missingFloor.push({ seatID: s.seatID, areaBelong: s.areaBelong, floor: s.floor })
      }
      if (!Number.isInteger(s.version)) {
        missingVersion.push({ seatID: s.seatID, version: s.version })
      }
    }

    // ===== 账本 → 建立占用索引 =====
    const expected = new Map() // `${seatId}|${field}|${lec}` -> count
    const orphanReservations = []
    let unverifiable = 0

    for (const r of activeReservations) {
      if (!seatMap.has(r.seatId)) {
        orphanReservations.push({ _id: r._id, seatId: r.seatId, seatID: r.seatID, date: r.date })
        continue
      }
      const field = r.date === today
        ? S.MATRIX_FIELD.this
        : r.date === tomorrow
          ? S.MATRIX_FIELD.next
          : null
      if (!field) {
        unverifiable++
        continue
      }
      if (!Array.isArray(r.lectures)) {
        unverifiable++
        continue
      }
      for (const lec of r.lectures) {
        if (!Number.isInteger(lec) || lec < 0 || lec >= S.SLOT_COUNT) continue
        const key = `${r.seatId}|${field}|${lec}`
        expected.set(key, (expected.get(key) || 0) + 1)
      }
    }

    // ===== 双向核对 =====
    const missingOccupancy = []   // 账本有、数组没有
    const orphanOccupancy = []    // 数组有、账本没有
    const duplicateOccupancy = []

    for (const [key, count] of expected.entries()) {
      if (count > 1) {
        const [seatId, field, lec] = key.split('|')
        duplicateOccupancy.push({ seatId, seatID: (seatMap.get(seatId) || {}).seatID, field, lecture: Number(lec), count })
      }
    }

    for (const s of seats) {
      for (const field of [S.MATRIX_FIELD.this, S.MATRIX_FIELD.next]) {
        const arr = s[field]
        if (!S.isValidSlotArray(arr)) continue // 形状异常已计入 badShape
        for (let lec = 0; lec < S.SLOT_COUNT; lec++) {
          const key = `${s._id}|${field}|${lec}`
          const expectedCount = expected.get(key) || 0
          const actual = arr[lec] === S.SLOT_VALUE.OCCUPIED ? 1 : 0

          if (expectedCount > 0 && actual === 0) {
            missingOccupancy.push({ seatID: s.seatID, field, lecture: lec, expectedReservations: expectedCount })
          } else if (expectedCount === 0 && actual === 1) {
            orphanOccupancy.push({ seatID: s.seatID, field, lecture: lec })
          }
        }
      }
    }

    const summary = {
      seatsTotal,
      activeReservations: activeReservationsTotal,
      activeTodayTomorrow: scopedTotal,
      otherDateActive,
      scannedSeats: seats.length,
      scannedReservations: activeReservations.length,
      truncated,
      dates: { today, tomorrow },
      badShape: badShape.length,
      missingFloor: missingFloor.length,
      missingVersion: missingVersion.length,
      missingOccupancy: missingOccupancy.length,
      orphanOccupancy: orphanOccupancy.length,
      duplicateOccupancy: duplicateOccupancy.length,
      orphanReservations: orphanReservations.length,
      orphanOccupancyComplete: !truncated,
      otherDateActive
    }

    // 关键一致性指标：
    //   前四项是确定性结论（本地数据直接比对）
    //   orphanOccupancy（数组有占用、账本无记录）依赖"今天/明天的预约全部扫到"，
    //   一旦 truncated 就不可信 → 不计入 critical，只在结果里给出提示
    const definitive = summary.badShape + summary.missingOccupancy +
      summary.duplicateOccupancy + summary.orphanReservations
    const critical = definitive + (truncated ? 0 : summary.orphanOccupancy)

    return {
      code: 0,
      message: critical === 0
        ? `数据一致（${seatsTotal} 座位 / 今天明天 ${scopedTotal} 条预约${truncated ? '，已抽样' : ''}）`
        : `发现 ${critical} 处不一致，建议运行 seatRepair`,
      data: {
        pass: critical === 0,
        criticalCount: critical,
        summary,
        samples: {
          badShape: badShape.slice(0, maxSamples),
          missingFloor: missingFloor.slice(0, maxSamples),
          missingVersion: missingVersion.slice(0, maxSamples),
          missingOccupancy: missingOccupancy.slice(0, maxSamples),
          orphanOccupancy: orphanOccupancy.slice(0, maxSamples),
          duplicateOccupancy: duplicateOccupancy.slice(0, maxSamples),
          orphanReservations: orphanReservations.slice(0, maxSamples)
        },
        durationMs: Date.now() - startedAt
      }
    }
  } catch (err) {
    console.error('seatAudit 错误:', err)
    return { code: 500, message: '自检失败', data: { error: err.message } }
  }
}

function describe(arr) {
  if (arr === undefined) return 'undefined'
  if (arr === null) return 'null'
  if (typeof arr === 'string') return `string(${arr.length})`
  if (Array.isArray(arr)) return `array(len=${arr.length}${Array.isArray(arr[0]) ? ',2d' : ''})`
  return typeof arr
}
