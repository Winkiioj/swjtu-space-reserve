/**
 * cancelApplication - 用户取消申请
 * 
 * 用户取消已提交的申请
 * - 仅当状态为 0(待审核) 或 1(已批准) 时可取消
 * - 若已批准，需要恢复教室状态（对应讲次从2变为0）
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { todayCN, minutesOfDayCN } = require('./date')

/**
 * 获取申请详情
 * 先用 _id 直接查，失败则用 applicationID 字段查
 */
async function getApplicationInfo(applicationID) {
    // 方式1: 用 _id 直接查 (.doc() 返回单对象，不是数组)
    try {
        const result = await db.collection('Applications')
            .doc(applicationID)
            .get()
        if (result && result.data && result.data._id) {
            return result.data
        }
    } catch (err) {
        console.log('_id 直查失败，改用字段查询:', err.message)
    }

    // 方式2: 用 applicationID 字段查 (.where() 返回数组)
    try {
        const result = await db.collection('Applications')
            .where({ applicationID: applicationID })
            .get()
        if (result && result.data && result.data.length > 0) {
            return result.data[0]
        }
    } catch (err) {
        console.error('字段查询也失败:', err)
    }

    return null
}

/**
 * 获取教室信息
 */
async function getClassroomInfo(classroomID) {
    try {
        const result = await db.collection('Classrooms')
            .doc(classroomID)
            .get()
        // .doc() 返回单对象 {data: {...}}
        if (result && result.data && result.data._id) {
            return result.data
        }
        return null
    } catch (err) {
        console.error('获取教室信息失败:', err)
        return null
    }
}

/**
 * 深拷贝矩阵
 */
function deepCopyMatrix(matrix) {
    return JSON.parse(JSON.stringify(matrix))
}

/**
 * 恢复矩阵（将指定讲次从2恢复为0）
 */
function restoreMatrixToAvailable(matrix, dayOfWeek, lectures) {
    const newMatrix = deepCopyMatrix(matrix)
    for (let lecture of lectures) {
        // 只恢复状态为2的讲次
        if (newMatrix[dayOfWeek][lecture] === 2) {
            newMatrix[dayOfWeek][lecture] = 0
        }
    }
    return newMatrix
}

/**
 * 讲次开始时刻表（当天分钟数），用于判断「讲次是否已开始」
 * 与 occupySeat / cancelReservation 中的时刻表保持一致
 */
const LECTURE_START_MINUTES = [
  8 * 60,       // 第1讲  08:00
  8 * 60 + 55,  // 第2讲  08:55
  9 * 60 + 50,  // 第3讲  09:50
  10 * 60 + 45, // 第4讲  10:45
  11 * 60 + 40, // 第5讲  11:40
  14 * 60,      // 第6讲  14:00
  14 * 60 + 50, // 第7讲  14:50
  15 * 60 + 40, // 第8讲  15:40
  16 * 60 + 40, // 第9讲  16:40
  17 * 60 + 30, // 第10讲 17:30
  19 * 60 + 30, // 第11讲 19:30
  20 * 60 + 20, // 第12讲 20:20
  21 * 60 + 10  // 第13讲 21:10
]

/**
 * 判断已批准的申请是否还允许取消（讲次未开始）
 * @param {object} application
 * @returns {{allowed:boolean, reason?:string}}
 */
function checkCancelDeadline(application) {
  const todayStr = todayCN()

  // 过去的日期：不允许取消（此时占用实际已消耗）
  if (application.rentDate < todayStr) {
    return { allowed: false, reason: '该申请的日期已过，无法取消' }
  }

  // 未来的日期：允许取消
  if (application.rentDate > todayStr) {
    return { allowed: true }
  }

  // 今天：比较最早讲次的开始时间
  const lectures = Array.isArray(application.rentLectures) ? application.rentLectures : []
  if (lectures.length === 0) {
    return { allowed: true }
  }
  const earliest = Math.min(...lectures)
  if (earliest < 0 || earliest >= LECTURE_START_MINUTES.length) {
    return { allowed: true }
  }
  if (minutesOfDayCN() >= LECTURE_START_MINUTES[earliest]) {
    return { allowed: false, reason: '该讲次已开始，无法取消。如需调整请联系管理员' }
  }
  return { allowed: true }
}

