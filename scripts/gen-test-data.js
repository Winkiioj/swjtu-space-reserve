#!/usr/bin/env node
/**
 * gen-test-data.js — 压测数据集生成器
 *
 * 规格来源：docs/数据规格说明书.md
 * 基准来源：西南交通大学 2026—2027 学年第一学期校历
 *
 * 【设计原则】
 *   ① **完全确定性**：固定随机种子（默认 20261127），同一种子 + 同一参数
 *      必然产出逐字节相同的数据。否则压测发现的问题无法复现。
 *   ② **分布有偏**：不做均匀随机。用户活跃度二八分布、教室热度按楼栋/楼层、
 *      讲次按真实偏好加权，节假日照常产生预约（用于暴露系统不识别节假日）。
 *   ③ **一致性优先**：生成的申请必须与课表、与彼此互不冲突；人数不超过
 *      教室容量的 80%；状态与时间字段自洽（已完成必有签到、爽约必无签到）。
 *   ④ **可分批导入**：单文件超过 500 条自动分片，便于云函数分批写入。
 *
 * 【用法】
 *   node scripts/gen-test-data.js                    # 全量（450 教室 / 2000 用户）
 *   node scripts/gen-test-data.js --scale=0.05       # 小样（约 23 教室），先看格式
 *   node scripts/gen-test-data.js --out=testdata     # 指定输出目录
 *   node scripts/gen-test-data.js --today=2026-11-27 # 指定"今天"（默认取北京时间当天）
 *   node scripts/gen-test-data.js --seed=12345       # 换一个数据集
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// ============================================================================
// 参数解析
// ============================================================================

const args = {}
for (const raw of process.argv.slice(2)) {
  const m = /^--([a-zA-Z]+)(?:=(.*))?$/.exec(raw)
  if (m) args[m[1]] = m[2] === undefined ? true : m[2]
}

if (args.help) {
  console.log(`
用法: node scripts/gen-test-data.js [选项]

选项:
  --scale=<n>    数据规模倍率，默认 1（0.05 表示只造约 5%）
  --seed=<n>     随机种子，默认 20261127
  --out=<dir>    输出目录，默认 testdata
  --today=<date> "今天"锚点，格式 YYYY-MM-DD，默认取北京时间当天
`)
  process.exit(0)
}

const SCALE = Math.max(0.01, Number(args.scale) || 1)
const SEED = Number(args.seed) || 20261127
const OUT_DIR = path.resolve(__dirname, '..', args.out || 'testdata')
const TODAY = String(args.today || beijingToday())

/** 北京时间的今天 YYYY-MM-DD */
function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

// ============================================================================
// 常量（与 docs/数据规格说明书.md 对应）
// ============================================================================

/** 学期正式行课日（周一） */
const TERM_START = '2026-09-07'

/** 法定节假日（照常产生预约，用于暴露"系统不识别节假日"的问题） */
const HOLIDAYS = new Set([
  '2026-09-25', // 中秋
  '2026-10-01', '2026-10-02', '2026-10-03', // 国庆
  '2027-01-01' // 元旦
])

/** 三栋教学楼：占用率与热度 */
const BUILDINGS = [
  { id: 1, name: '一号教学楼', short: '一教', occupancy: 0.55, popularity: 1.25 },
  { id: 2, name: '二号教学楼', short: '二教', occupancy: 0.50, popularity: 1.00 },
  { id: 3, name: '三号教学楼', short: '三教', occupancy: 0.35, popularity: 0.70 }
]

const FLOORS = [1, 2, 3, 4, 5]
const ROOMS_PER_FLOOR = 30

/**
 * 每层 30 间的容量配比：25×9 / 35×9 / 50×6 / 70×5 / 90×1
 * 与规格书一致（为保证每层合计恰为 30，70/90 两档有 ±1.7% 的取整偏差）
 */
const PER_FLOOR_CAPACITIES = [
  ...Array(9).fill(25),
  ...Array(9).fill(35),
  ...Array(6).fill(50),
  ...Array(5).fill(70),
  ...Array(1).fill(90)
]

/** 校历的真实上课区块（第1讲2节 / 第2讲3节 / 第3讲3节 / 第4讲2节 / 第5讲3节） */
const COURSE_BLOCKS = [
  { start: 0, end: 1 },
  { start: 2, end: 4 },
  { start: 5, end: 7 },
  { start: 8, end: 9 },
  { start: 10, end: 12 }
]

