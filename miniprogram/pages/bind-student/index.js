const app = getApp()
const auth = require('../../utils/auth')
const api = require('../../utils/api')

Page({
  data: { userID: '', loading: false },

  onLoad() {},

  onInput(e) { this.setData({ userID: e.detail.value }) },

  async onSubmit() {
    const { userID } = this.data

    // 防重复提交
    if (this.data.loading) return

    const trimmed = userID.trim()
    if (!trimmed) { wx.showToast({ title: '请输入学号或工号', icon: 'none' }); return }

    // 与服务端一致的格式校验，避免无谓的往返
    if (!/^\d{8,12}$/.test(trimmed)) {
      wx.showToast({ title: '学号/工号应为 8-12 位数字', icon: 'none' })
      return
    }

    // 身份由服务端从微信上下文获取，前端不再传递 openid
    this.setData({ loading: true })
    try {
      const result = await api.user.bindStudentId(trimmed)
      auth.setLoginStatus(result)
      app.setUserInfo(result)
      wx.showToast({ title: '绑定成功', icon: 'success', duration: 1000 })
      setTimeout(() => wx.navigateBack(), 800)
    } catch (err) {
      wx.showToast({ title: err.message || '绑定失败', icon: 'none', duration: 2500 })
    } finally {
      this.setData({ loading: false })
    }
  }
})
