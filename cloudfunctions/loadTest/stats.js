/**
 * stats.js — 压测的纯计算与并发调度（不含数据库调用，可本地单测）
 *
 * 抽出来的原因：index.js 一旦 require('wx-server-sdk') 就无法在本地运行，
 * 而分位数、并发调度这些逻辑恰恰最容易写错，必须能在本地验证。
 */

/** 高精度耗时（毫秒，保留小数） */
function nowMs() {
  if (typeof process.hrtime.bigint === 'function') {
    return Number(process.hrtime.bigint()) / 1e6
  }
  return Date.now()
}

/**
 * 分位数（输入必须已升序排序）
 * 采用「最近秩」法：p95 取第 ceil(0.95*n) 个元素
 * @param {number[]} sorted
 * @param {number} p 0-100
 * @returns {number|null}
 */
function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx] * 10) / 10
}

/**
 * 汇总延迟分布
 * @param {number[]} latencies
 */
function summarize(latencies) {
  if (!Array.isArray(latencies) || latencies.length === 0) {
    return { count: 0, min: null, avg: null, p50: null, p95: null, p99: null, max: null }
  }
  const sorted = [...latencies].sort((a, b) => a - b)
  const sum = sorted.reduce((a, b) => a + b, 0)
  return {
    count: sorted.length,
    min: Math.round(sorted[0] * 10) / 10,
    avg: Math.round((sum / sorted.length) * 10) / 10,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: Math.round(sorted[sorted.length - 1] * 10) / 10
  }
}

/**
 * 并发执行：开 concurrency 个 worker 从同一个计数器取任务，跑满 total 为止
 *
 * 关键点：`issued` 的自增与判断之间**没有 await**，因此在 JS 单线程模型下
 * 是原子的，不会出现两个 worker 抢到同一序号、导致实际并发量超过 total。
 *
 * @param {number} concurrency 并发度
 * @param {number} total 总任务数
 * @param {() => Promise<any>} task
 * @returns {Promise<{latencies:number[], errors:string[], peak:number}>}
 */
async function runConcurrently(concurrency, total, task) {
  const latencies = []
  const errors = []
  let issued = 0
  let running = 0
  let peak = 0

  async function worker() {
    while (true) {
      if (issued >= total) return
      issued++
      running++
      if (running > peak) peak = running
      const t0 = nowMs()
      try {
        await task()
      } catch (e) {
        if (errors.length < 20) errors.push(String((e && e.message) || e))
      } finally {
        latencies.push(nowMs() - t0)
        running--
      }
    }
  }

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, total)) }, () => worker())
  await Promise.all(workers)

  return { latencies, errors, peak }
}

function clamp(n, min, max) {
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, Math.floor(n)))
}

module.exports = { nowMs, percentile, summarize, runConcurrently, clamp }
