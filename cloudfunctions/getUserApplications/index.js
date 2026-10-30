/**
 * getUserApplications - 查询用户的所有申请
 * 
 * 获取用户的申请列表，支持按状态筛选
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

/**
 * 获取教室信息
 *
 * 注意：缓存必须限定在**单次调用**内（见 main 中的实例创建）。
 * 原实现把 cache 定义在模块顶层，云函数热实例复用时跨请求共享，
 * 教室被删除或矩阵变化后仍会返回过期数据，且缓存的是含 5×13 矩阵的完整文档。
 */
async function getClassroomInfo(classroomCache, classroomID) {
    if (classroomCache[classroomID]) {
        return classroomCache[classroomID]
    }

    try {
        const result = await db.collection('Classrooms')
            .doc(classroomID)
            .get()
        // .doc() 返回单对象 {data: {...}}
        if (result && result.data && result.data._id) {
            classroomCache[classroomID] = result.data
            return result.data
        }
    } catch (err) {
        console.error('获取教室信息失败:', err)
    }
    return null
}

exports.main = async (event, context) => {
    // 每次调用独立的教室缓存，避免跨请求复用过期数据
    const classroomCache = {}

    try {
        const { status = -1, limit = 50, skip = 0 } = event

        // ===== 身份取自服务端上下文 =====
        // 原实现直接使用客户端传入的 userID，可枚举任意用户的全部申请
        // （含事由、教室、时间），属于越权读取。
        const userID = cloud.getWXContext().OPENID
        if (!userID) {
            return {
                code: 401,
                message: '未获取到微信身份，请重新登录',
                data: null
            }
        }

        if (status < -1 || status > 4) {
            return {
                code: 400,
                message: '状态值无效，应为 -1 到 4',
                data: null
            }
        }

        // 入参范围校验：避免 pageSize 过大拖慢/击穿云函数
        const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100)
        const safeSkip = Math.max(parseInt(skip, 10) || 0, 0)

        // ===== 构建查询条件（合并为单次 where，避免链式覆盖）=====
        const conditions = { proposerID: userID }

        // 如果指定了状态（不是-1），则按状态筛选
        if (status !== -1) {
            conditions.rentalStatus = status
        }

        // ===== 执行查询 =====
        const result = await db.collection('Applications')
            .where(conditions)
            .orderBy('appliedAt', 'desc')
            .skip(safeSkip)
            .limit(safeLimit)
            .get()

        // ===== 丰富应用数据 =====
        const enrichedApplications = []

        for (let app of result.data) {
            // 获取教室信息
            const classroom = await getClassroomInfo(classroomCache, app.classroomApplied)

            enrichedApplications.push({
                ...app,  // 保留原始字段（classroomName, classroomBuilding 等）
                _id: app._id,
                applicationID: app._id,
                classroomApplied: app.classroomApplied,
                classroomID: classroom ? classroom.classroomID : (app.classroomName || 'N/A'),
                classroomName: app.classroomName || (classroom ? classroom.classroomID : 'N/A'),
                classroomBuilding: app.classroomBuilding || (classroom ? classroom.buildingBelong : 'N/A'),
                buildingBelong: classroom ? classroom.buildingBelong : 'N/A',
                building: classroom ? classroom.buildingBelong : 'N/A',
                roomNumber: classroom ? classroom.classroomID : 'N/A',
                proposerID: app.proposerID,
                proposerName: app.proposerName,
                rentalDetail: app.rentalDetail,
                rentalDescription: app.rentalDescription,
                rentDate: app.rentDate,
                rentWeek: app.rentWeek,
                rentDayOfWeek: app.rentDayOfWeek,
                rentLectures: app.rentLectures,
                expectedAttendeeCount: app.expectedAttendeeCount,
                actualAttendeeCount: app.actualAttendeeCount,
                rentalStatus: app.rentalStatus,
                rejectionReason: app.rejectionReason,
                appliedAt: app.appliedAt,
                approvedAt: app.approvedAt,
                completedAt: app.completedAt,
                updatedAt: app.updatedAt
            })
        }

        // ===== 状态值映射 =====
        const statusMap = {
            0: '待审核',
            1: '已批准',
            2: '已拒绝',
            3: '已取消',
            4: '已完成'
        }

        // 添加状态中文
        enrichedApplications.forEach(app => {
            app.statusText = statusMap[app.rentalStatus] || '未知状态'
        })

        // 总数用 count() 单独查：原来返回的是「当前页条数」，
        // 前端若据它做分页会算错总页数
        let totalCount = enrichedApplications.length
        try {
            const countRes = await db.collection('Applications').where(conditions).count()
            totalCount = countRes.total
        } catch (e) {
            console.warn('统计总数失败，回退为当前页条数:', e.message)
        }

        return {
            code: 0,
            message: '查询成功',
            data: enrichedApplications,
            pagination: {
                total: totalCount,
                skip: safeSkip,
                limit: safeLimit,
                hasMore: safeSkip + enrichedApplications.length < totalCount
            }
        }
    } catch (error) {
        console.error('getUserApplications 错误:', error)
        return {
            code: 500,
            message: '查询失败',
            error: error.message
        }
    }
}
