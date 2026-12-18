/* ============================================================================
 * ⚠️ 自动生成文件 — 请勿直接修改
 * 真源：cloudfunctions/_shared/subscribe.js
 * 同步：node scripts/sync-shared.js
 * ========================================================================== */
/**
 * subscribe.js — 微信订阅消息推送（共享模块）
 *
 * 【为什么需要它】
 * 项目原本的通知只写入 Notifications 集合，用户必须主动打开小程序才能看到审核结果；
 * 全仓 `requestSubscribeMessage` 与 `cloud.openapi.subscribeMessage.send` 零命中，
 * 而需求文档把「推送通知」列为重要项、并明确提到「微信推送通知接口」。
 *
 * 【关键约束：模板 ID 只能在微信公众平台申请，无法由代码生成】
 * 因此模板 ID 一律通过**云函数环境变量**注入，本模块在缺失配置时**安全退化**
 * （记录日志并返回 skipped，绝不抛错影响主流程）。
 *
 * 需要的环境变量（在需要推送的云函数上配置，见 docs/第三阶段改动说明.md）：
 *
 *   TMPL_REVIEW_RESULT   审核结果通知模板 ID
 *   TMPL_SEAT_REMIND     座位/教室使用提醒模板 ID
 *   TMPL_WAITLIST        候补顺位通知模板 ID（F3 候补机制使用）
 *
 * 每个模板在公众平台的「关键词」顺序必须与本模块填充的字段一一对应，
 * 否则微信会返回 47003（参数不匹配）。字段映射见下面 buildXxxData() 的注释。
 *
 * 【为什么不在前端拼接推送】
 * 订阅消息是「一次性订阅」：用户每授权一次，服务端才能推一条。
 * 因此必须由**前端在用户操作后收集授权**（记录可推送次数），服务端发送时消耗。
 * 本模块只负责发送，授权收集见 miniprogram/utils/subscribe.js。
 */

const cloud = require('wx-server-sdk')

/** 一次性订阅消息的字符长度限制（thing 类关键词上限 20 字，需截断避免 47003） */
const THING_MAX = 20
const PHRASE_MAX = 5

/**
 * 截断为微信要求的长度
 * @param {any} v
 * @param {number} max
 * @returns {string}
 */
