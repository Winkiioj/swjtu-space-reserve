/**
 * bindStudentId - 微信登录后绑定学号/工号
 *
 * 将微信 openid 关联到已有的学号/工号记录上。
 *
 * 【安全约束】
 * 原实现的 openid 完全来自客户端入参：
 *
 *     const { openid, userID } = event            // ← openid 由调用方提供
 *     ...
 *     if (user.openid) {
 *       await db.collection('Users').doc(user._id).update({ data: { openid } })  // ← 静默顶掉旧机主
 *     }
 *
 * 由此产生两个越权路径：
 *   ① 传自己的 openid + 他人学号 → 把他人学号抢绑到自己微信
 *   ② 传管理员 devOpenid + 自己的学号 → 把该身份绑到自己账号（会话劫持）
 * 且原逻辑在「目标学号已被他人绑定」时会**静默覆盖**，旧机主在不知情下丢失绑定。
 *
 * 现在：
 *   - openid 一律取自 cloud.getWXContext().OPENID（客户端无法伪造）
 *   - 目标学号已被**其他** openid 绑定时，默认拒绝并提示联系管理员，
 *     不再静默顶掉（如确需换微信，由管理员在控制台解绑后重绑）
 *   - 全部 where 查询加 limit(1)，避免 userID 重复时取到任意记录
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

/** 学号/工号格式：8-12 位数字（可按学校规则调整） */
const USER_ID_PATTERN = /^\d{8,12}$/

exports.main = async (event, context) => {
    try {
        const { userID } = event

        // ===== 身份一律取自服务端上下文 =====
        const wxContext = cloud.getWXContext()
        const openid = wxContext.OPENID || null

        if (!openid) {
            return { code: 401, message: '未获取到微信身份，请重新登录', data: null }
        }
        if (!userID) {
            return { code: 400, message: '参数不完整', data: null }
        }

        // ===== 学号格式校验 =====
        const normalizedUserID = String(userID).trim()
        if (!USER_ID_PATTERN.test(normalizedUserID)) {
            return { code: 400, message: '学号/工号格式不正确（应为 8-12 位数字）', data: null }
        }

        // 1. 检查当前 openid 是否已绑定过学号
        const selfResult = await db.collection('Users').where({ openid }).limit(20).get()
        const alreadyBound = selfResult.data.find(u => !!u.userID)
        if (alreadyBound) {
            return { code: 409, message: '该微信账号已绑定过学号: ' + alreadyBound.userID, data: null }
        }

        // 2. 按 userID 查找目标用户记录
        const userResult = await db.collection('Users').where({ userID: normalizedUserID }).limit(1).get()
        if (userResult.data.length === 0) {
            return { code: 404, message: '该学号/工号未在系统中注册，请联系管理员', data: null }
        }

        const user = userResult.data[0]

        const buildResult = () => ({
            code: 0,
            message: '绑定成功',
            data: {
                openid, userID: user.userID, userName: user.userName,
                identity: user.identity, department: user.department || '',
                phone: user.phone || '', isBlacklisted: user.isBlacklisted || false,
                avatarUrl: user.avatarUrl || '', nickName: user.nickName || user.userName,
                isBound: true
            }
        })

        // 3. 已绑定自己 → 直接成功
        if (user.openid === openid) {
            return { ...buildResult(), message: '已绑定' }
        }

        // 4. 目标学号已被其他 openid 绑定 → 拒绝，避免静默顶掉旧机主
        if (user.openid) {
            console.warn(
                `[bindStudentId] 拒绝绑定：学号 ${user.userID} 已绑定到其他微信账号。` +
                `请求者 openid=${openid}`
            )
            return {
                code: 409,
                message: '该学号/工号已绑定其他微信账号。如需更换微信，请联系管理员解绑',
                data: null
            }
        }

        // 5. 首次绑定（目标记录 openid 为空）
        await db.collection('Users').doc(user._id).update({
            data: { openid, updatedAt: Date.now() }
        })

        // 清理孤儿记录：同 openid 但无 userID 的空记录（自动注册时产生的）
        const orphanRecords = await db.collection('Users')
            .where({ openid, userID: '' })
            .limit(20)
            .get()
        for (const r of orphanRecords.data) {
            if (r._id !== user._id) {
                await db.collection('Users').doc(r._id).remove()
                console.log('已清理孤儿记录:', r._id)
            }
        }

        return buildResult()
    } catch (error) {
        console.error('bindStudentId 错误:', error)
        return { code: 500, message: '绑定失败', error: error.message }
    }
}
