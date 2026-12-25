/**
 * seatLogic.js — 座位模块纯函数（可单测）
 *
 * 设计原则：
 *   1. **无副作用、无云端依赖**：不 require wx-server-sdk，可在本地用 node --test 直接跑
 *   2. **时间可注入**：所有涉及"现在"的函数都接受 `now` 参数（默认 new Date()），
 *      否则时区/跨天缺陷无法回归（见实施计划 BUG-01）
 *   3. **契约唯一**：一天 = 一维数组 number[SLOT_COUNT]，0=空闲 1=占用（见 §2.1）
 *
 * 版本：v1.0
 */

const C = require('./seatConstants')

const {
  SLOT_COUNT,
  SLOT_EXPIRY_MINUTES,
  SLOT_VALUE,
  MATRIX_FIELD,
  LECTURE_TIMES
} = C

// ============================================================
// 时间与日期
// ============================================================

/**
 * 北京时间与 UTC 的固定偏移（毫秒）。
 *
 * ⚠️ 2026-12 合并说明：
 *   云函数运行时区为 UTC，直接使用 Date 的本地 getter（getHours/getDate）
 *   拿到的是 **UTC 时间**，会让"今天"在北京时间 00:00–08:00 之间差一天，
 *   重现 BUG-01（已开始讲次拦截失效、昨日预约不被过期）。
 *   因此这里统一按 UTC+8 计算"北京时间的墙钟"。
 */
const CN_OFFSET_MS = 8 * 60 * 60 * 1000

/** 取北京时间的墙钟分量（在 UTC 与 UTC+8 机器上结果一致） */
function cnParts(now) {
  const cn = new Date(now.getTime() + CN_OFFSET_MS)
  return {
    y: cn.getUTCFullYear(),
    m: cn.getUTCMonth(),
    d: cn.getUTCDate(),
    h: cn.getUTCHours(),
    mi: cn.getUTCMinutes()
  }
}

/**
 * 取"北京时间"的日期字符串 YYYY-MM-DD
 *
 * ⚠️ 不得用 toISOString().slice(0,10)（那是 UTC 日期），也不得直接用本地 getter。
 *
 * @param {Date} [now=new Date()]
 * @returns {string} 'YYYY-MM-DD'
 */
function getLocalDateStr(now = new Date()) {
  const p = cnParts(now)
  const m = String(p.m + 1).padStart(2, '0')
  const d = String(p.d).padStart(2, '0')
  return `${p.y}-${m}-${d}`
}

/** 当天分钟数（北京时间） */
function getLocalMinutes(now = new Date()) {
  const p = cnParts(now)
  return p.h * 60 + p.mi
}

/**
 * 'YYYY-MM-DD' 是否为合法日期串
 */
function isValidDateStr(s) {
  if (typeof s !== 'string') return false
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(Number)
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(y, m - 1, d)
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d
}

/**
 * 预约是否已"结束"（= 可用于实时过期标注，见 BUG-06）
 *
 * 语义与既有实现保持一致：
 *   - 无日期 / 非法日期 → 视为已结束（无效数据）
 *   - 日期早于今天 → 已结束
 *   - 日期晚于今天 → 未结束
 *   - 同一天 → 取 lectures 中最大讲次，与该讲次的过期阈值（结束 + 宽限）比较
 *
 * @param {string} dateStr 'YYYY-MM-DD'
 * @param {number[]} lectures
 * @param {Date} [now]
 * @returns {boolean}
 */
function isReservationEnded(dateStr, lectures, now = new Date()) {
  if (!isValidDateStr(dateStr)) return true

  const todayStr = getLocalDateStr(now)
  if (dateStr < todayStr) return true
  if (dateStr > todayStr) return false

  if (!Array.isArray(lectures) || lectures.length === 0) return true
  const maxLec = Math.max(...lectures)
  if (!Number.isInteger(maxLec) || maxLec < 0 || maxLec >= SLOT_COUNT) return true

  return getLocalMinutes(now) >= SLOT_EXPIRY_MINUTES[maxLec]
}

