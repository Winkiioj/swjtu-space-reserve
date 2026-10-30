// pages/application/index.js
const app = getApp()
const auth = require('../../utils/auth')
const api = require('../../utils/api')

/**
 * 讲次开始时刻表（当天分钟数）
 * 与云函数 occupySeat / cancelReservation / checkIn 中的时刻表保持一致。
 * 仅用于前端收敛「签到」入口的显示时机，最终以服务端裁决为准。
 */
const LECTURE_START_MINUTES = [
  8 * 60, 8 * 60 + 55, 9 * 60 + 50, 10 * 60 + 45, 11 * 60 + 40,
  14 * 60, 14 * 60 + 50, 15 * 60 + 40, 16 * 60 + 40, 17 * 60 + 30,
  19 * 60 + 30, 20 * 60 + 20, 21 * 60 + 10
]

Page({
  data: {
    activeTab: 'all',
    applications: [],
    hasMore: true,
    pageSize: 10,
    pageIndex: 0
  },

  onLoad: function (options) {
    // 支持从外部跳转时预选 tab（如从"我的"统计卡片跳转）
    if (options.tab) {
      this.setData({ activeTab: options.tab })
    }
  },

  onShow: function () {
    this.refresh()
  },

  // 刷新列表
  refresh() {
    this.setData({ applications: [], pageIndex: 0, hasMore: true })
    this.loadApplications()
  },

  // 获取状态对应的tab值
  getStatusTab(status) {
    const map = {
      0: 'pending',
      1: 'approved',
      2: 'rejected',
      3: 'cancelled',
      4: 'completed'
    }
    return map[status] || 'all'
  },

  // 获取状态文本
  getStatusText(status) {
    const map = {
      0: '待审核',
      1: '已通过',
      2: '已拒绝',
      3: '已取消',
      4: '已完成',
      5: '爽约',      // 已批准但未签到（F1 爽约治理）
      6: '候补中'     // 原时段被占用，等待顺位（F3 候补机制）
    }
    return map[status] || '未知状态'
  },

  // 获取状态样式类
  getStatusClass(status) {
    const map = {
      0: 'status-pending',
      1: 'status-approved',
      2: 'status-rejected',
      3: 'status-cancelled',
      4: 'status-completed'
    }
    return map[status] || ''
  },

  // 获取讲次文本
  getLectureText(lectures) {
    if (!lectures || lectures.length === 0) return ''

    const sorted = [...lectures].sort((a, b) => a - b)
    const first = app.globalData.config.lectureConfig.times.find(l => l.index === sorted[0])
    const last = app.globalData.config.lectureConfig.times.find(l => l.index === sorted[sorted.length - 1])

    if (first && last) {
      return `${first.label}-${last.label}`
    }
    return ''
  },

  // 切换tab
  onTabChange: function (e) {
    const tab = e.currentTarget.dataset.tab
    this.setData({ activeTab: tab, applications: [], pageIndex: 0, hasMore: true })
    this.loadApplications()
  },

  // 加载申请列表
  async loadApplications() {
    const { activeTab, pageIndex, pageSize } = this.data
    const userId = auth.getUserId()

    // 获取状态筛选条件
    let status = -1
    switch (activeTab) {
      case 'pending':
        status = 0
        break
      case 'approved':
        status = 1
        break
      case 'rejected':
        status = 2
        break
    }

    try {
      const result = await api.application.getUserApplications({
        userID: userId,
        status: status,
        limit: pageSize,
        skip: pageIndex * pageSize
      })

      if (result && result.length > 0) {
        // 格式化日期
        const formatted = result.map(item => ({
          ...item,
          createdAt: this.formatDate(item.createdAt),
          // rentDate 已是 'YYYY-MM-DD' 字符串，直接透传。
          // 不能走 formatDate：new Date('2026-07-02') 会被按 UTC 零点解析，
          // 在负偏移时区下会整体差一天。
          rentDate: this.normalizeDateStr(item.rentDate),
          _canCheckIn: this.canCheckIn(item)
        }))

        this.setData({
          applications: [...this.data.applications, ...formatted],
          hasMore: result.length >= pageSize
        })
      } else {
        this.setData({ hasMore: false })
      }
    } catch (error) {
      console.error('加载申请列表失败:', error)
      this.setData({ hasMore: false })
    }
  },

  /**
   * 归一化日期为 'YYYY-MM-DD'
   * - 已是该格式的字符串 → 原样返回（不要过 new Date，否则可能差一天）
   * - 数字时间戳 / Date → 按本地时区格式化
   */
  normalizeDateStr(date) {
    if (date === undefined || date === null || date === '') return ''
    if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date)) {
      return date.slice(0, 10)
    }
    return this.formatDate(date)
  },

  /**
   * 判断该申请当前是否处于可签到窗口（仅用于前端显示收敛，最终以服务端裁决为准）
   * 窗口：讲次开始前 30 分钟 ~ 讲次结束后 20 分钟
   */
  canCheckIn(item) {
    if (!item) return false
    if (item.rentalStatus !== 1) return false          // 仅「已通过」
    if (item.checkinAt) return false                    // 已签到
    const dateStr = this.normalizeDateStr(item.rentDate)
    if (dateStr !== this.todayStr()) return false        // 仅当天

    const starts = LECTURE_START_MINUTES
    const lectures = Array.isArray(item.rentLectures) ? item.rentLectures : []
    if (lectures.length === 0) return false
    const earliest = Math.min(...lectures)
    const latest = Math.max(...lectures)
    if (earliest < 0 || latest >= starts.length) return false

    const now = new Date()
    const nowMin = now.getHours() * 60 + now.getMinutes()
    const openAt = starts[earliest] - 30
    const closeAt = starts[latest] + 45 + 20                   // 讲次 45 分钟 + 20 分钟补签
    return nowMin >= openAt && nowMin <= closeAt
  },

  /** 本地今天的 'YYYY-MM-DD' */
  todayStr() {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  },

  // 格式化日期
  formatDate(date) {
    if (date === undefined || date === null || date === '') return ''
    const d = typeof date === 'number' ? new Date(date) : new Date(date)
    if (isNaN(d.getTime())) return String(date)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  },

  // 加载更多
  loadMore: function () {
    if (!this.data.hasMore) return
    this.setData({ pageIndex: this.data.pageIndex + 1 })
    this.loadApplications()
  },

  // 点击申请 - 显示详情弹窗
  onApplicationClick: function (e) {
    const id = e.currentTarget.dataset.id
    const it = this.data.applications.find(a => a._id === id)
    if (!it) return

    const statusText = this.getStatusText(it.rentalStatus)
    const lectureText = this.getLectureText(it.rentLectures)
    const canCancel = it.rentalStatus === 0 || it.rentalStatus === 1
    const building = it.classroomBuilding || ''
    const roomName = it.classroomName || it.classroomApplied || ''

    const content = [
      '教室：' + building + ' ' + roomName,
      '日期：' + (it.rentDate || '—'),
      '讲次：' + (lectureText || '—'),
      '事由：' + (it.rentalDetail || '—'),
      '人数：' + (it.expectedAttendeeCount || '—'),
      '状态：' + statusText,
      it.rejectionReason ? '拒绝原因：' + it.rejectionReason : ''
    ].filter(Boolean).join('\n')

    wx.showModal({
      title: '申请详情',
      content: content,
      confirmText: canCancel ? '取消申请' : '知道了',
      cancelText: '关闭',
      confirmColor: canCancel ? '#ff4d4f' : '#1677ff',
      success: (res) => {
        if (res.confirm && canCancel) {
          this.cancelApplication(id)
        }
      }
    })
  },

  // 执行取消
  cancelApplication(id) {
    wx.showModal({
      title: '确认取消',
      content: '确定要取消这个申请吗？',
      success: async (res) => {
        if (res.confirm) {
          try {
            await api.application.cancel(id)
            wx.showToast({ title: '已取消', icon: 'success' })
            this.refresh()
          } catch (err) {
            wx.showToast({ title: err.message || '取消失败', icon: 'none' })
          }
        }
      }
    })
  },

  // 取消申请（卡片上"取消"按钮）
  onCancel: function (e) {
    const id = e.currentTarget.dataset.id || e.target.dataset.id
    if (!id) { wx.showToast({ title: '操作失败，请重试', icon: 'none' }); return }

    wx.showModal({
      title: '确认取消',
      content: '确定要取消这个申请吗？',
      success: async (res) => {
        if (res.confirm) {
          try {
            await api.application.cancel(id)
            wx.showToast({ title: '已取消', icon: 'success' })
            this.refresh()
          } catch (error) {
            wx.showToast({ title: error.message || '取消失败', icon: 'none' })
          }
        }
      }
    })
  },

  // ===== 签到（F1 爽约治理）=====
  // 已批准的申请，在讲次开始前 30 分钟至结束后 20 分钟内可签到。
  // 有签到 → 申请完结时记为「已完成」；无签到 → 记为「爽约」并影响信用。
  onCheckIn(e) {
    const id = e.currentTarget.dataset.id || e.target.dataset.id
    if (!id) { wx.showToast({ title: '操作失败，请重试', icon: 'none' }); return }

    wx.showModal({
      title: '确认到场',
      content: '请确认你已到达教室并准备使用。签到记录将作为本次使用的凭证，未签到将记为爽约。',
      confirmText: '确认签到',
      success: async (res) => {
        if (!res.confirm) return
        wx.showLoading({ title: '签到中...', mask: true })
        try {
          const result = await api.application.checkIn(id, { method: 'manual' })
          wx.hideLoading()
          wx.showToast({
            title: result && result.alreadyCheckedIn ? '已签到' : '签到成功',
            icon: 'success'
          })
          this.refresh()
        } catch (err) {
          wx.hideLoading()
          wx.showToast({ title: err.message || '签到失败', icon: 'none', duration: 2500 })
        }
      }
    })
  },

  // 扫码签到：扫描教室门口二维码（服务端会校验二维码与申请教室是否一致）
  onScanCheckIn(e) {
    const id = e.currentTarget.dataset.id || e.target.dataset.id
    if (!id) { wx.showToast({ title: '操作失败，请重试', icon: 'none' }); return }

    wx.scanCode({
      onlyFromCamera: false,
      scanType: ['qrCode'],
      success: async (scan) => {
        // 二维码内容约定为教室号（如 x1337），也兼容整段 URL 中含教室号的情况
        const raw = String(scan.result || '').trim()
        const m = raw.match(/[xX]\d{4}/)
        const classroomID = m ? m[0] : raw
        if (!classroomID) {
          wx.showToast({ title: '二维码内容无法识别', icon: 'none' })
          return
        }
        wx.showLoading({ title: '签到中...', mask: true })
        try {
          const result = await api.application.checkIn(id, {
            method: 'qrcode',
            qrcodeClassroomID: classroomID
          })
          wx.hideLoading()
          wx.showToast({
            title: result && result.alreadyCheckedIn ? '已签到' : '签到成功',
            icon: 'success'
          })
          this.refresh()
        } catch (err) {
          wx.hideLoading()
          wx.showToast({ title: err.message || '签到失败', icon: 'none', duration: 2500 })
        }
      },
      fail: () => {
        // 用户取消扫码，不提示错误
      }
    })
  },

  // 去申请
  onGoApply: function () {
    wx.switchTab({ url: '/pages/apply/index' })
  }
})