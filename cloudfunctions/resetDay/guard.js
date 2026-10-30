/* ============================================================================
 * ⚠️ 自动生成文件 — 请勿直接修改
 * 真源：cloudfunctions/_shared/guard.js
 * 同步：node scripts/sync-shared.js
 * ========================================================================== */
/**
 * guard.js — 云函数访问控制（共享模块）
 *
 * 本模块集中处理三类云函数的访问控制，避免各函数各写一套、遗漏校验：
 *
 *   ① 定时任务（dailyReset / dailySeatProgress / expireReservations /
 *      processReviewNotifications）
 *      —— 只允许定时触发或管理员手动触发，防止任意用户反复调用导致
 *         数据被「推进一天」。
 *
 *   ② 运维/测试工具（initSeats / clearSeats / cleanupClassrooms /
 *      initUsers / initTestData / initTestClassrooms / clearTestData /
 *      resetDay / batchImport / batchCreateApps / fixSeatMatrix / dataStats）
 *      —— 这些函数能清库、重建数据、注入伪造用户，必须：管理员身份 +
 *         测试环境开关 双重限制。
 *
 *   ③ 初始化数据（initUsers / initTestData）
 *      —— 除了上面的双重限制，还允许「系统内尚无任何管理员」时的一次性引导，
 *         否则全新环境永远无法产生第一个管理员。
 *
 * 安全前提：本模块依赖 auth.js 的 requireAdmin，而后者已改为**优先使用
 * cloud.getWXContext().OPENID**（客户端无法伪造）。详见 auth.js 的说明。
 */

const { requireAdmin, getCallerOpenId } = require('./auth')

/** 测试/运维工具的环境开关：未显式设为 'true' 时一律拒绝执行 */
const TEST_TOOLS_ENV = 'ALLOW_TEST_TOOLS'

/**
 * 判断是否允许执行测试/运维工具
 * @returns {boolean}
 */
function testToolsAllowed() {
  return process.env[TEST_TOOLS_ENV] === 'true'
}

/**
 * 判断本次调用是否来自定时触发器
 * 定时触发时 context 会携带 TRIGGER_SRC='timer' 与 triggerName。
 * 该字段形态官方未完全固定，故两者任一命中即视为定时触发。
 * @param {object} context
 * @returns {boolean}
 */
function isTimerTrigger(context) {
  if (!context || typeof context !== 'object') return false
  return context.TRIGGER_SRC === 'timer' || typeof context.triggerName === 'string'
}

/**
 * 定时任务守卫：允许「定时触发」或「管理员手动触发」，其余一律拒绝。
 * 返回 null 表示通过；返回对象表示应直接作为响应返回（拒绝）。
 *
 * @param {object} db
 * @param {object} event - 云函数 event（取 currentUserID 作为兼容回退）
 * @param {object} context - 云函数 context
 * @returns {Promise<null|{code:number,message:string}>}
 */
async function requireTimerOrAdmin(db, event, context) {
  if (isTimerTrigger(context)) return null

  const legacyId = event && event.currentUserID
  try {
    await requireAdmin(db, legacyId)
    return null
  } catch (err) {
    if (err && err.code && err.message) return { code: err.code, message: err.message }
    return { code: 403, message: '无权限' }
  }
}

/**
 * 测试/运维工具守卫：要求「管理员身份」且「已开启测试工具开关」。
 * 双重限制的原因：这些函数能删除全部教室/座位/申请，仅靠管理员身份
 * 仍可能因管理员误操作造成不可逆的数据丢失。
 *
 * @param {object} db
 * @param {object} event
 * @param {object} options
 * @param {boolean} [options.allowBootstrap=false] - 系统内无管理员时，允许调用者
 *        通过 bootstrapAdmin 一次性引导（仅 initUsers/initTestData 使用）
 * @returns {Promise<null|{code:number,message:string}>}
 */
async function requireTestTool(db, event, options = {}) {
  const legacyId = event && event.currentUserID
  const callerOpenId = getCallerOpenId()

  // ① 引导通道：系统内一个管理员都没有时，允许建立第一个管理员
  if (options.allowBootstrap) {
    try {
      const adminCount = await db.collection('Users')
        .where({ identity: 'admin' })
        .count()
      if (adminCount.total === 0 && callerOpenId) {
        console.warn('[guard] 系统内暂无管理员，放行 bootstrap 调用，openid=' + callerOpenId)
        return null
      }
    } catch (e) {
      // 集合不存在等情况按「已有管理员」处理，走正常校验
    }
  }

  // ② 管理员身份
  try {
    await requireAdmin(db, legacyId)
  } catch (err) {
    if (err && err.code && err.message) return { code: err.code, message: err.message }
    return { code: 403, message: '无权限' }
  }

  // ③ 测试环境开关
  if (!testToolsAllowed()) {
    return {
      code: 403,
      message: `该运维工具已停用。如需使用，请在云函数环境变量中设置 ${TEST_TOOLS_ENV}=true`
    }
  }

  return null
}

/**
 * 把调用者引导为管理员（仅在系统内无任何管理员时生效）
 * @param {object} db
 * @returns {Promise<{ok:boolean, message:string, openid?:string}>}
 */
async function bootstrapAdmin(db) {
  const callerOpenId = getCallerOpenId()
  if (!callerOpenId) {
    return { ok: false, message: '未获取到微信身份，无法引导管理员' }
  }

  const adminCount = await db.collection('Users').where({ identity: 'admin' }).count()
  if (adminCount.total > 0) {
    return { ok: false, message: '系统中已存在管理员，引导通道已关闭' }
  }

  const res = await db.collection('Users')
    .where({ openid: callerOpenId })
    .limit(1)
    .get()

  if (res.data.length === 0) {
    return {
      ok: false,
      message: '未找到你的用户记录，请先在小程序中使用微信登录一次，再执行本操作'
    }
  }

  await db.collection('Users').doc(res.data[0]._id).update({
    data: { identity: 'admin', updatedAt: Date.now() }
  })

  return { ok: true, message: '已将你设置为管理员', openid: callerOpenId }
}

module.exports = {
  TEST_TOOLS_ENV,
  testToolsAllowed,
  isTimerTrigger,
  requireTimerOrAdmin,
  requireTestTool,
  bootstrapAdmin
}
