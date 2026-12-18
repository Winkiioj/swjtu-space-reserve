/**
 * 小程序入口文件
 * 整合学生端与管理员端功能
 */
const auth = require('./utils/auth')
// 节次时刻表：唯一真源在 utils/lectures.js（与云函数 _shared/constants.js 镜像）
const { LECTURE_TIMES, LECTURE_START_MINUTES } = require('./utils/lectures')

App({
  globalData: {
    env: "cloud1-d0gbgetcn91021db4",
    userInfo: null,
    isLoggedIn: false,
    currentUserID: null,
    userRole: null,
    _launched: false,    // 标记 onLaunch 是否已处理过守卫
    appVersion: '1.0.0',
    systemInfo: null,
    config: {
      maxAdvanceDays: 30,
      maxPendingApplications: 5,
      lectureConfig: {
        total: LECTURE_TIMES.length,
        // 由 utils/lectures.js 生成，避免与云函数时间表不一致
        times: LECTURE_TIMES.map(t => ({ index: t.index, label: t.label, time: t.time }))
      },
      statusMap: {
        application: { 0: '待审核', 1: '已批准', 2: '已拒绝', 3: '已取消', 4: '已完成', 5: '爽约', 6: '候补中' },
        classroom: { 0: '空闲', 1: '有课', 2: '已占用' }
      },
      buildings: [
        { id: '一号教学楼', name: '一号教学楼' },
        { id: '二号教学楼', name: '二号教学楼' },
        { id: '三号教学楼', name: '三号教学楼' },
        { id: '四号教学楼', name: '四号教学楼' },
        { id: '五号教学楼', name: '五号教学楼' },
        { id: '六号教学楼', name: '六号教学楼' },
        { id: '七号教学楼', name: '七号教学楼' },
        { id: '八号教学楼', name: '八号教学楼' }
      ],
      roomTypes: [
        { value: '', label: '全部类型' },
        { value: '普通教室', label: '普通教室' },
        { value: '多媒体教室', label: '多媒体教室' },
        { value: '阶梯教室', label: '阶梯教室' },
        { value: '智慧教室', label: '智慧教室' },
        { value: '机房', label: '机房' },
        { value: '研讨室', label: '研讨室' },
        { value: '实验室', label: '实验室' },
        { value: '报告厅', label: '报告厅' }
      ],
      facilities: [
        { key: 'projector', label: '投影仪' },
        { key: 'sound', label: '音响/话筒' },
        { key: 'aircon', label: '空调' },
        { key: 'computer', label: '教学电脑' },
        { key: 'recording', label: '录播系统' },
        { key: 'smartBoard', label: '智慧白板' },
        { key: 'wifi', label: '高速WiFi' },
        { key: 'labEquipment', label: '实验设备' }
      ],
      floors: [1, 2, 3, 4, 5, 6]
    }
  },

  onLaunch() {
    this.initCloud()
    this.getSystemInfo()

    // 首次启动登录守卫：直接在 onLaunch 中处理，避免各页面 onLoad 重复 reLaunch
    if (!auth.isLoggedIn()) {
      // 关键：必须在 reLaunch 之前标记 _launched=true
      // 否则 reLaunch 触发的 onShow 会把 _launched 设为 true，
      // 然后登录页加载完成的 onShow 会误判为"从后台切回"再次 reLaunch
      this.globalData._launched = true
      wx.reLaunch({ url: '/pages/login/index' })
    }
  },

  onShow() {
    // 从后台切回前台时的登录守卫：仅 _launched 为 true 时进入
    // onLaunch 中已 set _launched=true，此处的 onShow 是 reLaunch 触发的
    if (this.globalData._launched) {
      if (!auth.isLoggedIn()) {
        const pages = getCurrentPages()
        const currentPage = pages[pages.length - 1]
        if (!currentPage || (currentPage.route !== 'pages/login/index' && currentPage.route !== 'pages/manager-login/manager-login')) {
          wx.reLaunch({ url: '/pages/login/index' })
        }
      }
    }
    this.globalData._launched = true
  },

  initCloud() {
    if (!wx.cloud) {
      console.error('请使用 2.2.3 或以上的基础库以使用云能力')
      return
    }
    wx.cloud.init({
      env: this.globalData.env,
      traceUser: true
    })
  },

  getSystemInfo() {
    try { this.globalData.systemInfo = wx.getSystemInfoSync() } catch (e) {}
  },

  setUserInfo(info) {
    this.globalData.userInfo = info
    this.globalData.isLoggedIn = !!info
  },

  clearUserInfo() {
    auth.logout()
    this.globalData.userInfo = null
    this.globalData.isLoggedIn = false
  },

  getUserId() { return this.globalData.userInfo?.openid || null },

  showLoading(title = '加载中...') { wx.showLoading({ title, mask: true }) },
  hideLoading() { wx.hideLoading() },
  showToast(title, icon = 'none', duration = 2000) { wx.showToast({ title, icon, duration }) },

  showModal(options) {
    wx.showModal({ title: '提示', showCancel: true, confirmColor: '#1677ff', ...options })
  },

  formatDate(date, format = 'YYYY-MM-DD') {
    const d = typeof date === 'number' ? new Date(date) : new Date(date)
    return format.replace('YYYY', d.getFullYear()).replace('MM', String(d.getMonth() + 1).padStart(2, '0')).replace('DD', String(d.getDate()).padStart(2, '0'))
  },

  getLectureInfo(index) {
    return this.globalData.config.lectureConfig.times.find(l => l.index === index) || null
  },

  getStatusText(type, status) {
    const map = this.globalData.config.statusMap[type]
    return map ? map[status] || '未知状态' : '未知状态'
  }
})
