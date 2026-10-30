const AdminAPI = require('../../../utils/admin-api')

Page({
  data: {
    notifications: [],
    page: 1,
    pageSize: 20,
    hasMore: true,
    loading: false,
    unreadCount: 0,
    showEmpty: false,
    emptyText: '',
    notifCountText: ''
  },

  onShow() {
    this.loadList(true)
    this.loadUnreadCount()
  },

  onPullDownRefresh() {
    this.loadList(true).then(() => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    if (this.data.hasMore && !this.data.loading) {
      this.loadList()
    }
  },

  async loadList(reset = false) {
    if (this.data.loading) return
    this.setData({ loading: true })
    if (reset) {
      this.setData({ page: 1, hasMore: true })
    }

    try {
      // 传入 page：旧实现只传 limit，云端没有 skip，触底加载会反复拿到同一页
      const res = await AdminAPI.getAdminNotifications(reset ? 1 : this.data.page, this.data.pageSize)
      const list = (res && res.list) || []
      const enriched = list.map(n => this._enrich(n))
      // 追加时按 _id 去重，避免分页边界重叠导致同一条通知出现两次
      const existing = reset ? [] : this.data.notifications
      const seen = new Set(existing.map(n => n._id))
      const merged = existing.concat(enriched.filter(n => !seen.has(n._id)))
      this.setData({
        notifications: merged,
        page: reset ? 2 : this.data.page + 1,
        // 用服务端返回的 hasMore 决定是否继续触底加载，不再靠条数猜测
        hasMore: !!(res && res.hasMore),
        loading: false,
        showEmpty: merged.length === 0,
        emptyText: '暂无通知消息'
      })
    } catch (err) {
      console.error(err)
      this.setData({ loading: false })
    }
  },

  _enrich(n) {
    const icons = {
      new_application: '📋', review_sent: '✅', reject_sent: '❌',
      revoke_reminder: '⏰', weekly_report: '📊'
    }
    return { ...n, _icon: icons[n.type] || '💬', _unreadClass: n.isRead ? '' : 'notif-item-unread' }
  },

  async loadUnreadCount() {
    try {
      const res = await AdminAPI.getAdminUnreadCount()
      const count = (res && res.count) || 0
      this.setData({
        unreadCount: count,
        notifCountText: count > 0 ? count + ' 条未读' : ''
      })
    } catch (err) {
      console.error(err)
    }
  },

  /** 标记已读 */
  async markAsRead(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    // 如果已读则跳过
    const n = this.data.notifications.find(n => n._id === id)
    if (n && n.isRead) return

    try {
      await AdminAPI.markNotificationRead(id)
      const notifs = this.data.notifications.map(n => {
        if (n._id === id) n.isRead = true
        return n
      })
      this.setData({
        notifications: notifs,
        unreadCount: Math.max(0, this.data.unreadCount - 1)
      })
    } catch (err) {
      console.error(err)
    }
  },

  /** 标记全部已读 */
  async markAllRead() {
    try {
      await AdminAPI.markAllNotificationsRead()
      this.setData({
        notifications: this.data.notifications.map(n => ({ ...n, isRead: true })),
        unreadCount: 0
      })
      wx.showToast({ title: '已全部标记已读', icon: 'none' })
    } catch (err) {
      console.error(err)
    }
  },

  goToDashboard() {
    wx.navigateTo({ url: '/pages/admin/dashboard/dashboard' })
  },

  goToReview() {
    wx.navigateTo({ url: '/pages/admin/review-list/review-list' })
  },

  goToNotifications() {
    // 已在通知页
  },

  goToAdminProfile() {
    wx.navigateTo({ url: '/pages/admin/profile/profile' })
  },

  getNotifIcon(type) {
    const icons = {
      new_application: '📋',
      review_sent: '✅',
      reject_sent: '❌',
      revoke_reminder: '⏰',
      weekly_report: '📊'
    }
    return icons[type] || '💬'
  }
})
