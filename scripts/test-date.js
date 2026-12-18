/**
 * 回归测试：验证 date.js 的北京时间换算是否正确。
 *
 * 背景：云函数运行时区是 UTC，而本项目所有业务（讲次、周次、每日轮转、
 *      申请完结）均以北京时间为准。任何一处用错都会造成系统性日期偏移，
 *      且只在特定时段暴露，因此必须用单元测试锁住行为。
 *
 * 用法：node scripts/test-date.js
 * 退出码：0 = 全部通过，1 = 有失败
 */
const d = require('../cloudfunctions/_shared/date')

let pass = 0
let fail = 0

function ok(label, actual, expected) {
  const good = String(actual) === String(expected)
  if (good) { pass++; console.log(`  ✓ ${label} = ${actual}`) }
  else { fail++; console.log(`  ✗ ${label} = ${actual}  (期望 ${expected})`) }
}

// ---------- 1. 与原生 UTC 方法的一致性（核心不变量） ----------
console.log('\n[1] 不变量：北京 = UTC + 8 小时')
const utc = new Date()
const cn = d.nowCN()
const utcDay = utc.getUTCDay()
const cnDay = cn.getUTCDay()
ok('星期偏移落在 0/1 天以内', [0, 1].includes((cnDay - utcDay + 7) % 7), true)
ok(
  '分钟偏移 = UTC分钟 + 480 (mod 1440)',
  (d.minutesOfDayCN() - (utc.getUTCHours() * 60 + utc.getUTCMinutes()) + 1440) % 1440,
  480
)

// ---------- 2. todayCN 与 toISOString 的关系 ----------
console.log('\n[2] todayCN 必须等于「UTC 时刻 + 8h」的日期')
const expectToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
ok('todayCN()', d.todayCN(), expectToday)

// ---------- 3. 关键场景：北京 00:00 == UTC 前一天 16:00 ----------
// 定时任务按北京时间 00:00 触发，此刻 UTC 仍停留在前一天下午。
// 这正是 `getDay()===6` 永不成立、日期判断整体晚一天的根因。
console.log('\n[3] 关键场景：北京 00:00（UTC 前一天 16:00）')
const fakeBeijingMidnight = Date.parse('2026-07-01T16:00:00.000Z') // 北京 2026-07-02 00:00（周四）
ok('dateStrCN(北京 00:00)', d.dateStrCN(fakeBeijingMidnight), '2026-07-02')
ok('dayOfWeekCN = 周四(4)', d.dayOfWeekCN(fakeBeijingMidnight), 4)
ok('minutesOfDayCN = 0', d.minutesOfDayCN(fakeBeijingMidnight), 0)
ok(
  '对照：旧写法 toISOString 会取到',
  new Date(fakeBeijingMidnight).toISOString().slice(0, 10),
  '2026-07-01'
)

// ---------- 4. 周六判断：教室周轮转的开关 ----------
console.log('\n[4] 周轮转开关：北京周六 00:00 必须判为周六')
const fakeSaturdayCn = Date.parse('2026-07-03T16:00:00.000Z') // 北京 2026-07-04(周六) 00:00
ok('dayOfWeekCN = 6(周六)', d.dayOfWeekCN(fakeSaturdayCn), 6)
ok('对照：旧写法 getUTCDay 会得到', new Date(fakeSaturdayCn).getUTCDay(), 5)

// ---------- 5. 日期偏移 ----------
console.log('\n[5] 偏移与差值')
ok('dateStrCN(-1) 与 yesterdayCN 一致', d.dateStrCN(null, -1), d.yesterdayCN())
ok('dateStrCN(+1) 与 tomorrowCN 一致', d.dateStrCN(null, 1), d.tomorrowCN())
ok('diffDaysCN(明天, 今天)', d.diffDaysCN(d.tomorrowCN(), d.todayCN()), 1)
ok('diffDaysCN(今天, 今天)', d.diffDaysCN(d.todayCN(), d.todayCN()), 0)

// ---------- 6. 座位矩阵字段推导（今天/明天/其它） ----------
console.log('\n[6] 座位矩阵字段推导（服务端据此推导，不信任客户端 dayType）')
ok('今天 → thisDay', d.seatMatrixFieldOfCN(d.todayCN()), 'thisDayStatusMatrix')
ok('明天 → nextDay', d.seatMatrixFieldOfCN(d.tomorrowCN()), 'nextDayStatusMatrix')
ok('后天 → null', d.seatMatrixFieldOfCN(d.dateStrCN(null, 2)), 'null')
ok('昨天 → null', d.seatMatrixFieldOfCN(d.dateStrCN(null, -1)), 'null')
ok('空串 → null', d.seatMatrixFieldOfCN(''), 'null')

// ---------- 7. 本周/下周 ----------
console.log('\n[7] 周次判定（周一为每周起点）')
ok('今天 → this', d.weekTypeOfCN(d.todayCN()), 'this')
ok('+7 天 → next', d.weekTypeOfCN(d.dateStrCN(null, 7)), 'next')
ok('+3 天落在 this/next 之内', ['this', 'next'].includes(d.weekTypeOfCN(d.dateStrCN(null, 3))), true)
ok('+20 天 → null', d.weekTypeOfCN(d.dateStrCN(null, 20)), 'null')

// ---------- 8. 非法日期 ----------
console.log('\n[8] 非法日期校验')
ok('2026-02-31 非法', d.isValidDateStr('2026-02-31'), false)
ok('2026-13-01 非法', d.isValidDateStr('2026-13-01'), false)
ok('2026-02-28 合法', d.isValidDateStr('2026-02-28'), true)
ok('2026/07/01 非法', d.isValidDateStr('2026/07/01'), false)
ok('空串非法', d.isValidDateStr(''), false)
ok('null 非法', d.isValidDateStr(null), false)

