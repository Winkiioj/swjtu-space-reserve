/**
 * markNotificationRead - 标记通知为已读
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

exports.main = async (event, context) => {
    try {
        const { notificationId } = event

        if (!notificationId) {
            return {
                code: 400,
                message: '通知ID不能为空',
                data: null
            }
        }

        // 归属校验：只能标记发给自己的通知。
        // 原实现只按 notificationId 直接更新，任何人拿到 ID 就能把他人通知标为已读。
        const wxContext = cloud.getWXContext()
        const callerOpenId = wxContext.OPENID
        if (!callerOpenId) {
            return { code: 401, message: '未获取到微信身份，请重新登录', data: null }
        }

        const notifRes = await db.collection('Notifications').doc(notificationId).get()
        const notif = notifRes.data
        if (!notif) {
            return { code: 404, message: '通知不存在', data: null }
        }

        // 归属校验必须同时兼容两种文档形态（否则升级后旧通知一律 403）：
        //   - 新格式：targetUser 为单个收件人标识（openid 或字面量 'admin'）
        //   - 历史格式：targetUsers 为收件人数组，isRead 被多个收件人共享
        // 管理员通知的收件人标识是字面量 'admin'，需要额外确认调用者确实是管理员。
        const singleTarget = typeof notif.targetUser === 'string' ? notif.targetUser : ''
        const targets = Array.isArray(notif.targetUsers) ? notif.targetUsers : []
        const hasAdminTarget = singleTarget === 'admin' || targets.includes('admin')
        const isOwner = singleTarget === callerOpenId
            || targets.includes(callerOpenId)
            || (hasAdminTarget && await isAdmin(callerOpenId))
        if (!isOwner) {
            return { code: 403, message: '无权操作此通知', data: null }
        }

        const result = await db.collection('Notifications')
            .doc(notificationId)
            .update({
                data: {
                    isRead: true,
                    updatedAt: Date.now()
                }
            })

        if (result.stats.updated === 0) {
            return {
                code: 404,
                message: '通知不存在',
                data: null
            }
        }

        return {
            code: 0,
            message: '更新成功',
            data: null
        }
    } catch (error) {
        console.error('markNotificationRead 错误:', error)
        return {
            code: 500,
            message: '更新失败',
            error: error.message
        }
    }
}

/**
 * 判断某 openid 是否为管理员。
 * 管理员通知使用字面量 'admin' 作为收件人标识，因此需要单独确认调用者身份。
 * @param {string} openid
 * @returns {Promise<boolean>}
 */
async function isAdmin(openid) {
    try {
        const res = await db.collection('Users')
            .where({ openid, identity: 'admin' })
            .limit(1)
            .get()
        return res.data.length > 0
    } catch (e) {
        return false
    }
}