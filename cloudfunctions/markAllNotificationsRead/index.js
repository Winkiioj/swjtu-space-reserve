/**
 * markAllNotificationsRead - 标记所有通知为已读
 *
 * 【安全约束：只能操作自己的通知】
 * 原实现直接使用客户端传入的 userId 作为过滤条件：
 *
 *     const { userId } = event
 *     .where({ targetUsers: _.in([userId, 'all']), isRead: false })
 *
 * 任何人只要传他人的 openid 就能把别人的通知全部标为已读；传入 'all'
 * 更会影响所有广播通知。现在改为以服务端可信 openid 为准。
 *
 * 说明：管理员收到的通知以字面量 'admin' 作为收件人标识
 *      （见 submitApplication / approveApplication / rejectApplication 的写入），
 *      因此管理员需额外匹配 'admin'。
 *
 * 【收件人模型：同时兼容两种文档形态】
 * 写入侧已改为 fan-out（一个收件人一条文档，单值字段 targetUser），
 * 历史文档仍是 targetUsers 数组。两者都要能标记，且与读取 / 计数
 * （getUserNotifications、getUnreadNotificationCount）保持同一套匹配语义，
 * 否则会出现「列表看不到但被清成已读」或「已读清得掉、未读数不到」。
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

exports.main = async (event, context) => {
    try {
        const wxContext = cloud.getWXContext()
        const callerOpenId = wxContext.OPENID

        if (!callerOpenId) {
            return { code: 401, message: '未获取到微信身份，请重新登录', data: null }
        }

        // 判断是否为管理员（决定是否需要一并处理收件人为 'admin' 的通知）
        let isAdmin = false
        try {
            const adminRes = await db.collection('Users')
                .where({ openid: callerOpenId, identity: 'admin' })
                .limit(1)
                .get()
            isAdmin = adminRes.data.length > 0
        } catch (e) {
            isAdmin = false
        }

        const targets = [...new Set(isAdmin ? [callerOpenId, 'admin'] : [callerOpenId])]

        // 与 getUserNotifications / getUnreadNotificationCount 保持完全一致的
        // 收件人匹配语义（兼容新旧两种文档形态）：
        //   - 新格式：targetUser 单值等值匹配（fan-out，一个收件人一条文档）
        //   - 历史格式：targetUsers 数组包含该收件人
        // 刻意不再使用 _.in([userId, 'all'])：广播文档的 isRead 会被所有收件人
        // 共享，一个人「全部已读」就把别人的未读清掉了，与 fan-out 的目标相反；
        // 若读取侧不认 'all' 而这里认，还会出现「已读清得掉、未读数不到」的偏差。
        const conditions = []
        for (const target of targets) {
            conditions.push({ targetUser: target, isRead: false })
            conditions.push({ targetUsers: target, isRead: false })
        }

        const result = await db.collection('Notifications')
            .where(_.or(conditions))
            .update({
                data: {
                    isRead: true,
                    updatedAt: Date.now()
                }
            })

        return {
            code: 0,
            message: '更新成功',
            data: { updatedCount: result.stats.updated }
        }
    } catch (error) {
        console.error('markAllNotificationsRead 错误:', error)
        return {
            code: 500,
            message: '更新失败',
            error: error.message
        }
    }
}
