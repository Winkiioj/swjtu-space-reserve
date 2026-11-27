#!/usr/bin/env node
/**
 * test-loadtest.js — 压测模块的纯逻辑单测
 *
 * 为什么单独测：loadTest/index.js 一 require('wx-server-sdk') 就无法本地运行，
 * 而分位数算法与并发调度恰好是最容易写错的部分（分位点取错、并发数超过设定、
 * 任务数不精确），必须在部署前用本地测试锁住。
 *
 * 用法：node scripts/test-loadtest.js
 */

const path = require('path')
const { percentile, summarize, runConcurrently, clamp } = require(
  path.resolve(__dirname, '../cloudfunctions/loadTest/stats.js')
)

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
    console.log(`  ✗ ${name}\n      期望: ${e}\n      实际: ${a}`)
  }
}

function okTrue(name, cond, detail = '') {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`)
  }
}

// ============================================================================
console.log('\n[1] 分位数')
const oneToHundred = Array.from({ length: 100 }, (_, i) => i + 1)
ok('p50', percentile(oneToHundred, 50), 50)
ok('p95', percentile(oneToHundred, 95), 95)
ok('p99', percentile(oneToHundred, 99), 99)
ok('p100', percentile(oneToHundred, 100), 100)
ok('单元素 p99', percentile([7], 99), 7)
ok('空数组返回 null', percentile([], 95), null)
ok('非数组返回 null', percentile(null, 95), null)

// 边界：10 个元素时 p95 应取第 10 个（最近秩法）
const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
ok('10 元素的 p95 = 10', percentile(ten, 95), 10)
ok('10 元素的 p50 = 5', percentile(ten, 50), 5)

// ============================================================================
console.log('\n[2] 汇总')
const s = summarize([10, 20, 30, 40, 50])
ok('count', s.count, 5)
ok('min', s.min, 10)
ok('max', s.max, 50)
ok('avg', s.avg, 30)
ok('p50', s.p50, 30)
ok('p95', s.p95, 50)

const empty = summarize([])
ok('空输入 count', empty.count, 0)
ok('空输入 p95', empty.p95, null)

// 保留一位小数
const dec = summarize([1.234, 5.678])
ok('保留一位小数 avg', dec.avg, 3.5)

// ============================================================================
console.log('\n[3] clamp')
ok('低于下限', clamp(0, 1, 100), 1)
ok('高于上限', clamp(999, 1, 100), 100)
ok('正常值', clamp(42, 1, 100), 42)
ok('NaN 取下限', clamp(NaN, 1, 100), 1)
ok('小数向下取整', clamp(3.9, 1, 100), 3)

// ============================================================================
console.log('\n[4] 并发调度')
async function concurrencyTests() {
  // ① 任务数必须精确等于 total
  let executed = 0
  const r1 = await runConcurrently(10, 37, async () => {
    executed++
    await new Promise(res => setTimeout(res, 1))
  })
  ok('执行次数 = total(37)', executed, 37)
  ok('延迟样本数 = total', r1.latencies.length, 37)
  okTrue('峰值并发 ≤ 设定值 10', r1.peak <= 10, `peak=${r1.peak}`)
  okTrue('峰值并发达到设定值', r1.peak === 10, `peak=${r1.peak}`)

  // ② concurrency > total 时，峰值不应超过 total
  const r2 = await runConcurrently(50, 8, async () => {
    await new Promise(res => setTimeout(res, 1))
  })
  ok('total 小于并发时样本数 = 8', r2.latencies.length, 8)
  okTrue('峰值并发不超过 total', r2.peak <= 8, `peak=${r2.peak}`)

  // ③ 错误被捕获且不影响其它任务
  let n = 0
  const r3 = await runConcurrently(5, 20, async () => {
    n++
    if (n % 4 === 0) throw new Error('模拟失败')
  })
  ok('出错时样本数仍为 20', r3.latencies.length, 20)
  ok('错误数 = 5', r3.errors.length, 5)
  okTrue('错误信息包含原因', r3.errors[0].includes('模拟失败'), r3.errors[0])

  // ④ 串行（concurrency=1）时峰值必须为 1
  const r4 = await runConcurrently(1, 5, async () => {
    await new Promise(res => setTimeout(res, 1))
  })
  okTrue('串行峰值 = 1', r4.peak === 1, `peak=${r4.peak}`)

  // ⑤ total=0 时不应卡死
  const r5 = await runConcurrently(10, 0, async () => {})
  ok('total=0 样本数', r5.latencies.length, 0)

  console.log(`\n========== 结果：通过 ${pass}，失败 ${fail} ==========`)
  process.exit(fail === 0 ? 0 : 1)
}

concurrencyTests().catch(e => {
  console.error('测试执行异常:', e)
  process.exit(1)
})