// ---------- 9. 座位矩阵形状（C6 回归） ----------
// 这是最关键的回归点：5×13 教室矩阵被误写进座位字段时，
// `length` 是 5，仅用 length>=13 会漏判；必须靠「非嵌套」来识别。
console.log('\n[9] 座位矩阵形状校验（C6 回归）')

const flat13 = d.createEmptySeatMatrix()
ok('createEmptySeatMatrix 长度', flat13.length, 13)
ok('createEmptySeatMatrix 全 0', flat13.every(x => x === 0), true)

const classroom5x13 = Array(5).fill().map(() => Array(13).fill(0))
ok('5x13 的 length 确实是', classroom5x13.length, 5)
ok('isValidSeatMatrix(5x13) 必须为 false', d.isValidSeatMatrix(classroom5x13), false)
ok('isValidSeatMatrix(一维13) 必须为 true', d.isValidSeatMatrix(flat13), true)
ok('isValidSeatMatrix([]) 为 false', d.isValidSeatMatrix([]), false)
ok('isValidSeatMatrix(长度12) 为 false', d.isValidSeatMatrix(Array(12).fill(0)), false)
ok('isValidSeatMatrix(null) 为 false', d.isValidSeatMatrix(null), false)
ok('isValidSeatMatrix("[]") 为 false', d.isValidSeatMatrix('[]'), false)

// normalizeSeatMatrix 必须「保留占用」而不是清零
const dirty = [[1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]]
const fixed = d.normalizeSeatMatrix(dirty)
ok('5×13 归一化后长度', fixed.length, 13)
ok('5×13 归一化保留首行占用 [0]', fixed[0], 1)
ok('5×13 归一化保留首行占用 [2]', fixed[2], 1)
ok('5×13 归一化其余为 0', fixed[1], 0)

ok('字符串 JSON 可归一化', JSON.stringify(d.normalizeSeatMatrix('[1,0,0,0,0,0,0,0,0,0,0,0,0]')), JSON.stringify([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
ok('长度不足时补 0', d.normalizeSeatMatrix([1, 1]).length, 13)
ok('长度不足时保留前两位', JSON.stringify(d.normalizeSeatMatrix([1, 1]).slice(0, 2)), JSON.stringify([1, 1]))
ok('超长时截断为 13', d.normalizeSeatMatrix(Array(20).fill(1)).length, 13)
ok('非法值返回 null', d.normalizeSeatMatrix('not-json'), null)
ok('null 返回 null', d.normalizeSeatMatrix(null), null)
ok('真值归一化为 1', JSON.stringify(d.normalizeSeatMatrix([true, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]).slice(0, 2)), JSON.stringify([1, 1]))

// ---------- 10. 日期字符串入参（回归：曾导致提交申请一律报"日期与星期不匹配"） ----------
// 曾经的 bug：toMs() 对非 Date 入参直接 Number(input)，
// Number('2026-11-02') = NaN → dayOfWeekCN 返回 NaN →
// submitApplication 里 `Number(rentDayOfWeek) !== NaN` 恒为真 →
// 任何日期都被判定"日期与星期不匹配"，提交申请 100% 失败。
console.log('\n[10] 日期字符串入参（回归）')

ok('dayOfWeekCN("2026-11-02") = 周一(1)', d.dayOfWeekCN('2026-11-02'), 1)
ok('dayOfWeekCN("2026-10-30") = 周五(5)', d.dayOfWeekCN('2026-10-30'), 5)
ok('dayOfWeekCN("2026-10-26") = 周一(1)', d.dayOfWeekCN('2026-10-26'), 1)
ok('dayOfWeekCN("2026-11-01") = 周日(0)', d.dayOfWeekCN('2026-11-01'), 0)
ok('非法日期返回 NaN', Number.isNaN(d.dayOfWeekCN('2026-13-99')), true)
ok('Date 入参仍正确', d.dayOfWeekCN(new Date('2026-11-02T00:00:00Z')), 1)
ok('不传参 = 当前北京星期', d.dayOfWeekCN(), new Date(Date.now() + 8 * 3600 * 1000).getUTCDay())

// toCN / dateStrCN 也应能接受日期字符串
ok('dateStrCN("2026-11-02") 原样返回', d.dateStrCN('2026-11-02'), '2026-11-02')
ok('dateStrCN("2026-11-02", 1) 顺延一天', d.dateStrCN('2026-11-02', 1), '2026-11-03')
ok('dateStrCN("2026-11-02", -1) 回退一天', d.dateStrCN('2026-11-02', -1), '2026-11-01')

// ---------- 11. 周次语义：自然周（周一为起点），不是滚动 7 天 ----------
// 旧实现按「今天起 0-6 天 = 本周」，周五会把下周一误判成本周，
// 导致用错矩阵（thisWeek / nextWeek）。
console.log('\n[11] 周次语义：自然周（回归）')
ok('今天 → this', d.weekTypeOfCN(d.todayCN()), 'this')
ok('+7 天 → next（无论今天星期几）', d.weekTypeOfCN(d.dateStrCN(null, 7)), 'next')
ok('+14 天 → null（超出范围）', d.weekTypeOfCN(d.dateStrCN(null, 14)), 'null')
ok('weekMatrixFieldOfCN(今天) 与 weekTypeOfCN 一致',
  d.weekMatrixFieldOfCN(d.todayCN()), d.weekTypeOfCN(d.todayCN()) === 'this' ? 'thisWeekStatusMatrix' : 'nextWeekStatusMatrix')

console.log(`\n========== 结果：通过 ${pass}，失败 ${fail} ==========`)
process.exit(fail === 0 ? 0 : 1)
