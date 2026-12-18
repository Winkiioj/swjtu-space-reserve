/**
 * seatTestRunner — 座位模块测试运行器（开发/测试专用，勿部署生产）
 *
 * P0 用途：验证并发方案依赖的平台假设（实施计划 §5.5）
 * 后续用途（P4）：suites = integration / concurrency
 *
 * 安全说明：
 *   - 仅用于开发与测试环境；必须传 confirm: true
 *   - 只操作独立探针集合 SeatProbes，**绝不读写 Seats / Reservations / Classrooms**
 *
 * 调用示例：
 *   ① 开发者工具 → 云函数测试面板（可验 V1/V2/V4/V5，V3 无法判定）：
 *      { "suite": "platform", "confirm": true }
 *   ② 小程序端（V3 必须这样调，因为需要微信上下文）：
 *      wx.cloud.callFunction({ name:'seatTestRunner', data:{ suite:'platform', confirm:true } })
 */

const cloud = require('wx-server-sdk')

let S = null
let L = null
let D = null
try {
  S = require('./seatConstants')
  L = require('./seatLogic')
  D = require('./seatDb')
} catch (err) {
  console.error('[seatTestRunner] 共享模块缺失，请先执行 sync-seat-shared')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const PROBE = 'SeatProbes'

/**
 * 运行参数：可在 event 中覆盖。
 * 默认值刻意压小，使单次调用能在平台默认 3 秒超时内完成；
 * 需要更大压力时用 event 调大，或按 only 分片执行。
 */
const RUN_OPTS = {
  v1Concurrency: 20, // V1 并发请求数
  v4Docs: 120,       // V4 插入文档数（>100 即可探测到 100 条上限）
  v4Batch: 30        // V4 每批并发写入数
}

// ============================================================
// 探针集合：微信云开发要求集合先存在，这里自动创建并容错
// ============================================================

function isCollectionMissing(err) {
  const msg = (err && (err.message || err.errMsg || String(err))) || ''
  return msg.includes('502005') || msg.includes('not exists') || msg.includes('ResourceNotFound')
}

/**
 * 确保探针集合可用；返回 { ok, created, error }
 */
async function ensureProbeCollection() {
  try {
    await db.collection(PROBE).limit(1).get()
    return { ok: true, created: false }
  } catch (e) {
    if (!isCollectionMissing(e)) return { ok: false, created: false, error: e.message || String(e) }

    // 尝试自动创建
    let createError = null
    try {
      if (typeof db.createCollection === 'function') {
        await db.createCollection(PROBE)
      } else {
        createError = '当前 wx-server-sdk 不支持 db.createCollection'
      }
    } catch (ce) {
      const m = ce.message || String(ce)
      // 已存在（并发创建）不算错误
      if (!/already exist|已存在|-502002/i.test(m)) createError = m
    }

    // 再探一次
    try {
      await db.collection(PROBE).limit(1).get()
      return { ok: true, created: true }
    } catch (e2) {
      return {
        ok: false,
        created: false,
        error: createError || e2.message || String(e2),
        hint: `请在「云开发控制台 → 数据库」手工创建集合 ${PROBE}（权限建议：仅创建者可读写），然后重试`
      }
    }
  }
}

async function dropProbes() {
  let total = 0
  while (true) {
    const res = await db.collection(PROBE).limit(100).get()
    if (res.data.length === 0) break
    const ids = res.data.map(d => d._id)
    await db.collection(PROBE).where({ _id: _.in(ids) }).remove()
    total += ids.length
  }
  return total
}

// ============================================================
// V1：where + update 的条件求值与写入是否原子（CAS 的地基）
// ============================================================

async function verifyV1() {
  const N = RUN_OPTS.v1Concurrency
  await db.collection(PROBE).add({ data: { _id: 'v1', version: 0, n: 0, tag: 'v1' } })

  const tasks = []
  for (let i = 0; i < N; i++) {
    tasks.push((async () => {
      const cur = await db.collection(PROBE).doc('v1').get()
      const v = cur.data.version
      const r = await db.collection(PROBE)
        .where({ _id: 'v1', version: v })
        .update({ data: { version: v + 1, n: _.inc(1), updatedAt: Date.now() } })
      return r.stats.updated
    })())
  }
  const rets = await Promise.all(tasks)
  const wins = rets.reduce((a, b) => a + b, 0)
  const fin = await db.collection(PROBE).doc('v1').get()

  return {
    assumption: 'where({_id, version}) + update 的条件求值与写入原子',
    pass: wins === 1,
    detail: {
      concurrentRequests: N,
      updatedSum: wins,
      expected: 1,
      finalVersion: fin.data.version,
      finalN: fin.data.n
    },
    ifFail: '乐观锁不成立 → 退回「事务 + 修好 rollback + 重试」方案'
  }
}

// ============================================================
// V2：固定 _id 的 add 在重复时是否抛错（SeatLocks 的地基）
// ============================================================

async function verifyV2() {
  let firstError = null
  try {
    await db.collection(PROBE).add({ data: { _id: 'v2', x: 1, tag: 'v2' } })
  } catch (e) {
    firstError = e.message || String(e)
  }

  let secondThrew = false
  let secondError = null
  try {
    await db.collection(PROBE).add({ data: { _id: 'v2', x: 2, tag: 'v2' } })
  } catch (e) {
    secondThrew = true
    secondError = e.errCode || e.code || e.message || String(e)
  }

  let value = null
  try {
    const doc = await db.collection(PROBE).doc('v2').get()
    value = doc.data.x
  } catch (e) { /* ignore */ }

  return {
    assumption: '固定 _id 的 add 重复时抛错（而非静默覆盖）',
    pass: firstError === null && secondThrew,
    detail: {
      firstAddError: firstError,
      secondAddThrew: secondThrew,
      secondAddError: secondError,
      storedValue: value,
      expectStoredValue: 1
    },
    ifFail: '改用日期级锁 + 重试，或依赖 Reservations 唯一索引'
  }
}

// ============================================================
// V3：云函数间 cloud.callFunction 是否透传微信上下文
//   注：仅在「小程序端发起」时才有 OPENID；控制台测试面板调用时无法判定
// ============================================================

async function verifyV3() {
  const outer = cloud.getWXContext()
  let inner = null
  let callError = null
  try {
    const r = await cloud.callFunction({
      name: 'seatTestRunner',
      data: { suite: 'platform', echoContext: true, confirm: true }
    })
    inner = r.result && r.result.ctx
  } catch (e) {
    callError = e.message || String(e)
  }

  const hasOuterOpenid = !!outer.OPENID
  if (!hasOuterOpenid) {
    return {
      assumption: '云函数间 cloud.callFunction 会透传微信上下文（OPENID）',
      pass: null,
      inconclusive: true,
      reason: '本次调用无微信上下文（OPENID 为空）：从「开发者工具 → 云函数测试面板」调用时必然如此。请从小程序端调用后再判定',
      detail: { outer: { OPENID: outer.OPENID || null, SOURCE: outer.SOURCE }, inner, callError },
      ifFail: '并发测试主通道改为「客户端并发调用」，不再依赖上下文透传'
    }
  }

  const same = !!(inner && inner.OPENID && outer.OPENID === inner.OPENID)
  return {
    assumption: '云函数间 cloud.callFunction 会透传微信上下文（OPENID）',
    pass: same,
    detail: {
      outer: { OPENID: outer.OPENID, FROM_OPENID: outer.FROM_OPENID, SOURCE: outer.SOURCE },
      inner,
      callError
    },
    ifFail: '并发测试主通道改为「客户端并发调用」，不再依赖上下文透传'
  }
}

// ============================================================
// V4：单次 .get() 的默认返回条数上限（分页改造的依据）
// ============================================================

async function verifyV4() {
  const TOTAL = RUN_OPTS.v4Docs
  const docs = []
  for (let i = 0; i < TOTAL; i++) {
    docs.push({ _id: `v4_${String(i).padStart(3, '0')}`, tag: 'v4', i })
  }
  const batch = RUN_OPTS.v4Batch
  for (let i = 0; i < docs.length; i += batch) {
    await Promise.all(docs.slice(i, i + batch).map(d => db.collection(PROBE).add({ data: d })))
  }

  const r = await db.collection(PROBE).where({ tag: 'v4' }).get()
  const counted = await db.collection(PROBE).where({ tag: 'v4' }).count()

  return {
    assumption: '单次 .get() 存在默认返回条数上限',
    pass: true,
    telemetryOnly: true, // 本条只求"测出真值"，不参与通过与否
    detail: {
      inserted: TOTAL,
      rowsReturnedWithoutLimit: r.data.length,
      countTotal: counted.total,
      deduction: r.data.length < TOTAL
        ? `默认上限为 ${r.data.length} 条 → 所有集合查询必须显式分页`
        : '未观测到截断（上限 ≥ 300）→ 仍需分页以防未来扩容'
    }
  }
}

// ============================================================
// V5：_.exists(false) 与 _.or 组合在条件中的语义（version 兼容的依据）
// ============================================================

async function verifyV5() {
  await db.collection(PROBE).add({ data: { _id: 'v5a', tag: 'v5' } }) // 故意不带 version

  const qExistsFalse = await db.collection(PROBE)
    .where({ _id: 'v5a', version: _.exists(false) })
    .get()

  const qZero = await db.collection(PROBE)
    .where({ _id: 'v5a', version: 0 })
    .get()

  let qOr = null
  let qOrError = null
  try {
    qOr = await db.collection(PROBE)
      .where(_.and([
        { _id: 'v5a' },
        _.or([{ version: 0 }, { version: _.exists(false) }])
      ]))
      .get()
  } catch (e) {
    qOrError = e.message || String(e)
  }

  const existsFalseWorks = qExistsFalse.data.length === 1
  const orWorks = !!qOr && qOr.data.length === 1
  return {
    assumption: '_.exists(false) 能匹配"字段缺失"，且可与 _.or 组合用于 CAS 兼容',
    pass: existsFalseWorks && orWorks,
    detail: {
      matchExistsFalse: qExistsFalse.data.length,
      matchVersionZero: qZero.data.length,
      matchOrCombined: qOr ? qOr.data.length : null,
      orError: qOrError
    },
    ifFail: '先执行 seatRepair 为全部座位补齐 version:0，再上线 CAS 代码（不使用 exists 兼容）'
  }
}

// ============================================================
// 入口
// ============================================================

exports.main = async (event) => {
  const { suite = 'platform', confirm = false, only = null, cleanup = true, echoContext = false } = event

  // 允许按需调大压力（默认值已压到 3 秒内可完成）
  if (Number.isInteger(event.v1Concurrency) && event.v1Concurrency > 0) {
    RUN_OPTS.v1Concurrency = event.v1Concurrency
  }
  if (Number.isInteger(event.v4Docs) && event.v4Docs > 0) RUN_OPTS.v4Docs = event.v4Docs
  if (Number.isInteger(event.v4Batch) && event.v4Batch > 0) RUN_OPTS.v4Batch = event.v4Batch

  // 内部回调用途（V3）
  if (echoContext) {
    const ctx = cloud.getWXContext()
    return {
      code: 0,
      ctx: {
        OPENID: ctx.OPENID || null,
        FROM_OPENID: ctx.FROM_OPENID || null,
        FROM_OPENID_TYPE: ctx.FROM_OPENID_TYPE || null,
        SOURCE: ctx.SOURCE || null
      }
    }
  }

  if (!confirm) {
    return { code: 400, message: '开发工具调用必须传 confirm: true', data: null }
  }
  if (suite !== 'platform') {
    return await runSuite(suite, event)
  }

  const callerCtx = cloud.getWXContext()
  const startedAt = Date.now()

  // 集合准备（自动创建探针集合）
  const probe = await ensureProbeCollection()
  if (!probe.ok) {
    return {
      code: 500,
      message: '探针集合不可用，无法执行验证',
      data: {
        collectionError: probe.error,
        hint: probe.hint,
        callerOpenid: callerCtx.OPENID || null
      }
    }
  }

  const results = []
  const errors = []

  const plan = [
    ['V1', verifyV1],
    ['V2', verifyV2],
    ['V3', verifyV3],
    ['V4', verifyV4],
    ['V5', verifyV5]
  ]

  try { await dropProbes() } catch (e) { errors.push({ step: 'dropProbes', error: e.message }) }

  for (const [name, fn] of plan) {
    if (Array.isArray(only) && only.length > 0 && !only.includes(name)) continue
    try {
      const t0 = Date.now()
      const r = await fn()
      results.push({ id: name, ...r, ms: Date.now() - t0 })
    } catch (e) {
      const msg = e.message || String(e)
      errors.push({ step: name, error: msg })
      results.push({ id: name, pass: false, error: msg })
    }
  }

  let cleaned = 0
  if (cleanup) {
    try { cleaned = await dropProbes() } catch (e) { errors.push({ step: 'cleanup', error: e.message }) }
  }

  const judged = results.filter(r => !r.inconclusive && !r.telemetryOnly)
  const failed = judged.filter(r => r.pass === false)

  return {
    code: 0,
    message: failed.length === 0
      ? (results.some(r => r.inconclusive) ? '已判定项全部成立（有 1 项因无微信上下文无法判定）' : '全部假设成立')
      : `有 ${failed.length} 项假设不成立`,
    data: {
      callerOpenid: callerCtx.OPENID || null,
      probeCollectionCreated: probe.created,
      durationMs: Date.now() - startedAt,
      results,
      failedIds: failed.map(r => r.id),
      inconclusiveIds: results.filter(r => r.inconclusive).map(r => r.id),
      probesCleaned: cleaned,
      errors: errors.length ? errors : undefined
    }
  }
}

// ============================================================
// 并发套件（P3 交付）：直接验证 seatDb 的 CAS / 锁原语在真实数据库上的行为
// 只操作探针集合 SeatProbes 与 SeatLocks，不触碰 Seats / Reservations
// ============================================================

async function runSuite(suite, event) {
  if (!S || !L || !D) {
    return {
      code: 500,
      message: '服务未就绪：缺少 seatConstants/seatLogic/seatDb，请运行 sync-seat-shared 后重新部署',
      data: null
    }
  }

  const probe = await ensureProbeCollection()
  if (!probe.ok) {
    return {
      code: 500,
      message: '探针集合不可用，无法执行验证',
      data: { collectionError: probe.error, hint: probe.hint }
    }
  }

  const startedAt = Date.now()
  let result = null
  try {
    if (suite === 'cas') result = await suiteCas(event)
    else if (suite === 'locks') result = await suiteLocks(event)
    else if (suite === 'reservation') result = await suiteReservation()
    else {
      return {
        code: 400,
        message: `未知 suite: ${suite}（可用：platform / cas / locks / reservation）`,
        data: null
      }
    }
  } catch (err) {
    return { code: 500, message: `suite ${suite} 执行异常`, data: { error: err.message } }
  } finally {
    if (event.cleanup !== false) {
      try { await dropProbes() } catch (e) { /* ignore */ }
    }
  }

  return {
    code: 0,
    message: result.pass ? `suite ${suite} 全部通过` : `suite ${suite} 存在失败项`,
    data: Object.assign({ suite, durationMs: Date.now() - startedAt }, result)
  }
}

/** 在探针集合里重建一个座位文档 */
async function resetProbeSeat(seatId, field) {
  try { await db.collection(PROBE).doc(seatId).remove() } catch (e) { /* ignore */ }
  await db.collection(PROBE).add({
    data: { _id: seatId, version: 0, [field]: S.createEmptyDayMatrix(), tag: 'cas' }
  })
}

async function suiteCas(event) {
  const seatId = 'cas_seat'
  const FIELD = 'matrix'
  const N = Number.isInteger(event.concurrency) ? Math.min(event.concurrency, 50) : 20

  const occupy = (lectures) => (doc) => {
    const occ = L.occupySlots(doc[FIELD], lectures)
    if (!occ.ok) return { ok: false, error: occ.error, conflictIndex: occ.conflictIndex }
    return { ok: true, data: { [FIELD]: occ.matrix } }
  }

  // ---- T1：同座同讲次 N 并发 → 恰好 1 成功 ----
  await resetProbeSeat(seatId, FIELD)
  const r1 = await Promise.all(
    new Array(N).fill(0).map(() => D.casUpdateSeat(db, seatId, occupy([5]), { collection: PROBE }))
  )
  const ok1 = r1.filter(r => r.ok).length
  const d1 = (await db.collection(PROBE).doc(seatId).get()).data
  const t1 = {
    pass: ok1 === 1 && d1[FIELD][5] === 1 && d1.version === 1,
    concurrent: N,
    okCount: ok1,
    finalVersion: d1.version,
    occupiedSlots: L.countOccupied(d1[FIELD])
  }

  // ---- T2：同座 SLOT_COUNT 个不同讲次并发 → 全部成功且无丢更新 ----
  await resetProbeSeat(seatId, FIELD)
  const lectures = Array.from({ length: S.SLOT_COUNT }, (_, i) => i)
  const r2 = await Promise.all(
    lectures.map(lec => D.casUpdateSeat(db, seatId, occupy([lec]), { collection: PROBE, maxRetry: 40 }))
  )
  const ok2 = r2.filter(r => r.ok).length
  const d2 = (await db.collection(PROBE).doc(seatId).get()).data
  const occupied2 = L.countOccupied(d2[FIELD])
  const t2 = {
    pass: ok2 === S.SLOT_COUNT && occupied2 === S.SLOT_COUNT,
    okCount: ok2,
    expected: S.SLOT_COUNT,
    occupiedSlots: occupied2,
    note: '若 occupiedSlots < 期望，说明存在丢更新'
  }

  // ---- T5：跨 5 讲次一次占用 → 多槽原子置位 ----
  await resetProbeSeat(seatId, FIELD)
  const r5 = await D.casUpdateSeat(db, seatId, occupy([1, 2, 3, 4, 5]), { collection: PROBE })
  const d5 = (await db.collection(PROBE).doc(seatId).get()).data
  const t5 = {
    pass: r5.ok === true && L.countOccupied(d5[FIELD]) === 5 && d5[FIELD][0] === 0 && d5[FIELD][6] === 0,
    occupiedSlots: L.countOccupied(d5[FIELD])
  }

  // ---- 兼容：旧文档缺 version 字段仍可 CAS（V5 兼容分支）----
  await resetProbeSeat(seatId, FIELD)
  await db.collection(PROBE).doc(seatId).update({ data: { version: _.remove() } })
  const r6 = await D.casUpdateSeat(db, seatId, occupy([0]), { collection: PROBE })
  const d6 = (await db.collection(PROBE).doc(seatId).get()).data
  const t6 = {
    pass: r6.ok === true && Number.isInteger(d6.version) && d6[FIELD][0] === 1,
    versionAfter: d6.version,
    note: '验证 _.or([{version:v},{version:_.exists(false)}]) 兼容分支'
  }

  const cases = { T1_same_slot: t1, T2_distinct_slots: t2, T5_multi_slot: t5, legacy_no_version: t6 }
  return {
    pass: Object.values(cases).every(c => c.pass === true),
    cases
  }
}

async function suiteLocks() {
  const prefix = `__t${Date.now()}`
  const date = '2099-01-01'
  const u1 = `${prefix}_u1`
  const u2 = `${prefix}_u2`

  // ---- 同人同讲次第二次抢锁失败 ----
  const a = await D.acquireLocks(db, u1, date, [3])
  const b = await D.acquireLocks(db, u1, date, [3])
  const sameLecture = { pass: a.ok === true && b.ok === false, second: b.reason }

  // ---- 不同讲次放行 ----
  const c = await D.acquireLocks(db, u1, date, [4])
  const diffLecture = { pass: c.ok === true }

  // ---- 全有或全无：预先占住 7，再抢 [6,7] 应失败且释放 6 ----
  const pre = await D.acquireLocks(db, u2, date, [7])
  const combo = await D.acquireLocks(db, u2, date, [6, 7])
  const locks = await db.collection('SeatLocks').where({ openid: u2 }).get()
  const remaining = locks.data.map(x => x.lecture).sort((x, y) => x - y)
  const allOrNothing = {
    pass: pre.ok === true && combo.ok === false && remaining.length === 1 && remaining[0] === 7,
    remainingLectures: remaining
  }

  // 清理本次测试创建的锁
  try {
    await db.collection('SeatLocks').where({ openid: _.in([u1, u2]) }).remove()
  } catch (e) { /* ignore */ }

  const cases = { same_lecture_blocked: sameLecture, different_lecture_allowed: diffLecture, all_or_nothing: allOrNothing }
  return { pass: Object.values(cases).every(c => c.pass === true), cases }
}

async function suiteReservation() {
  const id = 'res_status'
  try { await db.collection(PROBE).doc(id).remove() } catch (e) { /* ignore */ }
  await db.collection(PROBE).add({
    data: { _id: id, status: S.RESERVATION_STATUS.ACTIVE, tag: 'res' }
  })

  const results = await Promise.all([
    D.casReservationStatus(db, id, S.RESERVATION_STATUS.ACTIVE, S.RESERVATION_STATUS.CANCELLED, {}, { collection: PROBE }),
    D.casReservationStatus(db, id, S.RESERVATION_STATUS.ACTIVE, S.RESERVATION_STATUS.EXPIRED, {}, { collection: PROBE })
  ])
  const okCount = results.filter(r => r.ok).length
  const doc = (await db.collection(PROBE).doc(id).get()).data

  const cases = {
    concurrent_transition: {
      pass: okCount === 1,
      okCount,
      finalStatus: doc.status,
      note: '取消与过期并发，只应有一个生效'
    }
  }
  return { pass: Object.values(cases).every(c => c.pass === true), cases }
}
