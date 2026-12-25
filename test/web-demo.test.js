const test = require('node:test')
const assert = require('node:assert/strict')
const { createRuntime } = require('../web-demo/lib/runtime')
const { createSeed, accounts } = require('../web-demo/lib/seed')
const { createDemoServer } = require('../web-demo/server')
const L = require('../cloudfunctions/seat-shared/seatLogic')
const quiet = { log() {}, warn() {}, error() {} }
const tomorrow = () => L.getLocalDateStr(new Date(Date.now() + 86400000))
const runtime = () => createRuntime(createSeed(), { console: quiet })
const invoke = (r, name, data = {}, user = 'demo_student_1') => r.invoke(name, data, user)

test('座位完整链路 查询 区域 预约 个人列表 取消 重新可用', async () => {
  const r = runtime()
  const search = await invoke(r, 'searchAvailableSeats', { dayType: 'next', lectures: [12] })
  assert.equal(search.data.length, 180)
  const seat = search.data[0]
  const booked = await invoke(r, 'occupySeat', { seatId: seat._id, dayType: 'next', date: tomorrow(), lectures: [12] })
  assert.equal(booked.code, 0)
  const list = await invoke(r, 'getUserReservations')
  assert.equal(list.data.length, 1)
  const map = await invoke(r, 'getAreaSeats', { areaBelong: seat.areaBelong, dayType: 'next', selectedLectures: [12] })
  assert.equal(map.data.find(s => s._id === seat._id).isAvailable, false)
  const cancelled = await invoke(r, 'cancelReservation', { reservationId: list.data[0]._id })
  assert.equal(cancelled.data.seatReleased, true)
  assert.equal((await invoke(r, 'searchAvailableSeats', { dayType: 'next', lectures: [12] })).data.length, 180)
})

test('同人同时段重复预约冲突 他人不能取消 普通用户不能审核', async () => {
  const r = runtime()
  const params = { seatId: 'seat_1A001', dayType: 'next', date: tomorrow(), lectures: [11] }
  assert.equal((await invoke(r, 'occupySeat', params)).code, 0)
  assert.equal((await invoke(r, 'occupySeat', { ...params, seatId: 'seat_1A002' })).code, 409)
  const id = (await invoke(r, 'getUserReservations')).data[0]._id
  assert.equal((await invoke(r, 'cancelReservation', { reservationId: id }, 'demo_student_2')).code, 403)
  assert.equal((await invoke(r, 'getPendingApplications', { currentUserID: 'demo_admin_1' })).code, 403)
})

test('座位日期越界或与矩阵不一致时拒绝 且不写数据', async () => {
  const r = runtime()
  const bad = [
    { date: '2099-01-01', dayType: 'next' },
    { date: tomorrow(), dayType: 'this' }
  ]
  for (const params of bad) assert.equal((await invoke(r, 'occupySeat', {
    seatId: 'seat_1A001', lectures: [12], ...params
  })).code, 400)
  assert.equal(r.db.dump().Reservations.length, 0)
})

test('日轮转后取消昨天创建的明日预约 释放今日矩阵', async () => {
  const seed = createSeed()
  seed.Seats[0].thisDayStatusMatrix[12] = 1
  seed.Seats[0].nextDayStatusMatrix[12] = 1
  seed.Reservations.push({ _id: 'rollover', userId: 'demo_student_1', seatId: seed.Seats[0]._id,
    date: L.getLocalDateStr(), dayType: 'next', lectures: [12], status: 'active' })
  // 固定到当天北京时间凌晨，避免测试运行时第13讲已结束。
  const clock = Date.parse(L.getLocalDateStr() + 'T00:00:00+08:00')
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [clock])) } static now() { return clock } }
  const r = createRuntime(seed, { console: quiet, Date: Clock })
  assert.equal((await invoke(r, 'cancelReservation', { reservationId: 'rollover' })).code, 0)
  const seat = r.db.dump().Seats[0]
  assert.equal(seat.thisDayStatusMatrix[12], 0)
  assert.equal(seat.nextDayStatusMatrix[12], 1)
})

