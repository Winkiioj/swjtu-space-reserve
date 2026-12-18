/**
 * seat-db.test.js — 并发原语单测（乐观锁 CAS / 同人互斥锁）
 *
 * 运行：node test/seat-db.test.js
 * 依赖：node:test + 本地假数据库（test/fake-db.js），不需要云端环境
 *
 * 这些用例直接对应计划 §5.6 的竞态矩阵：
 *   T1 同座同讲次并发 → 恰好 1 成功
 *   T2 同座不同讲次并发 → 全部成功且互不覆盖（无丢更新）
 *   T5 跨多讲次 → 多槽原子置位
 *   T3 同人锁 → 重叠请求被拒、不重叠放行、全有或全无
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const S = require('../cloudfunctions/seat-shared/seatConstants')
const L = require('../cloudfunctions/seat-shared/seatLogic')
const D = require('../cloudfunctions/seat-shared/seatDb')
const { createFakeDb } = require('./fake-db')

const FIELD_THIS = S.MATRIX_FIELD.this

function makeSeat(overrides = {}) {
  return Object.assign({
    _id: 'seat_1',
    seatID: '1A001',
    areaBelong: '1A',
    floor: 1,
    version: 0,
    [S.MATRIX_FIELD.this]: S.createEmptyDayMatrix(),
    [S.MATRIX_FIELD.next]: S.createEmptyDayMatrix()
  }, overrides)
}

function makeDb(seats = [makeSeat()]) {
  return createFakeDb({
    Seats: seats,
    SeatLocks: [],
    Reservations: []
  })
}

/** 生成"占用指定讲次"的 compute 函数 */
function occupyCompute(lectures) {
  return (seat) => {
    const occ = L.occupySlots(seat[FIELD_THIS], lectures)
    if (!occ.ok) return { ok: false, error: occ.error, conflictIndex: occ.conflictIndex }
    return { ok: true, data: { [FIELD_THIS]: occ.matrix } }
  }
}

// ============================================================
// CAS 基本行为
// ============================================================

test('CAS：单次占用成功，version 0 → 1', async () => {
  const db = makeDb()
  const r = await D.casUpdateSeat(db, 'seat_1', occupyCompute([2, 3]))
  assert.equal(r.ok, true)
  assert.equal(r.version, 1)

  const seat = db.__dump('Seats')[0]
  assert.equal(seat.version, 1)
  assert.deepEqual(seat[FIELD_THIS].slice(2, 4), [1, 1])
  assert.equal(L.countOccupied(seat[FIELD_THIS]), 2)
})

test('CAS：座位不存在 → seat_not_found', async () => {
  const db = makeDb()
  const r = await D.casUpdateSeat(db, 'nope', occupyCompute([0]))
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'seat_not_found')
})

test('CAS：讲次已被占用 → op_failed 且带冲突下标', async () => {
  const db = makeDb()
  await D.casUpdateSeat(db, 'seat_1', occupyCompute([2]))
  const r = await D.casUpdateSeat(db, 'seat_1', occupyCompute([2, 3]))
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'op_failed')
  assert.equal(r.conflictIndex, 2)

  const seat = db.__dump('Seats')[0]
  assert.equal(seat[FIELD_THIS][3], 0, '冲突时不得留下部分置位')
})

test('CAS：旧文档没有 version 字段也能成功（V5 兼容分支）', async () => {
  const seat = makeSeat()
  delete seat.version
  const db = makeDb([seat])

  const r = await D.casUpdateSeat(db, 'seat_1', occupyCompute([0]))
  assert.equal(r.ok, true)
  const after = db.__dump('Seats')[0]
  assert.equal(after.version, 1)
  assert.equal(after[FIELD_THIS][0], 1)
})

test('CAS：数组形状异常 → op_failed（不写入）', async () => {
  const db = makeDb([makeSeat({ [S.MATRIX_FIELD.this]: new Array(5).fill().map(() => new Array(S.SLOT_COUNT).fill(0)) })])
  const r = await D.casUpdateSeat(db, 'seat_1', occupyCompute([0]))
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'op_failed')
  const seat = db.__dump('Seats')[0]
  assert.equal(seat.version, 0, '失败不得改动 version')
})

// ============================================================
// T1：同座同讲次 20 并发 → 恰好 1 成功
// ============================================================

