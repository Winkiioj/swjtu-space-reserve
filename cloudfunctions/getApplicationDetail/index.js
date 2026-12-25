const cloud = require('wx-server-sdk')
cloud.init()
const db = cloud.database()
const _ = db.command
const { success, fail } = require('./response')
const { requireAdmin } = require('./auth')

exports.main = async (event) => {
  const { applicationId, currentUserID } = event
  if (!applicationId || !currentUserID) return fail(400, '参数缺失')

  try {
    await requireAdmin(db, currentUserID)

    const appRes = await db.collection('Applications').doc(applicationId).get()
    if (!appRes.data) return fail(404, '申请不存在')
    const application = appRes.data

    const userRes = await db.collection('Users').where({ openid: application.proposerID }).get()
    const proposer = userRes.data[0] || null
    const applicantPhone = proposer ? (proposer.phone || '未填写') : '未填写'
    const applicantName = (application.proposerName)
      || (proposer ? proposer.userName : '')
      || '未知'

    const classRes = await db.collection('Classrooms').doc(application.classroomApplied).get()
    const classroom = classRes.data
    if (!classroom) return fail(404, '教室不存在')

    const lecturesStr = application.rentLectures.map(l => l + 1).join(',') + '讲'

    // 查找替代教室：容量≥原教室，同一周次相同时段空闲
    const matrixKey = application.rentWeek === 'this'
      ? 'thisWeekStatusMatrix'
      : 'nextWeekStatusMatrix'
    const dayOfWeek = application.rentDayOfWeek
    const lectures = application.rentLectures

    // 原实现未加 limit()，云数据库单次查询有上限（默认 20 条），
    // 教室数超过上限时替代推荐会被静默截断。这里显式放宽到 1000。
    const allRooms = await db.collection('Classrooms')
      .where({ containNumber: _.gte(classroom.containNumber) })
      .limit(1000)
      .get()

    const alternatives = []
    for (let room of allRooms.data) {
      if (room._id === classroom._id) continue

      // 矩阵缺失/形状非法时必须跳过，否则 room[matrixKey][dayOfWeek] 会抛 TypeError。
      // 注意：历史脏数据里座位曾出现 5×13 嵌套数组，这里一并排除。
      const matrix = room[matrixKey]
      if (!Array.isArray(matrix) || matrix.length === 0 || Array.isArray(matrix[0])) {
        console.warn(`教室 ${room.classroomID} 的 ${matrixKey} 缺失或形状非法，跳过替代推荐`)
        continue
      }
      if (!Array.isArray(matrix[dayOfWeek])) continue

      let conflict = false
      for (let lec of lectures) {
        if (matrix[dayOfWeek][lec] !== 0) {
          conflict = true
          break
        }
      }
      if (!conflict) {
        alternatives.push({
          _id: room._id,
          buildingBelong: room.buildingBelong,
          classroomID: room.classroomID,
          containNumber: room.containNumber
        })
      }
    }

    // 按容量升序排列（最接近原教室的排前面）
    alternatives.sort((a, b) => a.containNumber - b.containNumber)

    return success({
      application,
      applicantName,
      applicantPhone,
      classroomInfo: classroom,
      lecturesStr,
      alternatives: alternatives.slice(0, 5)
    })
  } catch (err) {
    if (err.code && err.message) return err
    console.error(err)
    return fail(500, '获取失败', err.message)
  }
}
