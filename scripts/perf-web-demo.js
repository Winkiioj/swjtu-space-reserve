// 隔离进程内的网页演示压测，不连接、修改微信云数据库。
const fs = require('node:fs')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { createDemoServer } = require('../web-demo/server')

;(async () => {
  const { server } = createDemoServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'student1', password: 'Demo123!' }) })
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const total = 200, concurrency = 10
    let next = 0, errors = 0
    const latencies = []
    const request = async () => {
      const response = await fetch(base + '/api/call', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'searchAvailableSeats', data: { dayType: 'next', lectures: [12] } }) })
      const result = await response.json()
      if (!response.ok || result.code !== 0 || result.data.length !== 180) throw new Error('查询结果不符合预期')
    }
    await request() // 预热不计入样本
    const start = performance.now()
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next++ < total) {
        const at = performance.now()
        try { await request() } catch (_) { errors++ }
        latencies.push(performance.now() - at)
      }
    }))
    const elapsed = performance.now() - start
    latencies.sort((a, b) => a - b)
    const round = value => Math.round(value * 100) / 100
    const result = { measuredAt: new Date().toISOString(), environment: 'Windows localhost Node.js HTTP + 内存演示数据库',
      node: process.version, scope: '网页演示查询；不代表 Cloud Studio 或微信云端容量',
      total, concurrency, seats: 180, errors, successRate: (total - errors) / total,
      elapsedMs: round(elapsed), requestsPerSecond: round(total * 1000 / elapsed),
      latencyMs: { min: round(latencies[0]), p50: round(latencies[Math.ceil(total * .5) - 1]),
        p95: round(latencies[Math.ceil(total * .95) - 1]), p99: round(latencies[Math.ceil(total * .99) - 1]), max: round(latencies.at(-1)) } }
    const output = process.argv[2]
    if (output) { fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true }); fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n') }
    console.log(JSON.stringify(result, null, 2))
    if (errors) process.exitCode = 1
  } finally { await new Promise(resolve => server.close(resolve)) }
})().catch(error => { console.error(error); process.exitCode = 1 })
