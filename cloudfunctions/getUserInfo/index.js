/**
 * getUserInfo - 获取用户信息
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

exports.main = async (event, context) => {
    try {
        // 身份取自服务端上下文。原实现用客户端传入的 userId 查询并可能据此
        // 创建用户记录，等于可以读取他人资料、也能以任意 openid 造记录。
        const userId = cloud.getWXContext().OPENID

        if (!userId) {
            return {
                code: 401,
                message: '未获取到微信身份，请重新登录',
                data: null
            }
        }

        const result = await db.collection('Users')
            .where({ openid: userId })
            .get()

        if (result.data.length === 0) {
            // 如果用户不存在，创建一个新用户记录
            const newUser = {
                openid: userId,
                identity: 'student',
                studentId: '',
                phone: '',
                email: '',
                isBlacklisted: false,
                createdAt: Date.now(),
                updatedAt: Date.now()
            }

            await db.collection('Users').add({ data: newUser })

            return {
                code: 0,
                message: '用户已创建',
                data: newUser
            }
        }

        return {
            code: 0,
            message: '查询成功',
            data: result.data[0]
        }
    } catch (error) {
        console.error('getUserInfo 错误:', error)
        return {
            code: 500,
            message: '查询失败',
            error: error.message
        }
    }
}