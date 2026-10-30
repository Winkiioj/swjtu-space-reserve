/**
 * getClassroomStatus - 获取教室周状态矩阵
 *
 * 状态值：0=空闲  1=有课（课程占用）  2=已占用（租借占用）
 *
 * 【数据来源：以 Courses 为准】
 * 原实现先从 Courses 读课标记 1，但随后合并持久化矩阵时**只搬运了值 2**：
 *
 *     if (persistentMatrix[day][lecture] === 2) statusMatrix[day][lecture] = 2
 *
 * 由于当时 importCourses 从不写 Courses，`courses.data` 恒为空，
 * 于是值 1 被彻底丢弃 —— 一间有课的教室在搜索页（按矩阵判定 `!== 0` 不可用）
 * 显示「不可用」，在详情页却显示「空闲」，同一事实两处结论相反。
 *
 * 现在：
 *   - 课程占用(1) 一律来自 Courses（真源）
 *   - 租借占用(2) 来自 Classrooms 的持久化矩阵（由审核通过写入）
 *   - Courses 无数据时**回退**到矩阵里已有的值 1，避免历史数据看起来全空闲
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { CELL_COURSE, CELL_RENTED, MATRIX_DAYS, MATRIX_LECTURES } = require('./course')

exports.main = async (event, context) => {
    try {
        const { classroomId, week = 'this' } = event

        // 参数校验
        if (!classroomId) {
            return {
                code: 400,
                message: '教室ID不能为空',
                data: null
            }
        }

        if (week !== 'this' && week !== 'next') {
            return { code: 400, message: 'week 参数只能为 this 或 next', data: null }
        }

        // 获取教室信息（用于查找 classroomID）
        const classroom = await db.collection('Classrooms')
            .doc(classroomId)
            .get()
            .then(res => res.data)
            .catch(() => null)

        if (!classroom) {
            return {
                code: 404,
                message: '教室不存在',
                data: null
            }
        }

        // 初始化状态矩阵 (5天 x 13讲次)
        const statusMatrix = Array(MATRIX_DAYS).fill().map(() => Array(MATRIX_LECTURES).fill(0))

        const matrixKey = week === 'this' ? 'thisWeekStatusMatrix' : 'nextWeekStatusMatrix'
        const persistentMatrix = classroom[matrixKey]

        // ===== 1. 课程占用(1)：来自 Courses 真源 =====
        let courseCount = 0
        try {
            const courses = await db.collection('Courses')
                .where({ classroom: classroom.classroomID })
                .limit(1000)
                .get()

            courseCount = courses.data.length
            for (const course of courses.data) {
                const schedule = course.schedule
                if (!schedule) continue
                const { dayOfWeek, startLecture, endLecture } = schedule
                if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek >= MATRIX_DAYS) continue
                for (let i = startLecture; i <= endLecture; i++) {
                    if (i >= 0 && i < MATRIX_LECTURES) {
                        statusMatrix[dayOfWeek][i] = CELL_COURSE
                    }
                }
            }
        } catch (e) {
            console.warn('读取 Courses 失败:', e.message)
        }

        // 兼容旧数据：Courses 中没有该教室的课时，回退使用持久化矩阵里的课程占用(1)。
        // 否则历史教室会看起来整周全空闲。
        if (courseCount === 0 && Array.isArray(persistentMatrix)) {
            for (let day = 0; day < MATRIX_DAYS; day++) {
                const row = persistentMatrix[day]
                if (!Array.isArray(row)) continue
                for (let lecture = 0; lecture < MATRIX_LECTURES; lecture++) {
                    if (row[lecture] === CELL_COURSE) {
                        statusMatrix[day][lecture] = CELL_COURSE
                    }
                }
            }
        }

        // ===== 2. 租借占用(2)：来自持久化矩阵（审核通过时写入）=====
        if (Array.isArray(persistentMatrix)) {
            for (let day = 0; day < MATRIX_DAYS; day++) {
                const row = persistentMatrix[day]
                if (!Array.isArray(row)) continue
                for (let lecture = 0; lecture < MATRIX_LECTURES; lecture++) {
                    if (row[lecture] === CELL_RENTED) {
                        statusMatrix[day][lecture] = CELL_RENTED
                    }
                }
            }
        }

        return {
            code: 0,
            message: '查询成功',
            data: statusMatrix,
            week: week,
            source: courseCount > 0 ? 'courses' : 'matrix-fallback',
            courseCount: courseCount,
            classroomInfo: {
                classroomID: classroom.classroomID,
                buildingBelong: classroom.buildingBelong,
                containNumber: classroom.containNumber,
                description: classroom.description
            }
        }
    } catch (error) {
        console.error('getClassroomStatus 错误:', error)
        return {
            code: 500,
            message: '查询失败',
            error: error.message
        }
    }
}
