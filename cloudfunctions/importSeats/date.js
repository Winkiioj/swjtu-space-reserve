/* ============================================================================
 * ⚠️ 自动生成文件 — 请勿直接修改
 * 真源：cloudfunctions/_shared/date.js
 * 同步：node scripts/sync-shared.js
 * ========================================================================== */
/**
 * date.js — 统一北京时间（UTC+8）处理
 *
 * 【为什么需要这个模块】
 * 微信云函数的 Node.js 运行时区是 UTC，而本项目所有业务（讲次、周次、
 * 每日轮转、申请完结）都以北京时间为准。直接使用原生 Date 会产生系统性偏移：
 *
 *   new Date().toISOString().slice(0, 10)   // ← 得到的是 UTC 日期，不是北京日期
 *   new Date().getHours()                   // ← 得到的是 UTC 小时，不是北京小时
 *   new Date().getDay()                     // ← 得到的是 UTC 星期，不是北京星期
 *
 * 后果举例：定时器按北京时间 00:00 触发时，UTC 仍是前一天 16:00，
 * 于是 `getDay() === 6`（周六）判断永不成立、`rentDate < today` 永远晚一天。
 *
 * 【用法】
 *   const { todayCN, nowCN, minutesOfDayCN, dayOfWeekCN, dateStrCN } = require('./date')
 *
 * 【重要约定】
 * nowCN() 返回的是「时间戳已位移 8 小时」的 Date 对象，因此：
 *   ✅ 请使用其 getUTC* 系列方法，或直接使用本模块封装好的函数
 *   ❌ 不要对 nowCN() 的返回值调用 getHours()/getDay()/getMonth() 等本地方法，
 *      那会再叠加一次运行时区偏移
 *
 * 时间戳（Date.now()、createdAt 等）与时区无关，无需任何换算。
 *
 * ⚠️ 本文件是「单一真源」，需要被复制到各云函数目录下使用
 *    （微信云函数按目录独立打包，无法跨目录 require）。
 *    各函数目录下的同名文件为自动同步副本，请勿单独修改。
 *    同步命令：node scripts/sync-shared.js
 */

const CN_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 返回「北京时间的当前时刻」。
 * 注意：结果对象的 getUTC* 方法才代表北京时间。
 * @returns {Date}
 */
function nowCN() {
  return new Date(Date.now() + CN_OFFSET_MS)
}

/**
 * 把任意 Date / 时间戳 / 日期字符串转换为「北京时间视角」的 Date
 * @param {Date|number|string} [input]
 * @returns {Date}
 */
function toCN(input) {
  if (input === undefined || input === null) return nowCN()
  return new Date(toMs(input) + CN_OFFSET_MS)
}

/**
 * 北京时间的日期字符串 YYYY-MM-DD
 * @param {Date|number} [input] - 不传则取当前时间
 * @param {number} [offsetDays=0] - 相对偏移天数（可为负）
 * @returns {string}
 */
function dateStrCN(input, offsetDays = 0) {
  const ms = (input === undefined || input === null ? Date.now() : toMs(input)) + offsetDays * DAY_MS
  return new Date(ms + CN_OFFSET_MS).toISOString().slice(0, 10)
}

/**
 * 北京时间的「今天」日期字符串 YYYY-MM-DD
 * @returns {string}
 */
function todayCN() {
  return dateStrCN(null, 0)
}

/**
 * 北京时间的「明天」日期字符串 YYYY-MM-DD
 * @returns {string}
 */
function tomorrowCN() {
  return dateStrCN(null, 1)
}

/**
 * 北京时间的「昨天」日期字符串 YYYY-MM-DD
 * @returns {string}
 */
function yesterdayCN() {
  return dateStrCN(null, -1)
}

/**
 * 北京时间的星期。0=周日, 1=周一, ..., 6=周六
 *
 * 支持三种入参：
 *   - 不传：当前北京时间的星期
 *   - Date / 时间戳：该**时刻**对应的北京星期
 *   - 'YYYY-MM-DD'：该**日期**本身的星期（纯日期按 UTC 零点解析，
 *     加 8 小时后仍是同日 08:00，因此星期不变）
 *
 * @param {Date|number|string} [input]
 * @returns {number} 0-6；无法解析时返回 NaN（调用方需判 Number.isInteger）
 */
