#!/usr/bin/env node
/**
 * test-lectures.js — 节次时刻表回归测试
 *
 * 【为什么需要】
 * 这张表曾在 9 个文件里各抄一份，且第 2/4/5 节写错（08:55 / 10:45 / 11:40）。
 * 错误会同时影响：签到窗口、能否取消、座位过期判定、以及界面上的时间显示。
 *
 * 本测试做三件事：
 *   ① 用**校历原文**作为基准，逐节对比云函数端（_shared/constants.js）
 *   ② 校验小程序端镜像（miniprogram/utils/lectures.js）与服务端**逐值相等**
 *   ③ 校验派生量（结束 = 开始 + 45；过期 = 结束 + 20）与半天分组范围
 *
 * 基准来源：西南交通大学 2026—2027 学年第一学期校历「上课时间表」
 *
 * 用法：node scripts/test-lectures.js
 * 退出码：0 = 全通过；1 = 有失败
 */
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const server = require(path.join(ROOT, 'cloudfunctions/_shared/constants.js'))
const client = require(path.join(ROOT, 'miniprogram/utils/lectures.js'))

let pass = 0
let fail = 0

function ok(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) {
    pass++
    console.log(`  ✓ ${name} = ${a}`)
  } else {
    fail++
    console.log(`  ✗ ${name}`)
    console.log(`      期望: ${e}`)
    console.log(`      实际: ${a}`)
  }
}

// ============================================================================
// 基准：校历「上课时间表」（HH:MM）
// ============================================================================
const CALENDAR = [
  ['08:00', '08:45'], // 第01节
  ['08:50', '09:35'], // 第02节
  ['09:50', '10:35'], // 第03节
  ['10:40', '11:25'], // 第04节
  ['11:30', '12:15'], // 第05节
  ['14:00', '14:45'], // 第06节
  ['14:50', '15:35'], // 第07节
  ['15:40', '16:25'], // 第08节
  ['16:40', '17:25'], // 第09节
  ['17:30', '18:15'], // 第10节
  ['19:30', '20:15'], // 第11节
  ['20:20', '21:05'], // 第12节
  ['21:10', '21:55']  // 第13节
]

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

// ============================================================================
console.log('\n[1] 节次数量')
ok('服务端 13 节', server.LECTURE_START_MINUTES.length, 13)
ok('客户端 13 节', client.LECTURE_START_MINUTES.length, 13)
ok('矩阵讲次数一致', server.MATRIX_LECTURES, server.LECTURE_START_MINUTES.length)

// ============================================================================
console.log('\n[2] 服务端 vs 校历原文（逐节）')
CALENDAR.forEach((pair, i) => {
  const idx = i + 1
  ok(
    `第${idx}节开始`,
    server.formatMinutesAsTime(server.LECTURE_START_MINUTES[i]),
    pair[0]
  )
  ok(
    `第${idx}节结束`,
    server.formatMinutesAsTime(server.LECTURE_END_MINUTES[i]),
    pair[1]
  )
})

// ============================================================================
console.log('\n[3] 客户端镜像 vs 服务端（逐值相等）')
ok('开始时刻数组完全一致', client.LECTURE_START_MINUTES, server.LECTURE_START_MINUTES)
ok('结束时刻数组完全一致', client.LECTURE_END_MINUTES, server.LECTURE_END_MINUTES)
ok(
  '客户端 13 条时间标签',
  client.LECTURE_TIMES.map(t => t.text),
  CALENDAR.map((p, i) => `第${i + 1}讲 (${p[0]}-${p[1]})`)
)

// ============================================================================
console.log('\n[4] 派生量')
ok(
  '每节时长均为 45 分钟',
  server.LECTURE_END_MINUTES.every((e, i) => e - server.LECTURE_START_MINUTES[i] === 45),
  true
)
ok(
  '过期阈值 = 结束 + 签到宽限(20)',
  server.LECTURE_EXPIRY_MINUTES.every(
    (v, i) => v === server.LECTURE_END_MINUTES[i] + server.NO_SHOW_RULES.CHECKIN_CLOSE_MINUTES_AFTER
  ),
  true
)
ok(
  '第5节过期阈值为 12:35',
  server.formatMinutesAsTime(server.LECTURE_EXPIRY_MINUTES[4]),
  '12:35'
)

// ============================================================================
console.log('\n[5] 半天分组时间范围')
function rangeOf(indices) {
  const first = client.LECTURE_TIMES[indices[0]]
  const last = client.LECTURE_TIMES[indices[indices.length - 1]]
  return `${first.start} - ${last.end}`
}
ok('上午 08:00 - 12:15', rangeOf([0, 1, 2, 3, 4]), '08:00 - 12:15')
ok('下午 14:00 - 18:15', rangeOf([5, 6, 7, 8, 9]), '14:00 - 18:15')
ok('晚上 19:30 - 21:55', rangeOf([10, 11, 12]), '19:30 - 21:55')

// ============================================================================
console.log('\n[6] 回归断言：错误值必须不复存在')
const WRONG = [
  [1, 8 * 60 + 55, '08:55'],  // 第2节曾误写
  [3, 10 * 60 + 45, '10:45'], // 第4节曾误写
  [4, 11 * 60 + 40, '11:40']  // 第5节曾误写
]
WRONG.forEach(([i, wrongMinutes, label]) => {
  ok(
    `第${i + 1}节不再是 ${label}`,
    server.LECTURE_START_MINUTES[i] !== wrongMinutes,
    true
  )
})

// 时刻必须单调递增且相邻间隔合理（>= 5 分钟课间）
let monotonic = true
for (let i = 1; i < server.LECTURE_START_MINUTES.length; i++) {
  if (server.LECTURE_START_MINUTES[i] <= server.LECTURE_END_MINUTES[i - 1]) {
    monotonic = false
  }
}
ok('各节之间不重叠（严格递增）', monotonic, true)

// ============================================================================
console.log(`\n========== 结果：通过 ${pass}，失败 ${fail} ==========`)
process.exit(fail === 0 ? 0 : 1)
