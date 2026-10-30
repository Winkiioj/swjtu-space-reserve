/**
 * pages/login/index.js
 * 登录页 — 微信原生授权流程
 *
 * 流程：
 * 1. 用户点击头像区域 → chooseAvatar 选择微信头像
 * 2. 用户在昵称输入框输入/确认昵称（type="nickname" 微信原生键盘）
 * 3. 头像 + 昵称 都填写后，登录按钮亮起
 * 4. 点击登录 → wx.login 获取 code → wechatLogin 云函数 → 保存登录态
 * 5. 登录成功 → reLaunch 到首页
 *
 * 说明：原先的「开发环境模拟登录（devOpenid）」入口已移除。
 * 因为服务端已改为只认 cloud.getWXContext().OPENID（安全修复），
 * 客户端伪造的 devOpenid 不再生效，保留入口只会让人误以为切换了身份。
 */

const auth = require('../../utils/auth')
const api = require('../../utils/api')

Page({
  data: {
    avatarUrl: '',
    nickName: '',
    canLogin: false,
    loading: false,
    _adminTapCount: 0,
    _adminTapTimer: null
  },

  onLoad() {
    // 已登录不进登录页
    if (auth.isLoggedIn()) {
      wx.reLaunch({ url: '/pages/index/index' })
    }
  },

  onShow() {
    // 已登录直接进首页
    if (auth.isLoggedIn()) {
      wx.reLaunch({ url: '/pages/index/index' })
    }
  },

  /**
   * 选择头像（微信原生 chooseAvatar）
   */
  onChooseAvatar(e) {
    const { avatarUrl } = e.detail
    this.setData({ avatarUrl })
    this.checkCanLogin()
  },

  /**
   * 输入昵称
   */
  onNicknameInput(e) {
    this.setData({ nickName: e.detail.value })
    this.checkCanLogin()
  },

  /**
   * 昵称失焦
   */
  onNicknameBlur(e) {
    const v = e.detail.value
    if (v && v !== this.data.nickName) {
      this.setData({ nickName: v })
      this.checkCanLogin()
    }
  },

  /**
   * Logo 连点 3 次 → 跳转管理员登录（隐蔽入口）
   */
  onLogoTap() {
    if (this.data._adminTapTimer) clearTimeout(this.data._adminTapTimer)
    const count = this.data._adminTapCount + 1
    if (count >= 3) {
      this.setData({ _adminTapCount: 0, _adminTapTimer: null })
      wx.navigateTo({ url: '/pages/manager-login/manager-login' })
      return
    }
    this.setData({ _adminTapCount: count })
    this.data._adminTapTimer = setTimeout(() => {
      this.setData({ _adminTapCount: 0, _adminTapTimer: null })
    }, 2000)
  },

  /**
   * 检查是否可以登录
   */
  checkCanLogin() {
    const hasAvatar = !!this.data.avatarUrl
    const hasNick = !!this.data.nickName.trim()
    const canLogin = hasAvatar && hasNick
    if (this.data.canLogin !== canLogin) {
      this.setData({ canLogin })
    }
  },

  /**
   * 点击登录（仅真实微信登录）
   */
  async onLogin() {
    if (!this.data.canLogin || this.data.loading) return

    this.setData({ loading: true })

    try {
      const code = await auth.getLoginCode()
      const userInfo = {
        avatarUrl: this.data.avatarUrl,
        nickName: this.data.nickName.trim()
      }

      const result = await api.user.wechatLogin({ code, userInfo })

      if (result) {
        // 保存登录状态
        auth.setLoginStatus(result)

        wx.showToast({ title: '登录成功', icon: 'success', duration: 1000 })

        // 如果未绑定学号，延迟提示
        if (!result.isBound) {
          setTimeout(() => {
            wx.reLaunch({ url: '/pages/index/index' })
            setTimeout(() => {
              wx.showToast({ title: '请绑定学号以使用全部功能', icon: 'none', duration: 2500 })
            }, 500)
          }, 800)
        } else {
          setTimeout(() => {
            wx.reLaunch({ url: '/pages/index/index' })
          }, 800)
        }
      }
    } catch (err) {
      wx.showToast({ title: err.message || '登录失败', icon: 'none', duration: 2500 })
    } finally {
      this.setData({ loading: false })
    }
  }
})
