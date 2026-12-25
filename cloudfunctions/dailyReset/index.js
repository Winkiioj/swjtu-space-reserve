/**
 * dailyReset — 每日/每周数据维护（定时任务）
 *
 * 北京时间 01:00 触发（见 config.json，cron 只支持到分钟，故为 0 0 1 * * * *）。
 *
 * 职责（与 dailySeatProgress 划清边界）：
 *   ① 教室周轮转：周六时 nextWeekStatusMatrix → thisWeekStatusMatrix，并清空 nextWeek
 *   ② 申请完结：已批准且业务日期已过的申请 → rentalStatus=4（已完成）
 *   ③ 清理 TTL 相关的临时状态
 *
 * ⚠️ 座位矩阵（thisDayStatusMatrix / nextDayStatusMatrix）的日推进由
 *    dailySeatProgress 单独负责，本函数**不再处理座位**。
 *    原因：两个定时函数此前都在 00:00 轮转座位，互相覆盖；且本函数曾用
 *    createEmptyMatrix()（教室的 5×13 形状）去重置座位的一维 13 矩阵，
 *    一旦启用就会污染全部座位数据。详见 docs/代码审查与优化方案.md D1 / C6。
 *
 * 时间基准：全部使用北京时间（date.js），不再使用 toISOString()/getDay()，
 *          因为云函数运行时区是 UTC，会导致日期判断整体偏移 8 小时。
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { getAllDocs } = require('./dbutils')
const { createEmptyMatrix, NO_SHOW_RULES } = require('./constants')
const { todayCN, dayOfWeekCN } = require('./date')
const { requireTimerOrAdmin, isTimerTrigger } = require('./guard')

/** 定时任务日志集合（用于可观测性：每次执行都留痕，失败可回溯） */
const LOG_COLLECTION = 'TaskLogs'

/** 批量并发度：逐条串行 await 在数百条数据时会超时，故分批并发 */
const BATCH_SIZE = 20

/**
 * 分批并发执行
 * @param {Array} items
 * @param {number} size
 * @param {(item:any, index:number) => Promise<any>} fn
 */
async function runInBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) {
    const batch = items.slice(i, i + size)
    await Promise.all(batch.map((item, idx) => fn(item, i + idx)))
  }
}

/**
 * 写入任务执行日志（失败不影响主流程）
 */
async function writeTaskLog(record) {
  try {
    await db.collection(LOG_COLLECTION).add({ data: record })
  } catch (e) {
    console.error('[dailyReset] 写入任务日志失败:', e.message)
  }
}

/**
 * 抢占式幂等标记：同一天只会有一个调用能成功写入。
 * 依赖 Rotations 集合上 `_id` 唯一；并发时后者会因重复 _id 失败。
 * @param {string} lockId
 * @returns {Promise<boolean>} true = 本次成功抢到（应执行）；false = 今日已执行过
 */
async function acquireDailyLock(lockId) {
  try {
    await db.collection('Rotations').add({
      data: { _id: lockId, at: Date.now() }
    })
    return true
  } catch (e) {
    // _id 冲突表示今天已经跑过 —— 这正是我们想要的幂等效果
    return false
  }
}

