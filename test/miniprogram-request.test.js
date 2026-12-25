const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function miniProgram(callFunction) {
  const cache = new Map()
  const notifications = []
  const storage = { loginStatus: 'logged', userInfo: { openid: 'student-a' } }
  let page
  const wx = {
    cloud: { callFunction },
    getStorageSync: key => storage[key],
    removeStorageSync: key => delete storage[key],
    showLoading() {}, hideLoading() {},
    showToast: options => notifications.push(options),
    reLaunch() {},
    showModal() {}
  }
  function load(file) {
    file = path.resolve(__dirname, '..', file)
    if (!path.extname(file)) file += '.js'
    if (cache.has(file)) return cache.get(file).exports
    const module = { exports: {} }
    cache.set(file, module)
    const localRequire = name => load(path.resolve(path.dirname(file), name))
    const sandbox = { module, exports: module.exports, require: localRequire, wx,
      getApp: () => ({ globalData: {} }), console: { error() {}, warn() {} },
      setTimeout() {}, Page: value => { page = value } }
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file })
    return module.exports
  }
  function loadPage(name) {
    load(`miniprogram/pages/${name}/${name}.js`)
    page.data = JSON.parse(JSON.stringify(page.data))
    page.setData = values => Object.assign(page.data, values)
    return page
  }
  return { load, loadPage, notifications }
}

test('云环境隔离与真实断网分别提示，并保留原始错误', async () => {
  const original = { errCode: -501000, errMsg: 'cloud.callFunction:fail environment isolated (expired)' }
  const app = miniProgram(async () => { throw original })
  const api = app.load('miniprogram/utils/api.js')
  await assert.rejects(api.seat.searchAvailable({ lectures: [0] }), error => {
    assert.equal(error.category, 'ENV_UNAVAILABLE')
    assert.match(error.message, /恢复云开发环境/)
    assert.equal(error.originalError, original)
    assert.equal(error.cloudCode, -501000)
    return true
  })
  assert.equal(app.notifications.length, 0, '座位页面自行展示错误，统一层不重复弹窗')
  const { cloudError } = app.load('miniprogram/utils/cloud-error.js')
  assert.equal(cloudError({ errMsg: 'network offline' }).category, 'NETWORK')
  assert.equal(cloudError({ errMsg: 'FUNCTION_NOT_FOUND' }).category, 'FUNCTION_NOT_FOUND')
  assert.equal(cloudError({ errMsg: 'Environment not found' }).category, 'ENV_NOT_FOUND')
  assert.equal(cloudError({ errMsg: "Cannot find module 'wx-server-sdk'" }).category, 'FUNCTION_DEPENDENCY')
  assert.equal(cloudError({ errMsg: '145 code exit unexpected' }).category, 'FUNCTION_RUNTIME')
})

test('SDK 的 code 字段不能冒充业务错误绕过故障分类', async () => {
  const app = miniProgram(async () => { throw { code: 'ENV_EXPIRED', message: 'environment expired' } })
  await assert.rejects(app.load('miniprogram/utils/api.js').seat.getReservations(),
    error => error.category === 'ENV_UNAVAILABLE')
})

test('返回空 envelope 或非数组数据，明确报告服务数据异常', async () => {
  for (const result of [undefined, { result: null }, { result: {} }, { result: { code: 0, data: null } }]) {
    const app = miniProgram(async () => result)
    await assert.rejects(app.load('miniprogram/utils/api.js').seat.searchAvailable({}),
      error => error.category === 'INVALID_RESPONSE')
  }
})

test('409 冲突信息原样保留，silent 模式不标记为已弹窗', async () => {
  const app = miniProgram(async () => ({ result: { code: 409, message: '该讲次已被占用', data: null } }))
  await assert.rejects(app.load('miniprogram/utils/api.js').seat.reserve({}), error => {
    assert.equal(error.code, 409)
    assert.equal(error.message, '该讲次已被占用')
    assert.equal(error._handled, false)
    return true
  })
})

test('筛选失败显示服务故障，恢复后可重试并显示楼层区域', async () => {
  let fail = true
  const app = miniProgram(async () => {
    if (fail) throw { errMsg: 'environment isolated' }
    return { result: { code: 0, data: [{ _id: 's1', areaBelong: '10A', floor: 10 }] } }
  })
  const page = app.loadPage('seat-result')
  page.data.dayType = 'next'
  page.data.selectedLectures = [0]
  await page.searchSeats()
  assert.match(page.data.errorMessage, /云环境/)
  assert.equal(page.data.queried, false, '失败不能显示为没有空闲座位')
  fail = false
  await page.searchSeats()
  assert.equal(page.data.errorMessage, '')
  assert.equal(page.data.currentFloor, '10')
  assert.equal(page.data.currentArea, 'A')
})

test('我的预约读取分页，缺失旧记录讲次不再导致整页崩溃', async () => {
  const calls = []
  const app = miniProgram(async ({ data }) => {
    calls.push(data)
    return { result: { code: 0, data: [{ _id: `r${data.skip}`, seatID: '1A001' }],
      pagination: { hasMore: data.skip === 0 } } }
  })
  const page = app.loadPage('my-reservations')
  await page.loadReservations()
  assert.equal(page.data.reservations[0].lecturesLabel, '讲次数据异常')
  await page.onReachBottom()
  assert.equal(calls[1].skip, 1)
  assert.equal(page.data.reservations.length, 2)
  assert.equal(page.data.hasMore, false)
})

test('我的预约停服失败可见，重试后不保留错误状态', async () => {
  let fail = true
  const app = miniProgram(async () => {
    if (fail) throw { errMsg: 'environment suspended' }
    return { result: { code: 0, data: [], pagination: { hasMore: false } } }
  })
  const page = app.loadPage('my-reservations')
  await page.onShow()
  assert.match(page.data.errorMessage, /恢复云开发环境/)
  assert.equal(page.data.loading, false)
  fail = false
  await page.loadReservations({ type: 'tap' })
  assert.equal(page.data.errorMessage, '')
  assert.equal(page.data.reservations.length, 0)
})
