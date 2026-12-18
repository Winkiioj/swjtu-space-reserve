/**
 * seatSeed — 测试数据工厂（开发/测试专用，勿部署生产）
 *
 * 用途：一键造出可复现的座位/预约数据，供人工与自动化测试共用的场景。
 *
 * 两种模式（计划 §2.5 R-B）：
 *   reset （默认）先清掉种子数据再按场景重建
 *   append 只加不动：在既有数据上追加，跳过冲突项并计数（不触碰真实数据）
 *
 * 数据一致性：
 *   写入预约的同时**同步占用座位数组**，并按"既有活跃预约"重建数组，
 *   保证 Seats 与 Reservations 自洽（否则 seatAudit 会全部报不一致）。
 *
 * 场景：
 *   empty    180 座位 + 0 预约
 *   sparse   约 20% 占用
 *   half     约 50%
 *   full     今天约 95%（明天留空，用于对比）
 *   conflict 指定座位今天全部讲次被占（测 409）
 *   race     全空（供并发抢占测试）
 *   overdue  今天"已过讲次"的预约（测实时过期标注）
 *   dirty    混入异常数组与孤儿预约（测 seatAudit 检出能力）
 *   multi    跨 1/3/5/13 讲次的预约
 *   volume   较多预约（默认 400 条，跨今天/明天）
 *
 * 约束：
 *   - 仅访问 Seats / Reservations，不碰 Users（用户标识复用开发态 openid）
 *   - 每条种子数据带 dataSource:'seed' + seedBatch，便于精确清理
 *   - 单次调用需在平台默认 3 秒内完成：默认量已压小，可用参数调大或分片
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
  console.error('[seatSeed] 共享模块缺失，请先执行 sync-seat-shared')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const PAGE = 100
const CONC = 50

const DEFAULT_FLOORS = [1, 2, 3, 4, 5, 6]
const DEFAULT_AREAS = ['A', 'B', 'C', 'D', 'E']
const DEFAULT_SEATS_PER_AREA = 6

/** 复用开发态账号（不写 Users 集合） */
const DEFAULT_USERS = [
  'dev_openid_2023112593', 'dev_openid_2023112588', 'dev_openid_2023112577',
  'dev_openid_2023112566', 'dev_openid_2023112555', 'dev_openid_2023112544',
  'dev_openid_2023112533', 'dev_openid_2023112522', 'dev_openid_2023112419',
  'dev_openid_2023112425'
]

const NOT_READY = { code: 500, message: '服务未就绪：缺少 seatConstants/seatLogic', data: null }

// ============================================================
// 基础工具
// ============================================================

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

async function getAllSeats() {
  const all = []
  let skip = 0
  while (true) {
    const res = await db.collection('Seats').skip(skip).limit(PAGE).get()
    all.push(...res.data)
    if (res.data.length < PAGE) break
    skip += PAGE
  }
  return all
}

/** 简单可复现随机数（同参数序列稳定，便于复现问题） */
function makeRandom(seed) {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return function () {
    s = (s * 16807) % 2147483647
    return (s - 1) / 2147483646
  }
}

function pick(arr, rnd) {
  return arr[Math.floor(rnd() * arr.length)]
}

// ============================================================
// 座位基底：确保存在 + 支持扩容追加
// ============================================================

