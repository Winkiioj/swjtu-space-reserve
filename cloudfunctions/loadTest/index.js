/**
 * loadTest - 云端并发压测（只读）
 *
 * 【目的】
 * 在真实数据库、真实数据量下测量典型读操作的延迟分布，找出性能拐点。
 * 只做**只读**操作，不会修改任何业务数据。
 *
 * 【为什么不直接压业务云函数】
 * 用一个云函数去 cloud.callFunction 另一个云函数，会额外叠加一次
 * 函数间调用的调度开销与并发配额，测出来的数字混入了平台调度成本，
 * 反而看不清"数据库 + 查询结构"这一层真实的表现。
 *
 * 因此这里直接复刻**业务函数里的同一套查询**（同样的 where/orderBy/skip/limit），
 * 测的是数据访问层。这是决定响应时间的主要部分；鉴权、参数解析等
 * CPU 开销在云函数里通常只有几毫秒。
 *
 * 如果需要端到端数字，可以用 nested 模式（见下），但并发不要开太高。
 *
 * 【场景】
 *   classrooms    教室列表（按楼栋筛选 + 排序 + 分页）  ← 搜索页主力查询
 *   classroomDetail 单间教室详情（教室文档 + 该教室课程）
 *   pending       待审核申请列表（管理员审核页）
 *   notifications 通知列表（分页）
 *   seats         某层座位列表（座位图）
 *   nested        通过 cloud.callFunction 调真实云函数（端到端，谨慎使用）
 *
 * 【调用】
 *   { action: 'run', scenario: 'classrooms', concurrency: 10, total: 50 }
 *   { action: 'ladder', scenario: 'classrooms', levels: [10, 50, 100] }
 *
 * 鉴权：管理员 + (环境变量 ALLOW_TEST_TOOLS=true 或 confirm: 'LOAD')
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { nowMs, summarize, runConcurrently, clamp } = require('./stats')

const SCENARIOS = [
  'rtt',
  'classrooms',        // where + orderBy + 全字段（含两个 5×13 矩阵）
  'classroomsSlim',    // 同上，但用 field() 裁掉矩阵
  'classroomsNoSort',  // where + 全字段，但不排序
  'classroomDetail',
  'pending',
  'notifications',
  'seats',
  'nested'
]

/** 单次调用的硬上限，避免失控 */
const MAX_CONCURRENCY = 100
const MAX_TOTAL = 2000

// ============================================================================
// 工具（纯计算与并发调度见 stats.js，可本地单测）
// ============================================================================

// ============================================================================
// 场景：复刻业务函数的查询
// ============================================================================

/** 准备场景需要的样本数据（每次调用只查一次，避免把准备成本算进延迟） */
async function prepareContext(scenario, event) {
  const ctx = {}

  if (scenario === 'classrooms' || scenario === 'classroomsSlim' || scenario === 'classroomsNoSort') {
    // 取一个真实存在的楼栋，确保筛选命中
    const r = await db.collection('Classrooms').field({ buildingBelong: true }).limit(1).get()
    ctx.building = event.building || (r.data[0] && r.data[0].buildingBelong) || '一号教学楼'
    ctx.skip = Number(event.skip) || 0
  }

  if (scenario === 'classroomDetail') {
    const r = await db.collection('Classrooms')
      .field({ _id: true, classroomID: true })
      .limit(1)
      .get()
    ctx.classroomID = (r.data[0] && r.data[0].classroomID) || null
  }

  if (scenario === 'notifications') {
    // 找一个真实用户作为收件人
    const r = await db.collection('Users').field({ openid: true }).limit(1).get()
    ctx.openid = event.openid || (r.data[0] && r.data[0].openid) || null
  }

  if (scenario === 'seats') {
    ctx.floor = Number(event.floor) || 3
  }

  if (scenario === 'rtt') {
    // 取一个文档 _id，用主键读隔离出「一次网络往返」的基线成本
    const r = await db.collection('Classrooms').field({ _id: true }).limit(1).get()
    ctx.roomId = (r.data[0] && r.data[0]._id) || null
  }

  return ctx
}

