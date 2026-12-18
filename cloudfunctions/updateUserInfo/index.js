/**
 * updateUserInfo - 更新用户信息
 *
 * 【安全约束：字段白名单 + 身份不可自改】
 *
 * 原实现接受任意 event 字段，其中 `identity` 会被直接写入 Users：
 *
 *     const { userId, studentId, phone, email, identity } = event
 *     if (identity !== undefined) updateData.identity = identity     // ← 提权入口
 *     await db.collection('Users').where({ openid: userId }).update(...)
 *
 * 任何已登录用户只要调用
 *     updateUserInfo({ userId: 自己的openid, identity: 'admin' })
 * 就能把自己变成管理员，进而获得审批、导入、拉黑等全部权限
 * （详见 docs/代码审查与优化方案.md C2）。
 *
 * 现在：
 *   ① 只允许普通资料字段（phone / email / nickName / avatarUrl / department）
 *   ② identity / isBlacklisted / userID 等敏感字段**一律忽略**，由管理员专用
 *      云函数 setUserBlacklist 与 bindStudentId 处理
 *   ③ 目标用户只能是自己 —— 以服务端可信的 openid 为准，不再使用客户端传入的 userId
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { requireAdmin, getCallerOpenId } = require('./auth')

/** 允许用户自行更新的普通资料字段白名单 */
const SELF_EDITABLE_FIELDS = ['phone', 'email', 'nickName', 'avatarUrl', 'department']

/** 用户不可自改、需要管理员权限的敏感字段（出现即忽略并记录） */
const ADMIN_ONLY_FIELDS = ['identity', 'isBlacklisted', 'userID', 'userName', 'totalRentals']

exports.main = async (event = {}) => {
  try {
    // ===== ① 确定目标用户：以服务端可信 openid 为准 =====
    const callerOpenId = getCallerOpenId()
    const targetOpenIdFromClient = event.userId

    // 允许管理员代改他人资料；普通用户只能改自己
    let targetOpenId = callerOpenId
    let isAdmin = false

    try {
      await requireAdmin(db, event.currentUserID)
      isAdmin = true
    } catch (e) {
      isAdmin = false
    }

    if (isAdmin && targetOpenIdFromClient && targetOpenIdFromClient !== callerOpenId) {
      // 管理员按 openid 精确指定目标用户
      targetOpenId = targetOpenIdFromClient
    }

    if (!targetOpenId) {
      return {
        code: 401,
        message: '未获取到微信身份，请重新登录',
        data: null
      }
    }

    // ===== ② 构造更新内容：只走白名单 =====
    const updateData = { updatedAt: Date.now() }
    const ignored = []

    for (const field of SELF_EDITABLE_FIELDS) {
      if (event[field] !== undefined) updateData[field] = event[field]
    }

    for (const field of ADMIN_ONLY_FIELDS) {
      if (event[field] !== undefined) ignored.push(field)
    }
    if (ignored.length > 0) {
      // 这是提权尝试的强信号，务必留日志
      console.warn(
        `[updateUserInfo] 已忽略不可自改字段 ${ignored.join(',')}，` +
        `调用者 openid=${callerOpenId || '无'}`
      )
    }

    if (Object.keys(updateData).length <= 1) {
      return {
        code: 400,
        message: ignored.length > 0
          ? `不允许修改字段：${ignored.join(', ')}`
          : '没有需要更新的字段',
        data: null
      }
    }

    // ===== ③ 更新（管理员按 openid 精确指定；普通用户按自己的 openid）=====
    const result = await db.collection('Users')
      .where({ openid: targetOpenId })
      .update({ data: updateData })

    if (result.stats.updated === 0) {
      return { code: 404, message: '用户不存在', data: null }
    }

    return {
      code: 0,
      message: '更新成功',
      data: updateData,
      ignoredFields: ignored
    }
  } catch (error) {
    console.error('updateUserInfo 错误:', error)
    return {
      code: 500,
      message: '更新失败',
      error: error.message
    }
  }
}
