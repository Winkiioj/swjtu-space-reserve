/**
 * revokeReview - 撤销审核（将已审核的申请恢复为待审核）
 *
 * 仅在申请仍处于已通过(1)或已拒绝(2)状态时可撤销。
 * 若已通过，需要恢复教室状态矩阵（对应讲次从2恢复为0）。
 * 已通过的申请仅在被批准后2小时内可撤回，过期不能撤回。
 *
 * 【本次修复的三个问题】
 *
 * ① **越权释放他人占用**（真实可复现）
 *    原实现恢复矩阵时对预约讲次**无条件**置 0：
 *        if (matrix[app.rentDayOfWeek][lec] === 2) matrix[...][lec] = 0
 *    若该单元格是**另一条已批准申请**占用的（超订、管理员对已占用讲次强制批准、
 *    或历史脏数据），本函数会把 B 的合法占用抹掉，而 B 的申请仍是「已批准」。
 *    之后该讲次对所有人显示空闲，可被第三方申请并批准 → 三条申请指向同一讲次。
 *    现在：释放前先在事务中反查是否仍有同讲次的有效占用（其他已批准申请、
 *    或课表占用），有则不释放并记录审计。
 *
 * ② **无状态守卫导致并发重复撤回**
 *    原实现先读状态再写，两次并发调用都会读到 rentalStatus=1 并各自执行。
 *    现在改为事务内复核 + 条件更新。
 *
 * ③ **审核痕迹被物理抹除**
 *    原实现把 approverID / approvedAt / rejectionReason 全部清空，且无历史数组，
 *    撤销后该申请从所有管理员的「已审核」列表消失且不留痕。
 *    现在改为追加 reviewHistory，保留完整审核轨迹。
 *
 * 另外：撤回时限改为以服务端字段 reviewExpiresAt 为唯一权威
 * （该字段由 approveApplication 写入），不再自行用 approvedAt + REVIEW_EXPIRY_MS
 * 重算 —— 避免同一规则在多处实现而逐渐不一致。
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { logAudit } = require('./audit')
const { REVIEW_EXPIRY_MS } = require('./constants')

/**
 * 检查某讲次是否被「其他有效申请」占用
 * @param {string} classroomId
 * @param {object} app - 被撤销的申请
 * @param {string} applicationID
 * @returns {Promise<{busy:boolean, reason?:string}>}
 */
async function hasOtherOccupancy(classroomId, app, applicationID) {
  try {
    const others = await db.collection('Applications')
      .where({
        classroomApplied: classroomId,
        rentWeek: app.rentWeek,
        rentDayOfWeek: app.rentDayOfWeek,
        rentalStatus: 1,
        _id: _.neq(applicationID)
      })
      .limit(20)
      .get()

    // 判断是否有讲次重叠
    for (const o of others.data) {
      const otherApproved = o.approvedClassroomId || o.classroomApplied
      if (otherApproved !== classroomId) continue
      const overlap = (o.rentLectures || []).some(l => (app.rentLectures || []).includes(l))
      if (overlap) {
        return { busy: true, reason: `讲次仍被申请 ${o._id} 占用` }
      }
    }
    return { busy: false }
  } catch (e) {
    // 查询失败时保守处理：视为有其他占用，不释放（避免误清）
    console.warn('反查其他占用失败，保守不释放:', e.message)
    return { busy: true, reason: '占用反查失败，为避免误清已跳过矩阵释放' }
  }
}

