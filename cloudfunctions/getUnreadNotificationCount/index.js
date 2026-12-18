/**
 * getUnreadNotificationCount - 获取未读通知数量
 *
 * 【收件人模型与语义统一】
 * 写入侧已改为 fan-out：一个收件人一条文档，用单值字段 targetUser 标识收件人
 * （管理员仍为字面量 'admin'）。这里必须与 getUserNotifications 使用**同一套
 * 收件人匹配语义**，否则会出现「列表看得到、未读数不到」的偏差：
 *   - 新格式：targetUser 单值等值匹配
 *   - 历史格式：targetUsers 数组（云数据库 where 语义为「数组包含」）
 *
 * 【为什么不用 _.in([userId, 'all']) 这种广播写法】
 * 广播文档（所有用户共用一条）只有一个 isRead 字段，任何人标记已读都会把
 * 其余人的未读一起清掉 —— 这正是本次 fan-out 要消除的问题。
 * 因此读取 / 计数 / 全部标记已读三处一律只按「真实收件人」匹配，
 * 不引入 'all' 之类的广播收件人，保持语义完全一致。
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const { requireAdmin } = require('./auth')

exports.main = async (event, context) => {
    try {
        // ===== 收件人取自服务端上下文 =====
        // 原实现信任客户端传入的 userId，任何人传 userId:'admin' 即可读到
        // 全体管理员的未读数，传他人 openid 即可探测他人通知量。
        const callerOpenId = cloud.getWXContext().OPENID
        if (!callerOpenId) {
            return { code: 401, message: '未获取到微信身份，请重新登录', data: null }
        }

        // 管理员还需要统计发给 'admin' 的通知，与 getUserNotifications 保持一致。
        // 同样改用 requireAdmin 判定（真实 openid 优先，兼容模式回退 currentUserID），
        // 否则"以 admin001 登录但自己记录是学生"时未读数恒为 0。
        let isAdmin = false
        try {
            await requireAdmin(db, event.currentUserID)
            isAdmin = true
        } catch (e) {
            isAdmin = false
        }

        // 与 getUserNotifications 使用同一套收件人匹配语义
        const orConditions = [
            // 新格式：该收件人自己的一条文档
            { targetUser: callerOpenId, isRead: false },
            // 历史格式：targetUsers 数组包含该收件人（isRead 被共享，旧数据固有限制）
            { targetUsers: callerOpenId, isRead: false }
        ]
        if (isAdmin) {
            orConditions.push({ targetUser: 'admin', isRead: false })
            orConditions.push({ targetUsers: 'admin', isRead: false })
        }

        const result = await db.collection('Notifications')
            .where(_.or(orConditions))
            .count()

        return {
            code: 0,
            message: '查询成功',
            data: { count: result.total }
        }
    } catch (error) {
        console.error('getUnreadNotificationCount 错误:', error)
        return {
            code: 500,
            message: '查询失败',
            error: error.message
        }
    }
}