/** 13 节开始时刻（分钟）——与 _shared/constants.js 保持一致，仅用于构造时间戳 */
const LECTURE_START_MINUTES = [
  8 * 60, 8 * 60 + 50, 9 * 60 + 50, 10 * 60 + 40, 11 * 60 + 30,
  14 * 60, 14 * 60 + 50, 15 * 60 + 40, 16 * 60 + 40, 17 * 60 + 30,
  19 * 60 + 30, 20 * 60 + 20, 21 * 60 + 10
]

/** 需求量级基线（scale=1 时） */
const BASE = {
  users: 2000,
  applications: 936,
  reservations: 7000
}

/** 申请状态分布（与规格书 5.3 一致） */
const STATUS_MIX = [
  { status: 0, ratio: 0.20 }, // 待审核
  { status: 1, ratio: 0.40 }, // 已通过
  { status: 2, ratio: 0.15 }, // 已拒绝
  { status: 3, ratio: 0.10 }, // 已取消
  { status: 4, ratio: 0.10 }, // 已完成
  { status: 5, ratio: 0.03 }, // 爽约
  { status: 6, ratio: 0.02 }  // 候补
]

// 语料（全部为虚构，不含任何真实个人信息）
const SURNAMES = ['王', '李', '张', '刘', '陈', '杨', '黄', '赵', '周', '吴', '徐', '孙', '马', '朱', '胡', '郭', '何', '林', '高', '罗']
const GIVEN_NAMES = ['伟', '芳', '娜', '敏', '静', '强', '磊', '洋', '勇', '艳', '杰', '涛', '明', '超', '秀英', '霞', '平', '刚', '桂英', '文', '晨', '宇', '欣', '浩', '悦']
const DEPARTMENTS = ['土木工程学院', '机械工程学院', '电气工程学院', '信息科学与技术学院', '计算机与人工智能学院', '经济管理学院', '外国语学院', '数学学院', '物理科学与技术学院', '材料科学与工程学院', '交通运输与物流学院', '力学与航空航天学院']
const COURSE_NAMES = ['高等数学', '线性代数', '大学物理', '概率论与数理统计', '数据结构', '操作系统', '计算机网络', '数据库原理', '软件工程', '编译原理', '信号与系统', '电路分析', '工程力学', '混凝土结构设计', '钢结构原理', '流体力学', '机械设计基础', '自动控制原理', '通信原理', '数字电路', '模拟电路', '管理学原理', '微观经济学', '会计学基础', '大学英语', '学术英语写作', '马克思主义基本原理', '中国近现代史纲要', '思想道德与法治', '体育', '工程制图', '数值分析', '机器学习导论', '人工智能基础', '嵌入式系统', '电力系统分析', '结构力学', '建筑材料', '交通工程学', '运筹学']
const RENTAL_REASONS = ['期中考试复习', '期末答疑', '小组讨论', '社团活动', '学术讲座', '答辩预演', '班级会议', '项目评审', '模拟面试', '竞赛培训', '课程设计辅导', '读书会']

// ============================================================================
// 确定性随机
// ============================================================================

/** mulberry32：小而稳的确定性 PRNG */
function mulberry32(a) {
  return function next() {
    a |= 0
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const rnd = mulberry32(SEED)
const rand = () => rnd()
const randInt = (min, max) => min + Math.floor(rnd() * (max - min + 1))
const pick = arr => arr[Math.floor(rnd() * arr.length)]

function shuffle(arr) {
  const a = arr.slice()
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** 按权重取索引；weights 为正数数组 */
function weightedIndex(weights) {
  const total = weights.reduce((s, w) => s + w, 0)
  let r = rnd() * total
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i]
    if (r <= 0) return i
  }
  return weights.length - 1
}

// ============================================================================
// 日期工具（统一用 UTC 毫秒，避免本机时区影响）
// ============================================================================

function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}
function fmtDate(ms) {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}
function addDays(s, n) {
  return fmtDate(parseDate(s) + n * 86400000)
}
function diffDays(a, b) {
  return Math.round((parseDate(a) - parseDate(b)) / 86400000)
}
/** 学期第几周（1 起）；不在学期内返回 null */
function weekOf(dateStr) {
  const d = diffDays(dateStr, TERM_START)
  if (d < 0) return null
  return Math.floor(d / 7) + 1
}
/** 周次 + 星期(1=周一) → 日期 */
function dateOfWeekDow(week, dow) {
  return addDays(TERM_START, (week - 1) * 7 + (dow - 1))
}
/** 星期（1=周一..7=周日） */
function dowOf(dateStr) {
  const d = new Date(parseDate(dateStr)).getUTCDay() // 0=周日
  return d === 0 ? 7 : d
}
/** 北京时间某日某分钟 → 毫秒时间戳 */
function tsAt(dateStr, minutes) {
  // Date.UTC 得到 00:00Z；北京时间 minutes 对应 UTC minutes-480
  return parseDate(dateStr) + (minutes - 480) * 60000
}