exports.main = async (event = {}, context = {}) => {
  const startedAt = Date.now()
  const today = todayCN()
  const dayOfWeek = dayOfWeekCN() // 0=周日, 1=周一, ..., 6=周六
  const isSaturday = dayOfWeek === 6

  // 定时触发无需身份；人工从小程序/控制台调用则要求是管理员（见 requireTimerOrAdmin）
  const byTimer = isTimerTrigger(context)

  const result = {
    businessDate: today,
    dayOfWeek,
    byTimer,
    classroomRotated: false,
    classroomCount: 0,
    applicationsCompleted: 0,
    applicationsNoShow: 0,
    autoBlacklisted: [],
    skipped: false,
    errors: []
  }

  try {
    // 访问控制：仅允许定时触发或管理员手动触发。
    // 否则任意用户都能反复调用把数据「推进一天」，造成状态错乱。
    const denied = await requireTimerOrAdmin(db, event, context)
    if (denied) {
      await writeTaskLog({ type: 'dailyReset', at: startedAt, status: 'denied', ...result, denied })
      return denied
    }

    // ===== ① 教室周轮转（仅周六，且全站当日只执行一次） =====
    if (isSaturday) {
      // 幂等闸门：即使定时器重复触发、或人工误触，当天也只会轮转一次。
      // 这同时保护了「轮转中途失败后重跑会把 thisWeek 覆盖成全 0」的风险。
      const gotLock = await acquireDailyLock(`classroom_week_${today}`)

      if (gotLock) {
        const classrooms = await getAllDocs(db, 'Classrooms')

        await runInBatches(classrooms, BATCH_SIZE, async (room) => {
          try {
            await db.collection('Classrooms').doc(room._id).update({
              data: {
                thisWeekStatusMatrix: room.nextWeekStatusMatrix || createEmptyMatrix(),
                nextWeekStatusMatrix: createEmptyMatrix(),
                updatedAt: Date.now()
              }
            })
          } catch (e) {
            result.errors.push({ collection: 'Classrooms', id: room._id, error: e.message })
          }
        })

        result.classroomRotated = true
        result.classroomCount = classrooms.length
      }
    }

    // ===== ② 已批准且业务日期已过的申请 → 区分「已完成」与「爽约」=====
    //
    // 原实现把所有「已批准 + 日期已过」一律标为 4（已完成），
    // 而 actualAttendeeCount 全链路从未被写入，因此**正常使用与爽约无法区分**，
    // 爽约零成本。现在以 checkinAt 为判据：
    //   有签到记录 → 4 已完成
    //   无签到记录 → 5 爽约，并累计用户的爽约/违约次数
    const expired = await getAllDocs(db, 'Applications', {
      rentalStatus: 1,
      rentDate: db.command.lt(today)
    })

    const noShowByUser = {}   // openid → 爽约次数（用于批量更新信用）

    await runInBatches(expired, BATCH_SIZE, async (app) => {
      try {
        const hasCheckin = !!app.checkinAt
        const newStatus = hasCheckin ? 4 : 5
        const updateData = {
          rentalStatus: newStatus,
          completedAt: Date.now(),
          updatedAt: Date.now()
        }
        if (!hasCheckin) {
          updateData.noShowAt = Date.now()
          noShowByUser[app.proposerID] = (noShowByUser[app.proposerID] || 0) + 1
        }

        await db.collection('Applications').doc(app._id).update({ data: updateData })

        if (hasCheckin) result.applicationsCompleted++
        else result.applicationsNoShow++
      } catch (e) {
        result.errors.push({ collection: 'Applications', id: app._id, error: e.message })
      }
    })

    // ===== ③ 信用累计：爽约次数 + 超阈值自动加入黑名单 =====
    for (const [openid, count] of Object.entries(noShowByUser)) {
      try {
        const userRes = await db.collection('Users').where({ openid }).limit(1).get()
        const user = userRes.data[0]
        if (!user) continue

        const nextNoShow = (Number(user.noShowCount) || 0) + count
        const nextViolation = (Number(user.violationCount) || 0) + count

        const updateUser = {
          noShowCount: nextNoShow,
          violationCount: nextViolation,
          updatedAt: Date.now()
        }

        // 达到阈值自动拉黑，并在通知中说明原因（可由管理员人工复核解除）
        const shouldBlacklist =
          !user.isBlacklisted &&
          nextNoShow >= NO_SHOW_RULES.BLACKLIST_THRESHOLD

        if (shouldBlacklist) {
          updateUser.isBlacklisted = true
          updateUser.blacklistReason =
            `累计爽约 ${nextNoShow} 次，已达自动限制阈值（${NO_SHOW_RULES.BLACKLIST_THRESHOLD} 次）`
          updateUser.blacklistUpdatedAt = Date.now()
          result.autoBlacklisted.push({ openid, noShowCount: nextNoShow })
        }

        await db.collection('Users').doc(user._id).update({ data: updateUser })

        // 通知本人（含被拉黑说明），每条通知一收件人一条文档（fan-out 模型）
        if (shouldBlacklist) {
          await db.collection('Notifications').add({
            data: {
              targetUser: openid,
              title: '⚠️ 账号已被限制预约',
              content: `您累计爽约 ${nextNoShow} 次，已达到 ${NO_SHOW_RULES.BLACKLIST_THRESHOLD} 次阈值，账号已被限制预约。如有异议请联系管理员。`,
              type: 'blacklist',
              relatedId: '',
              isRead: false,
              createdAt: Date.now(),
              updatedAt: Date.now()
            }
          }).catch(e => console.warn('发送拉黑通知失败:', e.message))
        }
      } catch (e) {
        result.errors.push({ collection: 'Users', openid, error: e.message })
      }
    }

    result.durationMs = Date.now() - startedAt

    await writeTaskLog({ type: 'dailyReset', at: startedAt, status: 'ok', ...result })

    return { success: true, stats: result }
  } catch (err) {
    result.durationMs = Date.now() - startedAt
    result.error = err && err.message ? err.message : String(err)

    await writeTaskLog({ type: 'dailyReset', at: startedAt, status: 'error', ...result })

    console.error('[dailyReset] 执行失败:', err)
    // 保留错误码语义：参数/权限类错误直接返回
    if (err && err.code && err.message) return err
    return { code: 500, message: '每日维护执行失败', error: result.error, stats: result }
  }
}