test('教室申请 审核 撤回 拒绝 通知与收藏链路', async () => {
  const r = runtime()
  const admin = { currentUserID: 'demo_admin_1', applicationID: 'demo_pending_1' }
  assert.equal((await invoke(r, 'approveApplication', admin, 'demo_admin_1')).code, 0)
  assert.equal((await invoke(r, 'getUserApplications')).data[0].rentalStatus, 1)
  assert.equal((await invoke(r, 'revokeReview', admin, 'demo_admin_1')).code, 0)
  assert.equal((await invoke(r, 'getUserApplications')).data[0].rentalStatus, 0)
  assert.equal((await invoke(r, 'rejectApplication', { applicationId: 'demo_pending_1', currentUserID: 'demo_admin_1', reason: '测试拒绝' }, 'demo_admin_1')).code, 0)
  const notifications = (await invoke(r, 'getUserNotifications')).data
  assert.ok(notifications.list.length > 0)
  assert.equal((await invoke(r, 'markAllNotificationsRead')).code, 0)
  assert.equal((await invoke(r, 'getUnreadNotificationCount')).data.count, 0)
  const favorite = await invoke(r, 'toggleFavoriteClassroom', { classroomId: 'classroom_1' })
  assert.equal(favorite.data.isFavorite, true)
  assert.equal((await invoke(r, 'toggleFavoriteClassroom', { classroomId: 'classroom_1' })).data.isFavorite, false)
})

test('新建教室申请与取消 参数校验有效', async () => {
  const r = runtime()
  const initial = r.db.dump().Applications[0]
  const params = { classroomID: 'x1102', rentDate: initial.rentDate, rentWeek: initial.rentWeek,
    rentDayOfWeek: initial.rentDayOfWeek, rentLectures: [8, 9], rentalDetail: '集成测试申请', expectedAttendeeCount: 10 }
  const response = await invoke(r, 'submitApplication', params)
  assert.equal(response.code, 0, JSON.stringify(response))
  assert.equal((await invoke(r, 'cancelApplication', { applicationId: response.data.applicationID })).code, 0)
  assert.equal((await invoke(r, 'submitApplication', { ...params, rentalDetail: '' })).code, 400)
})

test('超过100间教室时列表完整 且搜索先全量排序再截断', async () => {
  const seed = createSeed()
  const room = seed.Classrooms[0]
  const date = seed.Applications[0]
  seed.Classrooms = Array.from({ length: 250 }, (_, i) => ({ ...room, _id: `room_${String(i).padStart(3, '0')}`,
    classroomID: `test${i}`, containNumber: i === 249 ? 20 : 500 }))
  const r = createRuntime(seed, { console: quiet })
  assert.equal((await invoke(r, 'getAllClassrooms')).data.length, 250)
  const result = await invoke(r, 'searchAvailableClassrooms', { rentDate: date.rentDate, rentWeek: date.rentWeek,
    rentDayOfWeek: date.rentDayOfWeek, rentLectures: [5], minCapacity: 10, expectedAttendeeCount: 10 })
  assert.equal(result.code, 0)
  assert.equal(result.data.length, 200, '显式结果上限保持200')
  assert.equal(result.data[0]._id, 'room_249', '第二页以后的贴合教室也参与排序')
})

test('管理员黑名单生效且可解除 用户列表及统计可读', async () => {
  const r = runtime()
  const data = { currentUserID: 'demo_admin_1', targetUserId: '2023000001', isBlacklisted: true }
  assert.equal((await invoke(r, 'setUserBlacklist', data, 'demo_admin_1')).code, 0)
  assert.equal((await invoke(r, 'occupySeat', { seatId: 'seat_1A001', dayType: 'next', date: tomorrow(), lectures: [12] })).code, 402)
  assert.equal((await invoke(r, 'setUserBlacklist', { ...data, isBlacklisted: false }, 'demo_admin_1')).code, 0)
  for (const name of ['getAdminStats', 'getAllUsers', 'getAppTrends', 'getHeatmapData']) {
    const result = await invoke(r, name, { currentUserID: 'demo_admin_1' }, 'demo_admin_1')
    assert.equal(result.code, 0, name)
  }
})

test('HTTP 黑盒 登录 会话 越权 拒绝跨站请求 静态资源', async t => {
  const { server } = createDemoServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (url, data, headers = {}) => fetch(base + url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) })
  assert.equal((await fetch(base + '/health')).status, 200)
  assert.match(await (await fetch(base + '/')).text(), /课程演示/)
  assert.equal((await post('/api/call', { name: 'getUserReservations' })).status, 401)
  assert.equal((await post('/api/login', { account: 'student1', password: 'wrong' })).status, 401)
  const response = await post('/api/login', { account: accounts[0].account, password: accounts[0].password })
  const cookie = response.headers.get('set-cookie').split(';')[0]
  assert.match(response.headers.get('set-cookie'), /HttpOnly/)
  const spoof = await post('/api/call', { name: 'getPendingApplications', data: { currentUserID: 'demo_admin_1' } }, { Cookie: cookie })
  assert.equal((await spoof.json()).code, 403)
  assert.equal((await post('/api/call', { name: 'getUserReservations' }, { Cookie: cookie, Origin: 'https://example.invalid' })).status, 403)
  const page = await post('/api/call', { name: 'getUserReservations' }, { Cookie: cookie })
  assert.equal((await page.json()).code, 0)
})