async function ensureSeats(add = {}) {
  let floors = DEFAULT_FLOORS
  let areas = DEFAULT_AREAS
  let seatsPerArea = DEFAULT_SEATS_PER_AREA

  if (Array.isArray(add.floors) && add.floors.length > 0) {
    floors = add.floors.map(Number).filter(n => Number.isInteger(n) && n >= 1)
  }
  if (Array.isArray(add.areas) && add.areas.length > 0) {
    areas = add.areas.map(a => String(a).toUpperCase()).filter(a => /^[A-Z]$/.test(a))
  }
  const n = Number(add.seatsPerArea)
  if (Number.isInteger(n) && n >= 1 && n <= 99) seatsPerArea = n

  const desired = []
  for (const floor of floors) {
    for (const area of areas) {
      for (let seq = 1; seq <= seatsPerArea; seq++) desired.push(L.buildSeatIdentity(floor, area, seq))
    }
  }

  const existing = await getAllSeats()
  const existingSet = new Set(existing.filter(s => s.seatID).map(s => s.seatID))
  const toAdd = desired.filter(x => !existingSet.has(x.seatID))

  await runWithConcurrency(toAdd, CONC, async (x) => {
    try {
      await db.collection('Seats').add({
        data: {
          seatID: x.seatID,
          areaBelong: x.areaBelong,
          floor: x.floor,
          seatType: 'standard',
          [S.MATRIX_FIELD.this]: S.createEmptyDayMatrix(),
          [S.MATRIX_FIELD.next]: S.createEmptyDayMatrix(),
          version: 0,
          dataSource: 'seed-base',
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
      })
    } catch (e) {
      console.warn('[seatSeed] 座位写入失败', x.seatID, e.message)
    }
  })

  return { total: existing.length + toAdd.length, added: toAdd.length, spec: { floors, areas, seatsPerArea } }
}

// ============================================================
// 清理种子预约
// ============================================================

async function deleteSeedReservations(seedBatch, allSeed) {
  const query = allSeed ? { dataSource: S.DATA_SOURCE_SEED } : { seedBatch }
  // 按条件批量删除，避免逐页删除在数据量大时超时
  let deleted = 0
  for (let round = 0; round < 40; round++) {
    const cnt = await db.collection('Reservations').where(query).count()
    if (!cnt || !cnt.total) break
    const res = await db.collection('Reservations').where(query).remove()
    const n = (res && res.stats && res.stats.removed) || 0
    deleted += n
    if (n === 0) break
  }
  return deleted
}

// ============================================================
// 由既有活跃预约重建两天的数组（保证账本与数组自洽）
// ============================================================

function buildBaseMatrices(seats, reservations, today, tomorrow) {
  const map = new Map()
  for (const s of seats) {
    map.set(s._id, { this: S.createEmptyDayMatrix(), next: S.createEmptyDayMatrix() })
  }
  for (const r of reservations) {
    const slot = map.get(r.seatId)
    if (!slot) continue
    const field = r.date === today ? 'this' : r.date === tomorrow ? 'next' : null
    if (!field) continue
    if (!Array.isArray(r.lectures)) continue
    for (const lec of r.lectures) {
      if (Number.isInteger(lec) && lec >= 0 && lec < S.SLOT_COUNT) slot[field][lec] = S.SLOT_VALUE.OCCUPIED
    }
  }
  return map
}

// ============================================================
// 场景计划生成
// ============================================================

/**
 * @returns {Array<{seat, date, dayType, lectures, userId}>}
 */
function buildPlan(scenario, seats, base, ctx) {
  const { today, tomorrow, users, now, rnd } = ctx
  const nowMinutes = L.getLocalMinutes(now)
  const plan = []
  if (seats.length === 0) return plan

  const isFree = (seatId, field, lec) => {
    const m = base.get(seatId)
    return m && m[field][lec] === S.SLOT_VALUE.FREE
  }

  const addOne = (seat, date, lectures, userId) => {
    const field = date === today ? 'this' : 'next'
    for (const lec of lectures) {
      if (!isFree(seat._id, field, lec)) return false
    }
    // 同步更新 base，避免同批次内重复占用
    const m = base.get(seat._id)
    for (const lec of lectures) m[field][lec] = S.SLOT_VALUE.OCCUPIED
    plan.push({
      seatId: seat._id,
      seatID: seat.seatID,
      areaBelong: seat.areaBelong,
      date,
      dayType: date === today ? 'this' : 'next',
      lectures: [...lectures].sort((a, b) => a - b),
      userId
    })
    return true
  }

  /** 按目标占用率填充：随机组合 (座位, 讲次) */
  const fillDensity = (dates, targetRate, maxCount) => {
    const totalSlots = seats.length * S.SLOT_COUNT * dates.length
    const target = Math.floor(totalSlots * targetRate)
    let filled = 0
    let guard = 0
    while (filled < target && plan.length < maxCount && guard < target * 20) {
      guard++
      const seat = pick(seats, rnd)
      const date = pick(dates, rnd)
      const lec = Math.floor(rnd() * S.SLOT_COUNT)
      const user = pick(users, rnd)
      // 多讲次：40% 概率占用相邻 2 讲
      let lectures = [lec]
      if (rnd() < 0.4 && lec + 1 < S.SLOT_COUNT) lectures = [lec, lec + 1]
      if (!isFree(seat._id, date === today ? 'this' : 'next', lectures[0])) continue
      if (addOne(seat, date, lectures, user)) filled += lectures.length
    }
    return filled
  }

  switch (scenario) {
    case 'empty':
    case 'race':
      break

    case 'sparse':
      fillDensity([today, tomorrow], 0.2, 400)
      break

    case 'half':
      fillDensity([today, tomorrow], 0.5, 800)
      break

    case 'full':
      fillDensity([today], 0.95, 900)
      break

    case 'conflict': {
      const seat = seats[0]
      const all = []
      for (let i = 0; i < S.SLOT_COUNT; i++) all.push(i)
      addOne(seat, today, all, users[0])
      break
    }

    case 'overdue': {
      // 取今天"已过讲次"（结束+宽限 < 当前分钟）
      const past = []
      for (let i = 0; i < S.SLOT_COUNT; i++) {
        if (nowMinutes >= S.SLOT_EXPIRY_MINUTES[i]) past.push(i)
      }
      if (past.length === 0) break
      let count = 0
      for (const seat of seats) {
        if (count >= 20) break
        if (addOne(seat, today, [past[past.length - 1]], pick(users, rnd))) count++
      }
      break
    }

    case 'multi': {
      const patterns = [[0], [1, 2, 3], [4, 5, 6, 7, 8], Array.from({ length: S.SLOT_COUNT }, (_, i) => i)]
      let i = 0
      for (const seat of seats.slice(0, 12)) {
        const pattern = patterns[i % patterns.length]
        addOne(seat, i % 2 === 0 ? today : tomorrow, pattern, pick(users, rnd))
        i++
      }
      break
    }

    case 'volume': {
      fillDensity([today, tomorrow], 0.6, 400)
      break
    }

    default:
      break
  }

  return plan
}

// ============================================================
// 应用计划：一次写数组 + 批量写预约
// ============================================================

async function applyPlan(seats, base, plan, seedBatch, today, tomorrow) {
  // 1) 找出需要更新的座位（数组与现状不同）
  const seatUpdates = []
  for (const seat of seats) {
    const target = base.get(seat._id)
    if (!target) continue
    const curThis = seat[S.MATRIX_FIELD.this]
    const curNext = seat[S.MATRIX_FIELD.next]
    const nextThis = target.this
    const nextNext = target.next
    const sameThis = S.isValidSlotArray(curThis) && curThis.every((v, i) => v === nextThis[i])
    const sameNext = S.isValidSlotArray(curNext) && curNext.every((v, i) => v === nextNext[i])
    if (sameThis && sameNext) continue
    seatUpdates.push({
      _id: seat._id,
      id: seat._id,
      thisArr: nextThis,
      nextArr: nextNext
    })
  }

  await runWithConcurrency(seatUpdates, CONC, async (u) => {
    try {
      await db.collection('Seats').doc(u.id).update({
        data: {
          [S.MATRIX_FIELD.this]: u.thisArr,
          [S.MATRIX_FIELD.next]: u.nextArr,
          version: _.inc(1), // 与 CAS 写入保持版本单调，避免并发 CAS 基于陈旧版本成功
          updatedAt: Date.now()
        }
      })
    } catch (e) {
      console.warn('[seatSeed] 座位数组更新失败', u.id, e.message)
    }
  })

  // 2) 批量写预约
  let inserted = 0
  const nowTs = Date.now()
  await runWithConcurrency(plan, CONC, async (p) => {
    try {
      await db.collection('Reservations').add({
        data: {
          userId: p.userId,
          seatId: p.seatId,
          seatID: p.seatID,
          areaBelong: p.areaBelong,
          date: p.date,
          dayType: p.dayType,
          lectures: p.lectures,
          status: S.RESERVATION_STATUS.ACTIVE,
          dataSource: S.DATA_SOURCE_SEED,
          seedBatch,
          createdAt: nowTs,
          updatedAt: nowTs
        }
      })
      inserted++
    } catch (e) {
      console.warn('[seatSeed] 预约写入失败', p.seatID, e.message)
    }
  })

  return { seatUpdates: seatUpdates.length, inserted }
}

// ============================================================
// dirty 场景：制造异常数据
// ============================================================

async function corruptForDirty(seats) {
  const changes = []
  const bad5x13 = new Array(5).fill().map(() => new Array(S.SLOT_COUNT).fill(0))
  const badString = JSON.stringify(S.createEmptyDayMatrix())
  const badShort = new Array(S.SLOT_COUNT - 1).fill(0)

  seats.slice(0, 3).forEach((s, i) => changes.push({ id: s._id, data: { [S.MATRIX_FIELD.this]: bad5x13 } }))
  seats.slice(3, 5).forEach((s) => changes.push({ id: s._id, data: { [S.MATRIX_FIELD.next]: badString } }))
  seats.slice(5, 8).forEach((s) => changes.push({ id: s._id, data: { [S.MATRIX_FIELD.this]: badShort } }))

  await runWithConcurrency(changes, CONC, async (c) => {
    try {
      await db.collection('Seats').doc(c.id).update({ data: { ...c.data, updatedAt: Date.now() } })
    } catch (e) {
      console.warn('[seatSeed] dirty 座位写入失败', c.id, e.message)
    }
  })

  // 孤儿预约：seatId 指向不存在的文档
  const nowTs = Date.now()
  for (let i = 0; i < 3; i++) {
    try {
      await db.collection('Reservations').add({
        data: {
          userId: DEFAULT_USERS[i % DEFAULT_USERS.length],
          seatId: `ORPHAN_SEAT_${Date.now()}_${i}`,
          seatID: `ORPHAN${i}`,
          areaBelong: '9Z',
          date: L.getLocalDateStr(new Date()),
          dayType: 'this',
          lectures: [0],
          status: S.RESERVATION_STATUS.ACTIVE,
          dataSource: S.DATA_SOURCE_SEED,
          createdAt: nowTs,
          updatedAt: nowTs
        }
      })
    } catch (e) { /* ignore */ }
  }

  return { corruptedSeats: changes.length, orphanReservations: 3 }
}

// ============================================================
// 入口
// ============================================================

exports.main = async (event = {}) => {
  if (!S || !L) return NOT_READY

  if (event.confirm !== true) {
    return { code: 400, message: '必须传 confirm: true 才会写入数据', data: null }
  }

  const scenario = event.scenario || 'sparse'
  const mode = event.mode === 'append' ? 'append' : 'reset'
  const seedBatch = event.seedBatch || `SEED_${Date.now()}`
  const add = event.add || {}
  const users = (Array.isArray(event.options && event.options.users) && event.options.users.length > 0)
    ? event.options.users
    : DEFAULT_USERS

  const startedAt = Date.now()
  const now = new Date()
  const today = L.getLocalDateStr(now)
  const tomorrow = L.getLocalDateStr(new Date(now.getTime() + 24 * 60 * 60 * 1000))
  const rnd = makeRandom(Number(event.seed) || 20260101)

  try {
    // 1) 座位基底（含扩容追加）
    const seatBase = await ensureSeats(add)

    // 2) reset：删除本批种子预约（append 模式不动既有数据）
    let deletedSeed = 0
    if (mode === 'reset') {
      deletedSeed = await deleteSeedReservations(seedBatch, event.cleanAllSeed === true)
    }

    // 3) 读座位 + 按"既有活跃预约"重建数组基底（保证账本与数组自洽）
    const allSeats = await getAllSeats()
    const seats = allSeats.filter(s => S.isValidSlotArray(s[S.MATRIX_FIELD.this]))
    const baseData = await getAllDocs('Reservations', {
      status: S.RESERVATION_STATUS.ACTIVE,
      date: _.in([today, tomorrow])
    })
    const base = buildBaseMatrices(seats, baseData, today, tomorrow)

    // 4) 生成计划并应用
    const plan = buildPlan(scenario, seats, base, { today, tomorrow, users, now, rnd })
    const applied = await applyPlan(seats, base, plan, seedBatch, today, tomorrow)

    // 5) dirty 场景：制造异常数据
    let dirty = null
    if (scenario === 'dirty') {
      dirty = await corruptForDirty(seats)
    }

    return {
      code: 0,
      message: `场景 ${scenario}（${mode}）就绪：座位 ${seatBase.total} 个，新增预约 ${applied.inserted} 条`,
      data: {
        scenario,
        mode,
        seedBatch,
        seats: seatBase,
        deletedSeedReservations: deletedSeed,
        insertedReservations: applied.inserted,
        updatedSeats: applied.seatUpdates,
        dirty,
        slotCount: S.SLOT_COUNT,
        dates: { today, tomorrow },
        durationMs: Date.now() - startedAt,
        next: '清理命令：seatSeedClean({ mode:"all-seed", confirm:true })'
      }
    }
  } catch (err) {
    console.error('seatSeed 错误:', err)
    return { code: 500, message: '造数据失败', data: { error: err.message } }
  }
}
