/**
 * promoteWaitlist - 候补顺位晋升
 *
 * 【触发时机】
 * 当某个「教室 + 周次 + 星期 + 讲次」的占用被释放时（用户取消已批准申请、
 * 管理员撤回审核、或申请被标为爽约后人工释放），调用本函数尝试把候补队列
 * 里的下一位转回「待审核」，并通知申请人 + 管理员。
 *
 * 【为什么转回待审核而不是直接批准】
 * 直接自动批准会绕过管理员的最终裁决权，且候补者的申请条件（人数、事由）
 * 可能与释放出来的时段并不完全匹配。转回待审核后管理员只需点一次确认，
 * 既避免了「落选者白等」，也保留了人工兜底。
 *
 * 【为什么每次只晋升一位】
 * 同一时段释放出的可能只有一个讲次区间。晋升一位后该时段可能又被占满，
 * 因此需要在下一次释放事件时再触发。若需要批量晋升，反复调用即可。
 *
 * 【入参】
 *   classroomId  - 教室 _id（被释放的教室）
 *   rentWeek     - 'this' | 'next'
 *   rentDayOfWeek- 0-4
 *   currentUserID- 管理员标识（人工调用时）；定时/内部调用可省略
 *   dryRun       - true 时只报告队列情况，不做变更
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { RENTAL_STATUS } = require('./constants')

/**
 * 取候补队列（按顺序号升序，其次按加入时间）
 * 注意：同一时段的候补可能针对**不同的讲次集合**，
 * 例如甲候补 [0,1,2]、乙候补 [3]，因此不能简单取第一条。
 * @param {string} classroomId
 * @param {string} rentWeek
 * @param {number} rentDayOfWeek
 * @returns {Promise<Array>}
 */
async function loadWaitlist(classroomId, rentWeek, rentDayOfWeek) {
  const res = await db.collection('Applications')
    .where({
      classroomApplied: classroomId,
      rentWeek,
      rentDayOfWeek,
      rentalStatus: RENTAL_STATUS.WAITLIST
    })
    .orderBy('waitlistOrder', 'asc')
    .limit(100)
    .get()
  return res.data || []
}

exports.main = async (event = {}) => {
  const { classroomId, rentWeek, rentDayOfWeek, currentUserID, dryRun = false } = event

  if (!classroomId || !rentWeek || rentDayOfWeek === undefined || rentDayOfWeek === null) {
    return fail(400, '参数缺失：需要 classroomId / rentWeek / rentDayOfWeek')
  }
  if (rentWeek !== 'this' && rentWeek !== 'next') {
    return fail(400, 'rentWeek 只能为 this 或 next')
  }

  // 有人工调用时要求管理员；内部调用（省略 currentUserID）由调用方保证可信
  if (currentUserID) {
    try {
      await requireAdmin(db, currentUserID)
    } catch (err) {
      if (err && err.code && err.message) return err
      return fail(403, '无权限')
    }
  }

  const now = Date.now()

  try {
    const queue = await loadWaitlist(classroomId, rentWeek, rentDayOfWeek)

    if (queue.length === 0) {
      return success({ promoted: null, queueLength: 0, message: '该时段没有候补申请' })
    }

    // 读取教室当前的占位情况，用于判断候补者是否真的能排上
    const roomRes = await db.collection('Classrooms').doc(classroomId).get()
    const room = roomRes.data
    if (!room) return fail(404, '教室不存在')

    const matrixField = rentWeek === 'this' ? 'thisWeekStatusMatrix' : 'nextWeekStatusMatrix'
    const matrix = room[matrixField]
    const row = Array.isArray(matrix) ? matrix[rentDayOfWeek] : null

    const summary = queue.map((a, idx) => ({
      order: idx + 1,
      applicationID: a._id,
      proposerName: a.proposerName,
      rentLectures: a.rentLectures,
      waitlistOrder: a.waitlistOrder
    }))

    if (dryRun) {
      return success({ dryRun: true, queueLength: queue.length, queue: summary, availableRow: row || null })
    }

    // 取队列中第一位「其所需讲次当前全部空闲」的候补者晋升。
    // 若第一位因讲次区间不同而排不上，继续看下一位——否则会出现
    // 「第一个候补者永远堵住后面所有人」的队头阻塞。
    let promoted = null
    for (const candidate of queue) {
      const lectures = Array.isArray(candidate.rentLectures) ? candidate.rentLectures : []
      if (lectures.length === 0) continue

      if (!Array.isArray(row)) continue
      const canFit = lectures.every(lec => row[lec] === 0)
      if (!canFit) continue

      promoted = candidate
      break
    }

    if (!promoted) {
      return success({
        promoted: null,
        queueLength: queue.length,
        message: '当前释放的时段无法满足队首候补的讲次需求',
        queue: summary
      })
    }

    // 转回待审核：清空候补标记，保留 waitlistHistory 以便追溯
    await db.collection('Applications').doc(promoted._id).update({
      data: {
        rentalStatus: RENTAL_STATUS.PENDING,
        waitlistPromotedAt: now,
        waitlistPromotedFrom: promoted.waitlistOrder || null,
        waitlistOrder: _.remove(),
        waitlistAt: _.remove(),
        waitlistReason: '已从候补晋升为待审核（原时段被释放）',
        updatedAt: now
      }
    })

    // 通知申请人
    try {
      await db.collection('Notifications').add({
        data: {
          targetUser: promoted.proposerID,
          title: '🎉 候补顺位到了',
          content: `您候补的 ${promoted.classroomName || ''} ${promoted.rentDate}（${(promoted.rentLectures || []).map(l => l + 1).join(',')}讲）时段已被释放，您的申请已转为待审核，请留意审核结果。`,
          type: 'waitlist',
          relatedId: promoted._id,
          isRead: false,
          createdAt: now,
          updatedAt: now
        }
      })

      // 同时提醒管理员有新的待审核（复用 fan-out 约定：管理员用字面量 'admin'）
      await db.collection('Notifications').add({
        data: {
          targetUser: 'admin',
          title: '📋 候补晋升待审核',
          content: `${promoted.proposerName || '用户'} 的候补申请已因时段释放转为待审核，请及时处理。`,
          type: 'new_application',
          relatedId: promoted._id,
          isRead: false,
          createdAt: now,
          updatedAt: now
        }
      })
    } catch (e) {
      console.warn('发送候补晋升通知失败:', e.message)
    }

    // 审计
    try {
      await db.collection('AuditLogs').add({
        data: {
          action: 'promote_waitlist',
          targetType: 'application',
          targetId: promoted._id,
          adminId: currentUserID || 'system',
          details: {
            classroomId,
            rentWeek,
            rentDayOfWeek,
            waitlistOrder: promoted.waitlistOrder || null,
            queueLength: queue.length
          },
          timestamp: now
        }
      })
    } catch (e) {
      console.warn('写入候补晋升审计失败:', e.message)
    }

    return success({
      promoted: {
        applicationID: promoted._id,
        proposerName: promoted.proposerName,
        rentLectures: promoted.rentLectures,
        waitlistOrder: promoted.waitlistOrder || null
      },
      queueLength: queue.length,
      remaining: Math.max(0, queue.length - 1)
    })
  } catch (err) {
    console.error('promoteWaitlist 错误:', err)
    return fail(500, '候补晋升失败', err.message)
  }
}
