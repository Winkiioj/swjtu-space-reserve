/**
 * submitApplication - 提交租赁申请
 * 
 * 用户提交新的教室租赁申请
 * - 验证用户是否被黑名单
 * - 验证教室和讲次是否可用
 * - 创建新的申请记录（状态=0 待审核）
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const { todayCN, dayOfWeekCN, weekTypeOfCN, diffDaysCN, isValidDateStr } = require('./date')

/**
 * 获取用户信息（包含黑名单状态）
 * 支持通过 userID(学号) 或 openid(微信) 查找
 */
async function getUserInfo(userID) {
    // 先按 userID 查找
    let result = await db.collection('Users')
        .where({ userID: userID })
        .get()

    if (result.data.length > 0) {
        return result.data[0]
    }

    // 再按 openid 查找
    result = await db.collection('Users')
        .where({ openid: userID })
        .get()

    return result.data.length > 0 ? result.data[0] : null
}

/**
 * 获取教室信息
 */
async function getClassroomInfo(classroomID) {
    const result = await db.collection('Classrooms')
        .where({ classroomID: classroomID })
        .get()

    return result.data.length > 0 ? result.data[0] : null
}

/**
 * 检查讲次是否可用
 */
function checkLecturesAvailable(matrix, dayOfWeek, lectures) {
    for (let lecture of lectures) {
        if (matrix[dayOfWeek][lecture] !== 0) {
            return false
        }
    }
    return true
}

/**
 * 获取用户未完成的申请数（用于速率限制）
 */
async function getPendingApplicationsCount(userID) {
    const result = await db.collection('Applications')
        .where({
            proposerID: userID,
            rentalStatus: _.in([0, 1])  // 待审核或已批准
        })
        .get()

    return result.data.length
}

