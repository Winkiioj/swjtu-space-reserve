const L = require('../../cloudfunctions/seat-shared/seatLogic')
const S = require('../../cloudfunctions/seat-shared/seatConstants')
const D = require('../../cloudfunctions/_shared/date')

const accounts = [
  { account: 'student1', password: 'Demo123!', openid: 'demo_student_1', userID: '2023000001', userName: '演示同学甲', identity: 'student' },
  { account: 'student2', password: 'Demo123!', openid: 'demo_student_2', userID: '2023000002', userName: '演示同学乙', identity: 'student' },
  { account: 'admin1', password: 'Demo123!', openid: 'demo_admin_1', userID: 'demo_admin_1', userName: '演示管理员', identity: 'admin' }
]

function createSeed(now = new Date()) {
  const tables = Object.fromEntries(['Users', 'Seats', 'Reservations', 'SeatLocks', 'Classrooms',
    'Applications', 'Courses', 'Lectures', 'Notifications', 'AuditLogs'].map(name => [name, []]))
  tables.Users = accounts.map(({ password, account, ...user }, i) => ({ ...user, _id: `user_${i}`,
    isBound: true, isBlacklisted: false, favoriteClassrooms: [], department: '软件工程演示班', createdAt: now.getTime() }))
  for (let floor = 1; floor <= 6; floor++) for (const area of ['A', 'B', 'C', 'D', 'E']) {
    for (let seq = 1; seq <= 6; seq++) {
      const identity = L.buildSeatIdentity(floor, area, seq)
      tables.Seats.push({ ...identity, _id: `seat_${identity.seatID}`, seatType: 'standard', version: 0,
        thisDayStatusMatrix: S.createEmptyDayMatrix(), nextDayStatusMatrix: S.createEmptyDayMatrix() })
    }
  }
  const matrix = () => Array.from({ length: 5 }, () => Array(13).fill(0))
  for (let i = 1; i <= 20; i++) tables.Classrooms.push({ _id: `classroom_${i}`, classroomID: `x${i <= 10 ? 1 : 2}${100 + i}`,
    buildingBelong: i <= 10 ? '一号教学楼' : '二号教学楼', floor: i % 3 + 1,
    containNumber: 40 + i * 5, roomType: i % 2 ? '多媒体教室' : '普通教室',
    facilities: ['projector', 'aircon', 'wifi'], thisWeekStatusMatrix: matrix(), nextWeekStatusMatrix: matrix() })
  // 给管理员保留一条可审核申请；日期始终选择未来工作日。
  let date = D.dateStrCN(now, 1)
  while ([0, 6].includes(D.dayOfWeekCN(date))) date = D.dateStrCN(date, 1)
  tables.Applications.push({ _id: 'demo_pending_1', proposerID: accounts[0].openid, proposerName: '演示同学甲',
    classroomApplied: 'classroom_1', classroomName: tables.Classrooms[0].classroomID,
    classroomBuilding: '一号教学楼', rentDate: date, rentWeek: D.weekTypeOfCN(date, now),
    rentDayOfWeek: D.dayOfWeekCN(date) - 1, rentLectures: [5, 6], rentalDetail: '课程小组讨论',
    rentalDescription: '合成演示申请', expectedAttendeeCount: 12, rentalStatus: 0, appliedAt: now.getTime() - 60000 })
  tables.Notifications.push({ _id: 'demo_notice_1', targetUser: 'admin', title: '新教室租借申请',
    content: '演示同学甲提交了课程小组讨论申请，请审核。', isRead: false, createdAt: now.getTime() })
  return tables
}

module.exports = { accounts, createSeed }
