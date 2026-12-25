/**
 * 网络请求封装工具
 * 基于 wx.request 封装，提供统一的请求处理、错误处理、token管理
 */

const { cloudError, invalidResponse } = require('./cloud-error')

class Request {
  constructor() {
    // 基础配置
    this.config = {
      baseUrl: '', // 云函数不需要baseUrl，使用wx.cloud.callFunction
      timeout: 10000,
      loading: true,
      loadingText: '加载中...'
    }
    // loading 引用计数：并发/嵌套请求时，先返回的那次不能把 loading 提前关掉
    this._loadingCount = 0
    // 401 跳转防抖：避免多个并发请求同时触发 reLaunch 造成抖动
    this._redirectingToLogin = false
  }

  /**
   * 设置配置
   */
  setConfig(config) {
    this.config = { ...this.config, ...config }
    return this
  }

  /**
   * 显示加载提示（引用计数）
   */
  showLoading(text = this.config.loadingText) {
    if (!this.config.loading) return
    this._loadingCount++
    if (this._loadingCount === 1) {
      wx.showLoading({ title: text, mask: true })
    }
  }

  /**
   * 隐藏加载提示（引用计数归零才真正关闭）
   */
  hideLoading() {
    this._loadingCount = Math.max(0, this._loadingCount - 1)
    if (this._loadingCount === 0) {
      wx.hideLoading()
    }
  }

  /**
   * 显示错误提示
   */
  showError(message = '请求失败') {
    wx.showToast({
      title: message,
      icon: 'none',
      duration: 2000
    })
  }

  /**
   * 调用云函数
   * @param {string} name - 云函数名称
   * @param {object} data - 请求参数
   * @param {object} options - 额外选项
   * @returns {Promise}
   */
  async callFunction(name, data = {}, options = {}) {
    const { showLoading = this.config.loading, loadingText = this.config.loadingText, silent = false } = options

    if (showLoading) {
      this.showLoading(loadingText)
    }

    try {
      const result = await wx.cloud.callFunction({
        name,
        data: { ...data }
      })

      const envelope = result && result.result
      if (!envelope || typeof envelope !== 'object' || !Number.isInteger(envelope.code)) {
        throw invalidResponse(name)
      }
      const { code, message, data: responseData } = envelope

      // 统一错误处理：只对「需要全局提示」的错误码弹 toast，
      // 其余交给调用方决定；并打上 _handled 标记避免重复弹窗。
      if (code !== 0) {
        const err = new Error(message || '操作失败')
        err.code = code
        err.data = responseData
        err._businessError = true
        throw err
      }

      return options.returnEnvelope ? envelope : responseData
    } catch (error) {
      console.error(`云函数调用失败 [${name}]:`, error)

      // 已经是业务错误（带了 code）→ 直接透传，不重复弹窗
      if (error && error._businessError) {
        error._handled = !silent && [401, 402, 403].includes(error.code)
        if (error._handled) this.handleError(error.code, error.message)
        throw error
      }

      const normalized = cloudError(error, name)
      if (!silent) {
        this.showError(normalized.message)
        normalized._handled = true
      }
      throw normalized
    } finally {
      if (showLoading) {
        this.hideLoading()
      }
    }
  }

  /**
   * 获取用户openid（仅用于本地展示/调试）
   *
   * ⚠️ 不要再把它作为身份参数传给云函数：云函数已统一改为从
   * cloud.getWXContext().OPENID 取可信身份，客户端自报的 openid 一律被忽略。
   * 保留本方法只是为了兼容可能的本地逻辑，切勿用于鉴权。
   */
  getOpenID() {
    try {
      const userInfo = wx.getStorageSync('userInfo')
      return userInfo?.openid || null
    } catch (e) {
      return null
    }
  }

  /**
   * 错误码处理
   */
  handleError(code, message) {
    switch (code) {
      case 401:
        // 未登录/身份失效：必须先清掉本地登录态，否则 app.js 的守卫与各页面
        // 仍认为「已登录」，跳回登录页后又被 reLaunch 回首页，形成死循环。
        this.gotoLogin()
        break
      case 402:
        wx.showToast({ title: '您已被加入黑名单', icon: 'none' })
        break
      case 403:
        wx.showToast({ title: message || '权限不足', icon: 'none' })
        break
      case 404:
        wx.showToast({ title: message || '资源不存在', icon: 'none' })
        break
      case 409:
        wx.showToast({ title: message || '资源冲突', icon: 'none' })
        break
      default:
        wx.showToast({ title: message || '操作失败', icon: 'none' })
    }
  }

  /**
   * 清理登录态并跳转登录页（带防抖）
   */
  gotoLogin() {
    if (this._redirectingToLogin) return
    this._redirectingToLogin = true

    try {
      const auth = require('./auth')
      auth.logout()
    } catch (e) {
      console.warn('清除登录态失败:', e)
    }

    wx.showToast({ title: '登录已失效，请重新登录', icon: 'none' })
    setTimeout(() => {
      wx.reLaunch({
        url: '/pages/login/index',
        complete: () => {
          // 留出跳转时间后再允许下一次触发
          setTimeout(() => { this._redirectingToLogin = false }, 1000)
        }
      })
    }, 800)
  }

  /**
   * 普通HTTP请求（备用，用于非云函数场景）
   */
  async request(options) {
    const { url, method = 'GET', data = {}, header = {}, showLoading = true } = options
    
    if (showLoading) {
      this.showLoading()
    }

    return new Promise((resolve, reject) => {
      wx.request({
        url: this.config.baseUrl + url,
        method,
        data,
        header: {
          'Content-Type': 'application/json',
          ...header
        },
        timeout: this.config.timeout,
        success: (res) => {
          if (res.statusCode === 200) {
            const { code, message, data: responseData } = res.data
            if (code === 0) {
              resolve(responseData)
            } else {
              this.handleError(code, message)
              reject({ code, message })
            }
          } else {
            this.showError(`请求失败: ${res.statusCode}`)
            reject(res)
          }
        },
        fail: (error) => {
          console.error('HTTP请求失败:', error)
          this.showError(error.errMsg || '网络请求失败')
          reject(error)
        },
        complete: () => {
          if (showLoading) {
            this.hideLoading()
          }
        }
      })
    })
  }
}

// 创建单例
const request = new Request()

module.exports = request