test('T1 同座同讲次 20 并发：恰好 1 个成功', async () => {
  const db = makeDb()
  const N = 20
  const results = await Promise.all(
    new Array(N).fill(0).map(() => D.casUpdateSeat(db, 'seat_1', occupyCompute([5])))
  )

  const okCount = results.filter(r => r.ok).length
  assert.equal(okCount, 1, `期望恰好 1 个成功，实际 ${okCount}`)

  const seat = db.__dump('Seats')[0]
  assert.equal(seat[FIELD_THIS][5], 1)
  assert.equal(L.countOccupied(seat[FIELD_THIS]), 1)
  assert.equal(seat.version, 1, '只有一个写成功，version 只能是 1')
})

// ============================================================
// T2：同座不同讲次并发 → 无丢更新
// ============================================================

test('T2 同座 13 个不同讲次并发：全部成功且互不覆盖', async () => {
  const db = makeDb()
  const lectures = Array.from({ length: S.SLOT_COUNT }, (_, i) => i)

  // 同一文档高频写入需要更多重试预算（生产默认 3 次，此处放大以验证机制本身）
  const results = await Promise.all(
    lectures.map(lec => D.casUpdateSeat(db, 'seat_1', occupyCompute([lec]), { maxRetry: 40 }))
  )

  const okCount = results.filter(r => r.ok).length
  assert.equal(okCount, S.SLOT_COUNT, `期望全部成功，实际 ${okCount}`)

  const seat = db.__dump('Seats')[0]
  assert.equal(L.countOccupied(seat[FIELD_THIS]), S.SLOT_COUNT, '所有槽位都应被占用（无丢更新）')
  assert.ok(seat[FIELD_THIS].every(v => v === 1))
})

test('T2b 若重试预算耗尽则显式失败（不静默丢失）', async () => {
  const db = makeDb()
  const lectures = Array.from({ length: S.SLOT_COUNT }, (_, i) => i)
  const results = await Promise.all(
    lectures.map(lec => D.casUpdateSeat(db, 'seat_1', occupyCompute([lec]), { maxRetry: 0 }))
  )
  const failed = results.filter(r => !r.ok)
  assert.ok(failed.length > 0, '预算为 0 时应当有请求失败')
  assert.ok(failed.every(r => r.reason === 'cas_conflict' || r.reason === 'op_failed'))
})

// ============================================================
// T5：跨多讲次 = 多槽原子置位
// ============================================================

test('T5 一次占用 5 个讲次：多槽同时置位，其余不受影响', async () => {
  const db = makeDb()
  const r = await D.casUpdateSeat(db, 'seat_1', occupyCompute([1, 2, 3, 4, 5]))
  assert.equal(r.ok, true)

  const arr = db.__dump('Seats')[0][FIELD_THIS]
  assert.deepEqual(arr.slice(1, 6), [1, 1, 1, 1, 1])
  assert.equal(arr[0], 0)
  assert.equal(arr[6], 0)
})

// ============================================================
// 同人互斥锁
// ============================================================

test('锁：同人同日同讲次第二次抢锁失败', async () => {
  const db = makeDb()
  const a = await D.acquireLocks(db, 'openid_A', '2026-11-27', [3])
  assert.equal(a.ok, true)

  const b = await D.acquireLocks(db, 'openid_A', '2026-11-27', [3])
  assert.equal(b.ok, false)
  assert.equal(b.reason, 'locked')
  assert.equal(b.lecture, 3)
})

test('锁：不同讲次互不影响', async () => {
  const db = makeDb()
  const a = await D.acquireLocks(db, 'openid_A', '2026-11-27', [3])
  const b = await D.acquireLocks(db, 'openid_A', '2026-11-27', [4])
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
})

test('锁：不同用户互不影响', async () => {
  const db = makeDb()
  const a = await D.acquireLocks(db, 'openid_A', '2026-11-27', [3])
  const b = await D.acquireLocks(db, 'openid_B', '2026-11-27', [3])
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
})

test('锁：全有或全无——部分失败要回滚已抢到的锁', async () => {
  const db = makeDb()
  // 预先占住讲次 7
  const pre = await D.acquireLocks(db, 'openid_A', '2026-11-27', [7])
  assert.equal(pre.ok, true)

  // 再抢 [6,7]：6 能抢到，7 冲突 → 必须把 6 释放
  const r = await D.acquireLocks(db, 'openid_A', '2026-11-27', [6, 7])
  assert.equal(r.ok, false)
  assert.equal(r.lecture, 7)

  const locks = db.__dump('SeatLocks')
  const ids = locks.map(l => l._id).sort()
  assert.deepEqual(ids, [D.lockId('openid_A', '2026-11-27', 7)], '只应保留预先占住的 7')
})

