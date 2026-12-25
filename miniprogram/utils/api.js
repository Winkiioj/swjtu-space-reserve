/**
 * API调用封装
 * 统一管理所有后端接口调用
 */

const request = require('./request')
const { invalidResponse } = require('./cloud-error')

// 座位模块同样经过统一请求层，避免把停服、部署失败和数据异常都提示为网络错误。
const seatOptions = { showLoading: false, silent: true }
function seatList(name, params) {
  return request.callFunction(name, params, seatOptions).then(data => {
    if (!Array.isArray(data)) throw invalidResponse(name)
    return data
  })
}
const seatAPI = {
  searchAvailable: params => seatList('searchAvailableSeats', params),
  getArea: params => seatList('getAreaSeats', params),
  reserve: params => request.callFunction('occupySeat', params, seatOptions),
  cancel: reservationId => request.callFunction('cancelReservation', { reservationId }, seatOptions),
  getReservations: (params = {}) => request.callFunction('getUserReservations', params,
    { ...seatOptions, returnEnvelope: true }).then(envelope => {
    if (!Array.isArray(envelope.data)) throw invalidResponse('getUserReservations')
    const list = envelope.data
    return {
      list,
      // 兼容尚未更新的云函数；新版以服务端 pagination 为准。
      hasMore: envelope.pagination ? !!envelope.pagination.hasMore : list.length >= (params.limit || 50)
    }
  })
}

// 教室相关API
const classroomAPI = {
  /**
   * 查询可用教室
   *
   * 结果由云函数按 F5 权重排序（容量贴合 → 收藏 → 历史使用 → _id 兜底），
   * 每项带 `_sortReason`（'容量最贴合' / '你收藏过' / '曾申请过' / ''）供页面展示。
   * 云函数另有顶层 `sortedBy` 字段说明本次使用的权重，但 request.callFunction
   * 只透出 `data`，页面拿不到它（仅便于在控制台排查）。
   *
   * @param {object} params - 查询参数
   * @param {string} params.rentDate - 租赁日期
   * @param {string} params.rentWeek - this/next
   * @param {number} params.rentDayOfWeek - 周几 0-4
   * @param {number[]} params.rentLectures - 讲次数组
   * @param {number} params.minCapacity - 最小容量
   * @param {number} [params.expectedAttendeeCount] - 期望人数（可选；用于容量贴合度排序，缺省时退化为容量升序）
   * @param {string} [params.building] - 楼栋
   * @param {string} [params.roomType] - 教室类型
   * @param {number} [params.floor] - 楼层
   * @param {string[]} [params.facilities] - 设施（须全部包含）
   * @param {string[]} [params.classroomIds] - 只看这些教室 _id（收藏筛选）
   * @returns {Promise<Array>} 已排序的教室数组（每项含 _sortReason）
   */
  searchAvailable: (params) => {
    return request.callFunction('searchAvailableClassrooms', params)
  },

  /**
   * 获取教室详情
   * @param {string} classroomId - 教室ID
   * @returns {Promise}
   */
  getDetail: (classroomId) => {
    return request.callFunction('getClassroomDetail', { classroomId })
  },

  /**
   * 获取所有教室列表
   * @returns {Promise}
   */
  getAll: () => {
    return request.callFunction('getAllClassrooms')
  },

  /**
   * 获取教室状态矩阵
   * @param {string} classroomId - 教室ID
   * @param {string} week - this/next
   * @returns {Promise}
   */
  getStatusMatrix: (classroomId, week = 'this') => {
    return request.callFunction('getClassroomStatus', { classroomId, week })
  },

  /**
   * 收藏/取消收藏教室（云端同步）
   * @param {string} classroomId - 教室 _id
   * @returns {Promise} - data: { isFavorite }
   */
  toggleFavorite: (classroomId) => {
    return request.callFunction('toggleFavoriteClassroom', { classroomId })
  }
}

