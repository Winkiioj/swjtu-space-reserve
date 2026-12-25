/* ============================================================================
 * ⚠️ 自动生成文件 — 请勿直接修改
 * 真源：cloudfunctions/_shared/auth.js
 * 同步：node scripts/sync-shared.js
 * ========================================================================== */
/**
 * auth.js — 管理员身份校验（共享模块）
 *
 * 【背景：为什么不能直接信任 currentUserID】
 * 原实现只有 `requireAdmin(db, currentUserID)`，其中 currentUserID 由**客户端**
 * 通过 wx.cloud.callFunction 的 data 传入。它校验的是「这个字符串在 Users 表里
 * 是不是一个 admin」，而不是「调用者本人是不是这个 admin」。任何人只要知道
 * 一个管理员的标识，就能获得全部管理权限。
 *
 * 真正的权威身份只能来自 `cloud.getWXContext().OPENID`（微信平台注入，客户端
 * 无法伪造）。因此本模块统一改为**优先使用真实 openid**。
 *
 * 【渐进迁移（本项目的现实约束）】
 * 历史数据里管理员的 openid 是 `dev_openid_admin001` 这类**假值**
 * （见 initUsers/TEST_USERS），与真实 openid 对不上。若立刻只认真实 openid，
 * 部署后所有管理函数都会 403，管理端直接不可用。
 * 因此提供两种模式：
 *
 *   - 兼容模式（默认）
 *       先按真实 openid 查；查不到再回退到 currentUserID，并**打印警告**，
 *       便于在云函数日志里发现尚未完成迁移的调用方。
 *
 *   - 严格模式（设置云函数环境变量 REQUIRE_REAL_OPENID=true）
 *       只认真实 openid，永不回退。
 *
 * 迁移步骤：见 docs/第一阶段改动说明.md
 */

/**
 * 取调用者的真实身份（云函数上下文中由微信注入，不可伪造）
 * @returns {string|null}
 */
function getCallerOpenId() {
  try {
    const cloud = require('wx-server-sdk')
    const ctx = cloud.getWXContext() || {}
    return ctx.OPENID || null
  } catch (e) {
    return null
  }
}

/** 是否启用严格模式（只认真实 openid） */
function isStrictMode() {
  return process.env.REQUIRE_REAL_OPENID === 'true'
}

/** 兼容模式下的迁移告警做 1 小时节流，避免刷爆日志 */
let lastFallbackWarnAt = 0
function warnFallback(legacyId, callerOpenId) {
  const now = Date.now()
  if (now - lastFallbackWarnAt < 60 * 60 * 1000) return
  lastFallbackWarnAt = now
  console.warn(
    '[auth] 兼容模式回退到客户端传入的 currentUserID=' + legacyId +
    '（真实 openid=' + (callerOpenId || '无') + '）。' +
    '这意味着鉴权仍可被伪造，请尽快把该管理员的 Users.openid 更新为真实 openid，' +
    '然后设置环境变量 REQUIRE_REAL_OPENID=true 启用严格模式。'
  )
}

/**
 * 校验当前调用者是否为管理员
 *
 * @param {Object} db - cloud.database() 实例
 * @param {string} [legacyUserID] - 兼容模式下的回退标识（客户端传入，不可信）
 * @returns {Promise<Object>} 命中的用户文档
 * @throws {{code:number,message:string}} 401 未登录 / 403 无权限
 */
async function requireAdmin(db, legacyUserID) {
  const callerOpenId = getCallerOpenId()

  // ---- ① 优先：用真实 openid 定位管理员 ----
  if (callerOpenId) {
    const res = await db.collection('Users')
      .where({ openid: callerOpenId, identity: 'admin' })
      .limit(1)
      .get()
    if (res.data.length > 0) {
      return res.data[0]
    }
  }

  // ---- ② 严格模式：到此为止 ----
  if (isStrictMode()) {
    if (!callerOpenId) {
      throw { code: 401, message: '未获取到微信身份，请重新登录' }
    }
    throw { code: 403, message: '无权限' }
  }

  // ---- ③ 兼容模式回退：仍按旧方式用客户端传来的标识查，但留下告警 ----
  if (legacyUserID) {
    const res = await db.collection('Users')
      .where({ userID: legacyUserID, identity: 'admin' })
      .limit(1)
      .get()
    if (res.data.length > 0) {
      warnFallback(legacyUserID, callerOpenId)
      return res.data[0]
    }

    // 兼容 openid 形式的标识（旧前端曾把 openid 放进 currentUserID）
    const res2 = await db.collection('Users')
      .where({ openid: legacyUserID, identity: 'admin' })
      .limit(1)
      .get()
    if (res2.data.length > 0) {
      warnFallback(legacyUserID, callerOpenId)
      return res2.data[0]
    }
  }

  if (!callerOpenId && !legacyUserID) {
    throw { code: 401, message: '未提供用户标识' }
  }
  throw { code: 403, message: '无权限' }
}

/**
 * 仅检查是否为管理员，返回 boolean（用于条件路径）
 * @param {Object} db
 * @param {string} [legacyUserID]
 * @returns {Promise<boolean>}
 */
async function checkAdmin(db, legacyUserID) {
  try {
    await requireAdmin(db, legacyUserID)
    return true
  } catch (e) {
    return false
  }
}

module.exports = { requireAdmin, checkAdmin, getCallerOpenId, isStrictMode }