function truncate(v, max) {
  const s = v === undefined || v === null ? '' : String(v)
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

/**
 * 取模板 ID（未配置则返回空串）
 * @param {string} envKey
 * @returns {string}
 */
function templateId(envKey) {
  return process.env[envKey] || ''
}

/**
 * 是否已配置可用的订阅消息模板
 * @param {string} [envKey]
 * @returns {boolean}
 */
function isConfigured(envKey) {
  if (envKey) return !!templateId(envKey)
  return !!(templateId('TMPL_REVIEW_RESULT') || templateId('TMPL_SEAT_REMIND') || templateId('TMPL_WAITLIST'))
}

/**
 * 发送订阅消息（安全版：任何失败都不会抛出）
 *
 * @param {object} options
 * @param {string} options.touser - 收件人 openid
 * @param {string} options.envKey - 模板 ID 所在的环境变量名
 * @param {string} options.page - 点击消息跳转的页面（不带前导 /）
 * @param {object} options.data - 模板数据，形如 { thing1: { value: 'xxx' } }
 * @param {string} [options.logTag] - 日志前缀
 * @returns {Promise<{sent:boolean, skipped?:boolean, reason?:string, errCode?:number}>}
 */
async function send({ touser, envKey, page, data, logTag = 'subscribe' }) {
  if (!touser) {
    return { sent: false, skipped: true, reason: 'missing-touser' }
  }

  const templateIdValue = templateId(envKey)
  if (!templateIdValue) {
    // 未配置模板：不算错误，只是没启用推送
    console.log(`[${logTag}] 未配置 ${envKey}，跳过订阅消息推送`)
    return { sent: false, skipped: true, reason: 'template-not-configured' }
  }

  try {
    const res = await cloud.openapi.subscribeMessage.send({
      touser,
      templateId: templateIdValue,
      page: page || undefined,
      miniprogramState: process.env.MINIPROGRAM_STATE || 'formal',
      lang: 'zh_CN',
      data
    })
    return { sent: true, errCode: res && res.errCode }
  } catch (e) {
    // 常见错误：
    //   43101 用户拒绝接受消息 / 授权次数已用完 → 属正常情况，不告警
    //   47003 模板参数不匹配 → 配置问题，需要提示（关键词顺序与字段不符）
    //   40037 模板 ID 无效 → 配置问题
    const errCode = e && (e.errCode || (e.errMsg && Number((e.errMsg.match(/errCode:\s*(\d+)/) || [])[1])))
    const silent = errCode === 43101
    const log = silent ? console.log : console.warn
    log(`[${logTag}] 订阅消息发送失败 errCode=${errCode || 'unknown'}: ${e.errMsg || e.message}`)
    return { sent: false, reason: 'send-failed', errCode }
  }
}

/**
 * 构造「审核结果」模板数据
 *
 * 请在公众平台按此顺序设置关键词（顺序必须一致）：
 *   1. thing1  教室（如「一号教学楼 x1337」）      → 20 字内
 *   2. date2   使用日期（YYYY-MM-DD）
 *   3. thing3  时段（如「第1,2,3讲」）             → 20 字内
 *   4. phrase4 审核结果（「已通过」/「已拒绝」）    → 5 字内
 *   5. thing5  备注（拒绝原因或提示，可为空串）
 *
 * @param {object} p
 * @returns {object}
 */
function buildReviewResultData({ classroomName, rentDate, lecturesStr, approved, reason }) {
  return {
    thing1: { value: truncate(classroomName || '教室', THING_MAX) },
    date2: { value: rentDate || '' },
    thing3: { value: truncate(lecturesStr || '', THING_MAX) },
    phrase4: { value: truncate(approved ? '已通过' : '已拒绝', PHRASE_MAX) },
    thing5: { value: truncate(reason || (approved ? '请按时使用并签到' : '可重新选择其他时段'), THING_MAX) }
  }
}

/**
 * 构造「使用提醒」模板数据（讲次即将开始）
 *
 * 关键词顺序：
 *   1. thing1  教室
 *   2. date2   使用日期
 *   3. thing3  时段
 *   4. thing4  提示（如「讲次即将开始，请记得签到」）
 *
 * @param {object} p
 * @returns {object}
 */
function buildUsageRemindData({ classroomName, rentDate, lecturesStr, tip }) {
  return {
    thing1: { value: truncate(classroomName || '教室', THING_MAX) },
    date2: { value: rentDate || '' },
    thing3: { value: truncate(lecturesStr || '', THING_MAX) },
    thing4: { value: truncate(tip || '讲次即将开始，请按时到场并签到', THING_MAX) }
  }
}

/**
 * 构造「候补顺位」模板数据
 *
 * 关键词顺序：
 *   1. thing1  教室
 *   2. date2   日期
 *   3. thing3  时段
 *   4. phrase4 状态（「候补成功」）
 *   5. thing5  备注（如「请在 X 分钟内确认」）
 *
 * @param {object} p
 * @returns {object}
 */
function buildWaitlistData({ classroomName, rentDate, lecturesStr, note }) {
  return {
    thing1: { value: truncate(classroomName || '教室', THING_MAX) },
    date2: { value: rentDate || '' },
    thing3: { value: truncate(lecturesStr || '', THING_MAX) },
    phrase4: { value: truncate('候补成功', PHRASE_MAX) },
    thing5: { value: truncate(note || '原时段已释放，请及时确认', THING_MAX) }
  }
}

module.exports = {
  THING_MAX,
  PHRASE_MAX,
  truncate,
  templateId,
  isConfigured,
  send,
  buildReviewResultData,
  buildUsageRemindData,
  buildWaitlistData
}