// 申请相关API
const applicationAPI = {
  /**
   * 提交租赁申请
   * @param {object} params - 申请参数
   * @param {string} params.classroomID - 教室ID
   * @param {string} params.rentDate - 租赁日期
   * @param {string} params.rentWeek - this/next
   * @param {number} params.rentDayOfWeek - 周几
   * @param {number[]} params.rentLectures - 讲次数组
   * @param {string} params.rentalDetail - 租赁事由
   * @param {string} params.rentalDescription - 详细描述
   * @param {number} params.expectedAttendeeCount - 期望人数
   * @returns {Promise}
   */
  submit: (params) => {
    return request.callFunction('submitApplication', params)
  },

  /**
   * 获取用户申请列表
   * @param {object} params - 查询参数
   * @param {string} params.userID - 用户ID
   * @param {number} params.status - 状态筛选 -1=全部, 0=待审核, 1=已批准, 2=已拒绝, 3=已取消, 4=已完成
   * @param {number} params.limit - 每页数量
   * @param {number} params.skip - 跳过数量
   * @returns {Promise}
   */
  getUserApplications: (params) => {
    return request.callFunction('getUserApplications', params)
  },

  /**
   * 获取申请详情
   * @param {string} applicationId - 申请ID
   * @returns {Promise}
   */
  getDetail: (applicationId) => {
    return request.callFunction('getApplicationDetail', { applicationId })
  },

  /**
   * 取消申请
   * @param {string} applicationId - 申请ID
   * @returns {Promise}
   */
  cancel: (applicationId) => {
    return request.callFunction('cancelApplication', { applicationId })
  },

  /**
   * 教室使用签到（F1 爽约治理）
   *
   * 签到窗口由服务端校验：讲次开始前 30 分钟开放，讲次结束后 20 分钟截止。
   * 有签到 → 申请完结时记为「已完成」；无签到 → 记为「爽约」。
   *
   * @param {string} applicationID - 申请ID
   * @param {object} [options]
   * @param {'manual'|'qrcode'|'geo'} [options.method] - 签到方式，默认 manual
   * @param {string} [options.qrcodeClassroomID] - method=qrcode 时扫码得到的教室号
   * @param {number} [options.latitude]
   * @param {number} [options.longitude]
   * @returns {Promise<{checkinAt,checkinMethod,alreadyCheckedIn?}>}
   */
  checkIn: (applicationID, options = {}) => {
    return request.callFunction('checkIn', { applicationID, ...options })
  },

  /**
   * 批准申请（管理员）
   * @param {string} applicationId - 申请ID
   * @param {string} approverID - 审批人ID
   * @returns {Promise}
   */
  approve: (applicationId, approverID) => {
    return request.callFunction('approveApplication', { applicationId, approverID })
  },

  /**
   * 拒绝申请（管理员）
   * @param {string} applicationId - 申请ID
   * @param {string} approverID - 审批人ID
   * @param {string} reason - 拒绝原因
   * @returns {Promise}
   */
  reject: (applicationId, approverID, reason) => {
    return request.callFunction('rejectApplication', { applicationId, approverID, reason })
  }
}

// 用户相关API
const userAPI = {
  /**
   * 微信登录
   * @param {object} params - { code, userInfo, devOpenid? }
   * @returns {Promise}
   */
  wechatLogin: (params) => {
    return request.callFunction('wechatLogin', params)
  },

  /**
   * 获取用户信息
   * @param {string} userId - 用户ID
   * @returns {Promise}
   */
  getInfo: (userId) => {
    return request.callFunction('getUserInfo', { userId })
  },

  /**
   * 更新用户信息
   * @param {object} params - 用户信息
   * @returns {Promise}
   */
  updateInfo: (params) => {
    return request.callFunction('updateUserInfo', params)
  },

  /**
   * 绑定学号（微信登录后关联已有学号/工号）
   * 注意：openid 由云函数从微信上下文获取，前端不传（防止身份伪造）
   * @param {string} userID - 学号/工号
   * @returns {Promise}
   */
  bindStudentId: (userID) => {
    return request.callFunction('bindStudentId', { userID })
  },

  /**
   * 获取用户统计信息
   * @param {string} userId - 用户ID
   * @returns {Promise}
   */
  getStats: (userId) => {
    return request.callFunction('getUserStats', { userId })
  }
}