// ============================================================================
// 生成：教室
// ============================================================================

function generateClassrooms() {
  const rooms = []
  for (const b of BUILDINGS) {
    for (const floor of FLOORS) {
      // 每层容量按固定配比，再用 PRNG 打乱顺序，避免同容量扎堆在同一段编号
      const caps = shuffle(PER_FLOOR_CAPACITIES)
      for (let i = 0; i < ROOMS_PER_FLOOR; i++) {
        const seq = i + 1
        const capacity = caps[i]
        const classroomID = `x${b.id}${floor}${String(seq).padStart(2, '0')}`

        let roomType
        if (capacity >= 90) roomType = '阶梯教室'
        else if (capacity >= 70) roomType = '多媒体教室'
        else if (capacity >= 50) roomType = rnd() < 0.6 ? '普通教室' : '多媒体教室'
        else if (capacity >= 35) roomType = rnd() < 0.5 ? '普通教室' : '研讨室'
        else roomType = rnd() < 0.3 ? '普通教室' : '研讨室'

        const facilities = ['aircon']
        if (roomType === '多媒体教室' || roomType === '阶梯教室') facilities.push('projector', 'sound')
        if (roomType === '阶梯教室') facilities.push('recording')
        if (roomType === '研讨室') facilities.push('smartBoard', 'wifi')

        rooms.push({
          classroomID,
          buildingBelong: b.name,
          floor,
          containNumber: capacity,
          roomType,
          facilities,
          description: `${b.short}${floor}层 ${roomType}，可容纳 ${capacity} 人`
        })
      }
    }
  }
  return rooms
}

// ============================================================================
// 生成：课表
// ============================================================================

function generateCourses(classrooms) {
  const courses = []
  const occByClassroom = new Map() // classroomID -> Set('dow|lecture')
  let counter = 0

  for (const room of classrooms) {
    const b = BUILDINGS.find(x => x.name === room.buildingBelong)
    const occ = new Set()
    occByClassroom.set(room.classroomID, occ)

    for (let dow = 1; dow <= 5; dow++) {
      const targetLectures = Math.round(b.occupancy * 13)
      let placed = 0
      // 打乱区块顺序，让不同天的课表形态不同（确定性）
      for (const block of shuffle(COURSE_BLOCKS)) {
        const size = block.end - block.start + 1
        if (placed + size > targetLectures) continue
        placed += size
        counter++
        courses.push({
          classroomID: room.classroomID,
          courseID: `C${String(counter).padStart(5, '0')}`,
          courseName: pick(COURSE_NAMES),
          instructorName: pick(SURNAMES) + pick(GIVEN_NAMES),
          // ⚠️ Courses.schedule.dayOfWeek 采用 0 基（周一=0），与 _shared/course.js
          //    normalizeCourse 的校验一致；内部占位用 1 基（dow）便于日期计算
          schedule: { dayOfWeek: dow - 1, startLecture: block.start, endLecture: block.end }
        })
        for (let l = block.start; l <= block.end; l++) occ.add(`${dow}|${l}`)
      }
    }
  }

  return { courses, occByClassroom }
}

// ============================================================================
// 生成：用户
// ============================================================================

function generateUsers(roomCountFactor) {
  const total = Math.max(10, Math.round(BASE.users * SCALE))
  const adminCount = Math.max(1, Math.round(total * 0.0025))  // ≈0.25%
  const teacherCount = Math.max(1, Math.round(total * 0.075)) // ≈7.5%
  const studentCount = total - adminCount - teacherCount

  const users = []
  let seq = 0

  const mk = (identity, userID, idx) => {
    const userName = pick(SURNAMES) + pick(GIVEN_NAMES)
    return {
      openid: `gen_openid_${String(idx).padStart(5, '0')}`,
      userID,
      userName,
      nickName: userName,
      identity,
      department: pick(DEPARTMENTS),
      phone: '',
      avatarUrl: '',
      isBlacklisted: false,
      createdAt: parseDate(addDays(TERM_START, -randInt(1, 120))) + randInt(1, 10) * 3600 * 1000,
      // 内部字段（不写入数据库，仅用于按活跃度抽取申请人）
      _activity: Math.pow(rnd(), 2.2)
    }
  }

  for (let i = 0; i < studentCount; i++) {
    seq++
    users.push(mk('student', `2023${String(100000 + i).slice(-6)}`, seq))
  }
  for (let i = 0; i < teacherCount; i++) {
    seq++
    users.push(mk('teacher', `${String(10000000 + i)}`, seq))
  }
  for (let i = 0; i < adminCount; i++) {
    seq++
    users.push(mk('admin', `${String(90000000 + i)}`, seq))
  }

  return users
}