/** 场景 → 查询函数 */
const TASKS = {
  /**
   * 网络往返基线：按主键读一条文档。
   * 不经过任何筛选与排序，因此这个数字≈「一次数据库往返」的固定开销。
   * 用它减去复杂查询的耗时，就能算出「查询结构本身」贡献了多少。
   */
  rtt: ctx => async () => {
    if (!ctx.roomId) throw new Error('无可用文档样本')
    const res = await db.collection('Classrooms').doc(ctx.roomId).get()
    if (!res.data) throw new Error('文档不存在')
  },

  /** 教室列表：与 searchAvailableClassrooms 的过滤 + 排序 + 分页同构 */
  classrooms: ctx => async () => {
    const res = await db.collection('Classrooms')
      .where({ buildingBelong: ctx.building })
      .orderBy('containNumber', 'asc')
      .skip(ctx.skip)
      .limit(50)
      .get()
    if (!Array.isArray(res.data)) throw new Error('返回结构异常')
    return res.data.length
  },

  /**
   * 同样条件，但用 field() 裁掉两个状态矩阵。
   *
   * 用途：判断 classrooms 场景的耗时到底来自「查询计划（扫描/排序）」，
   * 还是来自「传输 + 反序列化整份文档」。
   * 若 slim 显著快于 classrooms，说明瓶颈是返回体积，修法是列表接口做投影；
   * 若两者接近，说明瓶颈在查询本身（索引/扫描）。
   */
  classroomsSlim: ctx => async () => {
    const res = await db.collection('Classrooms')
      .where({ buildingBelong: ctx.building })
      .field({
        classroomID: true,
        buildingBelong: true,
        floor: true,
        containNumber: true,
        roomType: true
      })
      .orderBy('containNumber', 'asc')
      .skip(ctx.skip)
      .limit(50)
      .get()
    if (!Array.isArray(res.data)) throw new Error('返回结构异常')
    return res.data.length
  },

  /** 同样条件、全字段，但去掉 orderBy：隔离排序本身的成本 */
  classroomsNoSort: ctx => async () => {
    const res = await db.collection('Classrooms')
      .where({ buildingBelong: ctx.building })
      .skip(ctx.skip)
      .limit(50)
      .get()
    if (!Array.isArray(res.data)) throw new Error('返回结构异常')
    return res.data.length
  },

  /** 单间教室详情：教室文档 + 该教室的课程 */
  classroomDetail: ctx => async () => {
    if (!ctx.classroomID) throw new Error('无可用教室样本')
    const roomRes = await db.collection('Classrooms')
      .where({ classroomID: ctx.classroomID })
      .limit(1)
      .get()
    const room = roomRes.data[0]
    if (!room) throw new Error('教室不存在')
    await db.collection('Courses')
      .where({ classroomID: ctx.classroomID })
      .limit(100)
      .get()
  },

  /** 待审核列表：与 getPendingApplications 同构（count + 分页） */
  pending: () => async () => {
    await Promise.all([
      db.collection('Applications').where({ rentalStatus: 0 }).count(),
      db.collection('Applications')
        .where({ rentalStatus: 0 })
        .orderBy('appliedAt', 'desc')
        .limit(20)
        .get()
    ])
  },

  /** 通知列表：与 getUserNotifications 同构 */
  notifications: ctx => async () => {
    if (!ctx.openid) throw new Error('无可用用户样本')
    await db.collection('Notifications')
      .where(_.or([{ targetUser: ctx.openid }, { targetUsers: ctx.openid }]))
      .orderBy('createdAt', 'desc')
      .limit(10)
      .get()
  },

  /** 座位列表：与 getAreaSeats 同构 */
  seats: ctx => async () => {
    const res = await db.collection('Seats')
      .where({ floor: ctx.floor })
      .limit(30)
      .get()
    if (!Array.isArray(res.data)) throw new Error('返回结构异常')
    return res.data.length
  },

  /** 端到端：通过 cloud.callFunction 调真实云函数（谨慎使用，并发别超过 20） */
  nested: () => async () => {
    const r = await cloud.callFunction({
      name: 'searchAvailableClassrooms',
      data: { rentDate: '2026-12-01', rentWeek: 'next', rentDayOfWeek: 0, rentLectures: [0, 1] }
    })
    if (!r || !r.result) throw new Error('云函数无返回')
  }
}