/**
 * 给前端用的实时状态（不写库，仅覆盖展示）
 * @returns {{status:'active'|'ended', remainingMinutes:number|null}}
 */
function getReservationComputedStatus(dateStr, lectures, now = new Date()) {
  const ended = isReservationEnded(dateStr, lectures, now)
  if (ended) return { status: 'ended', remainingMinutes: 0 }

  const isToday = dateStr === getLocalDateStr(now)
  if (!isToday || !Array.isArray(lectures) || lectures.length === 0) {
    return { status: 'active', remainingMinutes: null }
  }
  const maxLec = Math.max(...lectures)
  const left = SLOT_EXPIRY_MINUTES[maxLec] - getLocalMinutes(now)
  return { status: 'active', remainingMinutes: left > 0 ? left : 0 }
}

/**
 * 该讲次是否已"开始"（用于拦截预约已开始的时段）
 * @param {number} lecture
 * @param {Date} [now]
 */
function isLectureStarted(lecture, now = new Date()) {
  if (!Number.isInteger(lecture) || lecture < 0 || lecture >= SLOT_COUNT) return false
  return getLocalMinutes(now) >= C.SLOT_START_MINUTES[lecture]
}

// ============================================================
// 入参归一化与校验
// ============================================================

/** dayType 是否合法 */
function isValidDayType(dayType) {
  return dayType === 'this' || dayType === 'next'
}

/** dayType → 字段名（非法时返回 null，调用方应报 400 而不是静默当 next） */
function matrixFieldOf(dayType) {
  return isValidDayType(dayType) ? MATRIX_FIELD[dayType] : null
}

/**
 * 归一化讲次数组：去重、升序、范围校验
 * @param {*} input
 * @returns {{ok:boolean, lectures?:number[], error?:string}}
 */
function normalizeLectures(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, error: '至少选择一个讲次' }
  }
  const set = new Set()
  for (const raw of input) {
    const n = typeof raw === 'string' ? Number(raw) : raw
    if (!Number.isInteger(n)) return { ok: false, error: '讲次必须是整数' }
    if (n < 0 || n >= SLOT_COUNT) {
      return { ok: false, error: `讲次超出范围（0-${SLOT_COUNT - 1}）` }
    }
    set.add(n)
  }
  return { ok: true, lectures: Array.from(set).sort((a, b) => a - b) }
}

/** 讲次数组 → 人类可读摘要，如 '第3-5讲' / '第1,5讲' */
function summarizeLectures(lectures) {
  if (!Array.isArray(lectures) || lectures.length === 0) return ''
  const sorted = [...new Set(lectures)].sort((a, b) => a - b)
  const cont = sorted.every((v, i) => i === 0 || v === sorted[i - 1] + 1)
  const label = i => (LECTURE_TIMES[i] ? LECTURE_TIMES[i].label : `第${i + 1}讲`)
  if (cont && sorted.length > 1) return `${label(sorted[0])}-${label(sorted[sorted.length - 1])}`
  return sorted.map(label).join(',')
}

// ============================================================
// 座位标识（支持后续扩容到多位楼层）
// ============================================================

/** 序号补零到 3 位 */
function formatSeatSeq(seq) {
  return String(seq).padStart(3, '0')
}

/**
 * 解析归属区 → { floor, area }
 *
 * 规则：**最后一个字符是区域字母，前面全部是楼层数字**
 *   '3C'  → { floor: 3,  area: 'C' }
 *   '10A' → { floor: 10, area: 'A' }   ← 支持楼层 ≥ 10（现行 charAt(0)/charAt(1) 会错）
 *
 * @returns {{floor:number, area:string}|null}
 */
function parseAreaBelong(areaBelong) {
  if (typeof areaBelong !== 'string') return null
  const s = areaBelong.trim()
  const m = /^([1-9]\d*)([A-Za-z])$/.exec(s)
  if (!m) return null
  return { floor: parseInt(m[1], 10), area: m[2].toUpperCase() }
}

/**
 * 由 (楼层, 区域, 序号) 生成座位标识
 * @returns {{floor:number, area:string, seq:number, seatID:string, areaBelong:string}}
 */
