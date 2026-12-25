/**
 * 回归测试：课表数据源统一（Courses 为真源，矩阵为派生快照）
 *
 * 本测试锁住 scripts/../cloudfunctions/_shared/course.js 的关键行为，
 * 特别是「派生矩阵时必须保留租借占用(2)」——这是最容易被改错、
 * 且一旦改错会导致已批准租借被静默抹掉的地方。
 *
 * 用法：node scripts/test-course.js
 * 退出码：0 = 全部通过，1 = 有失败
 */
const c = require('../cloudfunctions/_shared/course')

let pass = 0
let fail = 0

function ok(label, actual, expected) {
  const good = JSON.stringify(actual) === JSON.stringify(expected)
  if (good) { pass++; console.log(`  ✓ ${label}`) }
  else { fail++; console.log(`  ✗ ${label}\n      实际 ${JSON.stringify(actual)}\n      期望 ${JSON.stringify(expected)}`) }
}

// ---------- 1. 常量与空矩阵 ----------
console.log('\n[1] 常量与空矩阵')
ok('MATRIX_DAYS = 5', c.MATRIX_DAYS, 5)
ok('MATRIX_LECTURES = 13', c.MATRIX_LECTURES, 13)
ok('取值约定 空闲/课程/租借 = 0/1/2', [c.CELL_FREE, c.CELL_COURSE, c.CELL_RENTED], [0, 1, 2])

const empty = c.createEmptyWeekMatrix()
ok('空矩阵行数 = 5', empty.length, 5)
ok('空矩阵每行 13 列', empty.every(r => r.length === 13), true)
ok('空矩阵全 0', empty.every(r => r.every(x => x === 0)), true)
// 关键：不能所有行共享同一引用（否则改一行会改全部）
empty[0][0] = 1
ok('修改一行不影响其他行（无引用共享）', empty[1][0], 0)

// ---------- 2. 课程规范化与校验 ----------
console.log('\n[2] 课程规范化与校验')

const goodCourse = {
  classroomID: 'x2101', courseID: 'CS101', courseName: '高等数学',
  schedule: { dayOfWeek: 0, startLecture: 0, endLecture: 2 }
}
const r1 = c.normalizeCourse(goodCourse)
ok('合法课程通过', r1.ok, true)
ok('生成幂等键 courseKey', r1.course.courseKey, 'x2101|CS101|0')
ok('兼容 classroom 字段（历史查询用该名）', r1.course.classroom, 'x2101')

ok('缺少 classroomID 拒绝', c.normalizeCourse({ courseID: 'A', schedule: {} }).ok, false)
ok('缺少 courseID 拒绝', c.normalizeCourse({ classroomID: 'x', schedule: {} }).ok, false)
ok('缺 schedule 拒绝', c.normalizeCourse({ classroomID: 'x', courseID: 'A' }).ok, false)
ok('dayOfWeek 越界(5) 拒绝',
  c.normalizeCourse({ classroomID: 'x', courseID: 'A', schedule: { dayOfWeek: 5, startLecture: 0, endLecture: 0 } }).ok, false)
ok('dayOfWeek 负数 拒绝',
  c.normalizeCourse({ classroomID: 'x', courseID: 'A', schedule: { dayOfWeek: -1, startLecture: 0, endLecture: 0 } }).ok, false)
ok('startLecture 越界(13) 拒绝',
  c.normalizeCourse({ classroomID: 'x', courseID: 'A', schedule: { dayOfWeek: 0, startLecture: 13, endLecture: 13 } }).ok, false)
ok('start > end 拒绝',
  c.normalizeCourse({ classroomID: 'x', courseID: 'A', schedule: { dayOfWeek: 0, startLecture: 3, endLecture: 1 } }).ok, false)
ok('非整数讲次拒绝',
  c.normalizeCourse({ classroomID: 'x', courseID: 'A', schedule: { dayOfWeek: 0, startLecture: 0.5, endLecture: 2 } }).ok, false)
ok('兼容 classroom 作为 classroomID',
  c.normalizeCourse({ classroom: 'x9', courseID: 'A', schedule: { dayOfWeek: 0, startLecture: 0, endLecture: 0 } }).ok, true)

// ---------- 3. 由课程派生矩阵 ----------
console.log('\n[3] 由课程派生矩阵')
const m1 = c.buildWeekMatrix(null, [r1.course])
ok('周一第1-3讲标记为课程占用(1)', [m1[0][0], m1[0][1], m1[0][2]], [1, 1, 1])
ok('周一第4讲仍空闲', m1[0][3], 0)
ok('其他天不受影响', m1[1].every(x => x === 0), true)

