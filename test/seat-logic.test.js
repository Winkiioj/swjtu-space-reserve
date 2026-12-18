/**
 * seat-logic.test.js — 座位模块纯函数单测（L1）
 *
 * 运行：node --test test/
 * 依赖：仅 Node 内置（node:test / node:assert），不引入任何第三方包
 *
 * 覆盖：
 *   - 派生常量与既有硬编码表的一致性（回归保护，防止重构改动时间语义）
 *   - 一天数组的契约（长度 / 取值 / 不可变性）
 *   - 时区与跨天（BUG-01 的回归用例，全部用本地时间构造，与运行机器时区无关）
 *   - 座位标识解析（支持楼层 ≥ 10）
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const C = require('../cloudfunctions/seat-shared/seatConstants')
const L = require('../cloudfunctions/seat-shared/seatLogic')

// 本地时间构造（避免时区依赖）：new Date(y, m0, d, h, min)
const at = (y, m0, d, h, min) => new Date(y, m0, d, h, min, 0, 0)

// ============================================================
// 1. 常量派生一致性
// ============================================================

test('SLOT_COUNT 由节次数组派生，且当前为 13', () => {
  assert.equal(C.SLOT_COUNT, C.LECTURE_TIMES.length)
  assert.equal(C.SLOT_COUNT, 13)
})

test('派生的开始时刻与既有 occupySeat 硬编码表逐项一致', () => {
  // 来源：cloudfunctions/occupySeat/index.js:6-20（改造前的 LECTURE_START_MINUTES）
  const legacy = [480, 535, 590, 645, 700, 840, 890, 940, 1000, 1050, 1170, 1220, 1270]
  assert.deepEqual(C.SLOT_START_MINUTES, legacy)
})

test('派生的过期阈值与既有 expireReservations 硬编码表逐项一致', () => {
  // 来源：cloudfunctions/expireReservations/index.js:7-21（结束 + 20 分钟）
  const legacy = [545, 600, 655, 710, 765, 905, 955, 1005, 1065, 1115, 1235, 1285, 1335]
  assert.deepEqual(C.SLOT_EXPIRY_MINUTES, legacy)
})

test('过期阈值恒等于「结束时刻 + 宽限」', () => {
  for (const t of C.LECTURE_TIMES) {
    assert.equal(
      C.SLOT_EXPIRY_MINUTES[t.index],
      C.toMinutes(t.end) + C.SLOT_EXPIRY_GRACE_MINUTES,
      `第${t.index + 1}讲阈值不符`
    )
    assert.equal(C.SLOT_START_MINUTES[t.index], C.toMinutes(t.start))
  }
})

// ============================================================
// 2. 一天数组契约
// ============================================================

test('createEmptyDayMatrix 返回长度 13 的全 0 一维数组，且每次为新实例', () => {
  const a = C.createEmptyDayMatrix()
  const b = C.createEmptyDayMatrix()
  assert.equal(a.length, C.SLOT_COUNT)
  assert.ok(a.every(v => v === 0))
  assert.notStrictEqual(a, b, '两次调用不能共享同一引用')
  a[0] = 1
  assert.equal(b[0], 0, '修改 a 不应影响 b')
})

test('isValidSlotArray 严格按契约判定', () => {
  assert.equal(C.isValidSlotArray(C.createEmptyDayMatrix()), true)

  // 一维但长度不对（如 5×13 被当成 5 行的情况）
  assert.equal(C.isValidSlotArray([0, 0, 0, 0, 0]), false)
  assert.equal(C.isValidSlotArray(new Array(12).fill(0)), false)
  assert.equal(C.isValidSlotArray(new Array(14).fill(0)), false)

  // 二维（教室 5×13 的典型形态，被误用到座位）
  assert.equal(C.isValidSlotArray(new Array(5).fill().map(() => new Array(13).fill(0))), false)

  // 串成字符串（历史脏数据）
  assert.equal(C.isValidSlotArray(JSON.stringify(new Array(13).fill(0))), false)

  // 取值越界
  const bad = C.createEmptyDayMatrix()
  bad[3] = 2
  assert.equal(C.isValidSlotArray(bad), false)

  // 非数组
  assert.equal(C.isValidSlotArray(null), false)
  assert.equal(C.isValidSlotArray(undefined), false)
})

// ============================================================
// 3. 数组操作（K1：不原地修改）
// ============================================================

test('isSlotsFree：非法数组一律判为不可用（保守）', () => {
  const m = C.createEmptyDayMatrix()
  assert.equal(L.isSlotsFree(m, [0, 1, 2]), true)
  assert.equal(L.isSlotsFree(m, []), false)
  assert.equal(L.isSlotsFree(null, [0]), false)
  assert.equal(L.isSlotsFree(new Array(5).fill().map(() => new Array(13).fill(0)), [0]), false)
  assert.equal(L.isSlotsFree(m, [99]), false)
})

test('occupySlots：成功返回新数组，入参不变', () => {
  const m = C.createEmptyDayMatrix()
  const r = L.occupySlots(m, [2, 3])
  assert.equal(r.ok, true)
  assert.equal(r.matrix[2], 1)
  assert.equal(r.matrix[3], 1)
  assert.equal(r.matrix[4], 0)
  assert.equal(m[2], 0, '入参不得被修改')
})

test('occupySlots：任一讲次已占则整体失败并给出冲突下标（K2 原子性基础）', () => {
  const m = C.createEmptyDayMatrix()
  m[3] = 1
  const r = L.occupySlots(m, [2, 3, 4])
  assert.equal(r.ok, false)
  assert.equal(r.conflictIndex, 3)
  assert.equal(m[2], 0, '失败时不得留下部分置位')
})

test('releaseSlots：只清 1，幂等，入参不变', () => {
  const m = C.createEmptyDayMatrix()
  m[0] = 1
  m[5] = 1
  const r1 = L.releaseSlots(m, [0, 1])
  assert.equal(r1.ok, true)
  assert.equal(r1.matrix[0], 0)
  assert.equal(r1.matrix[5], 1)
  const r2 = L.releaseSlots(r1.matrix, [0, 1])
  assert.deepEqual(r2.matrix, r1.matrix, '重复释放应幂等')
  assert.equal(m[0], 1, '入参不得被修改')
})

test('countOccupied 统计占用数', () => {
  const m = C.createEmptyDayMatrix()
  m[1] = 1
  m[2] = 1
  assert.equal(L.countOccupied(m), 2)
  assert.equal(L.countOccupied(null), 0)
})

test('lecturesOverlap 判定同人重叠', () => {
  assert.equal(L.lecturesOverlap([1, 2], [2, 3]), true)
  assert.equal(L.lecturesOverlap([1, 2], [3, 4]), false)
  assert.equal(L.lecturesOverlap(null, [1]), false)
})

// ============================================================
// 4. 入参归一化
// ============================================================

test('normalizeLectures：去重 + 升序 + 范围校验', () => {
  assert.deepEqual(L.normalizeLectures([3, 1, 3, 2]), { ok: true, lectures: [1, 2, 3] })
  assert.deepEqual(L.normalizeLectures(['2', '4']), { ok: true, lectures: [2, 4] })
  assert.equal(L.normalizeLectures([]).ok, false)
  assert.equal(L.normalizeLectures(null).ok, false)
  assert.equal(L.normalizeLectures([1.5]).ok, false)
  assert.equal(L.normalizeLectures(['abc']).ok, false)
  assert.equal(L.normalizeLectures([C.SLOT_COUNT]).ok, false, '越界（等于 SLOT_COUNT）应拒绝')
  assert.equal(L.normalizeLectures([-1]).ok, false)
})

test('isValidDayType / matrixFieldOf：非法 dayType 不得静默当 next', () => {
  assert.equal(L.isValidDayType('this'), true)
  assert.equal(L.isValidDayType('next'), true)
  assert.equal(L.isValidDayType(undefined), false)
  assert.equal(L.isValidDayType('tomorrow'), false)
  assert.equal(L.matrixFieldOf('this'), 'thisDayStatusMatrix')
  assert.equal(L.matrixFieldOf('next'), 'nextDayStatusMatrix')
  assert.equal(L.matrixFieldOf(undefined), null)
})

test('summarizeLectures 生成可读摘要', () => {
  assert.equal(L.summarizeLectures([2, 3, 4]), '第3讲-第5讲')
  assert.equal(L.summarizeLectures([0]), '第1讲')
  assert.equal(L.summarizeLectures([0, 5]), '第1讲,第6讲')
  assert.equal(L.summarizeLectures([]), '')
})

// ============================================================
// 5. 时间 / 时区 / 跨天（BUG-01 回归）
// ============================================================

test('getLocalDateStr 用本地日期，凌晨不串到前一天', () => {
  // 这是 BUG-01 的核心回归：toISOString() 在 UTC+8 的 00:30 会给出前一天
  assert.equal(L.getLocalDateStr(at(2026, 5, 15, 0, 30)), '2026-06-15')
  assert.equal(L.getLocalDateStr(at(2026, 5, 15, 23, 59)), '2026-06-15')
  assert.equal(L.getLocalDateStr(at(2026, 11, 31, 0, 0)), '2026-12-31')
  assert.equal(L.getLocalDateStr(at(2026, 0, 1, 0, 0)), '2026-01-01')
})

test('isValidDateStr 严格校验', () => {
  assert.equal(L.isValidDateStr('2026-06-15'), true)
  assert.equal(L.isValidDateStr('2026-6-15'), false)
  assert.equal(L.isValidDateStr('2026-02-30'), false)
  assert.equal(L.isValidDateStr(''), false)
  assert.equal(L.isValidDateStr(null), false)
})

test('isReservationEnded：过去/未来日期', () => {
  const now = at(2026, 5, 15, 10, 0)
  assert.equal(L.isReservationEnded('2026-06-14', [0], now), true)
  assert.equal(L.isReservationEnded('2026-06-16', [0], now), false)
})

test('isReservationEnded：当天按最大讲次的过期阈值判定（含边界）', () => {
  const d = '2026-06-15'
  // 第1讲：开始 08:00，阈值 08:45 + 20 = 09:05
  assert.equal(L.isReservationEnded(d, [0], at(2026, 5, 15, 9, 4)), false)
  assert.equal(L.isReservationEnded(d, [0], at(2026, 5, 15, 9, 5)), true, '阈值处应判为已结束')
  // 跨多讲次取最大讲次：第1讲与第13讲同在，按第13讲（阈值 22:15）
  assert.equal(L.isReservationEnded(d, [0, 12], at(2026, 5, 15, 20, 0)), false)
  assert.equal(L.isReservationEnded(d, [0, 12], at(2026, 5, 15, 22, 15)), true)
})

test('isReservationEnded：非法数据判为已结束', () => {
  const now = at(2026, 5, 15, 10, 0)
  assert.equal(L.isReservationEnded('', [0], now), true)
  assert.equal(L.isReservationEnded('2026-06-15', [], now), true)
  assert.equal(L.isReservationEnded('2026-06-15', [99], now), true)
})

test('getReservationComputedStatus 给出实时状态与剩余分钟', () => {
  const d = '2026-06-15'
  const s1 = L.getReservationComputedStatus(d, [0], at(2026, 5, 15, 8, 30))
  assert.equal(s1.status, 'active')
  assert.equal(s1.remainingMinutes, 545 - 510) // 09:05 - 08:30 = 35

  const s2 = L.getReservationComputedStatus(d, [0], at(2026, 5, 15, 9, 5))
  assert.equal(s2.status, 'ended')
  assert.equal(s2.remainingMinutes, 0)

  const s3 = L.getReservationComputedStatus('2026-06-16', [0], at(2026, 5, 15, 9, 5))
  assert.equal(s3.status, 'active')
  assert.equal(s3.remainingMinutes, null, '非当天不给出剩余分钟')
})

test('isLectureStarted 拦截已开始讲次', () => {
  assert.equal(L.isLectureStarted(0, at(2026, 5, 15, 7, 59)), false)
  assert.equal(L.isLectureStarted(0, at(2026, 5, 15, 8, 0)), true)
  assert.equal(L.isLectureStarted(5, at(2026, 5, 15, 13, 59)), false)
  assert.equal(L.isLectureStarted(5, at(2026, 5, 15, 14, 0)), true)
  assert.equal(L.isLectureStarted(99, at(2026, 5, 15, 14, 0)), false, '越界不视为已开始')
})

// ============================================================
// 6. 座位标识（支持楼层 ≥ 10，替代 charAt）
// ============================================================

test('parseAreaBelong 支持一位与多位楼层', () => {
  assert.deepEqual(L.parseAreaBelong('3C'), { floor: 3, area: 'C' })
  assert.deepEqual(L.parseAreaBelong('10A'), { floor: 10, area: 'A' })
  assert.deepEqual(L.parseAreaBelong('1A'), { floor: 1, area: 'A' })
  assert.deepEqual(L.parseAreaBelong('3c'), { floor: 3, area: 'C' }, '小写字母归一化为大写')
  assert.deepEqual(L.parseAreaBelong(' 12B '), { floor: 12, area: 'B' }, '两端空白应容忍')
})

test('parseAreaBelong 拒绝非法输入', () => {
  assert.equal(L.parseAreaBelong('C3'), null)
  assert.equal(L.parseAreaBelong('03C'), null, '禁用前导零以保持规范形式')
  assert.equal(L.parseAreaBelong('3'), null)
  assert.equal(L.parseAreaBelong('3C1'), null)
  assert.equal(L.parseAreaBelong(''), null)
  assert.equal(L.parseAreaBelong(null), null)
  assert.equal(L.parseAreaBelong(3), null)
})

test('buildSeatIdentity 生成规范 seatID / areaBelong（与 initSeats 规则一致）', () => {
  assert.deepEqual(L.buildSeatIdentity(3, 'c', 1), {
    floor: 3, area: 'C', seq: 1, seatID: '3C001', areaBelong: '3C'
  })
  assert.equal(L.buildSeatIdentity(10, 'A', 12).seatID, '10A012')
  assert.equal(L.buildSeatIdentity('6', 'E', '6').seatID, '6E006')
})

test('buildSeatIdentity 对非法参数抛错', () => {
  assert.throws(() => L.buildSeatIdentity(0, 'A', 1))
  assert.throws(() => L.buildSeatIdentity(3, 'AB', 1))
  assert.throws(() => L.buildSeatIdentity(3, 'A', 0))
  assert.throws(() => L.buildSeatIdentity(3.5, 'A', 1))
})

test('座位标识可往返解析（seatID → areaBelong 前缀一致）', () => {
  for (const floor of [1, 9, 10, 12]) {
    for (const area of ['A', 'E']) {
      for (const seq of [1, 6, 99]) {
        const id = L.buildSeatIdentity(floor, area, seq)
        const parsed = L.parseAreaBelong(id.areaBelong)
        assert.deepEqual(parsed, { floor, area })
        assert.equal(id.seatID, `${floor}${area}${String(seq).padStart(3, '0')}`)
      }
    }
  }
})
