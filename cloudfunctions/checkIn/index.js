/**
 * checkIn - 教室使用签到
 *
 * 【为什么需要签到】
 * 原先 dailyReset 把所有「已批准 + 日期已过」的申请一律标为「已完成」，
 * 而 actualAttendeeCount 全链路从未写入 —— 正常使用与爽约无法区分，爽约零成本。
 * 现在以 checkinAt 为唯一判据：有签到 → 已完成(4)，无签到 → 爽约(5)。
 *
 * 【签到窗口】
 *   开放：讲次开始前 CHECKIN_OPEN_MINUTES_BEFORE 分钟（默认 30）
 *   截止：讲次结束后 CHECKIN_CLOSE_MINUTES_AFTER 分钟（默认 20）
 * 与 cancelReservation 的「过期阈值 = 结束 + 20 分钟」保持一致口径。
 *
 * 【签到方式】
 *   manual —— 在小程序内点「确认到场」（依赖用户在教室附近，主观但零成本）
 *   qrcode —— 扫描教室二维码（二维码内容携带 classroomID，防跨教室签到）
 *   geo    —— 地理围栏（需 Classrooms 配置 latitude/longitude，见 F4）
 *
 * 【幂等】
 *   已签到的申请重复调用直接返回成功，不覆盖首次签到时间（首次时间才是有效凭证）。
 *
 * 【入参】
 *   applicationID  - 申请 ID（必填）
 *   method         - 'manual' | 'qrcode' | 'geo'（默认 manual）
 *   qrcodeClassroomID - method=qrcode 时，扫码得到的教室号（用于防跨教室签到）
 *   latitude/longitude - method=geo 时上报的坐标
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { success, fail } = require('./response')
const { NO_SHOW_RULES } = require('./constants')
const { todayCN, minutesOfDayCN } = require('./date')

/**
 * 讲次开始/结束时刻表（当天分钟数）
 * 与 occupySeat / cancelReservation / cancelApplication 中的时刻表保持一致
 */
const LECTURE_START_MINUTES = [
  8 * 60, 8 * 60 + 55, 9 * 60 + 50, 10 * 60 + 45, 11 * 60 + 40,
  14 * 60, 14 * 60 + 50, 15 * 60 + 40, 16 * 60 + 40, 17 * 60 + 30,
  19 * 60 + 30, 20 * 60 + 20, 21 * 60 + 10
]

/** 讲次结束时刻表 = 每讲 45 分钟 */
const LECTURE_END_MINUTES = LECTURE_START_MINUTES.map(m => m + 45)