/** 按活跃度加权抽取一个申请人（二八分布） */
function pickUser(users) {
  const idx = weightedIndex(users.map(u => u._activity + 0.02))
  return users[idx]
}

// ============================================================================
// 生成：教室申请
// ============================================================================

function generateApplications(classrooms, occByClassroom, users) {
  const target = Math.max(5, Math.round(BASE.applications * SCALE))
  const currentWeek = Math.max(1, weekOf(TODAY) || 1)
  const todayDow = dowOf(TODAY)
  const admins = users.filter(u => u.identity === 'admin')
  const roomById = new Map(classrooms.map(r => [r.classroomID, r]))

  // 教室热度权重：楼栋 × 楼层（低层更热）× 容量适中
  const roomWeights = classrooms.map(r => {
    const b = BUILDINGS.find(x => x.name === r.buildingBelong)
    const floorFactor = 1 + (5 - r.floor) * 0.12
    const capFactor = r.containNumber >= 35 && r.containNumber <= 70 ? 1.15 : 0.85
    return b.popularity * floorFactor * capFactor
  })

  // 星期权重：周一~周四高，周五低
  const dowWeights = [1.0, 1.0, 1.0, 0.95, 0.70]

  // 讲次起始偏好：上午 3-5 节、下午 9-10 节最热
  const startWeights = [0.5, 0.6, 1.2, 1.5, 1.4, 0.7, 0.9, 1.1, 1.3, 1.2, 0.8, 0.7, 0.6]

  // 从状态分布中按比例抽出具体状态序列
  const statusPool = []
  for (const s of STATUS_MIX) {
    const n = Math.round(target * s.ratio)
    for (let i = 0; i < n; i++) statusPool.push(s.status)
  }
  while (statusPool.length < target) statusPool.push(0)
  const statuses = shuffle(statusPool).slice(0, target)

  const appOcc = new Set() // `${classroomID}|${week}|${dow}|${lecture}`
  const userSlot = new Set() // `${openid}|${date}|${dow}|${lecture}` 防止同一人同段重复
  const applications = []
  let skipped = 0

  for (const status of statuses) {
    let placed = false
    for (let attempt = 0; attempt < 40 && !placed; attempt++) {
      const room = classrooms[weightedIndex(roomWeights)]
      const week = pickWeekForStatus(status, currentWeek, todayDow)
      if (week === null) continue
      const dowIdx = weightedIndex(dowWeights)
      const dow = dowIdx + 1
      const date = dateOfWeekDow(week, dow)
      if (dowOf(date) > 5) continue // 周末不产生教室申请

      // 状态与日期的一致性：已完成/爽约必须在今天之前
      if ((status === 4 || status === 5) && diffDays(date, TODAY) >= 0) continue
      // 待审核/候补必须在今天及以后
      if ((status === 0 || status === 6) && diffDays(date, TODAY) < 0) continue
      // 同一周同一人同一天不重复申请太多次
      if (week < 1 || week > currentWeek + 1) continue

      const startIdx = weightedIndex(startWeights)
      const maxLen = Math.min(3, 13 - startIdx)
      const len = weightedIndex(maxLen >= 3 ? [1, 1, 1.2] : maxLen === 2 ? [1, 1] : [1]) + 1
      const lectures = []
      for (let l = startIdx; l < startIdx + len; l++) lectures.push(l)

      // 与课表冲突？
      const occ = occByClassroom.get(room.classroomID)
      if (lectures.some(l => occ.has(`${dow}|${l}`))) continue

      // 与同周其他申请冲突？
      const keys = lectures.map(l => `${room.classroomID}|${week}|${dow}|${l}`)
      if (keys.some(k => appOcc.has(k))) continue

      // 同一人同一时段重复？
      const user = pickUser(users)
      const uKeys = lectures.map(l => `${user.openid}|${date}|${l}`)
      if (uKeys.some(k => userSlot.has(k))) continue

      keys.forEach(k => appOcc.add(k))
      uKeys.forEach(k => userSlot.add(k))

      // 人数：30%~80% 容量，且不超过 80% 硬上限
      const maxPeople = Math.floor(room.containNumber * 0.8)
      const minPeople = Math.max(5, Math.round(room.containNumber * 0.3))
      const expected = Math.min(maxPeople, randInt(minPeople, maxPeople))

      applications.push(
        buildApplication({
          room, user, week, dow, date, lectures, expected, status, admins
        })
      )
      placed = true
    }
    if (!placed) skipped++
  }

  return { applications, skipped, target }
}

