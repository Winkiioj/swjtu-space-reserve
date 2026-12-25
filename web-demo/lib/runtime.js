const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { AsyncLocalStorage } = require('node:async_hooks')
const { createMemoryDb } = require('./memory-db')

const FUNCTIONS = new Set([
  'searchAvailableSeats', 'getAreaSeats', 'occupySeat', 'cancelReservation', 'getUserReservations',
  'searchAvailableClassrooms', 'getAllClassrooms', 'getClassroomDetail', 'getClassroomStatus',
  'getClassroomSchedule', 'submitApplication', 'getUserApplications', 'cancelApplication', 'checkIn',
  'toggleFavoriteClassroom', 'getUserNotifications', 'getUnreadNotificationCount', 'markNotificationRead',
  'markAllNotificationsRead', 'getAdminStats', 'getPendingApplications', 'getReviewedApplications',
  'getApplicationDetail', 'approveApplication', 'rejectApplication', 'revokeReview',
  'getAllUsers', 'setUserBlacklist', 'getHeatmapData', 'getAppTrends', 'promoteWaitlist'
])

function createRuntime(initial, options = {}) {
  const db = createMemoryDb(initial)
  const root = path.resolve(__dirname, '../../cloudfunctions')
  const cache = new Map()
  const context = new AsyncLocalStorage()
  let queue = Promise.resolve()
  const cloud = {
    DYNAMIC_CURRENT_ENV: 'course-demo-memory', init() {}, database: () => db,
    getWXContext: () => ({ OPENID: context.getStore() || '' }),
    callFunction: async ({ name, data }) => ({ result: await direct(name, data) }),
    openapi: { subscribeMessage: { send: async () => ({ errCode: 0 }) } }
  }
  function load(file) {
    if (!path.extname(file)) file += '.js'
    file = path.resolve(file)
    if (!file.startsWith(root + path.sep)) throw new Error('云函数路径超出项目范围')
    if (cache.has(file)) return cache.get(file).exports
    const module = { exports: {} }
    cache.set(file, module)
    const requireLocal = name => {
      if (name === 'wx-server-sdk') return cloud
      if (!name.startsWith('./') && !name.startsWith('../')) throw new Error(`演示不支持依赖 ${name}`)
      return load(path.resolve(path.dirname(file), name))
    }
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      module, exports: module.exports, require: requireLocal,
      console: options.console || console, Date: options.Date || Date,
      setTimeout, clearTimeout, Buffer,
      process: { env: { REQUIRE_REAL_OPENID: 'true' } }
    }, { filename: file })
    return module.exports
  }
  async function direct(name, data = {}) {
    if (!FUNCTIONS.has(name)) return { code: 404, message: '演示未开放此函数' }
    const handler = load(path.join(root, name, 'index.js'))
    return handler.main(data, {})
  }
  return {
    db,
    invoke(name, data, openid) {
      const job = queue.then(() => context.run(openid, () => direct(name, data)))
      queue = job.catch(() => {})
      return job.then(value => JSON.parse(JSON.stringify(value)))
    }
  }
}

module.exports = { createRuntime, FUNCTIONS }
