/**
 * bulkSeed - 压测数据批量导入器（分批 / 幂等 / 可续跑）
 *
 * 【为什么需要它】
 * 压测数据约 1.6 万条（450 教室 + 5,563 课程 + 2,000 用户 + 936 申请 +
 * 7,000 预约 + 180 座位）。云函数单次执行最长 60 秒，一次全写入必然超时；
 * 逐条调用又会慢到不可用。因此设计为：**一次调用处理若干批，返回游标续跑**。
 *
 * 【数据从哪来】
 * 数据以 JSON Lines 形式随函数一起上传到 data/ 目录（由
 * scripts/build-seed-package.js 生成）。这样不需要云存储、不需要公网入口。
 *
 * 【三个关键保证】
 *   ① 幂等：教室按 classroomID、座位按 seatID、用户按 userID、课程按
 *      courseKey 做 upsert；申请/预约没有天然唯一键，由打包脚本注入
 *      `_seedKey`，导入时已存在则跳过。
 *   ② 可续跑：每次返回 `cursor`（下一个步骤 + 偏移），中断后从游标继续，
 *      不会重复写入，也不会漏写。
 *   ③ 时间可控：内部分批处理并在 35 秒处主动让出，避免被平台强杀导致
 *      "写了一半且不知道写到哪"。
 *
 * 【调用方式】
 *   { action: 'status' }                      查看清单与库内现有条数
 *   { action: 'clean'  }                      清空 Classrooms/Courses/Applications/Reservations
 *   { action: 'run'    }                      从头跑（或从 cursor 续跑）
 *   { action: 'run', cursor: { step: 'courses', offset: 400 } }
 *   { action: 'run', only: 'courses' }        只跑某一步
 *   { action: 'verify' }                      核对总量与分布（只读）
 *
 * 鉴权：管理员身份 + 以下任一
 *   ① 环境变量 ALLOW_TEST_TOOLS=true
 *   ② 调用参数 confirm: 'SEED'
 *   （控制台「云函数测试」没有微信上下文，需同时传 currentUserID）
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const fs = require('fs')
const path = require('path')

const db = cloud.database()
const _ = db.command

const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { normalizeCourse, buildWeekMatrix } = require('./course')
const { createEmptyMatrix } = require('./constants')

const DATA_DIR = path.join(__dirname, 'data')

/**
 * 导入步骤（顺序不可随意调整）
 *   classrooms → seats → users → courses → applications → reservations → matrices
 * 依赖关系：课程/申请依赖教室已存在；预约依赖座位已存在；
 *          矩阵必须在课程写完之后才能派生。
 */
const STEPS = ['classrooms', 'seats', 'users', 'courses', 'applications', 'reservations', 'matrices']

/** 每次数据库往返处理的行数（200 行约 2.5 秒，35 秒预算内可跑十几批） */
const BATCH = 200
/** 单个批次内并行写入的并发数（过大会触发限流） */
const WRITE_CHUNK = 20
/** 主动让出执行权的时间预算（毫秒），留 25 秒余量给 60 秒上限 */
const TIME_BUDGET_MS = 35000

// ============================================================================
// 数据读取
// ============================================================================

const rowCache = {}

/** 读取某个集合的 JSONL，返回对象数组；不存在返回 null */
function loadRows(name) {
  if (rowCache[name]) return rowCache[name]
  const p = path.join(DATA_DIR, `${name}.jsonl`)
  if (!fs.existsSync(p)) {
    rowCache[name] = null
    return null
  }
  const text = fs.readFileSync(p, 'utf8')
  const rows = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line))
    } catch (e) {
      console.warn(`[bulkSeed] ${name} 有一行解析失败，已跳过：${e.message}`)
    }
  }
  rowCache[name] = rows
  return rows
}

/** 读取打包元信息 */
function loadMeta() {
  const p = path.join(DATA_DIR, 'meta.json')
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch (e) {
    return null
  }
}

// ============================================================================
// 写库工具
// ============================================================================

/** 按固定并发度执行任务，返回被拒绝的错误列表 */
async function runChunked(tasks, size = WRITE_CHUNK) {
  const errors = []
  for (let i = 0; i < tasks.length; i += size) {
    const chunk = tasks.slice(i, i + size)
    const results = await Promise.allSettled(chunk.map(fn => fn()))
    for (const r of results) {
      if (r.status === 'rejected') errors.push(r.reason)
    }
  }
  return errors
}

