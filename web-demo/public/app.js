const app = document.querySelector('#app')
const userBar = document.querySelector('#user-bar')
const state = { user: null, view: 'seats', dayType: 'next', lectures: [12], floor: '', area: '', seats: [], map: [], times: [] }
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const cnDate = (offset = 0) => new Date(Date.now() + 8 * 3600000 + offset * 86400000).toISOString().slice(0, 10)
function dateParams(date) {
  const selected = new Date(date + 'T00:00:00Z')
  const today = new Date(cnDate() + 'T00:00:00Z')
  const monday = d => d.getTime() - ((d.getUTCDay() + 6) % 7) * 86400000
  return { rentDate: date, rentWeek: monday(selected) === monday(today) ? 'this' : 'next', rentDayOfWeek: selected.getUTCDay() - 1 }
}
function nextWorkday() {
  let n = 1
  while ([0, 6].includes(new Date(cnDate(n) + 'T00:00:00Z').getUTCDay())) n++
  return cnDate(n)
}
function notice(message) {
  const el = document.querySelector('#notice')
  el.textContent = message; el.style.display = 'block'
  clearTimeout(notice.timer); notice.timer = setTimeout(() => { el.style.display = 'none' }, 4500)
}
async function http(url, body) {
  const response = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.message || '请求失败')
  return data
}
async function call(name, data = {}) {
  const result = await http('/api/call', { name, data })
  if (result.code !== 0) throw new Error(result.message || '操作失败')
  return result
}
const button = (label, action, attrs = '', cls = '') => `<button class="${cls}" data-action="${action}" ${attrs}>${esc(label)}</button>`
const tag = status => `<span class="badge">${esc(['待审核', '已通过', '已拒绝', '已取消', '已完成', '爽约', '候补中'][status] || '未知')}</span>`
const lectureText = lectures => (lectures || []).map(i => state.times[i]?.label || `第${i + 1}讲`).join('、')

