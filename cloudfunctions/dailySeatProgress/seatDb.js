/**
 * seatDb.js — 座位模块的数据库原语（乐观锁 CAS / 同人互斥锁 / 分页）
 *
 * 为什么不放在 seatLogic：
 *   seatLogic 是纯函数（无副作用），本文件需要 db 实例，但**不直接 require wx-server-sdk**，
 *   而是由调用方把 db 传进来 —— 这样可以在本地用假 db 做单元测试。
 *
 * 平台依据（P0 实测，见实施计划 §5.5）：
 *   V1 ✅ where({_id, version}) + update 的条件求值与写入是原子的 → 乐观锁成立
 *   V2 ✅ 固定 _id 的 add 重复时抛错（-502001）→ 可用作原子锁
 *   V4 📏 单次 .get() 默认上限 100 条 → 全部分页
 *   V5 ✅ _.exists(false) 可匹配"字段缺失"；且 where({version:0}) **匹配不到**缺字段文档
 *        → CAS 条件必须带 _.exists(false) 兼容分支，否则旧文档永远冲突
 *
 * 版本：v1.0
 */

const S = require('./seatConstants')

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 分页拉取全部匹配文档（突破单次 100 条上限）
 */
async function getAllDocs(db, collection, query = {}, pageSize = 100) {
  const all = []
  let skip = 0
  while (true) {
    const res = await db.collection(collection).where(query).skip(skip).limit(pageSize).get()
    all.push(...res.data)
    if (res.data.length < pageSize) break
    skip += pageSize
  }
  return all
}

/**
 * 构造"版本匹配"的更新条件
 *
 * 关键：必须同时匹配 `version: v` 与 `version 字段不存在`，
 * 否则上线初期所有没有 version 的旧文档都会判为冲突（V5 实测 via matchVersionZero=0）。
 */
function versionCondition(db, seatId, v) {
  const _ = db.command
  return _.and([
    { _id: seatId },
    _.or([{ version: v }, { version: _.exists(false) }])
  ])
}

/**
 * 座位文档的乐观锁更新（CAS）
 *
 * @param {Object} db
 * @param {string} seatId
 * @param {(seat:Object)=>({ok:boolean, data?:Object, error?:string, conflictIndex?:number})} compute
 *        纯函数：给定当前座位文档，返回要写入的字段（data）或失败原因
 * @param {Object} [opts] { maxRetry=3, delays=[20,50,100] }
 * @returns {Promise<{ok:boolean, reason?:string, version?:number, error?:string, conflictIndex?:number}>}
 *          reason: 'seat_not_found' | 'op_failed' | 'cas_conflict'
 */
async function casUpdateSeat(db, seatId, compute, opts = {}) {
  const maxRetry = Number.isInteger(opts.maxRetry) ? opts.maxRetry : S.CAS_MAX_RETRY
  const delays = Array.isArray(opts.delays) ? opts.delays : S.CAS_RETRY_DELAYS_MS
  const coll = opts.collection || 'Seats' // 允许指向探针集合，便于测试而不污染真实数据

  for (let attempt = 0; attempt <= maxRetry; attempt++) {
    let seat = null
    try {
      const res = await db.collection(coll).doc(seatId).get()
      seat = res && res.data
    } catch (e) {
      seat = null
    }
    if (!seat) return { ok: false, reason: 'seat_not_found' }

    const computed = compute(seat)
    if (!computed || computed.ok !== true) {
      return {
        ok: false,
        reason: 'op_failed',
        error: computed && computed.error,
        conflictIndex: computed && computed.conflictIndex
      }
    }

    const v = Number.isInteger(seat.version) ? seat.version : 0
    const data = Object.assign({}, computed.data, { version: v + 1, updatedAt: Date.now() })

    let updated = 0
    try {
      const res = await db.collection(coll).where(versionCondition(db, seatId, v)).update({ data })
      updated = (res && res.stats && res.stats.updated) || 0
    } catch (e) {
      // 条件更新异常按冲突处理，走重试
      updated = 0
    }

    if (updated === 1) return { ok: true, version: v + 1, seat, data: computed.data, matrix: computed.data }

    if (attempt < maxRetry) {
      await sleep(delays[Math.min(attempt, delays.length - 1)] || 20)
    }
  }

  return { ok: false, reason: 'cas_conflict' }
}

// ============================================================
// 同人互斥锁（SeatLocks）
// ============================================================

function lockId(openid, date, lecture) {
  return `${openid}_${date}_${lecture}`
}

/**
 * 批量抢讲次级锁（全有或全无）
 *
 * 语义：同一用户同一日期同一讲次，同一时刻只允许一个占座流程持有。
 * 这样可把"同人重叠判定"从读-判-写变成原子操作（解决竞态 C2）。
 *
 * @returns {Promise<{ok:boolean, acquired?:string[], reason?:string, lecture?:number}>}
 */