// ---------- 4. 关键回归：派生时必须保留租借占用(2) ----------
console.log('\n[4] 关键回归：派生矩阵保留租借占用(2)')
// 构造一个已有矩阵：周三第5讲已被租借(2)
const existing = c.createEmptyWeekMatrix()
existing[2][4] = c.CELL_RENTED

const m2 = c.buildWeekMatrix(existing, [r1.course])
ok('租借占用(2) 被保留', m2[2][4], 2)
ok('课程占用(1) 正确写入', m2[0][0], 1)
ok('原矩阵未被就地修改（纯函数）', existing[0][0], 0)

// 课程与租借落在同一格时，租借优先（不能被课程覆盖）
const overlap = c.createEmptyWeekMatrix()
overlap[0][1] = c.CELL_RENTED
const m3 = c.buildWeekMatrix(overlap, [r1.course])
ok('课程与租借重叠时保留租借(2)', m3[0][1], 2)
ok('重叠格的其余讲次仍写课程(1)', m3[0][2], 1)

// ---------- 5. 多条课程叠加 ----------
console.log('\n[5] 多条课程叠加')
const c2 = c.normalizeCourse({
  classroomID: 'x2101', courseID: 'CS103', courseName: '数据库原理',
  schedule: { dayOfWeek: 1, startLecture: 3, endLecture: 5 }
}).course
const m4 = c.buildWeekMatrix(null, [r1.course, c2])
ok('周一课程占用', [m4[0][0], m4[0][2]], [1, 1])
ok('周二课程占用', [m4[1][3], m4[1][4], m4[1][5]], [1, 1, 1])

// ---------- 6. matrixEquals ----------
console.log('\n[6] matrixEquals')
// 注意：上面的 empty[0][0] 已被改为 1，这里用全新矩阵对比
ok('相同矩阵为 true', c.matrixEquals(c.createEmptyWeekMatrix(), c.createEmptyWeekMatrix()), true)
ok('不同矩阵为 false', c.matrixEquals(m1, c.createEmptyWeekMatrix()), false)
ok('null 为 false', c.matrixEquals(null, c.createEmptyWeekMatrix()), false)
ok('行数不同为 false', c.matrixEquals([[0]], c.createEmptyWeekMatrix()), false)

// ---------- 7. 从真实示例数据派生（端到端） ----------
console.log('\n[7] 用 docs/课表导入示例数据.json 的真实结构派生')
const sample = [
  { classroomID: 'x2101', courseID: 'CS101', courseName: '高等数学', schedule: { dayOfWeek: 0, startLecture: 0, endLecture: 2 } },
  { classroomID: 'x2101', courseID: 'CS101', courseName: '高等数学', schedule: { dayOfWeek: 2, startLecture: 0, endLecture: 2 } },
  { classroomID: 'x2101', courseID: 'CS103', courseName: '数据库原理', schedule: { dayOfWeek: 1, startLecture: 3, endLecture: 5 } },
  { classroomID: 'x2101', courseID: 'CS103', courseName: '数据库原理', schedule: { dayOfWeek: 3, startLecture: 3, endLecture: 5 } },
  { classroomID: 'x2101', courseID: 'EE101', courseName: '大学物理', schedule: { dayOfWeek: 4, startLecture: 6, endLecture: 8 } }
]
const normalizedSample = sample.map(s => c.normalizeCourse(s)).filter(x => x.ok).map(x => x.course)
ok('5 条样例全部规范化成功', normalizedSample.length, 5)
ok('courseKey 全部唯一（幂等键有效）',
  new Set(normalizedSample.map(x => x.courseKey)).size, 5)

const m5 = c.buildWeekMatrix(null, normalizedSample)
ok('周一 1-3 讲有课', [m5[0][0], m5[0][1], m5[0][2]], [1, 1, 1])
ok('周三 1-3 讲有课', [m5[2][0], m5[2][1], m5[2][2]], [1, 1, 1])
ok('周二 4-6 讲有课', [m5[1][3], m5[1][4], m5[1][5]], [1, 1, 1])
ok('周四 4-6 讲有课', [m5[3][3], m5[3][4], m5[3][5]], [1, 1, 1])
ok('周五 7-9 讲有课', [m5[4][6], m5[4][7], m5[4][8]], [1, 1, 1])
ok('未排课处为空闲', [m5[0][3], m5[4][0], m5[1][0]], [0, 0, 0])

console.log(`\n========== 结果：通过 ${pass}，失败 ${fail} ==========`)
process.exit(fail === 0 ? 0 : 1)