function buildSeatIdentity(floor, area, seq) {
  const f = typeof floor === 'string' ? Number(floor) : floor
  if (!Number.isInteger(f) || f < 1) throw new Error('楼层必须为 ≥1 的整数')
  if (typeof area !== 'string' || !/^[A-Za-z]$/.test(area)) throw new Error('区域必须是单个字母')
  const n = typeof seq === 'string' ? Number(seq) : seq
  if (!Number.isInteger(n) || n < 1) throw new Error('序号必须为 ≥1 的整数')

  const a = area.toUpperCase()
  return {
    floor: f,
    area: a,
    seq: n,
    seatID: `${f}${a}${formatSeatSeq(n)}`,
    areaBelong: `${f}${a}`
  }
}

// ============================================================
// 每日数组操作（K1：只做"拷贝 + 改元素"，不原地修改入参）
// ============================================================

/**
 * 指定讲次是否全部空闲
 * @param {number[]} matrix 一天数组
 * @param {number[]} lectures
 * @returns {boolean} 数组非法时返回 false（保守判定为不可用）
 */
function isSlotsFree(matrix, lectures) {
  if (!C.isValidSlotArray(matrix)) return false
  if (!Array.isArray(lectures) || lectures.length === 0) return false
  for (const lec of lectures) {
    if (!Number.isInteger(lec) || lec < 0 || lec >= SLOT_COUNT) return false
    if (matrix[lec] !== SLOT_VALUE.FREE) return false
  }
  return true
}

/**
 * 占用指定讲次（返回新数组，不改入参）
 * @returns {{ok:boolean, matrix?:number[], conflictIndex?:number, error?:string}}
 */
function occupySlots(matrix, lectures) {
  if (!C.isValidSlotArray(matrix)) return { ok: false, error: '座位数组格式非法' }
  if (!Array.isArray(lectures) || lectures.length === 0) {
    return { ok: false, error: '未指定讲次' }
  }
  for (const lec of lectures) {
    if (!Number.isInteger(lec) || lec < 0 || lec >= SLOT_COUNT) {
      return { ok: false, error: '讲次越界' }
    }
    if (matrix[lec] !== SLOT_VALUE.FREE) {
      return { ok: false, conflictIndex: lec, error: '该讲次已被占用' }
    }
  }
  const next = matrix.slice()
  for (const lec of lectures) next[lec] = SLOT_VALUE.OCCUPIED
  return { ok: true, matrix: next }
}

/**
 * 释放指定讲次（返回新数组，不改入参）
 * 只把值为 1 的置 0；已经是 0 的保持不变（幂等）
 * @returns {{ok:boolean, matrix?:number[], error?:string}}
 */
function releaseSlots(matrix, lectures) {
  if (!C.isValidSlotArray(matrix)) return { ok: false, error: '座位数组格式非法' }
  if (!Array.isArray(lectures) || lectures.length === 0) {
    return { ok: false, error: '未指定讲次' }
  }
  const next = matrix.slice()
  for (const lec of lectures) {
    if (!Number.isInteger(lec) || lec < 0 || lec >= SLOT_COUNT) continue
    if (next[lec] === SLOT_VALUE.OCCUPIED) next[lec] = SLOT_VALUE.FREE
  }
  return { ok: true, matrix: next }
}

/** 两个讲次集合是否有交集（用于同人重叠判定） */
function lecturesOverlap(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  const set = new Set(a)
  return b.some(x => set.has(x))
}

/** 数组占用统计（供 audit / 日志使用） */
function countOccupied(matrix) {
  if (!Array.isArray(matrix)) return 0
  return matrix.filter(v => v === SLOT_VALUE.OCCUPIED).length
}

module.exports = {
  getLocalDateStr,
  getLocalMinutes,
  isValidDateStr,
  isReservationEnded,
  getReservationComputedStatus,
  isLectureStarted,
  isValidDayType,
  matrixFieldOf,
  normalizeLectures,
  summarizeLectures,
  formatSeatSeq,
  parseAreaBelong,
  buildSeatIdentity,
  isSlotsFree,
  occupySlots,
  releaseSlots,
  lecturesOverlap,
  countOccupied
}