/**
 * 按唯一键做 upsert（存在则更新，不存在则新增）
 * @param {string} collName
 * @param {Array<object>} rows 原始行
 * @param {string} keyField 唯一键字段
 * @param {(row:object)=>(object|null)} toDoc 行 → 文档；返回 null 表示跳过
 */
async function upsertByKey(collName, rows, keyField, toDoc) {
  const docs = []
  let invalid = 0
  for (const r of rows) {
    const doc = toDoc(r)
    if (!doc) { invalid++; continue }
    docs.push(doc)
  }
  if (docs.length === 0) return { added: 0, updated: 0, skipped: invalid, failed: 0 }

  // 一次性查出这批键已存在的记录（批上限 100，远小于 1000 的查询上限）
  const keys = docs.map(d => d[keyField])
  const existingRes = await db.collection(collName)
    .where({ [keyField]: _.in(keys) })
    .limit(1000)
    .get()
  const existMap = new Map(existingRes.data.map(d => [d[keyField], d]))

  const adds = []
  const updates = []
  for (const doc of docs) {
    const hit = existMap.get(doc[keyField])
    if (hit) updates.push({ _id: hit._id, doc })
    else adds.push(doc)
  }

  const tasks = []
  for (const doc of adds) {
    tasks.push(() => db.collection(collName).add({ data: doc }))
  }
  for (const { _id, doc } of updates) {
    // 不覆盖 _id 与 createdAt
    const data = { ...doc }
    delete data._id
    delete data.createdAt
    // 教室重跑时**不能**用空矩阵覆盖已经派生好的占用矩阵，
    // 否则会抹掉课程占用与租借占用（矩阵由 matrices 步骤单独重建）
    if (collName === 'Classrooms') {
      delete data.thisWeekStatusMatrix
      delete data.nextWeekStatusMatrix
    }
    tasks.push(() => db.collection(collName).doc(_id).update({ data }))
  }

  const errors = await runChunked(tasks)
  if (errors.length > 0) {
    console.warn(`[bulkSeed] ${collName} 写入失败 ${errors.length} 条，首个错误：${errors[0].message}`)
  }

  return { added: adds.length, updated: updates.length, skipped: invalid, failed: errors.length }
}

/**
 * 按 `_seedKey` 做「存在则跳过，不存在则插入」
 * 适用于申请、预约这类没有天然唯一键的数据
 */
async function insertBySeedKey(collName, rows, toDoc) {
  const docs = []
  let invalid = 0
  for (const r of rows) {
    const doc = toDoc(r)
    if (!doc) { invalid++; continue }
    docs.push(doc)
  }
  if (docs.length === 0) return { added: 0, updated: 0, skipped: invalid, failed: 0 }

  const seedKeys = docs.map(d => d._seedKey).filter(Boolean)
  let existSet = new Set()
  if (seedKeys.length > 0) {
    const existingRes = await db.collection(collName)
      .where({ _seedKey: _.in(seedKeys) })
      .limit(1000)
      .get()
    existSet = new Set(existingRes.data.map(d => d._seedKey))
  }

  const fresh = docs.filter(d => !existSet.has(d._seedKey))
  const skipped = docs.length - fresh.length + invalid

  if (fresh.length === 0) return { added: 0, updated: 0, skipped, failed: 0 }

  const tasks = fresh.map(doc => () => db.collection(collName).add({ data: doc }))
  const errors = await runChunked(tasks)
  if (errors.length > 0) {
    console.warn(`[bulkSeed] ${collName} 写入失败 ${errors.length} 条，首个错误：${errors[0].message}`)
  }
  return { added: fresh.length - errors.length, updated: 0, skipped, failed: errors.length }
}

// ============================================================================
// 各类数据的转换
// ============================================================================

/** 教室：补空矩阵与时间戳 */
function toClassroomDoc(r) {
  const now = Date.now()
  return {
    classroomID: r.classroomID,
    buildingBelong: r.buildingBelong,
    floor: r.floor,
    containNumber: r.containNumber,
    roomType: r.roomType || '普通教室',
    facilities: r.facilities || [],
    description: r.description || '',
    thisWeekStatusMatrix: createEmptyMatrix(),
    nextWeekStatusMatrix: createEmptyMatrix(),
    createdAt: now,
    updatedAt: now
  }
}