function login() {
  userBar.textContent = '课程检查入口'
  app.innerHTML = `<div class="panel login"><div class="eyebrow">CAMPUS SPACE · COURSE DEMO</div><h1>让空间预约更方便</h1><p class="muted">在浏览器体验座位预约、教室申请与管理员审核。以下账号均为合成演示身份。</p><form id="login-form"><div class="field"><label for="account">演示账号</label><input id="account" name="account" value="student1" autocomplete="username" required></div><div class="field"><label for="password">密码</label><input id="password" name="password" type="password" value="Demo123!" autocomplete="current-password" required></div><button class="primary" type="submit">进入演示系统</button></form><div class="spacer"></div><table><tr><td>学生甲</td><td>student1</td></tr><tr><td>学生乙</td><td>student2</td></tr><tr><td>管理员</td><td>admin1</td></tr></table><p class="muted">统一演示密码 Demo123!。数据保存在本进程内存中，重启后恢复初始状态；不接入学校真实资源。</p></div>`
}
function shell(content) {
  userBar.innerHTML = `${esc(state.user.userName)} · ${state.user.identity === 'admin' ? '管理员' : '学生'} ${button('退出', 'logout')}`
  const views = [['seats', '座位预约'], ['reservations', '我的预约'], ['classrooms', '教室租借'], ['applications', '我的申请'], ['notifications', '通知中心']]
  if (state.user.identity === 'admin') views.push(['admin', '管理审核'], ['users', '用户管理'])
  app.innerHTML = `<div class="hero"><div><div class="eyebrow">SWJTU SPACE RESERVE</div><h1>校园空间 随时可约</h1><p class="muted">${esc(cnDate())} · 一次预约，一份专注</p></div><span class="badge">网页课程演示</span></div><nav class="tabs">${views.map(([id, label]) => button(label, 'view', `data-view="${id}"`, state.view === id ? 'active' : '')).join('')}</nav><div id="content">${content}</div>`
}
function renderSeats() {
  const floors = [...new Set(state.seats.map(s => String(s.floor || /^\d+/.exec(s.areaBelong)?.[0])))].sort((a, b) => Number(a) - Number(b))
  const areas = [...new Set(state.seats.filter(s => String(s.floor) === state.floor || s.areaBelong === state.floor + state.area).map(s => s.areaBelong.slice(-1)))].sort()
  shell(`<section class="panel"><h2>选择自习时间</h2><div class="actions">${button('今天', 'day', 'data-day="this"', state.dayType === 'this' ? 'primary' : '')}${button('明天', 'day', 'data-day="next"', state.dayType === 'next' ? 'primary' : '')}</div><p class="muted">${esc(cnDate(state.dayType === 'next' ? 1 : 0))} · 可选择多个讲次</p><div class="slots">${state.times.map((t, i) => button(`${t.label} ${t.start}—${t.end}`, 'lecture', `data-index="${i}"`, state.lectures.includes(i) ? 'selected' : '')).join('')}</div>${button('筛选可用座位', 'search-seats', '', 'primary')}</section><div class="spacer"></div><section class="panel"><div class="row"><h2>楼层与区域</h2><span class="muted">${state.seats.length} 个可用座位</span></div><div class="form-row"><div><label>楼层</label><select id="floor"><option value="">请选择</option>${floors.map(f => `<option ${f === state.floor ? 'selected' : ''}>${esc(f)}</option>`).join('')}</select></div><div><label>区域</label><select id="area"><option value="">请选择</option>${areas.map(a => `<option ${a === state.area ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select></div></div><div class="seat-grid">${state.map.map(s => button(`${s.seatID} · ${s.isAvailable ? '空闲' : '已占'}`, 'reserve', `data-id="${esc(s._id)}" ${s.isAvailable ? '' : 'disabled'}`, `seat ${s.isAvailable ? '' : 'occupied'}`)).join('')}</div>${state.map.length ? '' : '<p class="empty">选择时间并筛选，查看可预约的座位。</p>'}</section>`)
}
async function searchSeats() {
  if (!state.lectures.length) throw new Error('请至少选择一个讲次')
  state.seats = (await call('searchAvailableSeats', { dayType: state.dayType, lectures: state.lectures })).data
  if (!state.seats.some(s => String(s.floor) === state.floor)) state.floor = String(state.seats[0]?.floor || '')
  const candidates = state.seats.filter(s => String(s.floor) === state.floor)
  if (!candidates.some(s => s.areaBelong === state.floor + state.area)) state.area = candidates[0]?.areaBelong.slice(-1) || ''
  await loadArea()
}
async function loadArea() {
  state.map = state.floor && state.area ? (await call('getAreaSeats', { areaBelong: state.floor + state.area, dayType: state.dayType, selectedLectures: state.lectures })).data : []
  renderSeats()
}
async function renderReservations() {
  const result = await call('getUserReservations', { limit: 100 })
  shell(`<section class="panel"><h2>我的座位预约</h2>${result.data.length ? result.data.map(r => `<article class="record"><div class="row"><h3>${esc(r.seatID)} · ${esc(r.areaBelong)}区</h3><span class="badge">${r.computedStatus === 'ended' ? '已结束' : '已预约'}</span></div><p>${esc(r.date)} · ${esc(lectureText(r.lectures))}</p>${r.computedStatus === 'ended' ? '' : button('取消预约', 'cancel-seat', `data-id="${esc(r._id)}"`, 'danger')}</article>`).join('') : '<p class="empty">暂无预约，去选择一个座位吧。</p>'}</section>`)
}
async function renderClassrooms(query = false) {
  const date = document.querySelector('#rent-date')?.value || state.rentDate || nextWorkday()
  const count = Number(document.querySelector('#attendees')?.value || state.attendees || 12)
  state.rentDate = date; state.attendees = count
  const rooms = query ? (await call('searchAvailableClassrooms', { ...dateParams(date), rentLectures: [5, 6], minCapacity: Math.ceil(count / .8), expectedAttendeeCount: count })).data : []
  shell(`<section class="panel"><h2>教室租借</h2><div class="form-row"><div><label for="rent-date">租借日期 周一至周五</label><input id="rent-date" type="date" min="${cnDate()}" max="${cnDate(13)}" value="${esc(date)}"></div><div><label for="attendees">预计人数</label><input id="attendees" type="number" min="1" value="${count}"></div><div><label>预约时段</label><input readonly value="第6讲与第7讲 14:00—15:35"></div></div><div class="spacer"></div>${button('查询可用教室', 'search-classrooms', '', 'primary')}<p class="muted">教室须经管理员审核；网页演示固定使用下午两讲，小程序支持自选连续讲次。</p></section><div class="spacer"></div><div class="grid">${rooms.map(r => `<article class="card"><h3>${esc(r.classroomID)}</h3><p class="muted">${esc(r.buildingBelong)} · ${esc(r.roomType)}<br>${r.containNumber} 人 · ${r.floor} 楼</p><span class="badge">${esc(r._sortReason || '符合条件')}</span><div class="actions">${button('提交租借申请', 'apply', `data-room="${esc(r.classroomID)}"`, 'primary')}${button('收藏', 'favorite', `data-id="${esc(r._id)}"`)}</div></article>`).join('')}</div>${query && !rooms.length ? '<p class="empty">没有符合条件的教室，请修改日期或人数。</p>' : ''}`)
}
async function renderApplications() {
  const rows = (await call('getUserApplications', { limit: 100 })).data
  shell(`<section class="panel"><h2>我的教室申请</h2>${rows.length ? rows.map(r => `<article class="record"><div class="row"><h3>${esc(r.classroomName)}</h3>${tag(r.rentalStatus)}</div><p>${esc(r.rentDate)} · ${esc(lectureText(r.rentLectures))}</p><p>${esc(r.rentalDetail)}</p>${[0, 1, 6].includes(r.rentalStatus) ? button('取消申请', 'cancel-application', `data-id="${esc(r._id)}"`, 'danger') : ''}${r.rentalStatus === 1 ? button('手动签到', 'checkin', `data-id="${esc(r._id)}"`) : ''}</article>`).join('') : '<p class="empty">暂无申请记录。</p>'}</section>`)
}
async function renderNotifications() {
  const data = (await call('getUserNotifications', { pageSize: 50 })).data
  shell(`<section class="panel"><div class="row"><h2>通知中心</h2>${button('全部标记已读', 'read-all')}</div>${data.list.map(n => `<article class="record"><h3>${esc(n.title)} ${n.isRead ? '' : '<span class="badge">未读</span>'}</h3><p>${esc(n.content)}</p>${n.isRead ? '' : button('标记已读', 'read', `data-id="${esc(n._id)}"`)}</article>`).join('') || '<p class="empty">暂无通知。</p>'}</section>`)
}
async function renderAdmin() {
  const [stats, pending, reviewed, heat] = await Promise.all(['getAdminStats', 'getPendingApplications', 'getReviewedApplications', 'getHeatmapData'].map(name => call(name)))
  const s = stats.data
  shell(`<div class="stats"><div class="stat"><strong>${s.pendingCount}</strong>待审核申请</div><div class="stat"><strong>${s.totalClassrooms}</strong>教室资源</div><div class="stat"><strong>${s.todayReservations}</strong>今日申请</div></div><section class="panel"><h2>待审核申请</h2>${pending.data.applications.map(r => `<article class="record"><h3>${esc(r.classroomName)} · ${esc(r.userName)}</h3><p>${esc(r.rentDate)} · ${esc(lectureText(r.rentLectures))}</p><p>${esc(r.rentalDetail)}</p><div class="actions">${button('批准', 'approve', `data-id="${esc(r._id)}"`, 'primary')}${button('拒绝', 'reject', `data-id="${esc(r._id)}"`, 'danger')}</div></article>`).join('') || '<p class="empty">当前没有待审核申请。</p>'}</section><div class="spacer"></div><section class="panel"><h2>已审核申请</h2>${(reviewed.data.applications || []).map(r => `<article class="record"><div class="row"><h3>${esc(r.classroomName)}</h3>${tag(r.rentalStatus)}</div><p>${esc(r.rentDate)} · ${esc(r.rentalDetail)}</p>${[1, 2].includes(r.rentalStatus) ? button('撤回审核 2小时内', 'revoke', `data-id="${esc(r._id)}"`) : ''}</article>`).join('') || '<p class="empty">暂无已审核申请。</p>'}</section><div class="spacer"></div><section class="panel"><h2>本周教室租借占用率</h2><p class="muted">每行一个工作日，每格一个讲次。</p><div class="heat">${heat.data.matrix.flat().map(v => `<span>${Math.round(v * 100)}%</span>`).join('')}</div></section>`)
}
async function renderUsers() {
  const rows = (await call('getAllUsers', { pageSize: 50 })).data.data
  shell(`<section class="panel"><h2>演示用户管理</h2>${rows.map(u => `<article class="record"><div class="row"><h3>${esc(u.userName)} · ${esc(u.userID)}</h3><span class="badge">${u.isBlacklisted ? '黑名单' : esc(u.identity)}</span></div>${u.identity !== 'admin' ? button(u.isBlacklisted ? '解除黑名单' : '加入黑名单', 'blacklist', `data-id="${esc(u.userID)}" data-blocked="${u.isBlacklisted}"`) : ''}</article>`).join('')}</section>`)
}
async function renderView() {
  if (!state.user) return login()
  const render = { seats: renderSeats, reservations: renderReservations, classrooms: renderClassrooms, applications: renderApplications, notifications: renderNotifications, admin: renderAdmin, users: renderUsers }[state.view]
  await render()
}

document.addEventListener('submit', async e => {
  if (e.target.id !== 'login-form') return
  e.preventDefault()
  const form = new FormData(e.target)
  try {
    state.user = (await http('/api/login', Object.fromEntries(form))).user
    state.view = state.user.identity === 'admin' ? 'admin' : 'seats'
    await renderView()
  } catch (error) { notice(error.message) }
})
document.addEventListener('change', async e => {
  try {
    if (e.target.id === 'floor') {
      state.floor = e.target.value
      state.area = state.seats.find(s => String(s.floor) === state.floor)?.areaBelong.slice(-1) || ''
      await loadArea()
    } else if (e.target.id === 'area') { state.area = e.target.value; await loadArea() }
  } catch (error) { notice(error.message) }
})
document.addEventListener('click', async e => {
  const el = e.target.closest('[data-action]')
  if (!el || el.disabled) return
  const action = el.dataset.action
  el.disabled = true
  try {
    if (action === 'logout') { await http('/api/logout', {}); state.user = null; login() }
    else if (action === 'view') { state.view = el.dataset.view; await renderView() }
    else if (action === 'day') { state.dayType = el.dataset.day; state.seats = []; state.map = []; renderSeats() }
    else if (action === 'lecture') { const i = Number(el.dataset.index); state.lectures = state.lectures.includes(i) ? state.lectures.filter(v => v !== i) : [...state.lectures, i].sort((a, b) => a - b); state.seats = []; state.map = []; renderSeats() }
    else if (action === 'search-seats') await searchSeats()
    else if (action === 'reserve' && confirm('确认预约此演示座位？')) { await call('occupySeat', { seatId: el.dataset.id, dayType: state.dayType, date: cnDate(state.dayType === 'next' ? 1 : 0), lectures: state.lectures }); notice('预约成功，可到“我的预约”查看'); await searchSeats() }
    else if (action === 'cancel-seat' && confirm('确认取消此预约？')) { await call('cancelReservation', { reservationId: el.dataset.id }); notice('已取消'); await renderReservations() }
    else if (action === 'search-classrooms') await renderClassrooms(true)
    else if (action === 'apply') { const reason = prompt('请输入租借事由', '课程小组讨论'); if (reason) { await call('submitApplication', { classroomID: el.dataset.room, ...dateParams(state.rentDate), rentLectures: [5, 6], rentalDetail: reason, expectedAttendeeCount: state.attendees }); notice('已提交，等待管理员审核') } }
    else if (action === 'favorite') { const result = await call('toggleFavoriteClassroom', { classroomId: el.dataset.id }); notice(result.data.isFavorite ? '已收藏' : '已取消收藏') }
    else if (action === 'cancel-application' && confirm('确认取消此申请？')) { await call('cancelApplication', { applicationId: el.dataset.id }); await renderApplications(); notice('已取消申请') }
    else if (action === 'checkin') { await call('checkIn', { applicationID: el.dataset.id, method: 'manual' }); notice('签到成功'); await renderApplications() }
    else if (action === 'read') { await call('markNotificationRead', { notificationId: el.dataset.id }); await renderNotifications() }
    else if (action === 'read-all') { await call('markAllNotificationsRead'); await renderNotifications() }
    else if (action === 'approve') { await call('approveApplication', { applicationID: el.dataset.id }); notice('已批准'); await renderAdmin() }
    else if (action === 'reject') { const reason = prompt('拒绝原因', '演示审核：请完善申请说明'); if (reason) { await call('rejectApplication', { applicationId: el.dataset.id, reason }); await renderAdmin(); notice('已拒绝') } }
    else if (action === 'revoke') { await call('revokeReview', { applicationID: el.dataset.id }); await renderAdmin(); notice('审核已撤回') }
    else if (action === 'blacklist') { await call('setUserBlacklist', { targetUserId: el.dataset.id, isBlacklisted: el.dataset.blocked !== 'true', reason: '课程演示操作' }); await renderUsers(); notice('已更新') }
  } catch (error) { notice(error.message) }
  finally { if (el.isConnected) el.disabled = false }
})
;(async () => {
  try { state.times = (await http('/api/config')).lectures; state.user = (await http('/api/session')).user; await renderView() }
  catch (error) { app.innerHTML = `<div class="error">${esc(error.message)}</div>` }
})()