test('锁：释放后可再次获取（幂等释放）', async () => {
  const db = makeDb()
  const a = await D.acquireLocks(db, 'openid_A', '2026-11-27', [1, 2])
  assert.equal(a.ok, true)
  await D.releaseLocks(db, a.acquired)
  await D.releaseLocks(db, a.acquired) // 重复释放不应报错

  const b = await D.acquireLocks(db, 'openid_A', '2026-11-27', [1, 2])
  assert.equal(b.ok, true)
})

test('锁：过期残留（超过 TTL）可被回收', async () => {
  const db = createFakeDb({
    Seats: [makeSeat()],
    // 10 分钟前的锁，TTL 默认 2 分钟
    SeatLocks: [{ _id: D.lockId('openid_A', '2026-11-27', 3), openid: 'openid_A', date: '2026-11-27', lecture: 3, ts: Date.now() - 10 * 60 * 1000 }],
    Reservations: []
  })

  const r = await D.acquireLocks(db, 'openid_A', '2026-11-27', [3])
  assert.equal(r.ok, true, '过期锁应被回收后重新获得')
})

test('锁：cleanStaleLocks 清理过期锁', async () => {
  const now = Date.now()
  const db = createFakeDb({
    Seats: [makeSeat()],
    SeatLocks: [
      { _id: 'old_1', ts: now - 10 * 60 * 1000 },
      { _id: 'fresh_1', ts: now }
    ],
    Reservations: []
  })
  const removed = await D.cleanStaleLocks(db)
  assert.equal(removed, 1)
  assert.deepEqual(db.__dump('SeatLocks').map(l => l._id), ['fresh_1'])
})

// ============================================================
// 预约状态迁移 CAS
// ============================================================

test('状态迁移：只有第一次成功，第二次 status_conflict', async () => {
  const db = createFakeDb({
    Seats: [makeSeat()],
    SeatLocks: [],
    Reservations: [{ _id: 'r1', status: S.RESERVATION_STATUS.ACTIVE, lectures: [1] }]
  })

  const a = await D.casReservationStatus(db, 'r1', S.RESERVATION_STATUS.ACTIVE, S.RESERVATION_STATUS.CANCELLED)
  assert.equal(a.ok, true)

  const b = await D.casReservationStatus(db, 'r1', S.RESERVATION_STATUS.ACTIVE, S.RESERVATION_STATUS.EXPIRED)
  assert.equal(b.ok, false)
  assert.equal(b.reason, 'status_conflict')

  const doc = db.__dump('Reservations')[0]
  assert.equal(doc.status, S.RESERVATION_STATUS.CANCELLED, '不得被后一次覆盖')
})

test('状态迁移：取消与过期并发，只有一个生效', async () => {
  const db = createFakeDb({
    Seats: [makeSeat()],
    SeatLocks: [],
    Reservations: [{ _id: 'r1', status: S.RESERVATION_STATUS.ACTIVE, lectures: [1] }]
  })

  const results = await Promise.all([
    D.casReservationStatus(db, 'r1', S.RESERVATION_STATUS.ACTIVE, S.RESERVATION_STATUS.CANCELLED),
    D.casReservationStatus(db, 'r1', S.RESERVATION_STATUS.ACTIVE, S.RESERVATION_STATUS.EXPIRED)
  ])

  assert.equal(results.filter(r => r.ok).length, 1, '恰好一个成功')
  const status = db.__dump('Reservations')[0].status
  assert.ok([S.RESERVATION_STATUS.CANCELLED, S.RESERVATION_STATUS.EXPIRED].includes(status))
})

// ============================================================
// 分页
// ============================================================

test('getAllDocs：突破单次 100 条上限（250 条全量返回）', async () => {
  const seats = []
  for (let i = 0; i < 250; i++) {
    seats.push(makeSeat({ _id: `s_${i}`, seatID: `1A${String(i).padStart(3, '0')}` }))
  }
  const db = createFakeDb({ Seats: seats, SeatLocks: [], Reservations: [] })

  // 先证明单次 get 会被 limit 截断
  const oneShot = await db.collection('Seats').limit(100).get()
  assert.equal(oneShot.data.length, 100)

  // 分页后应拿到全部
  const all = await D.getAllDocs(db, 'Seats')
  assert.equal(all.length, 250)
})

test('getAllDocs：条件过滤 + 分页组合', async () => {
  const seats = []
  for (let i = 0; i < 150; i++) {
    seats.push(makeSeat({ _id: `s_${i}`, seatID: `1A${String(i).padStart(3, '0')}`, floor: i < 100 ? 1 : 2 }))
  }
  const db = createFakeDb({ Seats: seats, SeatLocks: [], Reservations: [] })
  const floor2 = await D.getAllDocs(db, 'Seats', { floor: 2 })
  assert.equal(floor2.length, 50)
})
