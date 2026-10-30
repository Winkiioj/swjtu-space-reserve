/**
 * wechatLogin - 微信登录（唯一登录入口）
 *
 * 1. 通过微信 code 获取 openid
 * 2. 按 openid 查找 Users 表
 *    - 找到 → 返回用户信息（isBound 取决于 userID 是否为空）
 *    - 没找到 → 自动创建新用户（userID 为空，isBound: false）
 * 3. 开发环境支持 devOpenid 参数模拟登录（默认关闭，见下）
 *
 * 【devOpenid 的安全约束】
 * 原实现无条件接受客户端传入的 devOpenid，且优先于真实 OPENID：
 *
 *     if (devOpenid) { openid = devOpenid }        // ← 无任何环境判断
 *     else if (code) { openid = cloud.getWXContext().OPENID }
 *
 * 这意味着任何客户端只要调用 wechatLogin({ devOpenid: 'dev_openid_admin001' })
 * 就能以该身份登录（管理员 devOpenid 明文写在 login/index.js 里）。
 * 前端 `envVersion === 'develop'` 的判断只是 UI 显隐，直接调云函数即可绕过。
 *
 * 现在：默认**拒绝** devOpenid，只有满足以下任一条件才放行
 *   ① 云函数环境变量 ALLOW_DEV_LOGIN=true （在测试环境的云函数配置里设置）
 *   ② 调用者的真实 openid 在 DEV_LOGIN_OPENIDS 白名单内（逗号分隔）
 *   ③ 调用者本身就是 Users 表里的管理员（便于管理员用测试账号调试）
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

/**
 * 判断是否允许使用 devOpenid 模拟登录
 * @param {string|null} callerOpenId
 * @returns {Promise<boolean>}
 */
async function isDevLoginAllowed(callerOpenId) {
  // ① 环境变量开关
  if (process.env.ALLOW_DEV_LOGIN === 'true') return true

  if (!callerOpenId) return false

  // ② openid 白名单
  const allowList = (process.env.DEV_LOGIN_OPENIDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  if (allowList.includes(callerOpenId)) return true

  // ③ 真实身份是管理员
  try {
    const res = await db.collection('Users')
      .where({ openid: callerOpenId, identity: 'admin' })
      .limit(1)
      .get()
    if (res.data.length > 0) return true
  } catch (e) {
    console.warn('[wechatLogin] 管理员校验失败:', e.message)
  }

  return false
}

exports.main = async (event, context) => {
    try {
        const { code, userInfo, devOpenid } = event

        const wxContext = cloud.getWXContext()
        const callerOpenId = wxContext.OPENID || null

        // ===== 获取 openid =====
        let openid = null
        if (devOpenid) {
            // 开发环境模拟登录：需通过授权检查，否则拒绝
            const allowed = await isDevLoginAllowed(callerOpenId)
            if (!allowed) {
                console.warn(
                    `[wechatLogin] 拒绝 devOpenid 登录请求：devOpenid=${devOpenid}, ` +
                    `callerOpenId=${callerOpenId || '无'}。` +
                    `如需在测试环境启用，请设置环境变量 ALLOW_DEV_LOGIN=true ` +
                    `或把调用者 openid 加入 DEV_LOGIN_OPENIDS。`
                )
                return { code: 403, message: '该登录方式未启用', data: null }
            }
            openid = devOpenid
        } else if (code) {
            // 生产环境：通过微信 code 获取真实 openid
            openid = callerOpenId
        }
        if (!openid) {
            return { code: 400, message: '获取微信身份失败', data: null }
        }

        // ===== 按 openid 查找用户 =====
        const result = await db.collection('Users').where({ openid }).limit(20).get()

        if (result.data.length > 0) {
            // 如果有多个记录（空记录 + 已绑定记录），优先返回已绑定的
            let user = result.data[0]
            if (result.data.length > 1) {
                const bound = result.data.find(u => !!u.userID)
                if (bound) user = bound
                // 清理孤儿的空记录（openid 相同但无 userID，且不是当前选中的）
                for (const u of result.data) {
                    if (u._id !== user._id && !u.userID) {
                        await db.collection('Users').doc(u._id).remove()
                        console.log('已清理重复的空记录:', u._id)
                    }
                }
            }

            // 检查黑名单
            if (user.isBlacklisted) {
                return { code: 403, message: '账号已被禁用，请联系管理员', data: null }
            }

            // 更新微信头像昵称（如果传入）
            if (userInfo && (userInfo.avatarUrl || userInfo.nickName)) {
                const updates = { updatedAt: Date.now() }
                if (userInfo.avatarUrl) updates.avatarUrl = userInfo.avatarUrl
                if (userInfo.nickName) updates.nickName = userInfo.nickName
                await db.collection('Users').doc(user._id).update({ data: updates })
                // 同步更新本地 user 对象，确保返回的是最新数据
                if (userInfo.avatarUrl) user.avatarUrl = userInfo.avatarUrl
                if (userInfo.nickName) user.nickName = userInfo.nickName
            }

            return {
                code: 0,
                message: '登录成功',
                data: {
                    openid,
                    userID: user.userID || '',
                    userName: user.userName,
                    identity: user.identity,
                    department: user.department || '',
                    phone: user.phone || '',
                    isBlacklisted: user.isBlacklisted || false,
                    avatarUrl: user.avatarUrl || '',
                    nickName: user.nickName || user.userName,
                    isBound: !!user.userID
                }
            }
        }

        // ===== 没找到 → 创建新用户（userID 为空，后续在"我的"中绑定学号） =====
        const newUser = {
            openid,
            identity: 'student',
            userID: '',
            userName: (userInfo && userInfo.nickName) ? userInfo.nickName : '微信用户',
            department: '',
            phone: '',
            avatarUrl: (userInfo && userInfo.avatarUrl) ? userInfo.avatarUrl : '',
            nickName: (userInfo && userInfo.nickName) ? userInfo.nickName : '微信用户',
            isBlacklisted: false,
            totalRentals: 0,
            createdAt: Date.now(),
            updatedAt: Date.now()
        }
        await db.collection('Users').add({ data: newUser })

        return {
            code: 0,
            message: '登录成功，请绑定学号',
            data: {
                openid,
                userID: '',
                userName: newUser.userName,
                identity: 'student',
                department: '',
                phone: '',
                isBlacklisted: false,
                avatarUrl: newUser.avatarUrl,
                nickName: newUser.nickName,
                isBound: false
            }
        }
    } catch (error) {
        console.error('wechatLogin 错误:', error)
        return { code: 500, message: '微信登录失败', error: error.message }
    }
}