exports.main = async (event, context) => {
    try {
        const {
            classroomID,
            rentDate,
            rentWeek,
            rentDayOfWeek,
            rentLectures,
            rentalDetail,
            rentalDescription = '',
            expectedAttendeeCount
        } = event

        // 获取当前用户ID：一律取自服务端上下文。
        // 原先用 event.userOpenID（客户端自报），改成他人 openid 即可冒用他人身份提交申请。
        const wxContext = cloud.getWXContext()
        const userID = wxContext.OPENID
        if (!userID) {
            return {
                code: 401,
                message: '未获取到微信身份，请重新登录',
                data: null
            }
        }

        // ===== 参数校验 =====
        if (!classroomID || !rentDate || !rentWeek || rentDayOfWeek === undefined || !rentLectures) {
            return {
                code: 400,
                message: '参数缺失',
                data: null
            }
        }

        if (!rentalDetail || rentalDetail.trim() === '') {
            return {
                code: 400,
                message: '租赁事由不能为空',
                data: null
            }
        }

        if (!expectedAttendeeCount || expectedAttendeeCount <= 0) {
            return {
                code: 400,
                message: '期望参与人数必须大于0',
                data: null
            }
        }

        if (!Array.isArray(rentLectures) || rentLectures.length === 0) {
            return {
                code: 400,
                message: '必须选择至少一个讲次',
                data: null
            }
        }

        // ===== 日期与讲次的严格校验 =====
        // 原实现只校验「字段存在」，因此绕过前端即可：
        //   - 提交过去的日期或一年后的日期
        //   - 选「本周」却传下周日期 → 云函数按 rentWeek 取错周的矩阵判定可用性
        //   - 一次占满全天 13 讲次，或传入非连续的讲次集合
        if (!isValidDateStr(rentDate)) {
            return { code: 400, message: '租借日期格式错误（应为 YYYY-MM-DD）', data: null }
        }

        const today = todayCN()
        if (rentDate < today) {
            return { code: 403, message: '不能申请过去的日期', data: null }
        }
        // 可预约范围：本周与下周（前端亦按此限制），最多提前 14 天
        if (diffDaysCN(rentDate, today) > 14) {
            return { code: 403, message: '最多可提前两周申请', data: null }
        }

        // ===== 由日期自动推导周次与星期（以日期为准）=====
        //
        // 前端「本周/下周」是独立开关，日期是独立选择器，两者可以组合出
        // 「本周 + 下周一」这种互相矛盾的组合。原实现遇到不一致直接报错
        // （"日期与周次不匹配"/"日期与星期不匹配"），会把正常操作卡死。
        //
        // 现在改为**以用户选的日期为准**推导出周次与星期，客户端传的值只做参考。
        // 这样既不会用错矩阵（推导值与日期严格一致），也不会误拦用户。
        const dateDow = dayOfWeekCN(rentDate) // 0=周日 ... 6=周六
        if (!Number.isInteger(dateDow)) {
            return { code: 400, message: '租借日期无法解析，请重新选择', data: null }
        }
        if (dateDow === 0 || dateDow === 6) {
            return { code: 400, message: '只能申请周一至周五的教室', data: null }
        }
        const derivedDayOfWeek = dateDow - 1 // 0=周一 ... 4=周五

        const derivedWeek = weekTypeOfCN(rentDate)
        if (!derivedWeek) {
            return { code: 403, message: '租借日期超出可预约范围（仅限本周与下周）', data: null }
        }

        // 记录客户端与推导值不一致的情况（不阻断，仅用于排查前端传参问题）
        if (rentWeek !== derivedWeek || Number(rentDayOfWeek) !== derivedDayOfWeek) {
            console.warn(
                `[submitApplication] 客户端周次/星期与日期不一致，已按日期纠正：` +
                `rentDate=${rentDate}, 客户端(week=${rentWeek}, dow=${rentDayOfWeek}), ` +
                `推导(week=${derivedWeek}, dow=${derivedDayOfWeek})`
            )
        }

        // 讲次：数量、取值范围、连续性
        const sortedLectures = [...new Set(rentLectures.map(Number))].sort((a, b) => a - b)
        if (sortedLectures.length !== rentLectures.length) {
            return { code: 400, message: '讲次存在重复，请重新选择', data: null }
        }
        if (sortedLectures.length > 13) {
            return { code: 400, message: '讲次数量超出上限', data: null }
        }
        if (sortedLectures.some(l => !Number.isInteger(l) || l < 0 || l > 12)) {
            return { code: 400, message: '讲次取值非法', data: null }
        }
        if (sortedLectures[sortedLectures.length - 1] - sortedLectures[0] + 1 !== sortedLectures.length) {
            return { code: 400, message: '请选择连续的讲次', data: null }
        }

        // rentalDetail 长度上限（前端只有 wxml 层 maxlength，可被绕过）
        if (rentalDetail.trim().length > 100) {
            return { code: 400, message: '租赁事由过长（最多100字）', data: null }
        }

        // ===== 获取用户信息 =====
        const user = await getUserInfo(userID)
        if (!user) {
            return {
                code: 404,
                message: '用户不存在',
                data: null
            }
        }

        // 检查用户是否被黑名单
        if (user.isBlacklisted) {
            return {
                code: 402,
                message: '您已被加入黑名单，无法申请教室',
                data: null
            }
        }

        // ===== 获取教室信息 =====
        const classroom = await getClassroomInfo(classroomID)
        if (!classroom) {
            return {
                code: 404,
                message: '教室不存在',
                data: null
            }
        }

        // 检查期望人数是否超过教室容量的 80%
        // 文档（云函数API定义 / 系统设计文档 / 项目测试方案 UT-SA06）均要求
        // ≤ 80%，原实现按 100% 校验，与文档和测试用例冲突。
        const capacityLimit = Math.floor((classroom.containNumber || 0) * 0.8)
        if (expectedAttendeeCount > capacityLimit) {
            return {
                code: 400,
                message: `期望人数(${expectedAttendeeCount})超过教室容量的80%（上限 ${capacityLimit} 人）`,
                data: null
            }
        }

        // ===== 检查讲次是否可用 =====
        // 用**由日期推导**的周次取矩阵，而不是客户端传的 rentWeek，
        // 避免「选本周却用下周矩阵（或反之）」导致下到错周的时段。
        const matrix = derivedWeek === 'this'
            ? classroom.thisWeekStatusMatrix
            : classroom.nextWeekStatusMatrix

        if (!checkLecturesAvailable(matrix, derivedDayOfWeek, sortedLectures)) {
            return {
                code: 409,
                message: '该时段已被占用或有课程安排',
                data: null
            }
        }

        // ===== 检查速率限制（可选）=====
        const pendingCount = await getPendingApplicationsCount(userID)
        if (pendingCount >= 5) {
            return {
                code: 403,
                message: '您有过多待处理的申请，请稍后再试',
                data: null
            }
        }

        // ===== 同一用户在同一时段的冲突申请 =====
        // 原实现只做 10 秒内的「完全相同」去重，用户可对同一时段向多间教室
        // 重复申请，或对同一教室换一个讲次集合再提一次，绕过限制。
        try {
            const sameDay = await db.collection('Applications')
                .where({
                    proposerID: userID,
                    rentDate: rentDate,
                    rentalStatus: _.in([0, 1])
                })
                .limit(50)
                .get()

            for (const a of sameDay.data) {
                const overlap = (a.rentLectures || []).filter(l => sortedLectures.includes(l))
                if (overlap.length > 0) {
                    return {
                        code: 409,
                        message: `您在该时段已有申请（${a.classroomName || '教室'}，讲次 ${overlap.map(l => l + 1).join(',')}），请先取消或等待审核`,
                        data: null
                    }
                }
            }
        } catch (e) {
            console.warn('同段冲突检查失败，放行:', e.message)
        }

        // ===== 防重复提交：同一用户 10s 内相同的申请视为重复 =====
        const now = Date.now()
        const recentDuplicate = await db.collection('Applications')
          .where({
            proposerID: userID,
            classroomName: classroom.classroomID,  // 注：classroomName 字段实际存的是教室号(classroomID)
            rentDate: rentDate,
            rentLectures: sortedLectures,
            appliedAt: _.gte(now - 10000)
          })
          .count()
        if (recentDuplicate.total > 0) {
            return {
                code: 400,
                message: '请勿重复提交',
                data: null
            }
        }

        // ===== 创建新申请 =====
        const applicationData = {
            classroomApplied: classroom._id,
            classroomName: classroom.classroomID,       // 冗余：教室号，如 "x1337"
            classroomBuilding: classroom.buildingBelong, // 冗余：楼栋，如 "一号教学楼"
            proposerID: userID,
            proposerName: user.userName,

            rentalDetail: rentalDetail.trim(),
            rentalDescription: rentalDescription.trim(),

            rentDate: rentDate,
            // 存推导值：保证与 rentDate 严格一致（客户端传的值可能与之矛盾）
            rentWeek: derivedWeek,
            rentDayOfWeek: derivedDayOfWeek,
            // 存排序去重后的讲次：去重查询是按 sortedLectures 精确匹配的，
            // 若此处存原始顺序，重复提交检测会失效
            rentLectures: sortedLectures,

            expectedAttendeeCount: expectedAttendeeCount,
            actualAttendeeCount: null,

            rentalStatus: 0,  // 待审核
            rejectionReason: '',

            appliedAt: now,
            approvedAt: null,
            completedAt: null,

            updatedAt: now
        }

        const result = await db.collection('Applications').add({
            data: applicationData
        })

        // ===== 创建新申请通知（通知管理员） =====
        //
        // 【收件人模型：fan-out —— 一个收件人一条文档】
        // 改用单值字段 targetUser 标识收件人（管理员仍用字面量 'admin'），
        // 每个收件人各 add() 一条。这样 isRead 的语义变为「该收件人是否已读」，
        // 多个管理员之间不会互相吃掉通知。
        // 原写法 targetUsers: ['admin'] 是「一条文档服务多人」，而 isRead 只有一个
        // 布尔值：任一管理员点开就把其余管理员的未读一起清掉了。
        // 列表先去重，避免同一收件人被写多条（一次提交产生的写操作越少越好）。
        const lectureStr = rentLectures.map(l => l + 1).join(',')
        const dayNames = ['一', '二', '三', '四', '五', '六', '日']
        const newApplicationTargets = [...new Set(['admin'].filter(Boolean))]
        const newApplicationNotif = {
          title: '📋 新教室申请',
          content: `${user.userName}（${user.userID}）申请了 ${classroom.classroomID}（${classroom.buildingBelong}），${rentDate} 周${dayNames[derivedDayOfWeek]} 第${lectureStr}讲`,
          type: 'new_application',
          relatedId: result._id,
          isRead: false,
          createdAt: now,
          updatedAt: now
        }
        await Promise.all(newApplicationTargets.map(targetUser =>
          db.collection('Notifications').add({
            data: { ...newApplicationNotif, targetUser }
          })
        ))

        return {
            code: 0,
            message: '申请已提交，等待审核',
            data: {
                applicationID: result._id,
                status: 0,
                appliedAt: now
            }
        }
    } catch (error) {
        console.error('submitApplication 错误:', error)
        return {
            code: 500,
            message: '申请提交失败',
            error: error.message
        }
    }
}