/** 按状态挑选合理的周次 */
function pickWeekForStatus(status, currentWeek, todayDow) {
  if (status === 4 || status === 5) {
    // 已完成/爽约：只能在过去
    if (currentWeek <= 1) return null
    return randInt(1, currentWeek - 1)
  }
  if (status === 0 || status === 6) {
    // 待审核/候补：今天或未来
    return rnd() < 0.6 ? currentWeek : currentWeek + 1
  }
  // 其余：整个学期内
  return randInt(1, currentWeek + 1)
}

function buildApplication({ room, user, week, dow, date, lectures, expected, status, admins }) {
  const appliedDate = addDays(date, -randInt(2, 7))
  const appliedAt = tsAt(appliedDate, randInt(8 * 60, 21 * 60))
  const approver = admins.length > 0 ? pick(admins) : null

  const app = {
    classroomID: room.classroomID,
    classroomName: room.classroomID,
    classroomBuilding: room.buildingBelong,
    proposerID: user.openid,
    proposerName: user.userName,
    rentalDetail: pick(RENTAL_REASONS),
    rentalDescription: '',
    rentDate: date,
    // 与 date.js 的 weekTypeOfCN 语义一致：本周为 this，下周为 next
    rentWeek: week > (weekOf(TODAY) || 1) ? 'next' : 'this',
    rentDayOfWeek: dow - 1,
    rentLectures: lectures,
    expectedAttendeeCount: expected,
    actualAttendeeCount: null,
    rentalStatus: status,
    rejectionReason: '',
    appliedAt,
    approvedAt: null,
    completedAt: null,
    updatedAt: appliedAt,
    _week: week
  }

  // 状态相关的字段自洽
  if (status === 1 || status === 4 || status === 5) {
    app.approvedAt = appliedAt + randInt(1, 24) * 3600 * 1000
    app.approverID = approver ? approver.userID : null
    app.reviewExpiresAt = app.approvedAt + 2 * 3600 * 1000
    app.canRevoke = false
    app.updatedAt = app.approvedAt
  }
  if (status === 4) {
    // 已完成：必须有签到记录
    app.checkinAt = tsAt(date, LECTURE_START_MINUTES[lectures[0]] + randInt(0, 10))
    app.checkinMethod = 'manual'
    app.completedAt = app.checkinAt
    app.updatedAt = app.checkinAt
  }
  if (status === 5) {
    // 爽约：必须没有签到
    app.checkinAt = null
    app.noShowAt = tsAt(date, LECTURE_START_MINUTES[lectures[lectures.length - 1]] + 20)
    app.updatedAt = app.noShowAt
  }
  if (status === 2) {
    app.approverID = approver ? approver.userID : null
    app.reviewedAt = appliedAt + randInt(1, 48) * 3600 * 1000
    app.rejectionReason = '该时段教室已有其他安排'
    app.updatedAt = app.reviewedAt
  }
  if (status === 3) {
    app.cancelledAt = appliedAt + randInt(1, 72) * 3600 * 1000
    app.updatedAt = app.cancelledAt
  }
  if (status === 6) {
    app.waitlistOrder = randInt(1, 3)
    app.waitlistAt = appliedAt + randInt(1, 12) * 3600 * 1000
    app.waitlistReason = '原时段已被占用，已加入候补队列'
    app.updatedAt = app.waitlistAt
  }

  return app
}

// ============================================================================
// 生成：座位与座位预约
// ============================================================================

function generateSeats() {
  // 图书馆参数暂不动：6 层 × 5 区 × 6 座 = 180
  const floors = [1, 2, 3, 4, 5, 6]
  const areas = ['A', 'B', 'C', 'D', 'E']
  const seats = []
  for (const floor of floors) {
    for (const area of areas) {
      for (let i = 1; i <= 6; i++) {
        seats.push({
          areaBelong: `${floor}${area}`,
          floor,
          seatID: `${floor}${area}${String(i).padStart(3, '0')}`,
          seatType: 'standard',
          thisDayStatusMatrix: Array(13).fill(0),
          nextDayStatusMatrix: Array(13).fill(0)
        })
      }
    }
  }
  return seats
}

