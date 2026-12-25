/* ============================================================================
 * ⚠️ 自动生成文件 — 请勿直接修改
 * 真源：cloudfunctions/_shared/course.js
 * 同步：node scripts/sync-shared.js
 * ========================================================================== */
/**
 * course.js — 课表数据源统一（共享模块）
 *
 * 【设计决策：以 Courses 集合为准】
 * 原实现中 `importCourses` 只把「有课」标记写进 Classrooms 的状态矩阵，
 * **从不写 Courses 集合**；而读取侧（getClassroomStatus / getClassroomSchedule）
 * 却是从 Courses 读课的。结果：
 *   - 教室课表页恒为空；
 *   - 教室详情页的状态矩阵里「有课」被丢弃（详情页只搬运了值 2），
 *     于是一间有课的教室在搜索页显示「不可用」、在详情页显示「空闲」——
 *     同一事实两处结论相反；
 *   - getUserSchedule 恒返回空。
 *
 * 现在统一为：**Courses 是课表的唯一真源**，Classrooms 上的
 * thisWeekStatusMatrix / nextWeekStatusMatrix 是**由 Courses 派生的只读快照**
 * （保留它是为了 searchAvailableClassrooms 能单次查询完成筛选，避免每次
 * 都去 JOIN Courses）。
 *
 * 因此任何改动 Courses 的地方，都必须调用 rebuildWeekMatrix() 重新派生快照。
 * 这样「矩阵」永远不会与「课表」说谎。
 *
 * 矩阵取值约定（教室）：
 *   0 = 空闲  1 = 课程占用  2 = 租借占用（由审核通过写入，不由课表派生）
 * 派生时**只重算课程占用(1)，保留租借占用(2)**，否则会把已批准的租借抹掉。
 */

/** 教室周矩阵：5 天（周一~周五）× 13 讲次 */
const MATRIX_DAYS = 5
const MATRIX_LECTURES = 13

/** 矩阵取值 */
const CELL_FREE = 0
const CELL_COURSE = 1
const CELL_RENTED = 2

/**
 * 创建空的教室周矩阵（5×13 二维，全 0）
 * @returns {number[][]}
 */
function createEmptyWeekMatrix() {
  return Array(MATRIX_DAYS).fill().map(() => Array(MATRIX_LECTURES).fill(0))
}

/**
 * 校验并规范化一条课程记录
 * @param {object} raw
 * @returns {{ok:boolean, course?:object, reason?:string}}
 */
function normalizeCourse(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: '记录不是对象' }
  }

  const classroomID = raw.classroomID || raw.classroom
  if (!classroomID || typeof classroomID !== 'string') {
    return { ok: false, reason: '缺少 classroomID' }
  }
  if (!raw.courseID) {
    return { ok: false, reason: '缺少 courseID' }
  }

  const schedule = raw.schedule || {}
  const dayOfWeek = Number(schedule.dayOfWeek)
  const startLecture = Number(schedule.startLecture)
  const endLecture = Number(schedule.endLecture)

  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek >= MATRIX_DAYS) {
    return { ok: false, reason: `dayOfWeek 非法（应为 0-${MATRIX_DAYS - 1}，周一为 0）` }
  }
  if (!Number.isInteger(startLecture) || !Number.isInteger(endLecture)) {
    return { ok: false, reason: 'startLecture / endLecture 必须为整数' }
  }
  if (startLecture < 0 || endLecture >= MATRIX_LECTURES || startLecture > endLecture) {
    return { ok: false, reason: `讲次区间非法（应为 0-${MATRIX_LECTURES - 1} 且 start <= end）` }
  }

  return {
    ok: true,
    course: {
      // 幂等键：同一教室 + 同一课程 + 同一天视为同一条课表记录
      courseKey: `${classroomID}|${raw.courseID}|${dayOfWeek}`,
      courseID: raw.courseID,
      courseName: raw.courseName || '',
      instructorName: raw.instructorName || '',
      classroomID,
      // 兼容旧字段名：历史查询用的是 classroom
      classroom: classroomID,
      schedule: { dayOfWeek, startLecture, endLecture },
      weekStart: schedule.weekStart,
      weekEnd: schedule.weekEnd
    }
  }
}

/**
 * 计算课程条目的幂等键
 * @param {string} classroomID
 * @param {string} courseID
 * @param {number} dayOfWeek
 * @returns {string}
 */
function courseKeyOf(classroomID, courseID, dayOfWeek) {
  return `${classroomID}|${courseID}|${dayOfWeek}`
}

/**
 * 把一组课程叠加到周矩阵上
 * @param {number[][]} matrix - 会被就地修改
 * @param {Array<object>} courses - 已规范化的课程（含 schedule）
 */
function applyCoursesToMatrix(matrix, courses) {
  for (const c of courses) {
    const { dayOfWeek, startLecture, endLecture } = c.schedule
    for (let lec = startLecture; lec <= endLecture; lec++) {
      // 只写课程占用；不覆盖租借占用(2)
      if (matrix[dayOfWeek][lec] !== CELL_RENTED) {
        matrix[dayOfWeek][lec] = CELL_COURSE
      }
    }
  }
}

/**
 * 由课程列表派生周矩阵：**保留原有的租借占用(2)，只重算课程占用(1)**
 * @param {number[][]|null} existingMatrix - 现有矩阵（用于保留租借占用）
 * @param {Array<object>} courses - 该教室的课程列表
 * @returns {number[][]} 新的 5×13 矩阵
 */
function buildWeekMatrix(existingMatrix, courses) {
  const matrix = createEmptyWeekMatrix()

  // 1) 先保留已有的租借占用(2)
  if (Array.isArray(existingMatrix)) {
    for (let d = 0; d < MATRIX_DAYS; d++) {
      const row = existingMatrix[d]
      if (!Array.isArray(row)) continue
      for (let l = 0; l < MATRIX_LECTURES; l++) {
        if (row[l] === CELL_RENTED) matrix[d][l] = CELL_RENTED
      }
    }
  }

  // 2) 再叠加课程占用(1)
  applyCoursesToMatrix(matrix, courses)

  return matrix
}

/**
 * 判断矩阵是否需要更新（避免无意义的写库）
 * @param {any} a
 * @param {any} b
 * @returns {boolean}
 */
function matrixEquals(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  for (let d = 0; d < a.length; d++) {
    if (!Array.isArray(a[d]) || !Array.isArray(b[d])) return false
    if (a[d].length !== b[d].length) return false
    for (let l = 0; l < a[d].length; l++) {
      if (a[d][l] !== b[d][l]) return false
    }
  }
  return true
}

module.exports = {
  MATRIX_DAYS,
  MATRIX_LECTURES,
  CELL_FREE,
  CELL_COURSE,
  CELL_RENTED,
  createEmptyWeekMatrix,
  normalizeCourse,
  courseKeyOf,
  applyCoursesToMatrix,
  buildWeekMatrix,
  matrixEquals
}
