/**
 * dailySeatProgress — 座位矩阵日推进（定时任务）
 *
 * 北京时间 00:00 触发（见 config.json）。
 *
 * 职责（与 dailyReset 划清边界）：
 *   ① 座位矩阵日轮转：nextDayStatusMatrix → thisDayStatusMatrix，并清空 nextDay
 *   ② 将业务日期已过的 active 预约标记为 expired
 *
 * ⚠️ 教室周轮转与申请完结由 dailyReset 负责（北京时间 01:00），
 *    本函数**不再处理教室**，避免两个定时任务互相覆盖。
 *
 * 时间基准：全部使用北京时间（date.js）。云函数运行时区是 UTC，
 *          `toISOString()` 会取到昨天，导致过期判定整体错位一天。
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { todayCN } = require('./date')
const { requireTimerOrAdmin } = require('./guard')

const MAX_LIMIT = 100

/** 批量并发度：座位可能有数百上千条，逐条串行 await 会超时 */
const BATCH_SIZE = 20

/** 座位日矩阵：一维 13 长度（讲次），切勿使用教室的 5×13 工厂函数 */
function createEmptySeatMatrix() {
  return Array(13).fill(0)
}

/**
 * 分页获取集合中全部匹配文档
 */
async function getAllDocs(collection, query = {}, batch = MAX_LIMIT) {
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
 * 分批并发执行
 */
async function runInBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) {
    const batch = items.slice(i, i + size)
    await Promise.all(batch.map((item, idx) => fn(item, i + idx)))
  }
}

/**
 * 抢占式幂等标记：同一天只会有一个调用能成功写入。
 * 防止定时器重复触发或人工误触导致「一天推进两次」（会丢失次日已预约的座位）。
 * @param {string} lockId
 * @returns {Promise<boolean>}
 */
async function acquireDailyLock(lockId) {
  try {
    await db.collection('Rotations').add({ data: { _id: lockId, at: Date.now() } })
    return true
  } catch (e) {
    return false
  }
}

async function writeTaskLog(record) {
  try {
    await db.collection('TaskLogs').add({ data: record })
  } catch (e) {
    console.error('[dailySeatProgress] 写入任务日志失败:', e.message)
  }
}

exports.main = async (event = {}, context = {}) => {
  const startedAt = Date.now()
  const today = todayCN()
  const errors = []

  try {
    // 访问控制：仅允许定时触发或管理员手动触发。
    // 否则任意用户都能反复调用把座位矩阵「推进一天」，导致次日已预约的
    // 座位占用被覆盖清空。
    const denied = await requireTimerOrAdmin(db, event, context)
    if (denied) {
      await writeTaskLog({
        type: 'dailySeatProgress', at: startedAt, status: 'denied',
        businessDate: today, denied
      })
      return denied
    }

    // ===== ① 座位矩阵日轮转（每日，且当日只执行一次） =====
    const gotLock = await acquireDailyLock(`seat_day_${today}`)

    let seatsRotated = 0
    if (gotLock) {
      const seats = await getAllDocs('Seats')
      seatsRotated = seats.length

      await runInBatches(seats, BATCH_SIZE, async (seat) => {
        try {
          await db.collection('Seats').doc(seat._id).update({
            data: {
              thisDayStatusMatrix: seat.nextDayStatusMatrix || createEmptySeatMatrix(),
              nextDayStatusMatrix: createEmptySeatMatrix(),
              updatedAt: Date.now()
            }
          })
        } catch (e) {
          errors.push({ id: seat._id, error: e.message })
        }
      })
    }

    // ===== ② 业务日期已过的 active 预约 → expired =====
    // 矩阵已随轮转清除，无需恢复座位状态，只需更新预约记录
    const pastReservations = await getAllDocs('Reservations', {
      status: 'active',
      date: db.command.lt(today)
    })

    await runInBatches(pastReservations, BATCH_SIZE, async (r) => {
      try {
        await db.collection('Reservations').doc(r._id).update({
          data: { status: 'expired', updatedAt: Date.now() }
        })
      } catch (e) {
        errors.push({ id: r._id, error: e.message })
      }
    })

    const result = {
      businessDate: today,
      rotated: gotLock,
      seatsRotated,
      reservationsExpired: pastReservations.length,
      durationMs: Date.now() - startedAt,
      errors
    }

    await writeTaskLog({ type: 'dailySeatProgress', at: startedAt, status: 'ok', ...result })

    return {
      code: 0,
      message: gotLock ? '座位日推进完成' : '今日已推进，跳过',
      stats: result
    }
  } catch (err) {
    const result = {
      businessDate: today,
      durationMs: Date.now() - startedAt,
      error: err && err.message ? err.message : String(err),
      errors
    }
    await writeTaskLog({ type: 'dailySeatProgress', at: startedAt, status: 'error', ...result })
    console.error('[dailySeatProgress] 执行失败:', err)
    return { code: 500, message: '座位日推进失败', ...result }
  }
}