/** 座位：矩阵来自数据文件（已按今日/明日预约点亮） */
function toSeatDoc(r) {
  const now = Date.now()
  return {
    seatID: r.seatID,
    areaBelong: r.areaBelong,
    floor: r.floor,
    seatType: r.seatType || 'standard',
    thisDayStatusMatrix: Array.isArray(r.thisDayStatusMatrix) ? r.thisDayStatusMatrix : Array(13).fill(0),
    nextDayStatusMatrix: Array.isArray(r.nextDayStatusMatrix) ? r.nextDayStatusMatrix : Array(13).fill(0),
    createdAt: now,
    updatedAt: now
  }
}

/** 用户 */
function toUserDoc(r) {
  if (!r.userID) return null
  return {
    openid: r.openid || '',
    userID: r.userID,
    userName: r.userName || '',
    nickName: r.nickName || r.userName || '',
    identity: r.identity || 'student',
    department: r.department || '',
    phone: r.phone || '',
    avatarUrl: r.avatarUrl || '',
    isBlacklisted: !!r.isBlacklisted,
    createdAt: r.createdAt || Date.now(),
    updatedAt: Date.now()
  }
}

/** 课程：必须走 normalizeCourse，保证 courseKey 与业务端一致 */
function toCourseDoc(r) {
  const n = normalizeCourse(r)
  if (!n.ok) {
    console.warn('[bulkSeed] 课程规范化失败：' + n.reason)
    return null
  }
  return { ...n.course, updatedAt: Date.now() }
}

/**
 * 申请：需要把 classroomID 映射成教室文档 _id（classroomApplied 存的是 _id）
 * @param {object} r
 * @param {Map<string,string>} classroomMap classroomID → _id
 */
function toApplicationDoc(r, classroomMap) {
  const cid = classroomMap.get(r.classroomID)
  if (!cid) return null
  const doc = {
    classroomApplied: cid,
    classroomName: r.classroomName || r.classroomID,
    classroomBuilding: r.classroomBuilding || '',
    proposerID: r.proposerID,
    proposerName: r.proposerName,
    rentalDetail: r.rentalDetail || '',
    rentalDescription: r.rentalDescription || '',
    rentDate: r.rentDate,
    rentWeek: r.rentWeek,
    rentDayOfWeek: r.rentDayOfWeek,
    rentLectures: r.rentLectures,
    expectedAttendeeCount: r.expectedAttendeeCount,
    actualAttendeeCount: r.actualAttendeeCount,
    rentalStatus: r.rentalStatus,
    rejectionReason: r.rejectionReason || '',
    appliedAt: r.appliedAt,
    approvedAt: r.approvedAt || null,
    completedAt: r.completedAt || null,
    updatedAt: r.updatedAt || r.appliedAt,
    _seedKey: r._seedKey
  }
  // 状态相关字段按需拷贝，避免把 undefined 写进库
  for (const k of ['approverID', 'reviewExpiresAt', 'canRevoke', 'checkinAt', 'checkinMethod', 'noShowAt', 'reviewedAt', 'cancelledAt', 'waitlistOrder', 'waitlistAt', 'waitlistReason']) {
    if (r[k] !== undefined) doc[k] = r[k]
  }
  return doc
}

/** 预约：需要把 seatID 映射成座位文档 _id */
function toReservationDoc(r, seatMap) {
  const sid = seatMap.get(r.seatID)
  if (!sid) return null
  return {
    userId: r.userId,
    seatId: sid,
    seatID: r.seatID,
    areaBelong: r.areaBelong,
    date: r.date,
    dayType: r.dayType || 'this',
    lectures: r.lectures,
    status: r.status || 'active',
    createdAt: r.createdAt,
    updatedAt: r.updatedAt || r.createdAt,
    _seedKey: r._seedKey
  }
}

// ============================================================================
// 单步执行
// ============================================================================

/** 缓存教室/座位的 ID 映射（一次调用内复用） */
async function loadClassroomMap() {
  const map = new Map()
  let skip = 0
  while (true) {
    const res = await db.collection('Classrooms').field({ _id: true, classroomID: true }).skip(skip).limit(1000).get()
    for (const d of res.data) map.set(d.classroomID, d._id)
    if (res.data.length < 1000) break
    skip += res.data.length
  }
  return map
}

