/**
 * searchAvailableClassrooms - 查询可用教室
 *
 * 根据日期、讲次、容量、楼栋、教室类型、设施、楼层等条件查询可用教室
 * 查询逻辑：教室状态值为0表示空闲
 *
 * ===== F5 可用教室智能排序 =====
 * 原实现按数据库返回顺序原样输出，用户面对一屏结果无从下手。现按权重排序：
 *
 *   ① 容量最贴合：|containNumber - expectedAttendeeCount| 升序
 *      - expectedAttendeeCount 为可选入参；缺省时退化为「容量升序」
 *        （较小教室优先，避免浪费大教室）
 *   ② 收藏优先：Users.favoriteClassrooms 里出现过该教室 _id
 *   ③ 历史使用过优先：该用户 Applications 近 N 条里提交过该教室 _id
 *   ④ _id 升序兜底：保证同分项顺序稳定（否则同一次查询的顺序可能抖动）
 *
 * 身份一律取自 cloud.getWXContext().OPENID，不使用客户端传入值。
 * 排序在**服务端**完成（前端排序会在结果被截断/分页时错乱），
 * 且必须「先排序后截断」，因此顺序是：可用性过滤 → 排序 → 截断。
 *
 * 响应：
 *   data: [...]              // 教室数组（保持旧格式），每项带 _sortReason
 *   sortedBy: string         // 本次实际使用的权重要说明（顶层字段）
 *
 * 注意：小程序端 utils/request.js 只把 result.data 交给页面，因此顶层 sortedBy
 * 目前只在云开发控制台/调试调用时可见；页面侧的排序依据走每项的 _sortReason。
 */

const cloud = require('wx-server-sdk')

cloud.init()
const db = cloud.database()
const _ = db.command

/** 单次查询返回的教室数量上限（排序后截断；0 或负数表示不截断） */
const MAX_RESULT_SIZE = 200

/**
 * 历史使用过的判定范围：只取该用户最近 N 条申请
 * 用途是「优先展示自己用过的教室」，不需要全量历史；限量也能避免高开销查询。
 */
const HISTORY_LOOKBACK = 50

/** _sortReason 取值：容量最贴合 */
const REASON_CAPACITY = '容量最贴合'
/** _sortReason 取值：收藏过 */
const REASON_FAVORITE = '你收藏过'
/** _sortReason 取值：历史申请过 */
const REASON_HISTORY = '曾申请过'

/**
 * 解析可选入参 expectedAttendeeCount
 *
 * 搜索阶段（第二步选教室）前端可能还没有填人数，因此必须允许缺省：
 * 无效 / 缺省一律返回 null，由调用方退化为「容量升序」。
 *
 * @param {any} raw
 * @returns {number|null} 非负整数，或 null（表示不按贴合度排序）
 */
function parseExpectedCount(raw) {
    if (raw === undefined || raw === null || raw === '') return null
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) return null
    return Math.floor(n)
}

/**
 * 读取当前用户的收藏与历史使用（各查一次，绝不在教室循环里查库）
 *
 * 两个查询都做了「尽力而为」处理：任一步失败只记日志并退化为空集合，
 * 不能因为偏好读取失败就让整个搜索失败（收藏/历史只影响排序，不影响可用性）。
 *
 * @param {string} openid - 服务端上下文中的用户身份
 * @returns {Promise<{favorites: Set<string>, history: Set<string>}>}
 */
