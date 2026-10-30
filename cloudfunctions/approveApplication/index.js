const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { logAudit } = require('./audit')
const { deepCopyMatrix, REVIEW_EXPIRY_MS, RENTAL_STATUS, MATRIX_DAYS, MATRIX_LECTURES } = require('./constants')
const subscribe = require('./subscribe')

/**
 * 计算下一个候补顺序号
 *
 * 取同一「教室 + 周次 + 星期 + 讲次集合」下现有候补的最大顺序号 + 1。
 * 排序依据是顺序号而非时间戳，这样管理员可以人工调整顺位（将来可扩展）。
 *
 * @param {string} classroomId
 * @param {object} application
 * @returns {Promise<number>}
 */
async function nextWaitlistOrder(classroomId, application) {
  try {
    const res = await db.collection('Applications')
      .where({
        classroomApplied: classroomId,
        rentWeek: application.rentWeek,
        rentDayOfWeek: application.rentDayOfWeek,
        rentalStatus: RENTAL_STATUS.WAITLIST
      })
      .orderBy('waitlistOrder', 'desc')
      .limit(1)
      .get()

    const maxOrder = res.data && res.data[0] ? Number(res.data[0].waitlistOrder) || 0 : 0
    return maxOrder + 1
  } catch (e) {
    // 查询失败时退化为「按时间排队」：用当前时间的分钟数当顺序号，
    // 保证仍能排序，只是顺位不够精确。
    console.warn('查询候补队列失败，退化为按时间排序:', e.message)
    return Math.floor(Date.now() / 60000)
  }
}

/**
 * 检查指定讲次是否全部空闲
 */
function checkLecturesAvailable(matrix, dayOfWeek, lectures) {
  if (!Array.isArray(matrix) || !Array.isArray(matrix[dayOfWeek])) return false
  return lectures.every(lec => matrix[dayOfWeek][lec] === 0)
}

/**
 * 更新矩阵：将指定讲次标记为占用(2)
 */
function occupyLectures(matrix, dayOfWeek, lectures) {
  const newMatrix = deepCopyMatrix(matrix)
  for (let lec of lectures) {
    newMatrix[dayOfWeek][lec] = 2
  }
  return newMatrix
}