async function loadSeatMap() {
  const map = new Map()
  let skip = 0
  while (true) {
    const res = await db.collection('Seats').field({ _id: true, seatID: true }).skip(skip).limit(1000).get()
    for (const d of res.data) map.set(d.seatID, d._id)
    if (res.data.length < 1000) break
    skip += res.data.length
  }
  return map
}

/**
 * 执行某一步的一段
 * @returns {Promise<{offset:number, done:boolean, stat:object}>}
 */
async function runStep(step, offset, ctx) {
  // 矩阵重建不是按数据文件切片，单独处理
  if (step === 'matrices') return runMatrixRebuild(offset, ctx)

  const rows = loadRows(step)
  if (rows === null) {
    console.warn(`[bulkSeed] 缺少 data/${step}.jsonl，跳过该步骤`)
    return { offset: 0, done: true, stat: emptyStat() }
  }

  const slice = rows.slice(offset, offset + BATCH)
  if (slice.length === 0) return { offset, done: true, stat: emptyStat() }

  let stat
  if (step === 'classrooms') {
    stat = await upsertByKey('Classrooms', slice, 'classroomID', toClassroomDoc)
  } else if (step === 'seats') {
    stat = await upsertByKey('Seats', slice, 'seatID', toSeatDoc)
  } else if (step === 'users') {
    stat = await upsertByKey('Users', slice, 'userID', toUserDoc)
  } else if (step === 'courses') {
    stat = await upsertByKey('Courses', slice, 'courseKey', toCourseDoc)
  } else if (step === 'applications') {
    if (!ctx.classroomMap) ctx.classroomMap = await loadClassroomMap()
    stat = await insertBySeedKey('Applications', slice, r => toApplicationDoc(r, ctx.classroomMap))
  } else if (step === 'reservations') {
    if (!ctx.seatMap) ctx.seatMap = await loadSeatMap()
    stat = await insertBySeedKey('Reservations', slice, r => toReservationDoc(r, ctx.seatMap))
  } else {
    throw new Error(`未知步骤：${step}`)
  }

  const nextOffset = offset + slice.length
  return { offset: nextOffset, done: nextOffset >= rows.length, stat }
}

/** 重建教室状态矩阵（从 Courses 派生，保留租借占用 2） */
async function runMatrixRebuild(offset, ctx) {
  const size = 30
  const roomsRes = await db.collection('Classrooms')
    .field({ _id: true, classroomID: true, thisWeekStatusMatrix: true, nextWeekStatusMatrix: true })
    .orderBy('classroomID', 'asc')
    .skip(offset)
    .limit(size)
    .get()

  const rooms = roomsRes.data
  if (rooms.length === 0) return { offset, done: true, stat: emptyStat() }

  const ids = rooms.map(r => r.classroomID)
  const coursesRes = await db.collection('Courses')
    .where({ classroomID: _.in(ids) })
    .limit(1000)
    .get()

  const byRoom = new Map()
  for (const c of coursesRes.data) {
    if (!byRoom.has(c.classroomID)) byRoom.set(c.classroomID, [])
    byRoom.get(c.classroomID).push(c)
  }

  let updated = 0
  const tasks = rooms.map(room => () => {
    const courses = byRoom.get(room.classroomID) || []
    const nextThis = buildWeekMatrix(room.thisWeekStatusMatrix || createEmptyMatrix(), courses)
    const nextNext = buildWeekMatrix(room.nextWeekStatusMatrix || createEmptyMatrix(), courses)
    if (JSON.stringify(nextThis) === JSON.stringify(room.thisWeekStatusMatrix) &&
        JSON.stringify(nextNext) === JSON.stringify(room.nextWeekStatusMatrix)) {
      return Promise.resolve()
    }
    updated++
    return db.collection('Classrooms').doc(room._id).update({
      data: { thisWeekStatusMatrix: nextThis, nextWeekStatusMatrix: nextNext, updatedAt: Date.now() }
    })
  })

  const errors = await runChunked(tasks)
  const nextOffset = offset + rooms.length
  return {
    offset: nextOffset,
    done: rooms.length < size,
    stat: { added: 0, updated: updated, skipped: 0, failed: errors.length }
  }
}

function emptyStat() {
  return { added: 0, updated: 0, skipped: 0, failed: 0 }
}