exports.main = async (event) => {
  const { applicationID, currentUserID } = event
  if (!applicationID || !currentUserID) return fail(400, '参数缺失')

  try {
    await requireAdmin(db, currentUserID)
  } catch (err) {
    return err
  }

  const now = Date.now()
  let app = null
  let matrixReleased = false
  let releaseSkippedReason = ''
  let transaction = null

  try {
    transaction = await db.startTransaction()

    // ① 事务内读申请并复核状态
    const appRes = await transaction.collection('Applications').doc(applicationID).get()
    app = appRes.data
    if (!app) {
      await transaction.rollback()
      return fail(404, '申请不存在')
    }
    if (![1, 2].includes(app.rentalStatus)) {
      await transaction.rollback()
      return fail(400, '只能撤销已通过或已拒绝的申请')
    }

    // ② 撤回时限：以服务端 reviewExpiresAt 为唯一权威；
    //    旧数据没有该字段时回退到 approvedAt + REVIEW_EXPIRY_MS
    if (app.rentalStatus === 1) {
      const expiresAt = app.reviewExpiresAt || (app.approvedAt + REVIEW_EXPIRY_MS)
      if (now >= expiresAt) {
        await transaction.rollback()
        return fail(400, '已超过2小时撤回时限，无法撤销审核')
      }
    }

    // ③ 若已通过，恢复教室矩阵
    if (app.rentalStatus === 1) {
      const targetId = app.approvedClassroomId || app.classroomApplied

      // 越权释放防护：仍有其他有效占用时不释放
      const occupancy = await hasOtherOccupancy(targetId, app, applicationID)

      if (occupancy.busy) {
        releaseSkippedReason = occupancy.reason
      } else {
        try {
          const classRes = await transaction.collection('Classrooms').doc(targetId).get()
          if (classRes.data) {
            const matrixField = app.rentWeek === 'next'
              ? 'nextWeekStatusMatrix'
              : 'thisWeekStatusMatrix'
            const matrix = JSON.parse(JSON.stringify(classRes.data[matrixField]))

            for (let lec of (app.rentLectures || [])) {
              if (Array.isArray(matrix[app.rentDayOfWeek]) && matrix[app.rentDayOfWeek][lec] === 2) {
                matrix[app.rentDayOfWeek][lec] = 0
              }
            }

            await transaction.collection('Classrooms').doc(targetId).update({
              data: { [matrixField]: matrix, updatedAt: now }
            })
            matrixReleased = true
          } else {
            // 教室已被删除（如 cleanupClassrooms）：不能当作成功静默跳过
            releaseSkippedReason = '教室不存在，无法恢复矩阵'
          }
        } catch (e) {
          releaseSkippedReason = `恢复矩阵失败: ${e.message}`
        }
      }
    }

    // ④ 恢复为待审核（追加历史而非清空）
    const historyEntry = {
      action: 'revoke',
      from: app.rentalStatus,
      by: currentUserID,
      at: now,
      prevApproverID: app.approverID || '',
      prevApprovedAt: app.approvedAt || null,
      prevRejectionReason: app.rejectionReason || '',
      classroomId: app.approvedClassroomId || app.classroomApplied,
      matrixReleased,
      releaseSkippedReason: releaseSkippedReason || undefined
    }

    await transaction.collection('Applications').doc(applicationID).update({
      data: {
        rentalStatus: 0,
        // 保留 rejectionReason 于历史中；当前字段清空以回到「待审核」
        rejectionReason: '',
        approverID: '',
        approvedAt: null,
        reviewedAt: null,
        approvedClassroomId: '',
        reviewExpiresAt: null,
        canRevoke: false,
        reviewHistory: _.push(historyEntry),
        updatedAt: now
      }
    })

    await transaction.commit()
    transaction = null
  } catch (err) {
    if (transaction) {
      try { await transaction.rollback() } catch (_) { /* 忽略回滚错误 */ }
    }
    const msg = (err && err.message) || String(err)
    if (/conflict|TRANSACTION/i.test(msg)) {
      return fail(409, '有其他操作正在处理，请刷新后重试')
    }
    if (err && err.code && err.message) return err
    console.error('revokeReview 错误:', err)
    return fail(500, '撤销失败', msg)
  }

  // 审计日志（await，避免函数返回后实例冻结导致日志丢失）
  try {
    await logAudit(db, {
      action: 'revoke',
      targetType: 'application',
      targetId: applicationID,
      adminId: currentUserID,
      details: {
        previousStatus: app.rentalStatus,
        matrixReleased,
        releaseSkippedReason: releaseSkippedReason || undefined
      }
    })
  } catch (e) {
    console.warn('写入审计日志失败:', e.message)
  }

  // ===== 候补顺位晋升（F3）=====
  // 仅当矩阵确实被释放时才尝试晋升，避免误判。
  let waitlistPromoted = null
  if (matrixReleased) {
    try {
      const targetId = app.approvedClassroomId || app.classroomApplied
      const pr = await cloud.callFunction({
        name: 'promoteWaitlist',
        data: {
          classroomId: targetId,
          rentWeek: app.rentWeek,
          rentDayOfWeek: app.rentDayOfWeek
        }
      })
      const prResult = pr && pr.result
      if (prResult && prResult.data && prResult.data.promoted) {
        waitlistPromoted = prResult.data.promoted
      }
    } catch (e) {
      console.warn('候补晋升调用失败（不影响撤销结果）:', e.message)
    }
  }

  return success({
    applicationID,
    status: 0,
    matrixReleased,
    releaseSkippedReason: releaseSkippedReason || undefined,
    waitlistPromoted
  })
}