exports.main = async (event) => {
  const { applicationID, currentUserID, approvedClassroomId, allowWaitlist = true } = event
  if (!applicationID || !currentUserID) return fail(400, '参数缺失')

  // ===== 管理员身份校验 =====
  try {
    await requireAdmin(db, currentUserID)
  } catch (err) {
    return err
  }

  const now = Date.now()

  // ===== 事务：把「读申请 → 读矩阵 → 判可用 → 写矩阵 → 改申请状态」包成原子 =====
  //
  // 改前是「先读矩阵(:90) → 算新矩阵(:95) → 写申请(:111) → 写矩阵(:145)」，
  // 中间无事务，存在两个真实故障：
  //   ① 超订：两个管理员同时批准同一教室同一讲次的不同申请，双方都能通过
  //      :90 的检查，各自基于同一份旧矩阵计算，后者整份覆盖前者 → 两条申请
  //      都是「已批准」，矩阵只记一个。
  //   ② 状态分裂：:111 成功而 :145 失败（网络抖动/超时）→ 申请显示已批准、
  //      教室矩阵未被占用，该时段仍可被再次批准。
  //
  // 说明：微信云数据库事务内使用 .doc() 读写是官方支持且稳妥的用法；
  //      此处刻意避免在事务里用 .where()（其服务端行为未被本项目实测过）。
  let transaction = null
  let application = null
  let targetClassroomId = null
  let isAlternative = false
  let classroomName = '教室'
  let conflict = false

  try {
    transaction = await db.startTransaction()

    // ① 读申请并复核状态（防重复批准）
    const appRes = await transaction.collection('Applications').doc(applicationID).get()
    application = appRes.data
    if (!application) {
      await transaction.rollback()
      return fail(404, '申请不存在')
    }
    if (application.rentalStatus !== 0) {
      await transaction.rollback()
      return fail(400, `申请状态不合法（当前状态: ${application.rentalStatus}），只能批准待审核的申请`)
    }

    // ② 确定目标教室（支持管理员指定替代教室）
    targetClassroomId = approvedClassroomId || application.classroomApplied
    isAlternative = targetClassroomId !== application.classroomApplied

    const roomRes = await transaction.collection('Classrooms').doc(targetClassroomId).get()
    const classroom = roomRes.data
    if (!classroom) {
      await transaction.rollback()
      return fail(404, '教室不存在')
    }
    classroomName = classroom.classroomID || '教室'

    // ②b 替代教室的合法性校验
    // 前端只会传推荐列表里的 id，但直接调云函数可以传任意 id。若不校验，
    // 就能把申请批准到一间容量不足的教室，绕过「期望人数 ≤ 教室容量80%」
    // 与「替代教室容量 ≥ 原教室」这两条业务规则。
    if (isAlternative) {
      const origRes = await transaction.collection('Classrooms').doc(application.classroomApplied).get()
      const origRoom = origRes.data
      const expected = Number(application.expectedAttendeeCount) || 0

      const limit = Math.floor((classroom.containNumber || 0) * 0.8)
      if (expected > limit) {
        await transaction.rollback()
        return fail(400,
          `替代教室容量不足：期望人数 ${expected} 超过其容量的80%（上限 ${limit} 人）`)
      }

      if (origRoom && Number(classroom.containNumber) < Number(origRoom.containNumber)) {
        await transaction.rollback()
        return fail(400,
          `替代教室容量(${classroom.containNumber})小于原教室(${origRoom.containNumber})`)
      }
    }

    // ③ 讲次可用性校验（在事务内读，保证与写入一致）
    const matrixFieldName = application.rentWeek === 'this'
      ? 'thisWeekStatusMatrix'
      : 'nextWeekStatusMatrix'

    if (application.rentWeek !== 'this' && application.rentWeek !== 'next') {
      await transaction.rollback()
      return fail(400, '申请的周次字段非法')
    }
    if (!Array.isArray(application.rentLectures) || application.rentLectures.length === 0) {
      await transaction.rollback()
      return fail(400, '申请的讲次数据非法')
    }

    if (!checkLecturesAvailable(classroom[matrixFieldName], application.rentDayOfWeek, application.rentLectures)) {
      await transaction.rollback()
      transaction = null
      conflict = true
    } else {
      // ④ 原子写入：教室矩阵 + 申请状态
      const updatedMatrix = occupyLectures(
        classroom[matrixFieldName],
        application.rentDayOfWeek,
        application.rentLectures
      )

      const updateData = {
        rentalStatus: 1,
        approverID: currentUserID,
        approvedAt: now,
        notificationSent: true,
        notificationSentAt: now,
        reviewExpiresAt: now + REVIEW_EXPIRY_MS,
        canRevoke: true,
        updatedAt: now
      }
      if (isAlternative) {
        updateData.approvedClassroomId = targetClassroomId
      }

      await transaction.collection('Classrooms').doc(targetClassroomId).update({
        data: {
          [matrixFieldName]: updatedMatrix,
          updatedAt: now
        }
      })

      await transaction.collection('Applications').doc(applicationID).update({
        data: updateData
      })

      await transaction.commit()
      transaction = null
    }
  } catch (err) {
    if (transaction) {
      try { await transaction.rollback() } catch (_) { /* 忽略回滚错误 */ }
    }
    // 事务写冲突 → 返回 409 语义，而不是笼统的 500
    const msg = (err && err.message) || String(err)
    if (/conflict|TRANSACTION/i.test(msg)) {
      return fail(409, '有其他管理员正在处理同一时段，请刷新后重试')
    }
    console.error('approveApplication 事务失败:', err)
    return fail(500, '批准失败', msg)
  }

  // ===== 讲次已被占用：按 allowWaitlist 决定转候补还是直接报冲突 =====
  // 候补的价值：同一时段多人竞争时，落选者不必「白等」——一旦有人释放，
  // 系统按排队顺序自动把它转回待审核，管理员只需确认。
  // 这一步刻意放在事务之外：它需要查询同讲次的候补队列来分配顺序号。
  if (conflict) {
    if (!allowWaitlist) {
      return fail(409, '教室讲次已被占用，请刷新后重试')
    }

    try {
      const waitlistOrder = await nextWaitlistOrder(targetClassroomId, application)

      await db.collection('Applications').doc(applicationID).update({
        data: {
          rentalStatus: RENTAL_STATUS.WAITLIST,
          waitlistOrder,
          waitlistAt: now,
          waitlistClassroomId: targetClassroomId,
          waitlistReason: '原时段已被占用，已加入候补队列',
          updatedAt: now
        }
      })

      // 告知申请人已进入候补（fan-out：一收件人一条）
      await db.collection('Notifications').add({
        data: {
          targetUser: application.proposerID,
          title: '🕐 已加入候补队列',
          content: `您于 ${application.rentDate} 申请 ${classroomName}（${application.rentLectures.map(l => l + 1).join(',')}讲）的时段已被占用，已为您加入候补队列（第 ${waitlistOrder} 位）。一旦有人释放该时段，系统会自动通知您。`,
          type: 'waitlist',
          relatedId: applicationID,
          isRead: false,
          createdAt: now,
          updatedAt: now
        }
      }).catch(e => console.warn('发送候补通知失败:', e.message))

      try {
        await logAudit(db, {
          action: 'waitlist',
          targetType: 'application',
          targetId: applicationID,
          adminId: currentUserID,
          details: { classroomId: targetClassroomId, waitlistOrder }
        })
      } catch (e) { /* 忽略 */ }

      return success({
        applicationID,
        status: RENTAL_STATUS.WAITLIST,
        waitlisted: true,
        waitlistOrder,
        classroomId: targetClassroomId
      })
    } catch (e) {
      console.error('转入候补失败:', e)
      return fail(500, '该时段已被占用，且转入候补失败', e.message)
    }
  }

  // ===== 事务提交后的副作用：通知与审计（失败不影响已提交的审批结果）=====

  // 标记原始「新申请」通知为已读
  try {
    await db.collection('Notifications')
      .where({ relatedId: applicationID, type: 'new_application' })
      .update({ data: { isRead: true, updatedAt: now } })
  } catch (e) {
    console.warn('标记新申请通知失败:', e.message)
  }

  // 通知申请人 + 管理员
  //
  // 【收件人模型：fan-out —— 一个收件人一条文档】
  // 原写法 targetUsers: [proposerID, 'admin'] 让申请人与全体管理员共用一条文档，
  // 而 isRead 只有一个布尔值：申请人点「全部已读」会顺手清掉管理员的未读。
  // 现在按收件人去重后逐个 add()，用单值 targetUser 标识收件人，
  // isRead 的语义就是「该收件人是否已读」。
  try {
    const lectureStr = application.rentLectures.map(l => l + 1).join(',')
    const reviewResultTargets = [...new Set([application.proposerID, 'admin'].filter(Boolean))]
    const reviewResultNotif = {
      title: '✅ 教室审核通过通知',
      content: `您好 ${application.proposerName}，您于 ${application.rentDate} 申请 ${classroomName}（${lectureStr}讲）的预约已通过审核，请按时使用。`,
      type: 'review_result',
      relatedId: applicationID,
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
  // 站内通知只在用户主动打开小程序时可见；订阅消息才能真正「推送」到用户。
  // 模板 ID 由环境变量 TMPL_REVIEW_RESULT 提供，未配置时安全跳过。
  let pushResult = null
  try {
    const lectureStr = application.rentLectures.map(l => l + 1).join(',')
    pushResult = await subscribe.send({
      touser: application.proposerID,
      envKey: 'TMPL_REVIEW_RESULT',
      page: 'pages/application/index',
      data: subscribe.buildReviewResultData({
        classroomName,
        rentDate: application.rentDate,
        lecturesStr: `${lectureStr}讲`,
        approved: true,
        reason: '请按时使用并签到'
      }),
      logTag: 'approveApplication'
    })
  } catch (e) {
    console.warn('订阅消息推送异常:', e.message)
  }

  // 审计日志（await，避免函数返回后实例冻结导致日志丢失）
  try {
    await logAudit(db, {
      action: 'approve',
      targetType: 'application',
      targetId: applicationID,
      adminId: currentUserID,
      details: {
        classroomId: targetClassroomId,
        isAlternative,
        originalClassroomId: application.classroomApplied,
        rentDate: application.rentDate,
        lectures: application.rentLectures
      }
    })
  } catch (e) {
    console.warn('写入审计日志失败:', e.message)
  }

  return success({
    applicationID,
    status: 1,
    approvedAt: now,
    classroomId: targetClassroomId,
    isAlternative,
    affectedLectures: application.rentLectures,
    rentDate: application.rentDate,
    push: pushResult
  })
}
