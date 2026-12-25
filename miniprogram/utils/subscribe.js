/**
 * subscribe.js — 微信订阅消息授权（前端）
 *
 * 【为什么需要它】
 * 订阅消息是「一次性订阅」：用户每授权一次，服务端才能推送一条。
 * 因此必须在**用户的关键操作之后**（提交申请、预约座位）收集授权，
 * 而不是在需要推送时才去要授权 —— 那时用户已经离开小程序，无法弹窗。
 *
 * 【模板 ID 从哪来】
 * 必须是微信公众平台「订阅消息」里申请到的模板 ID（形如
 * `1a2b3c4d5e6f7g8h9i0j...`）。项目把它放在 `miniprogram/envList.js` 里，
 * 与云函数侧的环境变量（TMPL_REVIEW_RESULT 等）一一对应。
 * 未配置时本模块**安全跳过**，不影响任何主流程。
 */

/**
 * 订阅模板配置
 *
 * ⚠️ 填写方法：在微信公众平台 → 功能 → 订阅消息 → 公共模板库 中选用模板，
 *    把模板 ID 填到下面，并把**关键词顺序**同步到
 *    cloudfunctions/_shared/subscribe.js 的 buildXxxData() 注释与实现里。
 */
const TEMPLATES = {
  // 审核结果通知（教室租借）：对应用云函数环境变量 TMPL_REVIEW_RESULT
  REVIEW_RESULT: '',
  // 使用提醒（讲次即将开始，记得签到）：对应 TMPL_SEAT_REMIND
  SEAT_REMIND: '',
  // 候补顺位通知：对应 TMPL_WAITLIST
  WAITLIST: ''
}

/** 用户拒绝后短期内不再重复弹窗（微信规定同一次授权不能反复骚扰） */
const REJECT_COOLDOWN_MS = 24 * 60 * 60 * 1000
const COOLDOWN_KEY = 'subscribe_reject_at'

/**
 * 取已配置的模板 ID 列表（过滤掉空值）
 * @param {string[]} keys
 * @returns {string[]}
 */
function pickTemplateIds(keys) {
  return keys.map(k => TEMPLATES[k]).filter(Boolean)
}

/**
 * 是否已配置任何模板
 * @returns {boolean}
 */
function isConfigured() {
  return Object.values(TEMPLATES).some(Boolean)
}

/**
 * 请求订阅授权（安全版：任何失败都不抛错）
 *
 * 注意：wx.requestSubscribeMessage 必须由用户点击行为**同步触发**，
 * 因此调用方应在 bindtap 处理函数里直接 await，不要放在 setTimeout 之后。
 *
 * @param {string[]} keys - TEMPLATES 的键名数组，如 ['REVIEW_RESULT']
 * @param {object} [options]
 * @param {boolean} [options.respectCooldown] - 是否遵循「拒绝后冷却」，默认 true
 * @returns {Promise<{ok:boolean, accepted:string[], rejected:string[], skipped?:boolean, reason?:string}>}
 */
async function request(keys, options = {}) {
  const { respectCooldown = true } = options
  const empty = { ok: false, accepted: [], rejected: [] }

  try {
    if (!isConfigured()) {
      // 未配置模板：静默跳过，不算失败
      console.log('[subscribe] 未配置订阅消息模板，跳过授权')
      return { ...empty, skipped: true, reason: 'template-not-configured' }
    }

    if (respectCooldown) {
      const lastReject = wx.getStorageSync(COOLDOWN_KEY) || 0
      if (lastReject && Date.now() - lastReject < REJECT_COOLDOWN_MS) {
        return { ...empty, skipped: true, reason: 'cooldown' }
      }
    }

    const tmplIds = pickTemplateIds(keys)
    if (tmplIds.length === 0) {
      return { ...empty, skipped: true, reason: 'no-template-for-keys' }
    }

    const res = await new Promise((resolve, reject) => {
      wx.requestSubscribeMessage({
        tmplIds,
        success: resolve,
        fail: reject
      })
    })

    const accepted = []
    const rejected = []
    for (const id of tmplIds) {
      const status = res[id]
      if (status === 'accept') accepted.push(id)
      else if (status === 'reject' || status === 'ban') rejected.push(id)
      // 'filter' 表示模板被平台过滤，不视作用户拒绝
    }

    if (accepted.length === 0 && rejected.length > 0) {
      // 用户明确拒绝：记冷却时间，避免反复打扰
      wx.setStorageSync(COOLDOWN_KEY, Date.now())
    } else if (accepted.length > 0) {
      wx.removeStorageSync(COOLDOWN_KEY)
    }

    return { ok: accepted.length > 0, accepted, rejected }
  } catch (e) {
    // 常见失败：用户取消、模板 ID 无效（20001）、开发者工具不支持等
    console.warn('[subscribe] 请求订阅授权失败:', e && (e.errMsg || e.message))
    return { ...empty, reason: 'request-failed' }
  }
}

/**
 * 便捷方法：申请提交成功后请求「审核结果」订阅
 * 建议在 tap 处理函数内直接 await（必须由用户点击同步触发）
 * @returns {Promise<object>}
 */
function requestReviewResult() {
  return request(['REVIEW_RESULT'])
}

/**
 * 便捷方法：座位/教室预约成功后请求「使用提醒」订阅
 * @returns {Promise<object>}
 */
function requestUsageRemind() {
  return request(['SEAT_REMIND'])
}

module.exports = {
  TEMPLATES,
  isConfigured,
  request,
  requestReviewResult,
  requestUsageRemind
}
