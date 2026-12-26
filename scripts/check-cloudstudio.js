// 对指定部署地址验收。--exercise 仅在 health 明确声明合成演示模式后创建并取消测试记录。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

const [address, ...args] = process.argv.slice(2)
if (!address) {
  console.error('用法：node scripts/check-cloudstudio.js 预览地址 [--exercise] [结果文件.json]')
  process.exit(1)
}
const base = new URL(address)
const exercise = args.includes('--exercise')
const output = args.find(value => value !== '--exercise')
const summary = { checkedAt: new Date().toISOString(), url: base.origin, exercise, tests: [], passed: false }
const digest = content => createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex')
let studentCookie, adminCookie, reservationId, applicationId
const record = (name, details = {}) => {
  summary.tests.push({ name, passed: true, ...details })
  console.log(`✓ ${name}`)
}

async function request(route, body, cookie) {
  const response = await fetch(new URL(route, base), {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: body === undefined ? {} : { 'Content-Type': 'application/json', Origin: base.origin,
      ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await response.text()
  if (!response.ok) {
    const message = text.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
    throw new Error(`${route}: HTTP ${response.status} ${message}`)
  }
  return { response, text }
}
async function call(name, data = {}, cookie = studentCookie) {
  const { text } = await request('/api/call', { name, data }, cookie)
  const result = JSON.parse(text)
  return result
}
async function login(account) {
  const { response, text } = await request('/api/login', { account, password: 'Demo123!' })
  assert.ok(JSON.parse(text).user, `${account} 登录未返回用户`)
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie, '登录未设置会话')
  return cookie
}
const mustSucceed = result => { assert.equal(result.code, 0, result.message || '业务失败'); return result }

;(async () => {
  try {
    const health = await request('/health')
    const status = JSON.parse(health.text)
    assert.equal(status.status, 'ok')
    assert.equal(status.mode, 'course-demo', '不是合成演示环境，停止验收')
    assert.equal(status.cloudConnected, false, '不对连接真实云数据的服务执行演示验收')
    record('预览地址运行正常且为隔离演示模式')
    assert.match((await request('/')).text, /交大空间预约/)
    for (const file of ['app.js', 'styles.css']) {
      const actual = digest((await request('/' + file)).text)
      const expected = digest(fs.readFileSync(path.join(__dirname, '../web-demo/public', file), 'utf8'))
      assert.equal(actual, expected, `${file} 与本地验收代码不一致`)
      record(`部署静态资源 ${file} 与本地版本一致`, { sha256: actual })
    }
    const config = JSON.parse((await request('/api/config')).text)
    assert.equal(config.lectures.length, 13)
    record('讲次配置为13讲')
    studentCookie = await login('student2')
    record('学生演示账号登录和同源会话正常')
    const mine = mustSucceed(await call('getUserReservations'))
    record('我的预约接口可读', { count: mine.data.length })
    const now = new Date(health.response.headers.get('date') || Date.now())
    const date = new Date(now.getTime() + 8 * 3600000 + 86400000).toISOString().slice(0, 10)
    const lecture = Array.from({ length: 13 }, (_, i) => 12 - i).find(i => !mine.data.some(r =>
      r.date === date && Array.isArray(r.lectures) && r.lectures.includes(i)))
    assert.notEqual(lecture, undefined, '演示账号明天已无可验收的空闲讲次')
    const seats = mustSucceed(await call('searchAvailableSeats', { dayType: 'next', lectures: [lecture] })).data
    assert.ok(seats.length >= 2, '至少需要2个可用演示座位')
    record('可用座位筛选正常', { count: seats.length })
    const seat = seats[0]
    const region = mustSucceed(await call('getAreaSeats', {
      areaBelong: seat.areaBelong, dayType: 'next', selectedLectures: [lecture]
    }))
    assert.ok(region.data.some(s => s._id === seat._id && s.isAvailable))
    record('区域座位图接口正常', { count: region.data.length })

    if (exercise) {
      mustSucceed(await call('occupySeat', { seatId: seat._id, dayType: 'next', date, lectures: [lecture] }))
      const after = mustSucceed(await call('getUserReservations')).data
      const created = after.find(r => r.seatId === seat._id && r.date === date && r.lectures.includes(lecture))
      assert.ok(created, '新预约未出现在个人列表')
      reservationId = created._id
      record('预约成功并出现在我的预约')
      assert.equal((await call('occupySeat', {
        seatId: seats[1]._id, dayType: 'next', date, lectures: [lecture]
      })).code, 409)
      record('同人重复预约返回409')
      const cancelled = mustSucceed(await call('cancelReservation', { reservationId }))
      assert.equal(cancelled.data.seatReleased, true)
      reservationId = null
      const free = mustSucceed(await call('getAreaSeats', {
        areaBelong: seat.areaBelong, dayType: 'next', selectedLectures: [lecture]
      }))
      assert.equal(free.data.find(s => s._id === seat._id).isAvailable, true)
      record('取消后座位释放且重新可用')
    }

    const admin = await login('admin1')
    adminCookie = admin
    const pending = mustSucceed(await call('getPendingApplications', {}, adminCookie))
    record('管理员登录和待审核列表正常', { count: pending.data.total })
    for (const name of ['getAdminStats', 'getAppTrends', 'getHeatmapData', 'getAllUsers']) {
      mustSucceed(await call(name, {}, adminCookie))
      record(`${name} 运行正常`)
    }
    assert.equal((await call('getPendingApplications', { currentUserID: 'demo_admin_1' })).code, 403)
    record('学生伪造管理标识仍被拒绝')
    mustSucceed(await call('getUserNotifications'))
    record('学生通知接口正常')

    if (exercise) {
      let day = new Date(date + 'T00:00:00Z')
      while ([0, 6].includes(day.getUTCDay())) day = new Date(day.getTime() + 86400000)
      const today = new Date(new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10) + 'T00:00:00Z')
      const monday = value => value.getTime() - ((value.getUTCDay() + 6) % 7) * 86400000
      const dateParams = { rentDate: day.toISOString().slice(0, 10), rentWeek: monday(day) === monday(today) ? 'this' : 'next',
        rentDayOfWeek: day.getUTCDay() - 1, rentLectures: [5, 6] }
      const rooms = mustSucceed(await call('searchAvailableClassrooms', {
        ...dateParams, minCapacity: 20, expectedAttendeeCount: 10
      })).data
      assert.ok(rooms.length, '无可验收的空闲教室')
      record('教室筛选正常', { count: rooms.length })
      const created = mustSucceed(await call('submitApplication', { ...dateParams,
        classroomID: rooms[0].classroomID, rentalDetail: `平台验收 ${Date.now()} 完成后取消`, expectedAttendeeCount: 10 }))
      applicationId = created.data.applicationID
      mustSucceed(await call('approveApplication', { applicationID: applicationId }, adminCookie))
      let applications = mustSucceed(await call('getUserApplications')).data
      assert.equal(applications.find(r => r._id === applicationId).rentalStatus, 1)
      record('教室申请提交并经管理员批准')
      mustSucceed(await call('revokeReview', { applicationID: applicationId }, adminCookie))
      mustSucceed(await call('cancelApplication', { applicationId }))
      applications = mustSucceed(await call('getUserApplications')).data
      assert.equal(applications.find(r => r._id === applicationId).rentalStatus, 3)
      applicationId = null
      record('撤回审核和取消申请正常')
    }
    summary.passed = true
  } catch (error) {
    summary.error = error.message
    process.exitCode = 1
    console.error(error.message)
  } finally {
    const cleanup = []
    if (reservationId) cleanup.push(call('cancelReservation', { reservationId }).then(mustSucceed))
    if (applicationId) cleanup.push(call('cancelApplication', { applicationId }).then(mustSucceed))
    const results = await Promise.allSettled(cleanup)
    if (results.some(result => result.status === 'rejected')) {
      summary.cleanupFailed = true
      summary.passed = false
      process.exitCode = 1
    }
    for (const cookie of [studentCookie, adminCookie].filter(Boolean)) {
      await request('/api/logout', {}, cookie).catch(() => {})
    }
    if (output) {
      fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true })
      fs.writeFileSync(output, JSON.stringify(summary, null, 2) + '\n')
    }
    console.log(JSON.stringify({ passed: summary.passed, checks: summary.tests.length, error: summary.error }))
  }
})()