// 通知相关API

/**
 * 归一化通知分页返回，兼容旧版云函数的返回格式
 *
 * 前端小程序与云函数不是同时发布的，灰度/升级窗口期内云函数可能还是旧版：
 * 旧版 getUserNotifications 直接返回**数组**（没有 skip，也没有 total/hasMore）。
 * 这里统一成 { list, total, page, pageSize, hasMore }，
 * 让页面只面对一种数据结构（旧格式下只能退化为按条数猜测 hasMore）。
 *
 * @param {Array|object} res - 云函数返回的 data
 * @param {number} page - 请求的页码
 * @param {number} pageSize - 请求的每页条数
 */
function normalizeNotificationPage(res, page, pageSize) {
  if (Array.isArray(res)) {
    return { list: res, total: null, page, pageSize, hasMore: res.length >= pageSize }
  }
  const data = res || {}
  return {
    list: data.list || [],
    total: data.total == null ? null : data.total,
    page: data.page || page,
    pageSize: data.pageSize || pageSize,
    hasMore: !!data.hasMore
  }
}

const notificationAPI = {
  /**
   * 获取用户通知列表（分页）
   *
   * 必须把 page 传给云函数：旧实现只传 limit，云端没有 skip，
   * 第二页与第一页完全相同（重复数据），hasMore 也永远为 true。
   *
   * 注意：收件人由云函数从微信上下文获取，前端**不再传 userId**
   * （原先传 userId 可被伪造以读取他人通知与未读数）。
   *
   * @param {number} page - 页码，从 1 开始
   * @param {number} pageSize - 每页条数（云端限制 1..50）
   * @returns {Promise<{list: Array, total: number, page: number, pageSize: number, hasMore: boolean}>}
   */
  getList: (page = 1, pageSize = 20) => {
    // 同时带 limit：旧版云函数只认 limit（没有 page），升级窗口期内至少让每页
    // 条数与前端一致；新版云函数优先用 pageSize，忽略 limit，两者不冲突。
    return request.callFunction('getUserNotifications', { page, pageSize, limit: pageSize })
      .then(res => normalizeNotificationPage(res, page, pageSize))
  },

  /**
   * 标记通知为已读
   * @param {string} notificationId - 通知ID
   * @returns {Promise}
   */
  markAsRead: (notificationId) => {
    return request.callFunction('markNotificationRead', { notificationId })
  },

  /**
   * 标记所有通知为已读（收件人由云函数从微信上下文获取）
   * @returns {Promise}
   */
  markAllRead: () => {
    return request.callFunction('markAllNotificationsRead', {})
  },

  /**
   * 获取未读通知数量（收件人由云函数从微信上下文获取）
   * @returns {Promise<{count:number}>}
   */
  getUnreadCount: () => {
    return request.callFunction('getUnreadNotificationCount', {})
  }
}

// 课表相关API
const courseAPI = {
  /**
   * 获取教室课表
   * @param {string} classroomId - 教室ID
   * @param {string} week - this/next
   * @returns {Promise}
   */
  getClassroomSchedule: (classroomId, week = 'this') => {
    return request.callFunction('getClassroomSchedule', { classroomId, week })
  },

  /**
   * 获取用户课表（学生）
   * @param {string} userId - 用户ID
   * @param {string} week - this/next
   * @returns {Promise}
   */
  getUserSchedule: (userId, week = 'this') => {
    return request.callFunction('getUserSchedule', { userId, week })
  }
}

// 导出所有API模块
module.exports = {
  seat: seatAPI,
  classroom: classroomAPI,
  application: applicationAPI,
  user: userAPI,
  notification: notificationAPI,
  course: courseAPI
}
