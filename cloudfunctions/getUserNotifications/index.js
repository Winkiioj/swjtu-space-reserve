/**
 * getUserNotifications - 获取用户通知列表（分页）
 *
 * 【收件人模型：fan-out —— 一个收件人一条文档】
 * 写入侧（submitApplication / approveApplication / rejectApplication）现在为
 * 每个收件人各 add() 一条文档，用单值字段 targetUser 标识收件人：
 *   - 普通用户：openid
 *   - 管理员：字面量 'admin'
 * 因此这里的查询条件是「targetUser 等于我」，isRead 天然就是「我是否已读」。
 *
 * 【向后兼容：必须同时兼容历史数组文档】
 * 数据库里已有的历史通知仍是 targetUsers: [openid, ...] 数组形式（一条文档
 * 服务多个收件人）。云数据库里 where({ targetUsers: uid }) 的语义是
 * 「数组包含 uid」，所以用
 *     _.or([{ targetUser: uid }, { targetUsers: uid }])
 * 同时命中新旧两种形态；若只按 targetUser 查，历史通知会全部消失。
 * 注意：历史文档的 isRead 仍被多个收件人共享，这是旧数据的固有限制，
 *      只能在数据迁移时才彻底解决（本次不修改历史数据）。
 *
 * 【分页】
 * 原实现只有 limit 没有 skip，前端「触底加载」拿到的第二页与第一页完全相同，
 * 追加后就是重复数据，且 hasMore 永远为 true（无限加载同一页）。
 * 现在支持 page/pageSize，并返回 total 与 hasMore 供前端判断。
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { requireAdmin } = require('./auth')
const _ = db.command

/** 单页上限：防止客户端传超大 pageSize 把整表拉走 */
const MAX_PAGE_SIZE = 50
const DEFAULT_PAGE_SIZE = 20

/**
 * 构造「收件人是我」的查询条件（同时兼容 targetUser 单值与 targetUsers 数组）
 *
 * 每次调用都重新构造：同一个 Command 对象被复用到多个查询里并不可靠。
 * @param {string} userId - 收件人标识（openid 或字面量 'admin'）
 */
function recipientFilter(userId) {
    return _.or([
        { targetUser: userId },
        { targetUsers: userId }
    ])
}

/**
 * 归一化分页参数：page >= 1，pageSize 限制在 1..50。
 * 兼容旧客户端只传 limit 的调用方式（旧版 api.js 的签名是 getList(userId, limit)）。
 * @param {object} event - 云函数入参
 * @returns {{page: number, pageSize: number}}
 */
function normalizePaging(event) {
    const rawPage = Number(event.page)
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1

    const rawSize = Number(event.pageSize != null ? event.pageSize : event.limit)
    const pageSize = Number.isFinite(rawSize) && rawSize >= 1
        ? Math.min(MAX_PAGE_SIZE, Math.floor(rawSize))
        : DEFAULT_PAGE_SIZE

    return { page, pageSize }
}

exports.main = async (event, context) => {
    try {
        // ===== 收件人一律取自服务端上下文 =====
        // 原实现信任客户端传入的 userId，且 getUserNotifications 无任何鉴权，
        // 因此传 userId:'admin' 就能读到全体管理员的通知、传他人 openid 就能
        // 读到他人通知内容（含姓名、事由、教室）。
        const callerOpenId = cloud.getWXContext().OPENID
        if (!callerOpenId) {
            return { code: 401, message: '未获取到微信身份，请重新登录', data: null }
        }

        // 管理员可同时看到发给 'admin' 的通知；普通用户只看自己的。
        //
        // 判定方式必须与其它管理端接口一致：用 requireAdmin（真实 openid 优先，
        // 兼容模式回退到 currentUserID）。原先只按 openid 查 identity==='admin'，
        // 于是「用 manager-login 以 admin001 登录、而自己那条 Users 记录其实是学生」
        // 会被判成普通用户 —— 而管理员通知都以 targetUser:'admin' 存储，
        // 结果就是管理端通知页一条都看不到。
        let isAdmin = false
        try {
            await requireAdmin(db, event.currentUserID)
            isAdmin = true
        } catch (e) {
            isAdmin = false
        }
        const userId = isAdmin ? 'admin' : callerOpenId

        const { page, pageSize } = normalizePaging(event)

        // 管理员：'admin' 广播 + 自己 openid 的通知都要能看到
        const filter = userId === 'admin'
            ? _.or([
                { targetUser: 'admin' },
                { targetUsers: 'admin' },
                { targetUser: callerOpenId },
                { targetUsers: callerOpenId }
              ])
            : recipientFilter(userId)

        const [countResult, listResult] = await Promise.all([
            db.collection('Notifications').where(filter).count(),
            db.collection('Notifications')
                .where(filter)
                // 与 getPendingApplications 的分页写法保持一致：单字段排序 + skip/limit。
                // 刻意不加第二个排序字段（如 _id），避免云数据库要求新的复合索引；
                // createdAt 完全并列时的跨页边界重叠由前端按 _id 去重兜底。
                .orderBy('createdAt', 'desc')
                .skip((page - 1) * pageSize)
                .limit(pageSize)
                .get()
        ])

        const total = countResult.total

        return {
            code: 0,
            message: '查询成功',
            data: {
                list: listResult.data,
                total,
                page,
                pageSize,
                hasMore: page * pageSize < total
            }
        }
    } catch (error) {
        console.error('getUserNotifications 错误:', error)
        return {
            code: 500,
            message: '查询失败',
            error: error.message
        }
    }
}
