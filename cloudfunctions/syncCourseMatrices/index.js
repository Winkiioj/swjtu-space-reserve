/**
 * syncCourseMatrices - 课表矩阵对账与修复（管理员工具）
 *
 * 【用途】
 * 本次改造将课表的真源从「Classrooms 上的矩阵」迁移到「Courses 集合」。
 * 对于改造前就已存在的数据，可能出现两种不一致：
 *
 *   A. 教室矩阵里有课程占用(1)，但 Courses 中没有对应课程
 *      （因为旧的 importCourses 只写矩阵、从不写 Courses）
 *      → 后果：getClassroomStatus 检测到该教室 Courses 为空，会回退显示矩阵中的 1，
 *        表面上没问题；但一旦对该教室做过任何课表增删，回退路径就不再触发，
 *        这些「幽灵课程」会突然消失。
 *      → 处理：把矩阵中的课程占用**反向补齐**为 Courses 记录（保留数据）。
 *
 *   B. Courses 中有课程，但教室矩阵缺失对应的单元
 *      → 处理：按 Courses 重算矩阵（正常路径）。
 *
 * 【入参】
 *   currentUserID - 管理员标识
 *   preview       - true 只统计不写库（建议先跑）
 *   backfill      - true 时执行 A 的反向补齐（默认 true）
 *
 * 【注意】
 * A 的反向补齐只能还原出「某天某讲次有课」，无法还原课程名/课程号，
 * 因此会生成占位记录（courseID: 'LEGACY-<教室号>-<天>'，courseName: '（历史课表）'），
 * 请管理员导入真实课表后在管理端覆盖。
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const {
  buildWeekMatrix,
  matrixEquals,
  courseKeyOf,
  MATRIX_DAYS,
  MATRIX_LECTURES,
  CELL_COURSE
} = require('./course')

/** 分页取全部 */
async function getAllDocs(collection, query = {}, batch = 100) {
  let all = []
  let skip = 0
  while (true) {
    const res = await db.collection(collection).where(query).skip(skip).limit(batch).get()
    all = all.concat(res.data)
    if (res.data.length < batch) break
    skip += batch
  }
  return all
}

/**
 * 从矩阵中提取「连续的课程占用区间」，用于反向生成课程记录
 * 例如某天 [1,1,1,0,2,...] → 一条 0-2 讲的课程
 * @param {number[]} row
 * @returns {Array<{start:number,end:number}>}
 */
function extractCourseRuns(row) {
  const runs = []
  let start = -1
  for (let l = 0; l < MATRIX_LECTURES; l++) {
    const isCourse = row[l] === CELL_COURSE
    if (isCourse && start === -1) {
      start = l
    } else if (!isCourse && start !== -1) {
      runs.push({ start, end: l - 1 })
      start = -1
    }
  }
  if (start !== -1) runs.push({ start, end: MATRIX_LECTURES - 1 })
  return runs
}

exports.main = async (event = {}) => {
  const { currentUserID, preview = false, backfill = true } = event

  if (!currentUserID) return fail(400, '未提供用户标识')
  try {
    await requireAdmin(db, currentUserID)
  } catch (err) {
    return err
  }

  const report = {
    preview: !!preview,
    backfill,
    classroomsScanned: 0,
    coursesTotal: 0,
    backfilledCourses: 0,
    matricesRebuilt: 0,
    details: [],
    errors: []
  }

  try {
    const classrooms = await getAllDocs('Classrooms')
    report.classroomsScanned = classrooms.length

    const allCourses = await getAllDocs('Courses')
    report.coursesTotal = allCourses.length

    // 按 classroom（教室号）分组
    const coursesByClassroom = {}
    for (const c of allCourses) {
      const key = c.classroom || c.classroomID
      if (!key) continue
      if (!coursesByClassroom[key]) coursesByClassroom[key] = []
      coursesByClassroom[key].push(c)
    }

    const now = Date.now()

    for (const room of classrooms) {
      const cid = room.classroomID
      if (!cid) continue

      const existingCourses = coursesByClassroom[cid] || []

      // ===== A. 反向补齐：矩阵有课程占用但 Courses 无记录 =====
      if (backfill && existingCourses.length === 0) {
        const matrix = room.thisWeekStatusMatrix
        const synthesized = []

        if (Array.isArray(matrix)) {
          for (let day = 0; day < MATRIX_DAYS; day++) {
            const row = matrix[day]
            if (!Array.isArray(row)) continue
            for (const run of extractCourseRuns(row)) {
              synthesized.push({
                courseKey: courseKeyOf(cid, `LEGACY-${cid}-${day}`, day),
                courseID: `LEGACY-${cid}-${day}`,
                courseName: '（历史课表，待覆盖）',
                instructorName: '',
                classroomID: cid,
                classroom: cid,
                schedule: { dayOfWeek: day, startLecture: run.start, endLecture: run.end },
                legacy: true
              })
            }
          }
        }

        if (synthesized.length > 0) {
          report.backfilledCourses += synthesized.length
          report.details.push({ classroomID: cid, action: 'backfill', count: synthesized.length })

          if (!preview) {
            for (const s of synthesized) {
              try {
                await db.collection('Courses').add({ data: { ...s, createdAt: now, updatedAt: now } })
              } catch (e) {
                report.errors.push({ classroomID: cid, courseKey: s.courseKey, error: e.message })
              }
            }
          }
          existingCourses.push(...synthesized)
        }
      }

      // ===== B. 按 Courses 重算矩阵 =====
      try {
        const nextThis = buildWeekMatrix(room.thisWeekStatusMatrix, existingCourses)
        const nextNext = buildWeekMatrix(room.nextWeekStatusMatrix, existingCourses)

        const updateData = { updatedAt: now }
        let needUpdate = false
        if (!matrixEquals(room.thisWeekStatusMatrix, nextThis)) {
          updateData.thisWeekStatusMatrix = nextThis
          needUpdate = true
        }
        if (!matrixEquals(room.nextWeekStatusMatrix, nextNext)) {
          updateData.nextWeekStatusMatrix = nextNext
          needUpdate = true
        }

        if (needUpdate) {
          report.matricesRebuilt++
          report.details.push({
            classroomID: cid,
            action: 'rebuild-matrix',
            courses: existingCourses.length
          })
          if (!preview) {
            await db.collection('Classrooms').doc(room._id).update({ data: updateData })
          }
        }
      } catch (e) {
        report.errors.push({ classroomID: cid, error: e.message })
      }
    }

    // 只回报前 30 条明细，避免响应过大
    report.details = report.details.slice(0, 30)

    return success(report)
  } catch (err) {
    console.error('syncCourseMatrices 错误:', err)
    return fail(500, '对账失败', err.message)
  }
}
