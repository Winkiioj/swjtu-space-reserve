/**
 * getAllUsers - 管理员查询用户列表（分页）
 *
 * 【为什么需要这个函数】
 * 管理端「用户管理」页原先调用 getAllUsers，但云端**从来没有这个函数**，
 * 于是前端 `callWithFallback` 捕获失败后回退到 mock，
 * 页面显示的是 11 条硬编码假用户（user_001 ~ user_011）。
 * 这会让演示时看起来"用户管理不可用"或"数据是造的"。
 *
 * 【为什么必须服务端做】
 * 用户列表包含手机号等敏感信息，必须校验管理员身份后才能返回，
 * 不能把数据库读权限开放给前端。
 *
 * 【返回结构】
 * 前端（admin/users.js）取的是 `res.data` 作为数组，因为 AdminAPI.call()
 * 已经把 `result.data` 解包了一层。因此这里的 data 需要是
 * `{ data: [...], total, page, pageSize, hasMore }`。
 *
 * 【隐私】
 * 不返回 openid：它是微信身份的凭据，列表页用不到；
 * 前端改黑名单用的是 `_id`，因此保留 `_id` 即可。
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')

const MAX_PAGE_SIZE = 50
const DEFAULT_PAGE_SIZE = 20

/**
 * 归一化分页参数
 */
function normalizePaging(event) {
  const rawPage = Number(event.page)
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1

  const rawSize = Number(event.pageSize)
  const pageSize = Number.isFinite(rawSize) && rawSize >= 1
    ? Math.min(MAX_PAGE_SIZE, Math.floor(rawSize))
    : DEFAULT_PAGE_SIZE

  return { page, pageSize }
}

/**
 * 转义正则元字符，避免用户输入的关键词破坏查询或造成意外匹配
 */
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

exports.main = async (event = {}) => {
  const { currentUserID, keyword = '' } = event

  // ===== 管理员校验（真实 openid 优先）=====
  try {
    await requireAdmin(db, currentUserID)
  } catch (err) {
    if (err && err.code && err.message) return err
    return fail(403, '无权限')
  }

  const { page, pageSize } = normalizePaging(event)
  const kw = String(keyword || '').trim()

  try {
    // ===== 构建查询条件 =====
    // 无关键词时不要走 where({})：不同环境对空条件对象的处理不完全一致，
    // 万一被当成非法参数会整体报错、页面就变成 0 条。无筛选时直接用集合本身。
    const coll = db.collection('Users')
    let countQuery = coll
    let listQuery = coll

    if (kw) {
      const reg = db.RegExp({ regexp: escapeRegExp(kw), options: 'i' })
      const where = _.or([
        { userName: reg },
        { userID: reg },
        { department: reg },
        { phone: reg }
      ])
      countQuery = coll.where(where)
      listQuery = coll.where(where)
    }

    const [countRes, listRes] = await Promise.all([
      countQuery.count(),
      listQuery
        // 新用户有 createdAt；早期由 initUsers 写入的记录可能没有该字段。
        // 云数据库在排序时会把缺失该字段的文档排在末尾但不会丢弃，
        // 因此这里加分页是安全的（丢弃才会导致"看不到用户"）。
        .orderBy('createdAt', 'desc')
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .get()
    ])

    // ===== 字段白名单：只返回列表页需要的字段 =====
    const list = listRes.data.map(u => ({
      _id: u._id,
      userID: u.userID || '',
      userName: u.userName || u.nickName || '',
      nickName: u.nickName || '',
      identity: u.identity || 'student',
      department: u.department || '',
      phone: u.phone || '',
      avatarUrl: u.avatarUrl || '',
      isBlacklisted: !!u.isBlacklisted,
      blacklistReason: u.blacklistReason || '',
      totalRentals: u.totalRentals || 0,
      noShowCount: u.noShowCount || 0,
      violationCount: u.violationCount || 0,
      createdAt: u.createdAt || null
    }))

    return success({
      data: list,
      total: countRes.total,
      page,
      pageSize,
      hasMore: page * pageSize < countRes.total,
      keyword: kw || undefined
    })
  } catch (err) {
    console.error('getAllUsers 错误:', err)
    return fail(500, '查询失败', err.message)
  }
}