exports.main = async (event, context) => {
    try {
        const { applicationId, applicationID, cancelReason = '' } = event
        const appId = applicationID || applicationId  // 兼容两种命名

        // ===== 参数校验 =====
        if (!appId) {
            return {
                code: 400,
                message: '申请ID不能为空',
                data: null
            }        }

        // ===== 获取申请详情 =====
        const application = await getApplicationInfo(appId)
        if (!application) {
            return {
                code: 404,
                message: '申请不存在',
                data: null
            }
        }

        // ===== 校验申请归属：只能取消自己的申请 =====
        // 身份必须取自服务端上下文。原先用 event.userOpenID（客户端可随意伪造），
        // 只要把它改成他人 openid 就能取消他人的已批准申请、连带释放他人占用的教室。
        const wxContext = cloud.getWXContext()
        const currentUserID = wxContext.OPENID
        if (!currentUserID) {
            return {
                code: 401,
                message: '未获取到微信身份，请重新登录',
                data: null
            }
        }
        if (application.proposerID !== currentUserID) {
            return {
                code: 403,
                message: '无权取消他人的申请',
                data: null
            }
        }

        // ===== 检查申请状态 =====
        // 仅当状态为 0(待审核) 或 1(已批准) 时可取消
        if (![0, 1].includes(application.rentalStatus)) {
            const statusMap = {
                2: '已拒绝',
                3: '已取消',
                4: '已完成'
            }
            return {
                code: 400,
                message: `该申请状态为"${statusMap[application.rentalStatus]}"，无法取消`,
                data: null
            }
        }

        // ===== 取消时限：讲次已开始后不允许取消 =====
        // 原实现只校验状态，取到 now 却从未与讲次时间比较，因此用户可以
        // 「用完再取消」，规避违约记录、并把已消耗的资源释放出来再被他人预订。
        if (application.rentalStatus === 1) {
            const limit = checkCancelDeadline(application)
            if (!limit.allowed) {
                return {
                    code: 403,
                    message: limit.reason,
                    data: null
                }
            }
        }

        const now = Date.now()

        // ===== 事务：恢复教室矩阵 + 更新申请状态，保证原子 =====
        //
        // 改前的两个问题：
        //   ① 只用 application.classroomApplied 恢复矩阵。若管理员批准的是
        //      **替代教室**（approveApplication 会把实际教室写入 approvedClassroomId），
        //      则替代教室的占用永远不被释放（该教室该时段死锁），而原教室被
        //      错误置 0，可能抹掉他人的合法占用。
        //   ② 先写矩阵再写状态，无事务；矩阵已释放但状态写入失败时，讲次变空闲
        //      而申请仍显示已批准，可被再次批准 → 双预订。
        // revokeReview 用的就是正确写法（approvedClassroomId || classroomApplied），
        // 这里与之对齐。
        const targetClassroomId = application.approvedClassroomId || application.classroomApplied
        let classroomRestored = false
        let waitlistPromoted = null
        let transaction = null

        try {
            transaction = await db.startTransaction()

            // 复核状态，防止并发下重复取消
            const freshRes = await transaction.collection('Applications').doc(appId).get()
            const fresh = freshRes.data
            if (!fresh || ![0, 1].includes(fresh.rentalStatus)) {
                await transaction.rollback()
                return { code: 409, message: '申请状态已变化，请刷新后重试', data: null }
            }

            if (fresh.rentalStatus === 1) {
                const roomRes = await transaction.collection('Classrooms').doc(targetClassroomId).get()
                const classroom = roomRes.data
                if (!classroom) {
                    await transaction.rollback()
                    return { code: 404, message: '教室不存在，无法恢复占用', data: null }
                }

                const matrixFieldName = fresh.rentWeek === 'next'
                    ? 'nextWeekStatusMatrix'
                    : 'thisWeekStatusMatrix'

                const restoredMatrix = restoreMatrixToAvailable(
                    classroom[matrixFieldName],
                    fresh.rentDayOfWeek,
                    fresh.rentLectures
                )

                await transaction.collection('Classrooms').doc(targetClassroomId).update({
                    data: { [matrixFieldName]: restoredMatrix, updatedAt: now }
                })
                classroomRestored = true
            }

            await transaction.collection('Applications').doc(appId).update({
                data: {
                    rentalStatus: 3,  // 已取消
                    cancelReason: String(cancelReason || '').trim(),
                    canRevoke: false,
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
                return { code: 409, message: '有其他操作正在处理，请刷新后重试', data: null }
            }
            throw err
        }

        // ===== 候补顺位晋升（F3）=====
        // 占用刚被释放，尝试把候补队列的下一位转回待审核。
        // 用 callFunction 复用 promoteWaitlist 的逻辑（避免手工复制共享模块），
        // 失败不影响「取消成功」这一已提交的结果。
        if (classroomRestored) {
          try {
            const pr = await cloud.callFunction({
              name: 'promoteWaitlist',
              data: {
                classroomId: targetClassroomId,
                rentWeek: application.rentWeek,
                rentDayOfWeek: application.rentDayOfWeek
              }
            })
            const prResult = pr && pr.result
            // promoteWaitlist 用 { code, message, data } 响应；把结构化结果并入返回值
            if (prResult && prResult.data && prResult.data.promoted) {
              waitlistPromoted = prResult.data.promoted
            }
          } catch (e) {
            console.warn('候补晋升调用失败（不影响取消结果）:', e.message)
          }
        }

        return {
            code: 0,
            message: '申请已取消',
            data: {
                applicationID: appId,
                status: 3,
                classroomId: targetClassroomId,
                classroomRestored: classroomRestored,
                waitlistPromoted,
                updatedAt: now
            }
        }
    } catch (error) {
        console.error('cancelApplication 错误:', error)
        return {
            code: 500,
            message: '取消申请失败',
            error: error.message
        }
    }
}
