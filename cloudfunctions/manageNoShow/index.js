/**
 * manageNoShow - 爽约记录与信用管理（管理员）
 *
 * 【为什么需要它】
 * dailyReset 会自动把「未签到」的已批准申请标为爽约(5)，并在累计达到阈值时
 * 自动把用户加入黑名单。自动判定必然存在误判（例如用户确实到场但忘了签到），
 * 因此必须提供管理员复核与撤销的通道，否则黑名单只进不出，会误伤真实用户。
 *
 * 【支持的操作（action）】
 *   list            —— 查询爽约记录（按用户或按申请），分页
 *   revoke          —— 撤销某条爽约：申请回到已完成(4)，并回滚该用户的爽约计数
 *   resetUser       —— 清零某用户的爽约/违约计数，并（可选）解除黑名单
 *   blacklistUser   —— 手动拉黑/解除（等价于 setUserBlacklist，便于集中操作）
 *
 * 【入参】
 *   currentUserID - 管理员标识（兼容模式的鉴权回退，见 auth.js）
 *   action        - 见上
 *   applicationID - revoke 时必填
 *   targetUserId / targetOpenId - resetUser / blacklistUser 时用于定位用户
 *   isBlacklisted - blacklistUser 时的目标状态
 *   page / pageSize - list 时分页
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { RENTAL_STATUS, NO_SHOW_RULES } = require('./constants')

const MAX_PAGE_SIZE = 50

/**
 * 定位用户：支持 openid / userID / 文档 _id 三种传法
 * @param {object} opts
 * @returns {Promise<object|null>}
 */
async function findUser({ targetUserId, targetOpenId }) {
  if (targetOpenId) {
    const r = await db.collection('Users').where({ openid: targetOpenId }).limit(1).get()
    if (r.data[0]) return r.data[0]
  }
  if (targetUserId) {
    let r = await db.collection('Users').where({ userID: targetUserId }).limit(1).get()
    if (r.data[0]) return r.data[0]
    r = await db.collection('Users').where({ openid: targetUserId }).limit(1).get()
    if (r.data[0]) return r.data[0]
    try {
      const d = await db.collection('Users').doc(targetUserId).get()
      if (d.data) return d.data
    } catch (e) { /* 不存在 */ }
  }
  return null
}

