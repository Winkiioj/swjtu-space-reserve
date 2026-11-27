/**
 * lectures.js — 节次时刻表（小程序端唯一真源）
 *
 * 【为什么需要这个文件】
 * 这张表原先在 app.js / seat.js / application / my-reservations 里各写一份，
 * 且第 2、4、5 节的值是错的（08:55 / 10:45 / 11:40）。
 * 正确值来自 **西南交通大学 2026—2027 学年第一学期校历**「上课时间表」：
 *     08:50 / 10:40 / 11:30
 *
 * 【与服务端的关系】
 * 云函数端的真源是 cloudfunctions/_shared/constants.js。
 * 小程序无法 require 云函数目录，所以这里放一份镜像。
 * 两份是否一致由 scripts/test-lectures.js 自动校验，改一处必须改另一处。
 *
 * 每天 13 节，每节 45 分钟。
 */

const LECTURE_DURATION_MINUTES = 45

/** 13 节开始时刻（当天分钟数，0 点起算），索引 0 = 第 1 节 */
const LECTURE_START_MINUTES = [
  8 * 60,       // 第01节 08:00
  8 * 60 + 50,  // 第02节 08:50
  9 * 60 + 50,  // 第03节 09:50
  10 * 60 + 40, // 第04节 10:40
  11 * 60 + 30, // 第05节 11:30
  14 * 60,      // 第06节 14:00
  14 * 60 + 50, // 第07节 14:50
  15 * 60 + 40, // 第08节 15:40
  16 * 60 + 40, // 第09节 16:40
  17 * 60 + 30, // 第10节 17:30
  19 * 60 + 30, // 第11节 19:30
  20 * 60 + 20, // 第12节 20:20
  21 * 60 + 10  // 第13节 21:10
]

/** 13 节结束时刻（当天分钟数） */
const LECTURE_END_MINUTES = LECTURE_START_MINUTES.map(m => m + LECTURE_DURATION_MINUTES)

/** 分钟数 → HH:MM */
function formatMinutesAsTime(minutes) {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/**
 * 完整节次信息（供 UI 直接使用）
 * @type {Array<{index:number,label:string,start:string,end:string,time:string,text:string}>}
 */
const LECTURE_TIMES = LECTURE_START_MINUTES.map((startMin, index) => {
  const start = formatMinutesAsTime(startMin)
  const end = formatMinutesAsTime(LECTURE_END_MINUTES[index])
  const label = `第${index + 1}讲`
  return {
    index,
    label,
    start,
    end,
    time: `${start}-${end}`,
    text: `${label} (${start}-${end})`
  }
})

/** 下拉/列表用的纯文本标签：'第1讲 (08:00-08:45)' */
const LECTURE_LABELS = LECTURE_TIMES.map(t => t.text)

module.exports = {
  LECTURE_DURATION_MINUTES,
  LECTURE_START_MINUTES,
  LECTURE_END_MINUTES,
  LECTURE_TIMES,
  LECTURE_LABELS,
  formatMinutesAsTime
}
