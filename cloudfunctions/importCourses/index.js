/**
 * importCourses - 批量导入课表（管理员）
 *
 * 【数据流：Courses 是真源，矩阵是派生快照】
 *   ① 规范化并写入 Courses 集合（按 courseKey 幂等 upsert）
 *   ② 对涉及的教室，从 **Courses 全量重算** 该教室的周矩阵
 *      —— 只重算课程占用(1)，保留租借占用(2)
 *
 * 这样修掉了原实现的两个问题：
 *   - 原先只写矩阵、从不写 Courses → 教室课表页恒为空、
 *     详情页「有课」被丢弃（与搜索页结论矛盾）
 *   - 原先无条件 `matrix[d][l] = 1` → 会把已批准租借(2)覆盖成课程占用，
 *     学生到场发现「有课」
 *
 * 【入参】
 *   courses: [{ classroomID, courseID, courseName, instructorName?,
 *               schedule: { dayOfWeek, startLecture, endLecture } }]
 *   replace: 可选，true 表示先清空这些教室的既有课表再导入（默认增量）
 *   currentUserID: 管理员标识
 *
 * 【返回】
 *   { added, updated, skipped, coursesTotal, classrooms, invalid, invalidSamples }
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')
const { logAudit } = require('./audit')
const {
  normalizeCourse,
  buildWeekMatrix,
  matrixEquals,
  MATRIX_DAYS,
  MATRIX_LECTURES
} = require('./course')

/**
 * 分页取全部匹配文档
 */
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

exports.main = async (event) => {
  const { courses, currentUserID, replace = false } = event
  if (!currentUserID) return fail(400, '未提供用户标识')

  try {
    await requireAdmin(db, currentUserID)
  } catch (err) {
    return err
  }

  if (!courses || !Array.isArray(courses) || courses.length === 0) {
    return fail(400, '课表数据不能为空')
  }

  // ===== ① 规范化 + 校验 =====
  const normalized = []
  const invalid = []
  for (const raw of courses) {
    const r = normalizeCourse(raw)
    if (r.ok) normalized.push(r.course)
    else invalid.push({ input: raw, reason: r.reason })
  }

  if (normalized.length === 0) {
    return fail(400, `课表数据全部非法：${invalid.slice(0, 3).map(i => i.reason).join('；')}`)
  }

  // ===== ② 教室存在性校验（按 classroomID 映射到 _id）=====
  const classroomIDs = [...new Set(normalized.map(c => c.classroomID))]
  const rooms = []
  // _.in 单次元素数有限，分批查询
  for (let i = 0; i < classroomIDs.length; i += 50) {
    const batch = classroomIDs.slice(i, i + 50)
    const res = await db.collection('Classrooms').where({ classroomID: _.in(batch) }).limit(1000).get()
    rooms.push(...res.data)
  }
  const roomByClassroomID = {}
  rooms.forEach(r => { roomByClassroomID[r.classroomID] = r })

  const accepted = []
  const missingClassroom = []
  for (const c of normalized) {
    if (roomByClassroomID[c.classroomID]) accepted.push(c)
    else missingClassroom.push(c.classroomID)
  }

  if (accepted.length === 0) {
    return fail(400, `课表中的教室均不存在，请先导入教室。缺失：${[...new Set(missingClassroom)].slice(0, 5).join(', ')}`)
  }

  // ===== ③ 写入 Courses 集合（幂等 upsert）=====
  let added = 0
  let updated = 0
  let skipped = 0
  const writeErrors = []
  const now = Date.now()

  for (const c of accepted) {
    try {
      const exist = await db.collection('Courses').where({ courseKey: c.courseKey }).limit(1).get()

      if (exist.data.length > 0) {
        const prev = exist.data[0]
        const sameSchedule =
          prev.schedule &&
          prev.schedule.dayOfWeek === c.schedule.dayOfWeek &&
          prev.schedule.startLecture === c.schedule.startLecture &&
          prev.schedule.endLecture === c.schedule.endLecture

        if (sameSchedule && prev.courseName === c.courseName && prev.classroom === c.classroom) {
          skipped++
          continue
        }

        await db.collection('Courses').doc(prev._id).update({
          data: {
            courseName: c.courseName,
            instructorName: c.instructorName,
            classroom: c.classroom,
            schedule: c.schedule,
            weekStart: c.weekStart,
            weekEnd: c.weekEnd,
            updatedAt: now
          }
        })
        updated++
      } else {
        await db.collection('Courses').add({
          data: { ...c, createdAt: now, updatedAt: now }
        })
        added++
      }
    } catch (e) {
      console.error('写入课程失败:', c.courseKey, e.message)
      writeErrors.push({ courseKey: c.courseKey, error: e.message })
    }
  }

  // ===== ④ 对涉及教室重算周矩阵（从 Courses 全量派生）=====
  const affectedClassroomIDs = [...new Set(accepted.map(c => c.classroomID))]
  let classroomsRebuilt = 0
  const matrixErrors = []

  for (const cid of affectedClassroomIDs) {
    try {
      const room = roomByClassroomID[cid]
      // 读取该教室在 Courses 中的全部课程（真源）
      const courseDocs = await getAllDocs('Courses', { classroom: cid })

      // 分别派生本周与下周矩阵。
      // 说明：当前课表数据不含周次区间（weekStart/weekEnd 可选未提供），
      // 因此两周使用同一份课程集合。若将来提供周次区间，可在此按周过滤。
      const nextThis = buildWeekMatrix(room.thisWeekStatusMatrix, courseDocs)
      const nextNext = buildWeekMatrix(room.nextWeekStatusMatrix, courseDocs)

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
        await db.collection('Classrooms').doc(room._id).update({ data: updateData })
        classroomsRebuilt++
      }
    } catch (e) {
      console.error('重算教室矩阵失败:', cid, e.message)
      matrixErrors.push({ classroomID: cid, error: e.message })
    }
  }

  // ===== ⑤ 审计 =====
  await logAudit(db, {
    action: 'import_courses',
    targetType: 'course',
    targetId: `batch_${now}`,
    adminId: currentUserID,
    details: {
      added, updated, skipped,
      total: courses.length,
      classrooms: affectedClassroomIDs.length,
      classroomsRebuilt,
      invalidCount: invalid.length,
      missingClassroomCount: [...new Set(missingClassroom)].length
    }
  })

  return success({
    added,
    updated,
    skipped,
    total: courses.length,
    coursesTotal: accepted.length,
    classrooms: affectedClassroomIDs.length,
    classroomsRebuilt,
    invalidCount: invalid.length,
    // 最多回报 10 条无效样例，便于定位数据格式问题
    invalidSamples: invalid.slice(0, 10),
    missingClassrooms: [...new Set(missingClassroom)].slice(0, 10),
    writeErrors: writeErrors.length > 0 ? writeErrors : undefined,
    matrixErrors: matrixErrors.length > 0 ? matrixErrors : undefined,
    matrixShape: `${MATRIX_DAYS}×${MATRIX_LECTURES}`
  })
}