function generateReservations(seats, users) {
  const target = Math.max(5, Math.round(BASE.reservations * SCALE))
  const students = users.filter(u => u.identity === 'student')
  const pool = students.length > 0 ? students : users

  const seatOcc = new Set() // `${seatID}|${date}|${lecture}`
  const userOcc = new Set() // `${openid}|${date}|${lecture}`
  const reservations = []
  let skipped = 0

  // 日期分布：最近 30 天 + 明天，越近越多
  const dateWeights = []
  const dates = []
  for (let i = 30; i >= -1; i--) {
    const d = addDays(TODAY, -i)
    dates.push(d)
    dateWeights.push(i <= 1 ? 1.6 : Math.max(0.15, 1.2 - i * 0.03))
  }

  for (let n = 0; n < target; n++) {
    let placed = false
    for (let attempt = 0; attempt < 30 && !placed; attempt++) {
      const date = dates[weightedIndex(dateWeights)]
      if (dowOf(date) > 5) continue // 周末不预约（与教室一致）

      const seat = seats[randInt(0, seats.length - 1)]
      const user = pool[randInt(0, pool.length - 1)]

      const startIdx = randInt(0, 12)
      const len = weightedIndex([1, 1, 1.6]) + 1
      const lectures = []
      for (let l = startIdx; l < Math.min(13, startIdx + len); l++) lectures.push(l)
      if (lectures.length === 0) continue

      const sKeys = lectures.map(l => `${seat.seatID}|${date}|${l}`)
      const uKeys = lectures.map(l => `${user.openid}|${date}|${l}`)
      if (sKeys.some(k => seatOcc.has(k)) || uKeys.some(k => userOcc.has(k))) continue

      sKeys.forEach(k => seatOcc.add(k))
      uKeys.forEach(k => userOcc.add(k))

      const isCancelled = rnd() < 0.15
      const dayType = date === TODAY ? 'this' : (date === addDays(TODAY, 1) ? 'next' : 'this')
      const createdAt = tsAt(date, LECTURE_START_MINUTES[lectures[0]] - randInt(30, 240))

      reservations.push({
        userId: user.openid,
        seatID: seat.seatID,
        areaBelong: seat.areaBelong,
        date,
        dayType,
        lectures,
        status: isCancelled ? 'cancelled' : 'active',
        createdAt,
        updatedAt: createdAt
      })
      placed = true
    }
    if (!placed) skipped++
  }

  // 依据"今天/明天"的 active 预约点亮座位矩阵
  const today = TODAY
  const tomorrow = addDays(TODAY, 1)
  const seatByID = new Map(seats.map(s => [s.seatID, s]))
  for (const r of reservations) {
    if (r.status !== 'active') continue
    const seat = seatByID.get(r.seatID)
    if (!seat) continue
    if (r.date === today) r.lectures.forEach(l => { seat.thisDayStatusMatrix[l] = 1 })
    else if (r.date === tomorrow) r.lectures.forEach(l => { seat.nextDayStatusMatrix[l] = 1 })
  }

  return { reservations, skipped, target }
}

// ============================================================================
// 输出
// ============================================================================

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

const SHARD_SIZE = 500
const written = []

function writeCollection(name, rows) {
  const files = []
  if (rows.length <= SHARD_SIZE) {
    const file = `${name}.json`
    const buf = Buffer.from(JSON.stringify(rows, null, 0), 'utf8')
    fs.writeFileSync(path.join(OUT_DIR, file), buf)
    files.push({ file, count: rows.length, bytes: buf.length, sha256: sha256(buf) })
  } else {
    let part = 1
    for (let i = 0; i < rows.length; i += SHARD_SIZE) {
      const chunk = rows.slice(i, i + SHARD_SIZE)
      const file = `${name}-${String(part).padStart(3, '0')}.json`
      const buf = Buffer.from(JSON.stringify(chunk, null, 0), 'utf8')
      fs.writeFileSync(path.join(OUT_DIR, file), buf)
      files.push({ file, count: chunk.length, bytes: buf.length, sha256: sha256(buf) })
      part++
    }
  }
  written.push({ name, total: rows.length, files })
  return files
}

// ============================================================================
// 主流程
// ============================================================================