async function acquireLocks(db, openid, date, lectures, ttlMs = S.SEAT_LOCK_TTL_MS) {
  const acquired = []
  const now = Date.now()

  for (const lecture of lectures) {
    const id = lockId(openid, date, lecture)
    try {
      await db.collection('SeatLocks').add({
        data: { _id: id, openid, date, lecture, ts: now }
      })
      acquired.push(id)
      continue
    } catch (e) {
      // 已存在：判断是否过期残留（进程崩溃留下的锁）
      let stale = false
      try {
        const cur = await db.collection('SeatLocks').doc(id).get()
        const ts = cur && cur.data && cur.data.ts
        if (typeof ts === 'number' && now - ts > ttlMs) {
          await db.collection('SeatLocks').doc(id).remove()
          await db.collection('SeatLocks').add({
            data: { _id: id, openid, date, lecture, ts: now }
          })
          acquired.push(id)
          stale = true
        }
      } catch (inner) {
        stale = false
      }
      if (stale) continue

      // 真实冲突：回滚已抢到的锁
      await releaseLocks(db, acquired)
      return { ok: false, reason: 'locked', lecture }
    }
  }

  return { ok: true, acquired }
}

/** 释放锁（幂等，失败忽略） */
async function releaseLocks(db, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return
  for (const id of ids) {
    try {
      await db.collection('SeatLocks').doc(id).remove()
    } catch (e) {
      // 忽略：锁可能已被 TTL 清理
    }
  }
}

/** 清理过期锁（定时任务或工具调用） */
async function cleanStaleLocks(db, ttlMs = S.SEAT_LOCK_TTL_MS) {
  const all = await getAllDocs(db, 'SeatLocks')
  const now = Date.now()
  let removed = 0
  for (const l of all) {
    if (typeof l.ts !== 'number' || now - l.ts > ttlMs) {
      try {
        await db.collection('SeatLocks').doc(l._id).remove()
        removed++
      } catch (e) { /* ignore */ }
    }
  }
  return removed
}

// ============================================================
// 预约状态迁移（CAS）
// ============================================================

/**
 * 状态迁移：只有当前状态等于 fromStatus 时才改为 toStatus
 *
 * 用于让"取消 / 过期 / 轮转"三条路径竞争同一条预约时只有一个能成功，
 * 避免"已取消 → 已过期"之类的状态倒流（竞态 C3/C4/C5）。
 *
 * @returns {Promise<{ok:boolean, reason?:string}>}  reason: 'status_conflict'
 */
async function casReservationStatus(db, reservationId, fromStatus, toStatus, extra = {}, opts = {}) {
  const _ = db.command
  const coll = opts.collection || 'Reservations'
  let updated = 0
  try {
    const res = await db.collection(coll)
      .where(_.and([{ _id: reservationId }, { status: fromStatus }]))
      .update({ data: Object.assign({ status: toStatus, updatedAt: Date.now() }, extra) })
    updated = (res && res.stats && res.stats.updated) || 0
  } catch (e) {
    updated = 0
  }
  return updated === 1 ? { ok: true } : { ok: false, reason: 'status_conflict' }
}

// ============================================================
// 并发工具
// ============================================================

/** 以固定并发度执行任务（避免串行超时，也避免一次性打爆连接） */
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

// ============================================================
// 管理员校验（会话 openid）
// ============================================================

/**
 * 校验调用方是否为管理员
 *
 * 规则（重要）：
 *   - **有微信上下文**（openid 存在）→ 必须是 Users 中 identity === 'admin' 的用户
 *     · 小程序端调用一定带 openid，因此这能真正挡住越权调用
 *   - **无微信上下文** → 放行，但返回 mode:'no-context'
 *     · 定时触发器、开发者工具"云函数测试面板"都不带 openid
 *     · 若此处拒绝，定时任务会直接失效，也无法在控制台调试
 *
 * @returns {Promise<{ok:boolean, mode:'admin'|'no-context'|'denied'|'error', user?:Object, error?:string}>}
 */
async function checkAdminByOpenid(db, openid) {
  if (!openid) return { ok: true, mode: 'no-context' }
  try {
    const res = await db.collection('Users')
      .where({ openid, identity: 'admin' })
      .limit(1)
      .get()
    if (res.data && res.data.length > 0) {
      return { ok: true, mode: 'admin', user: res.data[0] }
    }
    return { ok: false, mode: 'denied' }
  } catch (e) {
    return { ok: false, mode: 'error', error: e.message }
  }
}

module.exports = {
  sleep,
  getAllDocs,
  versionCondition,
  casUpdateSeat,
  lockId,
  acquireLocks,
  releaseLocks,
  cleanStaleLocks,
  casReservationStatus,
  runWithConcurrency,
  checkAdminByOpenid
}