function mergeStat(into, from) {
  into.added += from.added || 0
  into.updated += from.updated || 0
  into.skipped += from.skipped || 0
  into.failed += from.failed || 0
}

// ============================================================================
// 状态报告
// ============================================================================

async function statusReport() {
  const meta = loadMeta()
  const collections = {
    Classrooms: 'Classrooms',
    Seats: 'Seats',
    Users: 'Users',
    Courses: 'Courses',
    Applications: 'Applications',
    Reservations: 'Reservations'
  }

  const fileCounts = {}
  for (const step of STEPS) {
    if (step === 'matrices') continue
    const rows = loadRows(step)
    fileCounts[step] = rows === null ? null : rows.length
  }

  const dbCounts = {}
  for (const [key, coll] of Object.entries(collections)) {
    try {
      const r = await db.collection(coll).count()
      dbCounts[key] = r.total
    } catch (e) {
      dbCounts[key] = null
    }
  }

  return {
    dataReady: meta !== null,
    meta,
    fileCounts,
    dbCounts,
    steps: STEPS
  }
}

// ============================================================================
// 清理旧数据（导入前调用）
// ============================================================================

/**
 * 需要清空的集合。
 *
 * 刻意**不包含 Users**：
 *   清空 Users 会连带删掉开发组自己绑定过的账号与管理员记录，
 *   之后重新登录会生成一条无学号的新记录，还得重新绑定，
 *   属于"为了压测把演示环境弄坏"。
 *   Users 采用 upsert，重复导入不会产生重复用户，多几条旧记录也不影响压测。
 *
 * 也不包含 Seats：座位按 seatID upsert，180 条会原地更新，无需清空。
 */
const CLEAN_COLLECTIONS = ['Classrooms', 'Courses', 'Applications', 'Reservations']

// ============================================================================
// 试用账号（供内部试用时真人认领）
// ============================================================================

/**
 * 生成一批「可认领」的学号档案。
 *
 * 为什么需要：压测数据里的 2,000 个合成用户都带 `gen_openid_*`，
 * 而 bindStudentId 对「已被他人绑定」的学号会返回 409。
 * 真实同学去绑这些学号会全部失败，试用根本走不到预约那一步。
 *
 * 这里生成的是 `openid: ''` 的空档案——正是绑定逻辑期望的"待认领"状态：
 * 谁先绑，openid 就写成谁的真实 openid。
 *
 * 学号段 2023990001 ~ 2023990099，与合成用户（2023xxxxxx）不冲突。
 */
async function createTrialUsers(count = 30) {
  const total = Math.max(1, Math.min(99, Number(count) || 30))
  const docs = []
  for (let i = 1; i <= total; i++) {
    const seq = String(i).padStart(2, '0')
    docs.push({
      openid: '',
      userID: `202399${String(i).padStart(4, '0')}`, // 2023990001（10 位）
      userName: `试用同学${seq}`,
      nickName: `试用同学${seq}`,
      identity: 'student',
      department: '内部试用',
      phone: '',
      avatarUrl: '',
      isBlacklisted: false,
      createdAt: Date.now(),
      updatedAt: Date.now()
    })
  }
  const stat = await upsertByKey('Users', docs, 'userID', toUserDoc)
  return {
    ...stat,
    range: `2023990001 ~ 202399${String(total).padStart(4, '0')}`,
    hint: '把学号分配给试用同学，各自在小程序里「绑定学号」即可认领（openid 会写成他自己的）'
  }
}

/**
 * 分批清空集合，受时间预算限制；未清完时返回 done:false 供再次调用
 */
async function cleanAll(startAt) {
  const deleted = {}
  for (const coll of CLEAN_COLLECTIONS) {
    deleted[coll] = 0
    while (Date.now() - startAt < TIME_BUDGET_MS) {
      let res
      try {
        res = await db.collection(coll).limit(100).get()
      } catch (e) {
        // 集合不存在等情况直接跳过
        break
      }
      if (!res.data || res.data.length === 0) break
      const ids = res.data.map(d => d._id)
      await db.collection(coll).where({ _id: _.in(ids) }).remove()
      deleted[coll] += ids.length
    }
    if (Date.now() - startAt >= TIME_BUDGET_MS) {
      return { deleted, done: false, hint: '未清完，请再次调用 action=clean' }
    }
  }
  return { deleted, done: true, hint: '旧数据已清空，可以执行 action=run' }
}