function main() {
  const t0 = Date.now()
  console.log('=== 压测数据集生成 ===')
  console.log(`  种子   : ${SEED}`)
  console.log(`  倍率   : ${SCALE}`)
  console.log(`  今天   : ${TODAY}（学期第 ${weekOf(TODAY) || '-'} 周，周${'一二三四五六日'[dowOf(TODAY) - 1]}）`)
  console.log(`  输出   : ${OUT_DIR}`)

  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true })

  // 1) 教室
  const allClassrooms = generateClassrooms()
  const roomCount = Math.max(1, Math.round(allClassrooms.length * SCALE))
  const classrooms = allClassrooms.slice(0, roomCount)
  console.log(`\n[1/5] 教室        ${classrooms.length} 间`)

  // 2) 课表
  const { courses, occByClassroom } = generateCourses(classrooms)
  console.log(`[2/5] 课程        ${courses.length} 条`)

  // 3) 用户
  const users = generateUsers()
  console.log(`[3/5] 用户        ${users.length} 人`)

  // 4) 申请
  const { applications, skipped: appSkipped, target: appTarget } = generateApplications(
    classrooms, occByClassroom, users
  )
  console.log(`[4/5] 教室申请    ${applications.length} 条（目标 ${appTarget}，冲突跳过 ${appSkipped}）`)

  // 5) 座位与预约
  const seats = generateSeats()
  const { reservations, skipped: resSkipped, target: resTarget } = generateReservations(seats, users)
  console.log(`[5/5] 座位预约    ${reservations.length} 条（目标 ${resTarget}，冲突跳过 ${resSkipped}）`)

  // 6) 校验
  const checks = validate({ classrooms, courses, occByClassroom, users, applications, seats, reservations })

  // 7) 落盘
  writeCollection('classrooms', classrooms)
  writeCollection('courses', courses)
  writeCollection('users', users.map(stripInternal))
  writeCollection('applications', applications.map(stripInternal))
  writeCollection('reservations', reservations)
  writeCollection('seats', seats)

  const manifest = {
    generatedAt: new Date().toISOString(),
    seed: SEED,
    scale: SCALE,
    today: TODAY,
    termStart: TERM_START,
    params: {
      buildings: BUILDINGS.map(b => ({ id: b.id, name: b.name, occupancy: b.occupancy })),
      roomsPerFloor: ROOMS_PER_FLOOR,
      capacityPerFloor: PER_FLOOR_CAPACITIES,
      holidays: [...HOLIDAYS]
    },
    counts: {
      classrooms: classrooms.length,
      courses: courses.length,
      users: users.length,
      applications: applications.length,
      reservations: reservations.length,
      seats: seats.length
    },
    checks,
    files: written
  }
  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')

  // 8) 汇总
  const totalBytes = written.reduce((s, w) => s + w.files.reduce((a, f) => a + f.bytes, 0), 0)
  console.log(`\n=== 完成（${((Date.now() - t0) / 1000).toFixed(1)}s，${(totalBytes / 1024 / 1024).toFixed(2)} MB）===`)
  for (const w of written) {
    console.log(`  ${w.name.padEnd(14)} ${String(w.total).padStart(6)} 条  ${w.files.length} 个文件`)
  }
  console.log(`\n校验结果：${checks.failed === 0 ? '全部通过' : checks.failed + ' 项未通过'}`)
  for (const c of checks.items) {
    console.log(`  ${c.pass ? '✓' : '✗'} ${c.name}: ${c.detail}`)
  }
  console.log(`\n输出目录：${OUT_DIR}`)
  process.exit(checks.failed === 0 ? 0 : 1)
}

/** 去掉仅供生成期使用的内部字段 */
function stripInternal(o) {
  const c = { ...o }
  delete c._activity
  delete c._week
  return c
}

// ============================================================================
// 内置校验（生成后立刻自检，避免把错误数据写进库）
// ============================================================================

