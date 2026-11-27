// 讲次标签取自 utils/lectures.js（唯一真源），避免此处时间与云函数不一致
const { LECTURE_LABELS } = require('../../utils/lectures')

const auth = require('../../utils/auth')

Page({
  data: {
    reservations: [],
    loading: true
  },

  onShow() {
    if (!auth.isLoggedIn()) {
      wx.reLaunch({ url: '/pages/login/index' })
      return
    }
    this.loadReservations()
  },

  loadReservations() {
    this.setData({ loading: true })
    wx.cloud.callFunction({
      name: 'getUserReservations'
    }).then(res => {
      this.setData({ loading: false })
      if (res.result.code === 0) {
        // 格式化讲次显示
        const list = res.result.data.map(r => ({
          ...r,
          lecturesLabel: r.lectures.map(i => LECTURE_LABELS[i]).join('、')
        }))
        this.setData({ reservations: list })
      } else {
        wx.showToast({ title: res.result.message || '加载失败', icon: 'none' })
      }
    }).catch(err => {
      this.setData({ loading: false })
      console.error(err)
      wx.showToast({ title: '网络错误', icon: 'none' })
    })
  },

  cancelReservation(e) {
    const reservation = e.currentTarget.dataset.item
    wx.showModal({
      title: '取消预约',
      content: `确定取消座位 ${reservation.seatID} 的预约吗？`,
      success: (res) => {
        if (res.confirm) {
          wx.showLoading({ title: '取消中...' })
          wx.cloud.callFunction({
            name: 'cancelReservation',
            data: { reservationId: reservation._id }
          }).then(result => {
            wx.hideLoading()
            if (result.result.code === 0) {
              wx.showToast({ title: '已取消', icon: 'success' })
              this.loadReservations()
            } else {
              wx.showToast({ title: result.result.message, icon: 'none' })
            }
          }).catch(err => {
            wx.hideLoading()
            console.error(err)
            wx.showToast({ title: '取消失败', icon: 'none' })
          })
        }
      }
    })
  }
})