// ============================================================================
// 导入结果核对（只读）
// ============================================================================

/**
 * 对比"数据文件应有的"与"库里实际的"，并检查关键分布
 * 全部只读，任一项失败不影响其它项
 */
async function verifyReport() {
  const meta = loadMeta()
  const items = []
  const add = (name, pass, detail) => items.push({ name, pass, detail })

  const expect = (meta && meta.counts) || {}

  // 1) 总量
  const counts = {}
  for (const coll of ['Classrooms', 'Seats', 'Users', 'Courses', 'Applications', 'Reservations']) {
    try {
      const r = await db.collection(coll).count()
      counts[coll] = r.total
    } catch (e) {
      counts[coll] = -1
    }
  }
  const map = {
    Classrooms: 'classrooms',
    Seats: 'seats',
    Users: 'users',
    Courses: 'courses',
    Applications: 'applications',
    Reservations: 'reservations'
  }
  for (const [coll, key] of Object.entries(map)) {
    const want = expect[key]
    if (want === undefined) continue
    // Users 不清空（保留开发组自己的账号与管理员），因此只要求"不少于导入量"
    if (coll === 'Users') {
      add(`${coll} 条数`, counts[coll] >= want, `期望 ≥${want}，实际 ${counts[coll]}（保留原有账号）`)
    } else {
      add(`${coll} 条数`, counts[coll] === want, `期望 ${want}，实际 ${counts[coll]}`)
    }
  }

  // 2) 容量分布（只含 5 档）
  try {
    const rooms = await db.collection('Classrooms')
      .field({ containNumber: true })
      .limit(1000)
      .get()
    const dist = {}
    for (const r of rooms.data) dist[r.containNumber] = (dist[r.containNumber] || 0) + 1
    const allowed = [25, 35, 50, 70, 90]
    const onlyAllowed = Object.keys(dist).every(k => allowed.includes(Number(k)))
    add('教室容量只含 5 档', onlyAllowed, JSON.stringify(dist))
  } catch (e) {
    add('教室容量只含 5 档', false, e.message)
  }

  // 3) 申请状态分布
  try {
    const dist = {}
    for (const st of [0, 1, 2, 3, 4, 5, 6]) {
      const r = await db.collection('Applications').where({ rentalStatus: st }).count()
      dist[st] = r.total
    }
    const total = Object.values(dist).reduce((a, b) => a + b, 0)
    const covered = Object.values(dist).filter(v => v > 0).length
    add('申请状态覆盖 0-6', covered >= 5, `共 ${total} 条，分布 ${JSON.stringify(dist)}`)
  } catch (e) {
    add('申请状态覆盖 0-6', false, e.message)
  }

  // 4) 教室矩阵已派生（抽样 50 间，课程占用格应大于 0）
  try {
    const rooms = await db.collection('Classrooms')
      .field({ classroomID: true, thisWeekStatusMatrix: true })
      .limit(50)
      .get()
    const withCourse = rooms.data.filter(r => {
      const m = r.thisWeekStatusMatrix
      if (!Array.isArray(m)) return false
      return m.some(row => Array.isArray(row) && row.some(v => v === 1))
    }).length
    add('教室矩阵已由课程派生', withCourse > 0, `抽样 50 间，有课程占用 ${withCourse} 间`)
  } catch (e) {
    add('教室矩阵已由课程派生', false, e.message)
  }

  // 5) 今日座位占用情况
  try {
    const metaToday = meta ? meta.today : null
    const r = await db.collection('Reservations')
      .where({ date: metaToday, status: 'active' })
      .count()
    add('今日有效预约存在', r.total > 0, `${metaToday} 有 ${r.total} 条 active`)
  } catch (e) {
    add('今日有效预约存在', false, e.message)
  }

  const failed = items.filter(i => !i.pass).length
  return { counts, passed: items.length - failed, failed, items }
}

// ============================================================================
// 入口
// ============================================================================

