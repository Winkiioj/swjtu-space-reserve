/**
 * setUserBlacklist - 设置/解除用户黑名单（管理员专用）
 *
 * 【为什么需要独立云函数】
 * admin-api.js 的 toggleUserBlacklist 原先调用 updateUserInfo 并传
 * { userId, isBlacklisted }，但 updateUserInfo 既没有 isBlacklisted 分支，
 * 也不做管理员校验。结果是：
 *   - 管理员点「拉黑」→ 云端静默不生效 → 前端回退 mock → 提示成功
 *   - 而 updateUserInfo 又能被任意用户调用改身份（提权漏洞）
 * 因此把黑名单操作独立出来：仅管理员可调，且只改 isBlacklisted 一个字段。
 *
 * 【入参】
 *   targetUserId 或 targetOpenId —— 二选一，定位目标用户
 *   isBlacklisted —— true 拉黑 / false 解除
 *   reason        —— 可选，记录原因
 *   currentUserID —— 兼容模式的鉴权回退（见 auth.js）
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { requireAdmin } = require('./auth')

exports.main = async (event = {}) => {
  const { targetUserId, targetOpenId, isBlacklisted, reason = '', currentUserID } = event

  // ===== 管理员校验（真实 openid 优先）=====
  let admin
  try {
    admin = await requireAdmin(db, currentUserID)
  } catch (err) {
    if (err && err.code && err.message) return err
    return { code: 403, message: '无权限' }
  }

  if (typeof isBlacklisted !== 'boolean') {
    return { code: 400, message: 'isBlacklisted 必须为布尔值' }
  }
  if (!targetUserId && !targetOpenId) {
    return { code: 400, message: '请提供 targetUserId 或 targetOpenId' }
  }

  try {
    // ===== 定位目标用户 =====
    // 前端用户管理页的「用户ID」有 openid 与 _id 两种传法，这里都兼容
    let user = null

    if (targetOpenId) {
      const res = await db.collection('Users').where({ openid: targetOpenId }).limit(1).get()
      user = res.data[0] || null
    }
    if (!user && targetUserId) {
      const res = await db.collection('Users').where({ userID: targetUserId }).limit(1).get()
      user = res.data[0] || null
    }
    if (!user && targetUserId) {
      // 兼容传入 openid 的情况
      const res = await db.collection('Users').where({ openid: targetUserId }).limit(1).get()
      user = res.data[0] || null
    }
    if (!user && targetUserId) {
      // 兼容传入文档 _id 的情况
      try {
        const res = await db.collection('Users').doc(targetUserId).get()
        user = res.data || null
      } catch (e) { /* 不存在则忽略 */ }
    }

    if (!user) {
      return { code: 404, message: '用户不存在' }
    }

    // ===== 安全护栏：不允许拉黑自己 =====
    if (user.identity === 'admin' && isBlacklisted) {
      return { code: 403, message: '不能拉黑管理员账号' }
    }

    await db.collection('Users').doc(user._id).update({
      data: {
        isBlacklisted,
        blacklistReason: isBlacklisted ? reason : '',
        blacklistUpdatedAt: Date.now(),
        blacklistUpdatedBy: admin.userID || admin.openid || '',
        updatedAt: Date.now()
      }
    })

    // 审计日志（失败不影响主流程）
    try {
      await db.collection('AuditLogs').add({
        data: {
          action: isBlacklisted ? 'add_blacklist' : 'remove_blacklist',
          targetType: 'user',
          targetId: user._id,
          adminId: admin.userID || admin.openid || '',
          details: { targetUserID: user.userID, targetOpenId: user.openid, reason },
          timestamp: Date.now()
        }
      })
    } catch (e) {
      console.warn('写入审计日志失败:', e.message)
    }

    return {
      code: 0,
      message: isBlacklisted ? '已加入黑名单' : '已解除黑名单',
      data: { userID: user.userID, isBlacklisted }
    }
  } catch (err) {
    console.error('setUserBlacklist 错误:', err)
    return { code: 500, message: '操作失败', error: err.message }
  }
}
