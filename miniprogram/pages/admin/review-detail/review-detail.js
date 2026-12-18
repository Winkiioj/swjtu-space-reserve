const app = getApp()
const AdminAPI = require('../../../utils/admin-api')

/**
 * 拼教室展示名（楼栋 + 教室号）
 * 放在模块作用域而不是写进 WXML 表达式，是为了在字段缺失时统一降级，避免界面出现 "undefined"
 */
function classroomLabel(info) {
  if (!info) return ''
  return `${info.buildingBelong || ''} ${info.classroomID || ''}`.trim()
}

Page({
  data: {
    application: {},
    applicantName: '',
    applicantPhone: '',
    classroomInfo: {},
    lecturesStr: '',
    alternatives: [],
    // 当前选中的替代教室 _id；空串表示"使用原教室"，与云函数 approvedClassroomId 缺省即回落到原教室的契约保持一致
    selectedAlternativeId: '',
    // 选中项的展示名，用于"批准后将使用"提示与批准文案，避免在 WXML 里做查找
    selectedAlternativeLabel: '',
    isReviewed: false,
    statusText: '',
    statusBadgeClass: '',
    processing: false,
    canRevoke: false,
    revokeCountdown: '',
    btnApproving: false,
    _countdownTimer: null
  },

  onLoad(options) { this.loadDetail(options.id) },
  onUnload() {
    if (this.data._countdownTimer) clearInterval(this.data._countdownTimer)
  },

  async loadDetail(id) {
    wx.showLoading({ title: '加载中' })
    try {
      const d = await AdminAPI.getApplicationDetail(id)
      const app = d.application || {}
      const classroomInfo = d.classroomInfo || {}
      const reviewed = [1, 2].includes(app.rentalStatus)
      const isApproved = app.rentalStatus === 1
      const statusBadgeClass = isApproved ? 'adm-badge-approved' : 'adm-badge-rejected'
      const statusText = isApproved ? '已通过' : '已拒绝'

      this.setData({
        application: app,
        applicantName: d.applicantName || app.proposerName || '',
        applicantPhone: d.applicantPhone || '',
        classroomInfo,
        lecturesStr: d.lecturesStr || '',
        alternatives: d.alternatives || [],
        // 每次加载详情都重置选中态：详情页可被复用于不同申请，残留的 _id 会指向本申请的无关教室
        selectedAlternativeId: '',
        selectedAlternativeLabel: classroomLabel(classroomInfo),
        isReviewed: reviewed,
        statusText: reviewed ? statusText : '',
        statusBadgeClass: reviewed ? statusBadgeClass : ''
      })

      if (isApproved && app.approvedAt) this.initRevokeCountdown(app.approvedAt)
    } catch (err) {
      console.error(err)
      wx.showToast({ title: err.message || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  /**
   * 点击替代教室列表项：再次点击同一项视为取消选中
   * 之所以支持"取消"，是因为云函数把"未传 approvedClassroomId"定义为使用原教室，
   * 管理员选错后必须能回到默认行为，而不是只能关闭页面重进。
   */
  onSelectAlternative(e) {
    const id = e.currentTarget.dataset.id || ''
    const nextId = id && id !== this.data.selectedAlternativeId ? id : ''
    const picked = this.data.alternatives.find(a => a._id === nextId)
    this.setData({
      selectedAlternativeId: nextId,
      selectedAlternativeLabel: picked ? classroomLabel(picked) : classroomLabel(this.data.classroomInfo)
    })
  },

  /** 显式选择"使用原教室"：等价于清空选中，让默认行为在界面上可选可见 */
  onUseOriginalClassroom() {
    this.setData({
      selectedAlternativeId: '',
      selectedAlternativeLabel: classroomLabel(this.data.classroomInfo)
    })
  },

  initRevokeCountdown(approvedAt) {
    const TWO_HOURS = 2 * 60 * 60 * 1000
    const expiresAt = approvedAt + TWO_HOURS

    const update = () => {
      const remaining = expiresAt - Date.now()
      if (remaining <= 0) {
        if (this.data._countdownTimer) { clearInterval(this.data._countdownTimer); this.setData({ _countdownTimer: null }) }
        this.setData({ canRevoke: false, revokeCountdown: '已过撤回时限' })
        return
      }
      const m = Math.floor(remaining / 60000)
      const h = Math.floor(m / 60)
      this.setData({ canRevoke: true, revokeCountdown: `剩余 ${h > 0 ? h + '小时' + (m % 60) + '分' : m + '分'}` })
    }
    update()
    this.setData({ _countdownTimer: setInterval(update, 30000) })
  },

  onApprove() {
    if (this.data.processing || this.data.btnApproving) return
    // 提前快照选中项：弹窗内容、实际传参、成功提示三者用同一份数据，避免中途状态变化导致文案与实际结果不一致
    const approvedClassroomId = this.data.selectedAlternativeId
    const targetLabel = approvedClassroomId
      ? this.data.selectedAlternativeLabel
      : classroomLabel(this.data.classroomInfo)
    this.setData({ btnApproving: true })
    wx.showModal({
      title: '确认通过',
      content: approvedClassroomId
        ? `将使用替代教室「${targetLabel}」批准该申请？`
        : `将使用原教室「${targetLabel}」批准该申请？`,
      success: async (r) => {
        if (!r.confirm) { this.setData({ btnApproving: false }); return }
        this.setData({ processing: true })
        wx.showLoading({ title: '提交中' })
        try {
          // 空串要转成 undefined 再传：云函数按 `approvedClassroomId || application.classroomApplied` 判定目标教室，
          // 传空串与传 undefined 结果相同，但不传更贴合"未指定替代教室"的语义
          await AdminAPI.approveApplication(this.data.application._id, approvedClassroomId || undefined)
          wx.hideLoading()
          this.setData({ processing: false, btnApproving: false })
          // 替代教室信息用 icon: 'none' 展示，默认的 success 图标会把标题截断到 7 个字以内
          wx.showToast(approvedClassroomId
            ? { title: `已通过（替代教室：${targetLabel}）`, icon: 'none' }
            : { title: '已通过' })
          setTimeout(() => wx.navigateBack(), 1500)
        } catch (err) {
          wx.hideLoading()
          this.setData({ processing: false, btnApproving: false })
          wx.showToast({ title: err.message || '操作失败', icon: 'none' })
        }
      },
      fail: () => this.setData({ btnApproving: false })
    })
  },

  onReject() {
    if (this.data.processing) return
    this.setData({ processing: true })
    wx.showModal({
      title: '拒绝申请', editable: true, placeholderText: '请输入拒绝原因',
      success: async (r) => {
        if (!r.confirm || !r.content) { this.setData({ processing: false }); return }
        try {
          await AdminAPI.rejectApplication(this.data.application._id, r.content)
          this.setData({ processing: false })
          wx.showToast({ title: '已拒绝' })
          setTimeout(() => wx.navigateBack(), 1500)
        } catch (err) {
          this.setData({ processing: false })
          wx.showToast({ title: err.message || '操作失败', icon: 'none' })
        }
      },
      fail: () => this.setData({ processing: false })
    })
  },

  onRevoke() {
    if (this.data.processing) return
    if (!this.data.canRevoke) { wx.showToast({ title: '已过撤回时限', icon: 'none' }); return }
    wx.showModal({
      title: '撤销审核', content: '撤销后申请将恢复为待审核状态，确认撤销？',
      success: async (r) => {
        if (!r.confirm) return
        this.setData({ processing: true })
        wx.showLoading({ title: '提交中' })
        try {
          await AdminAPI.revokeReview(this.data.application._id)
          if (this.data._countdownTimer) clearInterval(this.data._countdownTimer)
          wx.hideLoading()
          this.setData({ processing: false, canRevoke: false, revokeCountdown: '已撤销', _countdownTimer: null })
          wx.showToast({ title: '已撤销' })
          setTimeout(() => wx.navigateBack(), 1500)
        } catch (err) {
          wx.hideLoading()
          this.setData({ processing: false })
          wx.showToast({ title: err.message || '操作失败', icon: 'none' })
        }
      }
    })
  }
})