// ============================================================================
// 执行
// ============================================================================

async function runOnce({ scenario, concurrency, total, event }) {
  const ctx = await prepareContext(scenario, event)

  // 预热一次并单独记录：冷启动的影响只应体现在第一次
  let firstCallMs = null
  try {
    const t0 = nowMs()
    await TASKS[scenario](ctx)()
    firstCallMs = Math.round((nowMs() - t0) * 10) / 10
  } catch (e) {
    firstCallMs = null
  }

  const t0 = nowMs()
  const { latencies, errors } = await runConcurrently(concurrency, total, TASKS[scenario](ctx))
  const elapsedMs = Math.round(nowMs() - t0)

  const summary = summarize(latencies)
  const errorRate = latencies.length > 0 ? errors.length / latencies.length : 0

  return {
    scenario,
    concurrency,
    total,
    elapsedMs,
    throughput: elapsedMs > 0 ? Math.round((latencies.length / elapsedMs) * 1000 * 10) / 10 : null,
    firstCallMs,
    latency: summary,
    errors: { count: errors.length, rate: Math.round(errorRate * 10000) / 100, samples: errors },
    ctx: scenario === 'classrooms' ? { building: ctx.building } : undefined
  }
}

exports.main = async (event = {}) => {
  // ===== 鉴权：管理员 + 二选一开锁（与环境变量方案并存）=====
  try {
    await requireAdmin(db, event.currentUserID)
  } catch (err) {
    if (err && err.code && err.message) return err
    return fail(403, '无权限')
  }

  const flagOn = process.env.ALLOW_TEST_TOOLS === 'true'
  const confirmed = String(event.confirm || '') === 'LOAD'
  if (!flagOn && !confirmed) {
    return fail(
      403,
      'loadTest 已锁定：请设置云函数环境变量 ALLOW_TEST_TOOLS=true，' +
      '或在调用参数中传 confirm:"LOAD"'
    )
  }

  const action = event.action || 'run'
  const scenario = event.scenario || 'classrooms'

  if (!SCENARIOS.includes(scenario)) {
    return fail(400, `未知 scenario：${scenario}（可选 ${SCENARIOS.join(' / ')}）`)
  }

  try {
    if (action === 'run') {
      const concurrency = clamp(Number(event.concurrency) || 10, 1, MAX_CONCURRENCY)
      const total = clamp(Number(event.total) || concurrency * 5, 1, MAX_TOTAL)
      const result = await runOnce({ scenario, concurrency, total, event })
      return success({
        ...result,
        tip: '同一次调用内的并发；若要更高并发，请多次调用或用 action=ladder'
      })
    }

    if (action === 'ladder') {
      // 逐级加压：levels 里每一级跑一轮；受 60 秒超时限制，级别不要太多
      const levels = (Array.isArray(event.levels) ? event.levels : [10, 50, 100])
        .map(n => clamp(Number(n) || 0, 1, MAX_CONCURRENCY))
        .filter(Boolean)
      const perLevel = clamp(Number(event.perLevel) || 40, 1, 400)

      const startAt = nowMs()
      const rounds = []
      for (const c of levels) {
        // 留 8 秒余量给返回，避免被平台强杀
        if (nowMs() - startAt > 48000) {
          rounds.push({ skipped: true, concurrency: c, reason: '时间预算不足，请单独调用该级别' })
          continue
        }
        rounds.push(await runOnce({ scenario, concurrency: c, total: Math.max(c, perLevel), event }))
      }
      return success({ scenario, rounds, elapsedMs: Math.round(nowMs() - startAt) })
    }

    return fail(400, `未知 action：${action}（可选 run / ladder）`)
  } catch (err) {
    console.error('[loadTest] 失败:', err)
    return fail(500, '压测失败', err.message)
  }
}