exports.main = async (event = {}) => {
  // ===== 鉴权：管理员 + 二选一的开锁方式 =====
  //
  // 为什么不像其他运维函数那样只用 requireTestTool：
  // 那个守卫要求环境变量 ALLOW_TEST_TOOLS=true，而环境变量只能在云开发控制台里配。
  // 如果控制台打不开（内嵌 webview 被代理拦截等），就会彻底卡住。
  // 因此这里保留两条开锁路径：
  //   ① 环境变量 ALLOW_TEST_TOOLS=true（与其它运维函数一致，推荐）
  //   ② 调用时显式传 confirm: "SEED"（管理员身份仍是前提）
  //
  // ② 不是"取消鉴权"：仍然必须先通过 requireAdmin（真实 openid 优先，
  // 控制台测试这类无 openid 场景回退到 currentUserID）。
  // 加口令是为了避免误触——这个函数一次能写 1.6 万条数据。
  let admin = null
  try {
    admin = await requireAdmin(db, event.currentUserID)
  } catch (err) {
    if (err && err.code && err.message) return err
    return fail(403, '无权限')
  }

  const flagOn = process.env.ALLOW_TEST_TOOLS === 'true'
  const confirmed = String(event.confirm || '') === 'SEED'
  if (!flagOn && !confirmed) {
    return fail(
      403,
      'bulkSeed 已锁定：请在云函数环境变量中设置 ALLOW_TEST_TOOLS=true，' +
      '或在调用参数中显式传 confirm:"SEED"'
    )
  }

  const action = event.action || 'status'

  try {
    if (action === 'status') {
      return success(await statusReport())
    }

    if (action === 'verify') {
      return success(await verifyReport())
    }

    if (action === 'clean') {
      const t = Date.now()
      const r = await cleanAll(t)
      return success({ ...r, elapsedMs: Date.now() - t, cleaned: CLEAN_COLLECTIONS })
    }

    if (action === 'trial') {
      const r = await createTrialUsers(event.count)
      return success(r)
    }

    if (action !== 'run') {
      return fail(400, `未知 action：${action}（可选 status / clean / trial / run / verify）`)
    }

    const meta = loadMeta()
    if (!meta) {
      return fail(400, 'data/ 目录为空，请先在本地运行 node scripts/build-seed-package.js 并重新上传本函数')
    }

    const startAt = Date.now()
    const ctx = {}
    const stats = {
      classrooms: emptyStat(),
      seats: emptyStat(),
      users: emptyStat(),
      courses: emptyStat(),
      applications: emptyStat(),
      reservations: emptyStat(),
      matrices: emptyStat()
    }

    // 游标：优先用调用方传入的；否则从第一步开始
    let stepIndex = 0
    let offset = 0
    if (event.cursor && typeof event.cursor === 'object') {
      const i = STEPS.indexOf(event.cursor.step)
      if (i >= 0) { stepIndex = i; offset = Number(event.cursor.offset) || 0 }
    }

    // 只跑指定步骤时，直接跳到该步
    if (event.only) {
      const i = STEPS.indexOf(event.only)
      if (i < 0) return fail(400, `未知步骤：${event.only}`)
      stepIndex = i
      offset = 0
    }

    const progress = []

    while (stepIndex < STEPS.length) {
      if (Date.now() - startAt > TIME_BUDGET_MS) break

      const step = STEPS[stepIndex]
      const r = await runStep(step, offset, ctx)
      mergeStat(stats[step], r.stat)
      progress.push({ step, offset: r.offset, done: r.done, stat: r.stat })

      if (r.done) {
        stepIndex++
        offset = 0
        // only 模式跑完指定步骤即止
        if (event.only) break
      } else {
        // 关键：这里**不能 break**。
        // 早先写成 break，导致每次调用只推进一批（100 行），
        // 1.6 万条要调用 160 次。正确做法是继续循环，
        // 由循环顶部的「时间预算」判断何时让出执行权。
        offset = r.offset
      }
    }

    const done = stepIndex >= STEPS.length
    const totals = Object.values(stats).reduce((a, s) => {
      a.added += s.added; a.updated += s.updated; a.skipped += s.skipped; a.failed += s.failed
      return a
    }, { added: 0, updated: 0, skipped: 0, failed: 0 })

    return success({
      done,
      cursor: done ? null : { step: STEPS[stepIndex], offset },
      progress,
      stats,
      totals,
      elapsedMs: Date.now() - startAt,
      hint: done ? '全部导入完成' : '未完成：请用返回的 cursor 再次调用（action=run）'
    })
  } catch (err) {
    console.error('[bulkSeed] 失败:', err)
    return fail(500, '批量导入失败', err.message)
  }
}