async function loadUserPreferences(openid) {
    const favorites = new Set()
    const history = new Set()

    if (!openid) {
        // 未取得身份：仍返回结果，只是没有收藏/历史加权
        console.warn('searchAvailableClassrooms: 未获取到 OPENID，跳过收藏与历史加权')
        return { favorites, history }
    }

    // ① 收藏列表：Users.favoriteClassrooms（存教室 _id）
    try {
        const userRes = await db.collection('Users')
            .where({ openid })
            .field({ favoriteClassrooms: true })
            .limit(1)
            .get()
        const user = userRes.data && userRes.data[0]
        if (user && Array.isArray(user.favoriteClassrooms)) {
            user.favoriteClassrooms.forEach(id => {
                if (typeof id === 'string' && id) favorites.add(id)
            })
        }
    } catch (e) {
        console.warn('读取收藏教室失败，跳过收藏加权:', e.message)
    }

    // ② 历史使用过：该用户在 Applications 中提交过的教室 _id（任意状态）
    //    只取必要字段 + 限量，避免把整表文档（含长文本）拉回来。
    try {
        const appRes = await db.collection('Applications')
            .where({ proposerID: openid })
            .field({ classroomApplied: true })
            .orderBy('appliedAt', 'desc')
            .limit(HISTORY_LOOKBACK)
            .get()
        ;(appRes.data || []).forEach(a => {
            if (a && typeof a.classroomApplied === 'string' && a.classroomApplied) {
                history.add(a.classroomApplied)
            }
        })
    } catch (e) {
        console.warn('读取历史申请教室失败，跳过历史加权:', e.message)
    }

    return { favorites, history }
}

/**
 * 生成排序比较器
 *
 * 优先级：容量贴合度 → 收藏 → 历史使用 → _id 升序（稳定兜底）。
 * expectedCount 为 null 时第一级退化为「容量升序」（即差值为 containNumber - 0）。
 *
 * @param {number|null} expectedCount
 * @param {Set<string>} favorites
 * @param {Set<string>} history
 * @returns {(a: object, b: object) => number}
 */
function buildComparator(expectedCount, favorites, history) {
    const target = expectedCount === null ? 0 : expectedCount
    return (a, b) => {
        const gapA = Math.abs((Number(a.containNumber) || 0) - target)
        const gapB = Math.abs((Number(b.containNumber) || 0) - target)
        if (gapA !== gapB) return gapA - gapB

        const favA = favorites.has(a._id) ? 0 : 1
        const favB = favorites.has(b._id) ? 0 : 1
        if (favA !== favB) return favA - favB

        const hisA = history.has(a._id) ? 0 : 1
        const hisB = history.has(b._id) ? 0 : 1
        if (hisA !== hisB) return hisA - hisB

        // 最后一级必须确定性：同分项按 _id 升序，避免请求间顺序抖动
        return String(a._id) < String(b._id) ? -1 : (String(a._id) > String(b._id) ? 1 : 0)
    }
}

/**
 * 命中原因文案（取优先级最高的一条）
 * @param {object} room
 * @param {Set<string>} favorites
 * @param {Set<string>} history
 * @param {number|null} gap - 与期望人数的容量差；null 表示未提供期望人数
 * @returns {string}
 */
function reasonOf(room, favorites, history, gap) {
    if (gap !== null && gap === 0) return REASON_CAPACITY
    if (favorites.has(room._id)) return REASON_FAVORITE
    if (history.has(room._id)) return REASON_HISTORY
    return ''
}