exports.main = async (event = {}) => {
  const { currentUserID, action } = event

  // ===== 管理员校验（真实 openid 优先）=====
  let admin
  try {
    admin = await requireAdmin(db, currentUserID)
  } catch (err) {
    if (err && err.code && err.message) return err
    return fail(403, '无权限')
  }

  const adminId = admin.userID || admin.openid || ''
  const now = Date.now()

  try {
    // ================= list：查询爽约记录 =================
    if (action === 'list') {
      const rawPage = Number(event.page)
      const rawSize = Number(event.pageSize)
      const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1
      const pageSize = Number.isFinite(rawSize) && rawSize >= 1
        ? Math.min(MAX_PAGE_SIZE, Math.floor(rawSize))
        : 20

      const where = { rentalStatus: RENTAL_STATUS.NO_SHOW }
      if (event.targetUserId || event.targetOpenId) {
        const user = await findUser(event)
        if (!user) return fail(404, '用户不存在')
        where.proposerID = user.openid
      }

      const [countRes, listRes] = await Promise.all([
        db.collection('Applications').where(where).count(),
        db.collection('Applications')
          .where(where)
          .orderBy('noShowAt', 'desc')
          .skip((page - 1) * pageSize)
          .limit(pageSize)
          .get()
      ])

      return success({
        list: listRes.data,
        total: countRes.total,
        page,
        pageSize,
        hasMore: page * pageSize < countRes.total,
        blacklistThreshold: NO_SHOW_RULES.BLACKLIST_THRESHOLD
      })
    }

    // ================= revoke：撤销一条爽约 =================
    if (action === 'revoke') {
      const { applicationID } = event
      if (!applicationID) return fail(400, '缺少 applicationID')

      const appRes = await db.collection('Applications').doc(applicationID).get()
      const app = appRes.data
      if (!app) return fail(404, '申请不存在')
      if (app.rentalStatus !== RENTAL_STATUS.NO_SHOW) {
        return fail(400, '该申请不是爽约状态，无需撤销')
      }

      await db.collection('Applications').doc(applicationID).update({
        data: {
          rentalStatus: RENTAL_STATUS.COMPLETED,
          noShowRevokedAt: now,
          noShowRevokedBy: adminId,
          updatedAt: now
        }
      })

      // 回滚该用户的爽约/违约计数（不低于 0）
      let userUpdated = null
      const userRes = await db.collection('Users').where({ openid: app.proposerID }).limit(1).get()
      const user = userRes.data[0]
      if (user) {
        const nextNoShow = Math.max(0, (Number(user.noShowCount) || 0) - 1)
        const nextViolation = Math.max(0, (Number(user.violationCount) || 0) - 1)
        const updateUser = {
          noShowCount: nextNoShow,
          violationCount: nextViolation,
          updatedAt: now
        }
        // 若因爽约被自动拉黑、且现已低于阈值，则一并解除（人工复核通过）
        if (user.isBlacklisted && nextNoShow < NO_SHOW_RULES.BLACKLIST_THRESHOLD &&
            /累计爽约/.test(user.blacklistReason || '')) {
          updateUser.isBlacklisted = false
          updateUser.blacklistReason = ''
        }
        await db.collection('Users').doc(user._id).update({ data: updateUser })
        userUpdated = { userID: user.userID, noShowCount: nextNoShow, isBlacklisted: !!updateUser.isBlacklisted }
      }

      await db.collection('AuditLogs').add({
        data: {
          action: 'revoke_no_show',
          targetType: 'application',
          targetId: applicationID,
          adminId,
          details: { proposerID: app.proposerID, rentDate: app.rentDate },
          timestamp: now
        }
      }).catch(e => console.warn('审计写入失败:', e.message))

      return success({ applicationID, status: RENTAL_STATUS.COMPLETED, user: userUpdated })
    }

    // ================= resetUser：清零信用计数 =================
    if (action === 'resetUser') {
      const user = await findUser(event)
      if (!user) return fail(404, '用户不存在')

      const updateUser = {
        noShowCount: 0,
        violationCount: 0,
        updatedAt: now
      }
      if (event.clearBlacklist === true) {
        updateUser.isBlacklisted = false
        updateUser.blacklistReason = ''
        updateUser.blacklistUpdatedAt = now
      }

      await db.collection('Users').doc(user._id).update({ data: updateUser })

      await db.collection('AuditLogs').add({
        data: {
          action: 'reset_user_credit',
          targetType: 'user',
          targetId: user._id,
          adminId,
          details: { userID: user.userID, clearBlacklist: !!event.clearBlacklist },
          timestamp: now
        }
      }).catch(e => console.warn('审计写入失败:', e.message))

      return success({
        userID: user.userID,
        noShowCount: 0,
        violationCount: 0,
        isBlacklisted: event.clearBlacklist === true ? false : !!user.isBlacklisted
      })
    }

    // ================= blacklistUser：手动拉黑/解除 =================
    if (action === 'blacklistUser') {
      const { isBlacklisted, reason = '' } = event
      if (typeof isBlacklisted !== 'boolean') return fail(400, 'isBlacklisted 必须为布尔值')

      const user = await findUser(event)
      if (!user) return fail(404, '用户不存在')
      if (user.identity === 'admin' && isBlacklisted) {
        return fail(403, '不能拉黑管理员账号')
      }

      await db.collection('Users').doc(user._id).update({
        data: {
          isBlacklisted,
          blacklistReason: isBlacklisted ? reason : '',
          blacklistUpdatedAt: now,
          blacklistUpdatedBy: adminId,
          updatedAt: now
        }
      })

      await db.collection('AuditLogs').add({
        data: {
          action: isBlacklisted ? 'add_blacklist' : 'remove_blacklist',
          targetType: 'user',
          targetId: user._id,
          adminId,
          details: { userID: user.userID, reason },
          timestamp: now
        }
      }).catch(e => console.warn('审计写入失败:', e.message))

      return success({ userID: user.userID, isBlacklisted })
    }

    return fail(400, `不支持的 action：${action}。可选：list / revoke / resetUser / blacklistUser`)
  } catch (err) {
    console.error('manageNoShow 错误:', err)
    return fail(500, '操作失败', err.message)
  }
}
