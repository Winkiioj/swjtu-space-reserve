/**
 * seatConstants.js — 座位模块常量（单一事实来源）
 *
 * ⚠️ 本目录 cloudfunctions/seat-shared/ 是**源文件**，不参与部署：
 *    - 不放 package.json（否则会被当成云函数）
 *    - 各座位云函数使用 scripts/sync-seat-shared.js 生成的同目录副本
 *
 * 核心契约（详见 docs/座位模块优化实施计划.md §2）：
 *   1. 座位"一天"= 一个一维数组 number[SLOT_COUNT]，0=空闲 1=占用
 *   2. SLOT_COUNT 由 LECTURE_TIMES 派生，**任何地方不得硬编码 13**
 *   3. 本文件不得 require 任何 wx-server-sdk / 云端依赖，以便本地单测直接跑
 *
 * 版本：v1.0
 */

// ============================================================
// 节次定义 —— 唯一事实来源
//
// ⚠️ 2026-12 合并说明：
//   本表原为旧版时刻（第 2/4/5 节 08:55 / 10:45 / 11:40），
//   与官方校历不符且与 _shared/constants.js 不一致。
//   现改为与 **_shared/constants.js**（唯一真源）逐值一致：
//     _shared/constants.js  LECTURE_START_MINUTES / LECTURE_END_MINUTES
//     miniprogram/utils/lectures.js  LECTURE_TIMES（前端镜像）
//   三者一致性由 scripts/test-lectures.js 校验；改动前请先改 _shared/constants.js。
// ============================================================
const LECTURE_TIMES = [
  { index: 0,  label: '第1讲',  start: '08:00', end: '08:45' },
  { index: 1,  label: '第2讲',  start: '08:50', end: '09:35' },
  { index: 2,  label: '第3讲',  start: '09:50', end: '10:35' },
  { index: 3,  label: '第4讲',  start: '10:40', end: '11:25' },
  { index: 4,  label: '第5讲',  start: '11:30', end: '12:15' },
  { index: 5,  label: '第6讲',  start: '14:00', end: '14:45' },
  { index: 6,  label: '第7讲',  start: '14:50', end: '15:35' },
  { index: 7,  label: '第8讲',  start: '15:40', end: '16:25' },
  { index: 8,  label: '第9讲',  start: '16:40', end: '17:25' },
  { index: 9,  label: '第10讲', start: '17:30', end: '18:15' },
  { index: 10, label: '第11讲', start: '19:30', end: '20:15' },
  { index: 11, label: '第12讲', start: '20:20', end: '21:05' },
  { index: 12, label: '第13讲', start: '21:10', end: '21:55' }
]

/** 每天讲次数量（禁止在其它文件中硬编码 13） */
const SLOT_COUNT = LECTURE_TIMES.length

/** 讲次结束后的宽限分钟数：超过"结束 + 该值"即视为已过该讲次 */
const SLOT_EXPIRY_GRACE_MINUTES = 20

/** 'HH:MM' → 当天分钟数 */
function toMinutes(hhmm) {
  const parts = String(hhmm).split(':')
  return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10)
}

/** 各讲次开始时刻（当天分钟数） */
const SLOT_START_MINUTES = LECTURE_TIMES.map(t => toMinutes(t.start))

/** 各讲次过期阈值（结束 + 宽限，当天分钟数）——取代各函数内重复的 LECTURE_EXPIRY_MINUTES */
const SLOT_EXPIRY_MINUTES = LECTURE_TIMES.map(t => toMinutes(t.end) + SLOT_EXPIRY_GRACE_MINUTES)

// ============================================================
// 枚举值
// ============================================================

/** 数组元素取值 */
const SLOT_VALUE = { FREE: 0, OCCUPIED: 1 }

/** dayType 取值 → 对应字段名 */
const DAY_TYPE = { THIS: 'this', NEXT: 'next' }
const MATRIX_FIELD = {
  this: 'thisDayStatusMatrix',
  next: 'nextDayStatusMatrix'
}

/** 预约状态（现行三种；本期不新增状态） */
const RESERVATION_STATUS = {
  ACTIVE: 'active',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired'
}

/** 清库时取消预约的原因标记 */
const SEAT_RESET_REASON = 'seats_reset'

/** 数据来源标记（种子数据统一带此标记，便于精确清理） */
const DATA_SOURCE_SEED = 'seed'

// ============================================================
// CAS（乐观锁）参数
// ============================================================
const CAS_MAX_RETRY = 3
const CAS_RETRY_DELAYS_MS = [20, 50, 100]

/** 座位锁（SeatLocks）有效期：超过该时长的锁视为残留 */
const SEAT_LOCK_TTL_MS = 2 * 60 * 1000

// ============================================================
// 工厂函数
// ============================================================

/** 创建"一天"的空闲数组：长度恒等于 SLOT_COUNT 的一维数组 */
function createEmptyDayMatrix() {
  return new Array(SLOT_COUNT).fill(SLOT_VALUE.FREE)
}

/**
 * 校验是否为合法的"一天"数组
 * 合法 = 真数组 + 长度恰为 SLOT_COUNT + 每项都是 0/1
 */
function isValidSlotArray(arr) {
  if (!Array.isArray(arr)) return false
  if (arr.length !== SLOT_COUNT) return false
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i]
    if (v !== SLOT_VALUE.FREE && v !== SLOT_VALUE.OCCUPIED) return false
  }
  return true
}

/** 浅拷贝（元素是数字，浅拷贝即足够；不合法时返回 null） */
function copyDayMatrix(arr) {
  return Array.isArray(arr) ? arr.slice() : null
}

module.exports = {
  LECTURE_TIMES,
  SLOT_COUNT,
  SLOT_EXPIRY_GRACE_MINUTES,
  SLOT_START_MINUTES,
  SLOT_EXPIRY_MINUTES,
  SLOT_VALUE,
  DAY_TYPE,
  MATRIX_FIELD,
  RESERVATION_STATUS,
  SEAT_RESET_REASON,
  DATA_SOURCE_SEED,
  CAS_MAX_RETRY,
  CAS_RETRY_DELAYS_MS,
  SEAT_LOCK_TTL_MS,
  toMinutes,
  createEmptyDayMatrix,
  isValidSlotArray,
  copyDayMatrix
}
