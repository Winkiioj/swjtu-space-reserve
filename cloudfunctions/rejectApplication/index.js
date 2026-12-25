const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { logAudit } = require('./audit')
const subscribe = require('./subscribe')

exports.main = async (event) => {
  const { applicationId, reason, currentUserID } = event
  if (!applicationId || !currentUserID) return fail(400, '参数缺失')

  try {
    await requireAdmin(db, currentUserID)

    const appRes = await db.collection('Applications').doc(applicationId).get()
    if (!appRes.data) return fail(404, '申请不存在')

    const app = appRes.data
    if (app.rentalStatus !== 0) {
      return fail(400, `当前状态不允许拒绝（状态码：${app.rentalStatus}）`)
    }

    const now = Date.now()
    await db.collection('Applications').doc(applicationId).update({
      data: {
        rentalStatus: 2,
        rejectionReason: reason || '',
        approverID: currentUserID,
        reviewedAt: now,
        notificationSent: true,   // 立即发送通知
        notificationSentAt: now,
        updatedAt: now
      }
    })

    // 标记原始"新申请"通知为已读（申请已处理，不再需要提醒）
    try {
      await db.collection('Notifications')
        .where({ relatedId: applicationId, type: 'new_application' })
        .update({ data: { isRead: true, updatedAt: now } })
    } catch (e) {
      console.warn('标记新申请通知失败:', e.message)
    }

    // 立即发送审核结果通知给申请人+管理员
    //
    // 【收件人模型：fan-out —— 一个收件人一条文档】
    // 原写法 targetUsers: [proposerID, 'admin'] 让申请人与全体管理员共用一条
    // 文档，isRead 被共享：申请人「全部已读」会把管理员的未读一起清掉。
    // 现按收件人去重后逐个 add()，单值 targetUser 标识收件人。
    try {
      const classroomName = app.classroomName || '教室'
      const lectureStr = (app.rentLectures || []).map(l => l + 1).join(',')
      const reasonStr = reason ? `原因：${reason}` : ''
      const reviewResultTargets = [...new Set([app.proposerID, 'admin'].filter(Boolean))]
      const reviewResultNotif = {
        title: '❌ 教室审核未通过通知',
        content: `您好 ${app.proposerName}，您于 ${app.rentDate} 申请 ${classroomName}（${lectureStr}讲）的预约未通过审核。${reasonStr}`,
        type: 'review_result',
        relatedId: applicationId,
        isRead: false,
        createdAt: now,
        updatedAt: now
      }
      await Promise.all(reviewResultTargets.map(targetUser =>
        db.collection('Notifications').add({
          data: { ...reviewResultNotif, targetUser }
        })
      ))
    } catch (e) {
      console.warn('发送审核结果通知失败:', e.message)
    }

    // ===== 微信订阅消息推送（F2）=====
    // 拒绝同样需要立即告知用户，否则他会一直等待审核结果。
    const classroomName = app.classroomName || '教室'
    let pushResult = null
    try {
      const lectureStr = (app.rentLectures || []).map(l => l + 1).join(',')
      pushResult = await subscribe.send({
        touser: app.proposerID,
        envKey: 'TMPL_REVIEW_RESULT',
        page: 'pages/application/index',
        data: subscribe.buildReviewResultData({
          classroomName,
          rentDate: app.rentDate,
          lecturesStr: `${lectureStr}讲`,
          approved: false,
          reason: reason || '可重新选择其他时段'
        }),
        logTag: 'rejectApplication'
      })
    } catch (e) {
      console.warn('订阅消息推送异常:', e.message)
    }

    // 审计日志（await，避免函数返回后实例冻结导致日志丢失）
    try {
      await logAudit(db, {
        action: 'reject',
        targetType: 'application',
        targetId: applicationId,
        adminId: currentUserID,
        details: { reason: reason || '' }
      })
    } catch (e) {
      console.warn('写入审计日志失败:', e.message)
    }

    return success({ applicationId, status: 2, push: pushResult })
  } catch (err) {
    if (err.code && err.message) return err
    console.error(err)
    return fail(500, '拒绝失败', err.message)
  }
}