function validate({ classrooms, courses, occByClassroom, users, applications, seats, reservations }) {
  const items = []
  const add = (name, pass, detail) => items.push({ name, pass, detail })

  // 1) 教室编码唯一且楼层可解析
  const ids = new Set(classrooms.map(r => r.classroomID))
  add('教室编码唯一', ids.size === classrooms.length, `${classrooms.length} 间，唯一 ${ids.size}`)
  const floorOk = classrooms.every(r => Number(r.classroomID.charAt(2)) === r.floor)
  add('编码第 3 位 = floor', floorOk, floorOk ? '全部一致' : '存在不一致')

  // 2) 容量分布
  const capCount = {}
  classrooms.forEach(r => { capCount[r.containNumber] = (capCount[r.containNumber] || 0) + 1 })
  add(
    '容量只含 5 档',
    Object.keys(capCount).every(k => [25, 35, 50, 70, 90].includes(Number(k))),
    JSON.stringify(capCount)
  )

  // 3) 课表占用率 vs 目标
  const byBuilding = {}
  classrooms.forEach(r => {
    byBuilding[r.buildingBelong] = byBuilding[r.buildingBelong] || { rooms: 0, lectures: 0 }
    byBuilding[r.buildingBelong].rooms++
  })
  courses.forEach(c => {
    const room = classrooms.find(r => r.classroomID === c.classroomID)
    if (!room) return
    const s = c.schedule
    byBuilding[room.buildingBelong].lectures += (s.endLecture - s.startLecture + 1)
  })
  const occDetail = BUILDINGS.map(b => {
    const stat = byBuilding[b.name]
    if (!stat) return `${b.short}:无数据`
    const slots = stat.rooms * 5 * 13
    const rate = slots > 0 ? stat.lectures / slots : 0
    return `${b.short} ${(rate * 100).toFixed(1)}%(目标${(b.occupancy * 100).toFixed(0)}%)`
  }).join('  ')
  const occPass = BUILDINGS.every(b => {
    const stat = byBuilding[b.name]
    if (!stat) return true
    const rate = stat.lectures / (stat.rooms * 5 * 13)
    return Math.abs(rate - b.occupancy) <= 0.06
  })
  add('课表占用率接近目标(±6%)', occPass, occDetail)

  // 4) 申请与课表不冲突
  let courseClash = 0
  for (const a of applications) {
    const occ = occByClassroom.get(a.classroomID)
    if (!occ) continue
    const dow = a.rentDayOfWeek + 1
    if (a.rentLectures.some(l => occ.has(`${dow}|${l}`))) courseClash++
  }
  add('申请不与课表冲突', courseClash === 0, `${courseClash} 条冲突`)

  // 5) 人数不超过容量 80%
  const roomById = new Map(classrooms.map(r => [r.classroomID, r]))
  const capViolations = applications.filter(a => {
    const r = roomById.get(a.classroomID)
    return r && a.expectedAttendeeCount > Math.floor(r.containNumber * 0.8)
  })
  add('人数 ≤ 容量80%', capViolations.length === 0, `${capViolations.length} 条越界`)

  // 6) 状态与字段自洽
  const badCheckin = applications.filter(a =>
    (a.rentalStatus === 4 && !a.checkinAt) || (a.rentalStatus === 5 && a.checkinAt)
  )
  add('签到字段与状态自洽', badCheckin.length === 0, `${badCheckin.length} 条异常`)

  // 7) 日期与星期一致
  const dowMismatch = applications.filter(a => dowOf(a.rentDate) !== a.rentDayOfWeek + 1)
  add('日期与星期一致', dowMismatch.length === 0, `${dowMismatch.length} 条不一致`)

  // 8) 周末无申请
  const weekend = applications.filter(a => dowOf(a.rentDate) > 5)
  add('无周末申请', weekend.length === 0, `${weekend.length} 条`)

  // 9) 座位预约不撞座
  const seatKey = new Set()
  let seatClash = 0
  for (const r of reservations) {
    for (const l of r.lectures) {
      const k = `${r.seatID}|${r.date}|${l}`
      if (seatKey.has(k)) seatClash++
      seatKey.add(k)
    }
  }
  add('座位预约无重叠', seatClash === 0, `${seatClash} 处重叠`)

  // 10) 座位矩阵与今日预约一致
  const todayActive = reservations.filter(r => r.status === 'active' && r.date === TODAY)
  const seatByID = new Map(seats.map(s => [s.seatID, s]))
  let matrixMismatch = 0
  for (const r of todayActive) {
    const s = seatByID.get(r.seatID)
    if (!s) continue
    if (r.lectures.some(l => s.thisDayStatusMatrix[l] !== 1)) matrixMismatch++
  }
  add('今日座位矩阵与预约一致', matrixMismatch === 0, `${matrixMismatch} 条不一致`)

  // 11) 状态分布
  const dist = {}
  applications.forEach(a => { dist[a.rentalStatus] = (dist[a.rentalStatus] || 0) + 1 })
  const distStr = STATUS_MIX.map(s => `${s.status}:${dist[s.status] || 0}`).join(' ')
  add('状态分布已覆盖 0-6', STATUS_MIX.every(s => (dist[s.status] || 0) > 0 || applications.length < 50), distStr)

  // 12) 用户身份齐全
  const idDist = {}
  users.forEach(u => { idDist[u.identity] = (idDist[u.identity] || 0) + 1 })
  add('含学生/教师/管理员', idDist.student > 0 && idDist.teacher > 0 && idDist.admin > 0, JSON.stringify(idDist))

  const failed = items.filter(i => !i.pass).length
  return { passed: items.length - failed, failed, items }
}

main()