/** 两点间距离（米），Haversine */
function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000
  const toRad = d => (d * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

exports.main = async (event = {}) => {
  const { applicationID, method = 'manual', qrcodeClassroomID, latitude, longitude } = event

  if (!applicationID) return fail(400, '缺少申请ID')
  if (!['manual', 'qrcode', 'geo'].includes(method)) {
    return fail(400, '签到方式非法')
  }

  // 身份一律取自服务端上下文
  const callerOpenId = cloud.getWXContext().OPENID
  if (!callerOpenId) return fail(401, '未获取到微信身份，请重新登录')

  try {
    const appRes = await db.collection('Applications').doc(applicationID).get()
    const app = appRes.data
    if (!app) return fail(404, '申请不存在')

    // 归属校验：只能给自己的申请签到
    if (app.proposerID !== callerOpenId) {
      return fail(403, '只能为自己的申请签到')
    }

    // 幂等：已签到则直接成功返回，不覆盖首次签到时间
    if (app.checkinAt) {
      return success({
        alreadyCheckedIn: true,
        checkinAt: app.checkinAt,
        checkinMethod: app.checkinMethod,
        rentalStatus: app.rentalStatus
      })
    }

    if (app.rentalStatus !== 1) {
      const map = { 0: '待审核', 2: '已拒绝', 3: '已取消', 4: '已完成', 5: '爽约', 6: '候补中' }
      return fail(400, `该申请状态为「${map[app.rentalStatus] || '未知'}」，无法签到`)
    }

    // 签到仅在申请当天有效
    const today = todayCN()
    if (app.rentDate !== today) {
      return fail(403, app.rentDate > today
        ? '还未到使用日期，暂时无法签到'
        : '该申请的日期已过，无法签到')
    }

    const lectures = Array.isArray(app.rentLectures) ? app.rentLectures : []
    if (lectures.length === 0) return fail(400, '申请的讲次数据异常')

    const earliest = Math.min(...lectures)
    const latest = Math.max(...lectures)
    if (earliest < 0 || latest >= LECTURE_START_MINUTES.length) {
      return fail(400, '讲次数据越界')
    }

    // 窗口判断（北京时间）
    const nowMin = minutesOfDayCN()
    const openAt = LECTURE_START_MINUTES[earliest] - NO_SHOW_RULES.CHECKIN_OPEN_MINUTES_BEFORE
    const closeAt = LECTURE_END_MINUTES[latest] + NO_SHOW_RULES.CHECKIN_CLOSE_MINUTES_AFTER

    if (nowMin < openAt) {
      const waitMin = openAt - nowMin
      return fail(403, `签到尚未开放，请于讲次开始前 ${NO_SHOW_RULES.CHECKIN_OPEN_MINUTES_BEFORE} 分钟内签到（约 ${waitMin} 分钟后开放）`)
    }
    if (nowMin > closeAt) {
      return fail(403, '签到已截止，无法补签')
    }

    // ===== 按方式做附加校验 =====
    let companyVerified = false

    if (method === 'qrcode') {
      if (!qrcodeClassroomID) return fail(400, '扫码签到缺少教室信息')
      // 防跨教室签到：二维码里的教室号必须与申请教室一致
      let room = null
      try {
        const roomRes = await db.collection('Classrooms').doc(app.classroomApplied).get()
        room = roomRes.data
      } catch (e) { /* 忽略 */ }
      const expectId = (room && room.classroomID) || app.classroomName
      if (String(qrcodeClassroomID) !== String(expectId)) {
        return fail(400, '二维码与申请教室不一致，请扫描本教室的二维码')
      }
      companyVerified = true
    }

    if (method === 'geo') {
      if (typeof latitude !== 'number' || typeof longitude !== 'number') {
        return fail(400, '定位签到缺少坐标')
      }
      let room = null
      try {
        const roomRes = await db.collection('Classrooms').doc(app.classroomApplied).get()
        room = roomRes.data
      } catch (e) { /* 忽略 */ }

      if (room && typeof room.latitude === 'number' && typeof room.longitude === 'number') {
        const dist = distanceMeters(latitude, longitude, room.latitude, room.longitude)
        // 允许 200 米误差（教学楼内的 GPS 漂移较大）
        if (dist > 200) {
          return fail(403, `当前位置距离该教室约 ${Math.round(dist)} 米，超出签到范围`)
        }
        companyVerified = true
      } else {
        // 教室未配置坐标时退化为普通签到，并留下标记便于后续核查
        console.warn(`教室 ${app.classroomName} 未配置坐标，geo 签到降级为 manual`)
      }
    }

    const now = Date.now()

    // 幂等写入用事务，而不是 where({ checkinAt: _.exists(false) })：
    // 对**字段完全不存在**的文档，exists(false) 是否匹配在云数据库里并不稳定
    // （新建申请根本没有 checkinAt 字段）。事务内「读 → 确认未签到 → 写」
    // 会让并发的第二次签到产生写冲突，从而保证首次签到时间不被覆盖。
    let transaction = null
    try {
      transaction = await db.startTransaction()

      const freshRes = await transaction.collection('Applications').doc(applicationID).get()
      const fresh = freshRes.data
      if (!fresh) {
        await transaction.rollback()
        return fail(404, '申请不存在')
      }
      if (fresh.checkinAt) {
        await transaction.rollback()
        return success({
          alreadyCheckedIn: true,
          checkinAt: fresh.checkinAt,
          checkinMethod: fresh.checkinMethod,
          rentalStatus: fresh.rentalStatus
        })
      }

      await transaction.collection('Applications').doc(applicationID).update({
        data: {
          checkinAt: now,
          checkinMethod: method,
          checkinVerified: companyVerified,
          checkinLatitude: method === 'geo' ? latitude : null,
          checkinLongitude: method === 'geo' ? longitude : null,
          actualAttendeeCount: Number(fresh.expectedAttendeeCount) || null,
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
        // 并发下另一次签到已成功，视为成功
        const recheck = await db.collection('Applications').doc(applicationID).get().catch(() => null)
        if (recheck && recheck.data && recheck.data.checkinAt) {
          return success({
            alreadyCheckedIn: true,
            checkinAt: recheck.data.checkinAt,
            checkinMethod: recheck.data.checkinMethod,
            rentalStatus: recheck.data.rentalStatus
          })
        }
        return fail(409, '签到状态更新冲突，请重试')
      }
      throw err
    }

    // 审计
    try {
      await db.collection('AuditLogs').add({
        data: {
          action: 'checkin',
          targetType: 'application',
          targetId: applicationID,
          adminId: callerOpenId,
          details: { method, classroomID: app.classroomName, verified: companyVerified },
          timestamp: now
        }
      })
    } catch (e) {
      console.warn('写入签到审计失败:', e.message)
    }

    return success({
      checkinAt: now,
      checkinMethod: method,
      checkinVerified: companyVerified,
      rentalStatus: app.rentalStatus,
      message: '签到成功，请按时使用教室'
    })
  } catch (err) {
    console.error('checkIn 错误:', err)
    return fail(500, '签到失败', err.message)
  }
}
