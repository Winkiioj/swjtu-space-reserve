/* ============================================================================
 * ⚠️ 自动生成文件 — 请勿直接修改
 * 真源：cloudfunctions/_shared/constants.js
 * 同步：node scripts/sync-shared.js
 * ========================================================================== */
/**
 * constants.js — 常量与工具函数（共享模块）
 *
 * 消除散布在各云函数中的魔法数字，统一管理系统常量。
 */

// 租借审批状态枚举
const RENTAL_STATUS = {
  PENDING: 0,     // 待审核
  APPROVED: 1,    // 已通过
  REJECTED: 2,    // 已拒绝
  CANCELLED: 3,   // 已取消
  COMPLETED: 4,   // 已完成（已批准 + 日期已过 + 已签到/确认使用）
  NO_SHOW: 5,     // 爽约（已批准 + 日期已过 + 未签到）
  WAITLIST: 6     // 候补（原时段被占用，等待顺位）
}

// 状态文本映射
const STATUS_TEXT = {
  0: '待审核',
  1: '已通过',
  2: '已拒绝',
  3: '已取消',
  4: '已完成',
  5: '爽约',
  6: '候补中'
}

// 爽约与信用治理阈值
const NO_SHOW_RULES = {
  // 累计爽约达到该次数后自动加入黑名单
  BLACKLIST_THRESHOLD: 3,
  // 签到窗口：讲次开始前 N 分钟即可签到
  CHECKIN_OPEN_MINUTES_BEFORE: 30,
  // 签到截止：讲次结束后 N 分钟内仍可补签
  CHECKIN_CLOSE_MINUTES_AFTER: 20
}

// ============================================================================
// 节次时刻表（唯一真源）
//
// 数据来源：**西南交通大学 2026—2027 学年第一学期校历**「上课时间表」。
// 每天 13 节，每节 45 分钟。
//
// ⚠️ 历史上这张表在 5 个云函数 + 4 个前端文件里各抄了一份，且第 2/4/5 节
//    写错了（08:55 / 10:45 / 11:40，校历为 08:50 / 10:40 / 11:30）。
//    错误会直接影响：
//      - 签到窗口（开始前 30 分钟 ~ 结束后 20 分钟）
//      - 「讲次是否已开始」导致能否取消
//      - 座位预约的过期判定
//    现在统一收敛到此处，前端另有一份镜像 miniprogram/utils/lectures.js，
//    两者一致性由 scripts/test-lectures.js 校验。
// ============================================================================

/** 每节时长（分钟） */
const LECTURE_DURATION_MINUTES = 45

/**
 * 13 节的开始时刻（当天分钟数，0 点起算）
 * 索引 0 = 第 1 节
 */
const LECTURE_START_MINUTES = [
  8 * 60,       // 第01节 08:00
  8 * 60 + 50,  // 第02节 08:50   ← 曾误写为 08:55
  9 * 60 + 50,  // 第03节 09:50
  10 * 60 + 40, // 第04节 10:40   ← 曾误写为 10:45
  11 * 60 + 30, // 第05节 11:30   ← 曾误写为 11:40
  14 * 60,      // 第06节 14:00
  14 * 60 + 50, // 第07节 14:50
  15 * 60 + 40, // 第08节 15:40
  16 * 60 + 40, // 第09节 16:40
  17 * 60 + 30, // 第10节 17:30
  19 * 60 + 30, // 第11节 19:30
  20 * 60 + 20, // 第12节 20:20
  21 * 60 + 10  // 第13节 21:10
]

/** 13 节的结束时刻（当天分钟数） */
const LECTURE_END_MINUTES = LECTURE_START_MINUTES.map(m => m + LECTURE_DURATION_MINUTES)

/**
 * 13 节的「过期阈值」= 结束时刻 + 签到宽限（20 分钟）
 * 座位预约在超过该阈值后视为过期、可被定时任务回收
 */
const LECTURE_EXPIRY_MINUTES = LECTURE_END_MINUTES.map(
  m => m + NO_SHOW_RULES.CHECKIN_CLOSE_MINUTES_AFTER
)

/**
 * 把「当天分钟数」格式化为 HH:MM
 * @param {number} minutes
 * @returns {string}
 */
function formatMinutesAsTime(minutes) {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

// 撤回时限常量（2小时，单位毫秒）
const REVIEW_EXPIRY_MS = 2 * 60 * 60 * 1000

// 矩阵维度常量
const MATRIX_DAYS = 5     // 周一至周五
const MATRIX_LECTURES = 13 // 每天13讲次/小时段

// 矩阵单元格值
const MATRIX_VALUES = {
  FREE: 0,      // 空闲
  COURSE: 1,    // 课程占用
  OCCUPIED: 2   // 租借占用
}

// 审批操作类型（用于审计日志）
const AUDIT_ACTIONS = {
  APPROVE: 'approve',
  REJECT: 'reject',
  IMPORT_CLASSROOMS: 'import_classrooms',
  IMPORT_COURSES: 'import_courses',
  IMPORT_SEATS: 'import_seats'
}

// 教室类型枚举
const ROOM_TYPES = [
  { value: '普通教室', label: '普通教室', icon: '🏫' },
  { value: '多媒体教室', label: '多媒体教室', icon: '🖥️' },
  { value: '阶梯教室', label: '阶梯教室', icon: '🏛️' },
  { value: '智慧教室', label: '智慧教室', icon: '📡' },
  { value: '机房', label: '机房', icon: '💻' },
  { value: '研讨室', label: '研讨室', icon: '👥' },
  { value: '实验室', label: '实验室', icon: '🔬' },
  { value: '报告厅', label: '报告厅', icon: '🎤' }
]

// 设施标签枚举（云数据库存储英文key，前端展示中文label）
const FACILITIES = [
  { key: 'projector', label: '投影仪' },
  { key: 'sound', label: '音响/话筒' },
  { key: 'aircon', label: '空调' },
  { key: 'computer', label: '教学电脑' },
  { key: 'recording', label: '录播系统' },
  { key: 'smartBoard', label: '智慧白板' },
  { key: 'wifi', label: '高速WiFi' },
  { key: 'labEquipment', label: '实验设备' }
]

// 设施 key → label 映射
function getFacilityLabel(key) {
  const f = FACILITIES.find(item => item.key === key)
  return f ? f.label : key
}

/**
 * 创建空状态矩阵（5天 × 13讲次/小时段，全0）
 * @returns {Array<Array<number>>}
 */
function createEmptyMatrix() {
  return Array(MATRIX_DAYS).fill().map(() => Array(MATRIX_LECTURES).fill(0))
}

/**
 * 深拷贝矩阵
 * @param {Array} matrix
 * @returns {Array}
 */
function deepCopyMatrix(matrix) {
  return JSON.parse(JSON.stringify(matrix))
}

module.exports = {
  RENTAL_STATUS,
  STATUS_TEXT,
  NO_SHOW_RULES,
  REVIEW_EXPIRY_MS,
  MATRIX_DAYS,
  MATRIX_LECTURES,
  MATRIX_VALUES,
  LECTURE_DURATION_MINUTES,
  LECTURE_START_MINUTES,
  LECTURE_END_MINUTES,
  LECTURE_EXPIRY_MINUTES,
  formatMinutesAsTime,
  AUDIT_ACTIONS,
  ROOM_TYPES,
  FACILITIES,
  getFacilityLabel,
  createEmptyMatrix,
  deepCopyMatrix
}