exports.main = async (event, context) => {
    try {
        const {
            rentDate, rentWeek, rentDayOfWeek, rentLectures,
            minCapacity = 0,
            building,
            roomType,       // 新增：教室类型精确筛选
            facilities,     // 新增：设施多选筛选（数组）
            floor,          // 新增：楼层筛选
            classroomIds,   // 新增：只看收藏（教室 _id 数组）
            expectedAttendeeCount // 新增：期望人数（可选，用于容量贴合度排序）
        } = event

        // ===== 参数校验 =====
        if (!rentDate || !rentWeek || rentDayOfWeek === undefined || !rentLectures || rentLectures.length === 0) {
            return {
                code: 400,
                message: '参数缺失',
                data: null
            }
        }

        if (!['this', 'next'].includes(rentWeek)) {
            return {
                code: 400,
                message: 'rentWeek 必须为 "this" 或 "next"',
                data: null
            }
        }

        if (rentDayOfWeek < 0 || rentDayOfWeek > 4) {
            return {
                code: 400,
                message: 'rentDayOfWeek 必须为 0-4',
                data: null
            }
        }

        // 检查所有讲次都有效
        for (let lecture of rentLectures) {
            if (lecture < 0 || lecture > 12) {
                return {
                    code: 400,
                    message: 'rentLectures 中的讲次必须为 0-12',
                    data: null
                }
            }
        }

        // 期望人数：缺省 / 非法值 → null → 退化为容量升序
        const expectedCount = parseExpectedCount(expectedAttendeeCount)

        // ===== 构建查询条件 =====
        let queryCondition = { containNumber: _.gte(minCapacity) }

        // 楼栋筛选
        if (building && building !== '') {
            queryCondition.buildingBelong = building
        }

        // 教室类型筛选（精确匹配）
        if (roomType && roomType !== '') {
            queryCondition.roomType = roomType
        }

        // 楼层筛选（精确匹配）
        if (floor !== undefined && floor !== null && floor !== '') {
            queryCondition.floor = parseInt(floor)
        }

        // 设施筛选（教室必须同时包含所有选中的设施）
        if (facilities && Array.isArray(facilities) && facilities.length > 0) {
            queryCondition.facilities = _.all(facilities)
        }

        // 只看收藏：仅在这些教室中查询可用性
        if (classroomIds && Array.isArray(classroomIds) && classroomIds.length > 0) {
            queryCondition._id = _.in(classroomIds)
        }

        // ===== 查询符合条件的教室 =====
        // 先完整读取候选再排序截断，避免数据库默认100条把后续更合适的教室漏掉。
        const classrooms = { data: [] }
        for (let skip = 0; ; skip += 100) {
            const page = await db.collection('Classrooms').where(queryCondition)
                .orderBy('_id', 'asc').skip(skip).limit(100).get()
            classrooms.data.push(...page.data)
            if (page.data.length < 100) break
        }

        if (classrooms.data.length === 0) {
            return {
                code: 0,
                message: '没有找到符合条件的教室',
                data: [],
                sortedBy: expectedCount === null ? '容量升序' : '容量最贴合'
            }
        }

        // ===== 用户偏好（收藏 / 历史）只查一次，与教室数量无关 =====
        const openid = cloud.getWXContext().OPENID
        const { favorites, history } = await loadUserPreferences(openid)

        // ===== 检查每个教室的指定讲次是否可用 =====
        const available = []

        for (let classroom of classrooms.data) {
            let isAvailable = true
            const matrixName = rentWeek === 'this' ? 'thisWeekStatusMatrix' : 'nextWeekStatusMatrix'
            const matrix = classroom[matrixName]
            const dayRow = Array.isArray(matrix) ? matrix[rentDayOfWeek] : null

            // 矩阵缺失/形状异常：视为不可用并跳过，避免整次查询抛错
            if (!Array.isArray(dayRow)) continue

            // 检查所有讲次的状态
            for (let lecture of rentLectures) {
                // 状态值：0=空闲, 1=有课, 2=已占用
                if (dayRow[lecture] !== 0) {
                    isAvailable = false
                    break
                }
            }

            if (isAvailable) {
                const gap = expectedCount === null
                    ? null
                    : Math.abs((Number(classroom.containNumber) || 0) - expectedCount)

                available.push({
                    _id: classroom._id,
                    classroomID: classroom.classroomID,
                    buildingBelong: classroom.buildingBelong,
                    building: classroom.buildingBelong,
                    roomNumber: classroom.classroomID,
                    floor: classroom.floor,
                    containNumber: classroom.containNumber,
                    roomType: classroom.roomType || '',
                    facilities: classroom.facilities || [],
                    description: classroom.description,
                    availability: rentLectures.map(l => dayRow[l]),
                    // F5：排序依据文案，前端可选择展示（'' 表示无特殊加权）
                    _sortReason: reasonOf(classroom, favorites, history, gap)
                })
            }
        }

        // ===== 排序（服务端）→ 再截断 =====
        available.sort(buildComparator(expectedCount, favorites, history))

        const total = available.length
        const limited = MAX_RESULT_SIZE > 0 && total > MAX_RESULT_SIZE
            ? available.slice(0, MAX_RESULT_SIZE)
            : available

        const sortedBy = expectedCount === null
            ? '容量升序 → 收藏优先 → 历史使用优先 → _id 兜底'
            : '容量最贴合 → 收藏优先 → 历史使用优先 → _id 兜底'

        return {
            code: 0,
            message: `找到 ${total} 间可用教室`,
            data: limited,
            sortedBy
        }
    } catch (error) {
        console.error('searchAvailableClassrooms 错误:', error)
        return {
            code: 500,
            message: '查询失败',
            error: error.message
        }
    }
}