function dayOfWeekCN(input) {
  const ms = (input === undefined || input === null) ? Date.now() : toMs(input)
  if (Number.isNaN(ms)) return NaN
  return new Date(ms + CN_OFFSET_MS).getUTCDay()
}

/**
 * 北京时间的当天分钟数（0-1439），用于与讲次时刻表比较
 * @param {Date|number} [input]
 * @returns {number}
 */
function minutesOfDayCN(input) {
  const d = toCN(input)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

/**
 * 判断某个 YYYY-MM-DD 日期字符串是否落在北京时间的「今天」或「明天」
 * @param {string} dateStr
 * @returns {'this'|'next'|null} this=今天, next=明天, null=其它
 */
function dayTypeOfCN(dateStr) {
  if (!dateStr) return null
  if (dateStr === todayCN()) return 'this'
  if (dateStr === tomorrowCN()) return 'next'
  return null
}

/**
 * 由日期字符串推算出它对应的矩阵字段名
 * 座位矩阵：thisDayStatusMatrix / nextDayStatusMatrix
 * @param {string} dateStr
 * @returns {'thisDayStatusMatrix'|'nextDayStatusMatrix'|null}
 */
function seatMatrixFieldOfCN(dateStr) {
  const t = dayTypeOfCN(dateStr)
  if (t === 'this') return 'thisDayStatusMatrix'
  if (t === 'next') return 'nextDayStatusMatrix'
  return null
}

/**
 * 由日期字符串推算出它对应的周矩阵字段名
 * 教室矩阵：thisWeekStatusMatrix / nextWeekStatusMatrix
 * 规则：与今天同一自然周（周一为起点）→ this；下一自然周 → next；其余 → null
 * @param {string} dateStr
 * @returns {'thisWeekStatusMatrix'|'nextWeekStatusMatrix'|null}
 */
function weekMatrixFieldOfCN(dateStr) {
  const t = weekTypeOfCN(dateStr)
  if (t === 'this') return 'thisWeekStatusMatrix'
  if (t === 'next') return 'nextWeekStatusMatrix'
  return null
}

/**
 * 判断日期属于本周还是下周（**自然周**，周一为每周起点）
 *
 * 为什么必须是自然周而不是「今天起滚动 7 天」：
 * 教室矩阵只有 thisWeekStatusMatrix / nextWeekStatusMatrix 两套，
 * dailyReset 在周六做周轮转，语义都是自然周。若按滚动 7 天算，
 * 周五会把下周一误判成本周（实际是下周），从而用错矩阵。
 *
 * 例：今天 2026-10-30（周五），本周一 = 10-26
 *   10-30 → 差 4 → this
 *   11-02 → 差 7 → next   （旧的滚动算法会错判为 this）
 *
 * @param {string} dateStr - YYYY-MM-DD
 * @returns {'this'|'next'|null} null 表示超出本周/下周范围
 */
function weekTypeOfCN(dateStr) {
  if (!isValidDateStr(dateStr)) return null

  const today = todayCN()
  const todayDow = dayOfWeekCN(today) // 0=周日 ... 6=周六
  if (!Number.isInteger(todayDow)) return null

  // 本周一相对今天的偏移：周日要回退 6 天，其余回退 (dow-1) 天
  const mondayOffset = todayDow === 0 ? -6 : 1 - todayDow
  const thisMonday = dateStrCN(today, mondayOffset)

  const diff = diffDaysCN(dateStr, thisMonday)
  if (diff >= 0 && diff <= 6) return 'this'
  if (diff >= 7 && diff <= 13) return 'next'
  return null
}

/**
 * 判断两个日期字符串是否相差指定天数内
 * @param {string} a - YYYY-MM-DD
 * @param {string} b - YYYY-MM-DD
 * @returns {number} a 与 b 相差的天数（a - b）
 */
function diffDaysCN(a, b) {
  if (!isValidDateStr(a) || !isValidDateStr(b)) return NaN
  return Math.round((Date.parse(a + 'T00:00:00.000Z') - Date.parse(b + 'T00:00:00.000Z')) / DAY_MS)
}

/**
 * 校验 YYYY-MM-DD 格式且为真实存在的日期
 * @param {string} s
 * @returns {boolean}
 */
function isValidDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const ms = Date.parse(s + 'T00:00:00.000Z')
  if (Number.isNaN(ms)) return false
  // 排除 2026-02-31 这类被自动进位的日期
  return new Date(ms).toISOString().slice(0, 10) === s
}

