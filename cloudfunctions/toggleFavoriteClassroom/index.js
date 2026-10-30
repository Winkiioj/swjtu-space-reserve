/**
 * toggleFavoriteClassroom - 收藏/取消收藏教室（云端同步）
 *
 * 用户在教室详情页点击收藏时调用，收藏状态跟随账号(openid)，跨设备同步。
 * - 已收藏 → 取消收藏（从 favoriteClassrooms 移除）
 * - 未收藏 → 添加收藏（push 进 favoriteClassrooms）
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

exports.main = async (event) => {
    try {
        const { classroomId } = event
        // 身份取自服务端上下文，不信任客户端传入的 userOpenID
        // （否则可伪造他人 openid 篡改其收藏列表）
        const openid = cloud.getWXContext().OPENID

        // ===== 参数校验 =====
        if (!openid) {
            return { code: 401, message: '未获取到微信身份，请重新登录', data: null }
        }
        if (!classroomId) {
            return { code: 400, message: '教室ID不能为空', data: null }
        }

        // ===== 校验教室存在 =====
        let classroom = null
        try {
            const cRes = await db.collection('Classrooms').doc(classroomId).get()
            if (cRes && cRes.data && cRes.data._id) classroom = cRes.data
        } catch (e) {
            console.log('教室 _id 直查失败:', e.message)
        }
        if (!classroom) {
            return { code: 404, message: '教室不存在', data: null }
        }

        // ===== 获取当前用户 =====
        const userRes = await db.collection('Users')
            .where({ openid })
            .limit(1)
            .get()
        if (userRes.data.length === 0) {
            return { code: 404, message: '用户不存在', data: null }
        }
        const user = userRes.data[0]

        // ===== toggle 收藏状态 =====
        const favorites = user.favoriteClassrooms || []
        const isFavorite = favorites.includes(classroomId)

        await db.collection('Users').doc(user._id).update({
            data: {
                favoriteClassrooms: isFavorite ? _.pull(classroomId) : _.push(classroomId),
                updatedAt: Date.now()
            }
        })

        return {
            code: 0,
            message: isFavorite ? '已取消收藏' : '已收藏',
            data: { isFavorite: !isFavorite }
        }
    } catch (error) {
        console.error('toggleFavoriteClassroom 错误:', error)
        return { code: 500, message: '操作失败', error: error.message }
    }
}
