const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { requireTestTool } = require('./guard')

exports.main = async (event = {}, context) => {
  // 访问控制：本函数会删除所有非 "x" 开头的教室文档，属于不可逆的批量删除，
  // 必须管理员 + 运维工具开关。
  const denied = await requireTestTool(db, event)
  if (denied) return denied

  // 删除所有旧格式 classroomID（不以 x 开头的）
  // 注意：需分页遍历，单次 get() 有返回条数上限（默认 20）
  let deleted = 0
  while (true) {
    const result = await db.collection('Classrooms')
      .where({
        classroomID: db.command.not(new RegExp('^x'))
      })
      .limit(100)
      .get()

    if (result.data.length === 0) break
    for (let room of result.data) {
      await db.collection('Classrooms').doc(room._id).remove()
      deleted++
    }
    if (result.data.length < 100) break
  }

  return {
    success: true,
    deleted,
    message: `已删除 ${deleted} 间旧格式教室`
  }
}
