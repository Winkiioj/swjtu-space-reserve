const { LECTURE_LABELS } = require('../../utils/lectures')
const { seat: seatAPI } = require('../../utils/api')
const auth = require('../../utils/auth')

const PAGE_SIZE = 50

Page({
  data: {
    reservations: [],
    loading: false,
    hasMore: false,
    errorMessage: ''
  },

  onShow() {
    if (!auth.isLoggedIn()) {
      wx.reLaunch({ url: '/pages/login/index' })
      return
    }
    return this.loadReservations()
  },

  onReachBottom() {
    if (this.data.hasMore) return this.loadReservations(true)
  },

  loadReservations(append = false) {
    // bindtap 会传事件对象，只有显式 true 才是加载下一页。
    append = append === true
    if (this.data.loading) return
    const skip = append ? this.data.reservations.length : 0
    this.setData({ loading: true, errorMessage: '' })
    return seatAPI.getReservations({ skip, limit: PAGE_SIZE }).then(page => {
      const list = page.list.map(r => ({
        ...r,
        lecturesLabel: Array.isArray(r.lectures)
          ? r.lectures.map(i => LECTURE_LABELS[i] || '未知讲次').join('、') : '讲次数据异常'
      }))
      this.setData({ reservations: append ? this.data.reservations.concat(list) : list,
        hasMore: page.hasMore })
    }).catch(err => {
      console.error('加载我的预约失败:', err)
      this.setData({ errorMessage: err.message })
    }).finally(() => this.setData({ loading: false }))
  },

  cancelReservation(e) {
    const reservation = e.currentTarget.dataset.item
    if (!reservation || reservation.computedStatus === 'ended') return
    wx.showModal({
      title: '取消预约',
      content: `确定取消座位 ${reservation.seatID} 的预约吗？`,
      success: res => {
        if (!res.confirm) return
        wx.showLoading({ title: '取消中...' })
        seatAPI.cancel(reservation._id).then(result => {
          if (result && result.seatReleased === false) {
            wx.showModal({ title: '预约已取消', content: '座位状态待管理员核对，请勿重复操作。', showCancel: false })
          } else {
            wx.showToast({ title: '已取消', icon: 'success' })
          }
          return this.loadReservations()
        }).catch(err => {
          console.error('取消预约失败:', err)
          wx.showModal({ title: '取消失败', content: err.message, showCancel: false })
        }).finally(() => wx.hideLoading())
      }
    })
  }
})