/**
 * 取 Date / 时间戳 / 日期字符串的毫秒数
 *
 * 关键：必须支持 'YYYY-MM-DD' 字符串。
 * 早期实现只做 `Number(input)`，对日期字符串会得到 NaN，
 * 进而让 dayOfWeekCN() 返回 NaN，使「日期与星期是否匹配」的校验
 * 恒为不匹配（表现为提交申请一律报"日期与星期不匹配"）。
 *
 * 纯日期字符串统一按 **UTC 零点** 解析：
 *   ① 避免 new Date('YYYY-MM-DD') 在不同时区被解析成不同时刻
 *   ② 加 8 小时后仍是当天 08:00，星期与日期保持不变，语义安全
 *
 * @param {Date|number|string} input
 * @returns {number} 毫秒数；无法解析时返回 NaN
 */
function toMs(input) {
  if (input instanceof Date) return input.getTime()
  if (typeof input === 'string') {
    const s = input.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      return Date.parse(`${s}T00:00:00.000Z`)
    }
    const parsed = Date.parse(s)
    return Number.isNaN(parsed) ? Number(s) : parsed
  }
  return Number(input)
}

// ============================================================================
// 座位矩阵工具
//
// 座位矩阵是**一维 13 长度**（13 个讲次），而教室矩阵是 5×13 二维（周×讲次）。
// 二者历史上曾共用同一个 createEmptyMatrix() 工厂，导致 importSeats 把 5×13
// 写进了座位字段：此时 `matrix[lec]` 取到的是「行数组」，`!== 0` 恒为真，
// 所有座位都被判为已占用。判断矩阵是否可用时**必须**排除这种嵌套数组形状
// （注意：5×13 的 length 是 5，仅用 length >= 13 判断会漏掉它）。
// ============================================================================

/** 座位矩阵的讲次数量 */
const SEAT_MATRIX_LEN = 13

/**
 * 判断是否为「形状合法的座位矩阵」：非空、非嵌套、且长度足够
 * @param {any} m
 * @returns {boolean}
 */
function isValidSeatMatrix(m) {
  return Array.isArray(m) && m.length >= SEAT_MATRIX_LEN && !Array.isArray(m[0])
}

/**
 * 创建全空闲的座位矩阵（一维 13）
 * @returns {number[]}
 */
function createEmptySeatMatrix() {
  return new Array(SEAT_MATRIX_LEN).fill(0)
}

/**
 * 归一化座位矩阵为长度 13 的一维 0/1 数组。
 * - 字符串 → JSON 解析
 * - 5×13 嵌套二维 → 取首行（保留部分占用，优于清零）
 * - 长度 < 13 → 补 0；长度 > 13 → 截断
 * @param {any} value
 * @returns {number[]|null} 无法修复时返回 null
 */
function normalizeSeatMatrix(value) {
  let v = value

  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch (e) {
      return null
    }
  }
  if (!Array.isArray(v)) return null

  // 嵌套二维（历史上误用教室矩阵工厂写入的形状）→ 取首行
  if (v.length > 0 && Array.isArray(v[0])) {
    v = v[0]
    if (!Array.isArray(v)) return null
  }

  const out = new Array(SEAT_MATRIX_LEN).fill(0)
  for (let i = 0; i < Math.min(v.length, SEAT_MATRIX_LEN); i++) {
    out[i] = v[i] ? 1 : 0
  }
  return out
}

module.exports = {
  CN_OFFSET_MS,
  nowCN,
  toCN,
  dateStrCN,
  todayCN,
  tomorrowCN,
  yesterdayCN,
  dayOfWeekCN,
  minutesOfDayCN,
  dayTypeOfCN,
  seatMatrixFieldOfCN,
  weekMatrixFieldOfCN,
  weekTypeOfCN,
  diffDaysCN,
  isValidDateStr,
  SEAT_MATRIX_LEN,
  createEmptySeatMatrix,
  isValidSeatMatrix,
  normalizeSeatMatrix
}
