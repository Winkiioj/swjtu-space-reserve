const auth = require('../../utils/auth')
const app = getApp()

/**
 * 解析区域标识（BUG-14）
 * 规则与云函数 seatLogic.parseAreaBelong 一致：**最后一位是区域字母，前面是楼层数字**
 * 例：'3C' → { floor:'3', area:'C' }；'10A' → { floor:'10', area:'A' }
 */
function parseArea(areaBelong) {
  if (typeof areaBelong !== 'string') return null
  const m = /^([1-9]\d*)([A-Za-z])$/.exec(areaBelong.trim())
  if (!m) return null
  return { floor: m[1], area: m[2].toUpperCase() }
}

Page({
  data: {
    dayType: '',
    selectedLectures: [],
    dateStr: '',
    // 查询结果
    seatsRaw: [],
    // 筛选相关
    floors: [],
    floorAreas: {},
    currentFloor: '',
    currentFloorAreas: [],
    currentArea: '',
    // 座位地图
    mapSeats: [],
    showMap: false,
    mapAreaLabel: '',
    selectedSeatId: '',    // 当前选中的座位 _id
    // 收藏
    favorites: [],
    isCurrentFav: false,
    // 辅助
    queried: false
  },

  onLoad(options) {
    const config = app.globalData && app.globalData.config
    const slotCount = (config && config.lectureConfig && config.lectureConfig.total) || 13

    // 参数校验（BUG-14）：非法入参直接拦下——否则空讲次会被当成"全部可用"
    const rawLectures = options.lectures ? String(options.lectures).split(',') : []
    const lectures = rawLectures
      .map(s => Number(s))
      .filter(n => Number.isInteger(n) && n >= 0 && n < slotCount)

    const dayType = options.dayType === 'next' ? 'next' : (options.dayType === 'this' ? 'this' : '')
    const dateStr = typeof options.dateStr === 'string' ? options.dateStr : ''

    if (!dayType || lectures.length === 0 || lectures.length !== rawLectures.length) {
      wx.showModal({
        title: '参数不完整',
        content: '请先在「座位」页选择日期与时段后再查询座位。',
        showCancel: false,
        complete: () => wx.navigateBack()
      })
      return
    }

    this.setData({
      dayType,
      selectedLectures: lectures.sort((a, b) => a - b),
      dateStr
    })

    const saved = wx.getStorageSync('favoriteAreas') || []
    this.setData({ favorites: saved })
    this.searchSeats()
  },

  goBack() {
    wx.navigateBack()
  },

  searchSeats() {
    wx.showLoading({ title: '查询中...' })
    wx.cloud.callFunction({
      name: 'searchAvailableSeats',
      data: {
        dayType: this.data.dayType,
        lectures: this.data.selectedLectures
      }
    }).then(res => {
      wx.hideLoading()
      if (res.result.code === 0) {
        const seats = res.result.data
        const floorsSet = new Set()
        const areaMap = new Map()
        seats.forEach(seat => {
          // BUG-14：改用结构化解析，替代 charAt(0)/charAt(1)
          // （原写法在楼层 ≥ 10 时会把 '10A' 解析成 floor='1'、area='0'）
          const parsed = parseArea(seat.areaBelong)
          const floor = parsed
            ? parsed.floor
            : (seat.floor !== undefined && seat.floor !== null ? String(seat.floor) : null)
          if (!floor) return
          floorsSet.add(floor)
          if (!areaMap.has(floor)) areaMap.set(floor, new Set())
          if (parsed) areaMap.get(floor).add(parsed.area)
        })
        const floors = Array.from(floorsSet).sort((a, b) => Number(a) - Number(b))
        const floorAreas = {}
        floors.forEach(floor => {
          floorAreas[floor] = Array.from(areaMap.get(floor) || []).sort()
        })
        this.setData({
          seatsRaw: seats,
          floors: floors,
          floorAreas: floorAreas,
          currentFloor: floors.length > 0 ? floors[0] : '',
          currentArea: '',
          queried: true,
          showMap: false,
          mapSeats: []
        })
        this.updateCurrentFloorAreas()
        this.updateIsCurrentFav()
      } else {
        wx.showToast({ title: res.result.message, icon: 'none' })
        this.setData({ seatsRaw: [], queried: true })
      }
    }).catch(err => {
      wx.hideLoading()
      console.error(err)
      wx.showToast({ title: '网络错误，请重试', icon: 'none' })
    })
  },

  updateCurrentFloorAreas() {
    const { currentFloor, floorAreas } = this.data
    if (!currentFloor || !floorAreas[currentFloor]) {
      this.setData({ currentFloorAreas: [], currentArea: '' })
      return
    }
    const areas = floorAreas[currentFloor]
    this.setData({
      currentFloorAreas: areas,
      currentArea: areas.length > 0 ? areas[0] : ''
    })
  },

  updateIsCurrentFav() {
    const { currentFloor, currentArea, favorites } = this.data
    if (!currentFloor || !currentArea) {
      this.setData({ isCurrentFav: false })
      return
    }
    const key = currentFloor + currentArea
    this.setData({ isCurrentFav: favorites.some(f => f.value === key) })
  },

  selectFloor(e) {
    const floor = e.currentTarget.dataset.floor
    this.setData({ currentFloor: floor, currentArea: '', showMap: false, mapSeats: [] })
    this.updateCurrentFloorAreas()
    this.updateIsCurrentFav()
  },

  selectArea(e) {
    const area = e.currentTarget.dataset.area
    this.setData({ currentArea: area, showMap: false, mapSeats: [] })
    this.updateIsCurrentFav()
  },

  toggleFavorite() {
    const { currentFloor, currentArea, favorites } = this.data
    if (!currentFloor || !currentArea) {
      wx.showToast({ title: '请先选择楼层和区域', icon: 'none' })
      return
    }
    const key = currentFloor + currentArea
    const label = currentFloor + '楼' + currentArea + '区'
    const idx = favorites.findIndex(f => f.value === key)
    let newFav
    if (idx !== -1) {
      newFav = favorites.filter((_, i) => i !== idx)
      wx.showToast({ title: '已取消收藏 ' + label, icon: 'none' })
    } else {
      newFav = [...favorites, { value: key, label }]
      wx.showToast({ title: '已收藏 ' + label, icon: 'success' })
    }
    wx.setStorageSync('favoriteAreas', newFav)
    this.setData({ favorites: newFav, isCurrentFav: idx === -1 })
  },

  loadFavorite(e) {
    const fav = e.currentTarget.dataset.fav
    // BUG-14：收藏项形如 { value:'3C', label:'3楼C区' }，改用结构化解析
    const parsed = parseArea(fav && fav.value)
    if (!parsed) {
      wx.showToast({ title: '收藏的区域标识异常，请重新收藏', icon: 'none' })
      return
    }
    this.setData({
      currentFloor: parsed.floor,
      currentArea: parsed.area,
      showMap: false,
      mapSeats: []
    })
    this.updateCurrentFloorAreas()
    this.updateIsCurrentFav()
    this.loadAreaMap()
  },

  loadAreaMap() {
    const { currentFloor, currentArea, selectedLectures, dayType } = this.data
    if (!currentFloor || !currentArea) {
      wx.showToast({ title: '请选择楼层和区域', icon: 'none' })
      return
    }
    const areaBelong = currentFloor + currentArea
    wx.showLoading({ title: '加载座位图...' })
    wx.cloud.callFunction({
      name: 'getAreaSeats',
      data: { areaBelong, dayType, selectedLectures }
    }).then(res => {
      wx.hideLoading()
      if (res.result.code === 0) {
        this.setData({
          mapSeats: res.result.data,
          mapAreaLabel: areaBelong,
          showMap: true,
          selectedSeatId: ''
        })
      } else {
        wx.showToast({ title: res.result.message || '加载失败', icon: 'none' })
      }
    }).catch(err => {
      wx.hideLoading()
      console.error(err)
      wx.showToast({ title: '网络错误，请重试', icon: 'none' })
    })
  },

  reserveSeat(e) {
    const seat = e.currentTarget.dataset.seat
    if (!seat || seat.isAvailable === false) return

    // BUG-14：浏览可匿名，但下单前必须已登录（否则云函数拿不到 OPENID）
    if (!auth.isLoggedIn()) {
      wx.showModal({
        title: '请先登录',
        content: '预约座位需要先登录',
        confirmText: '去登录',
        success: r => {
          if (r.confirm) wx.reLaunch({ url: '/pages/login/index' })
        }
      })
      return
    }

    // 点击选中——高亮当前座位
    this.setData({ selectedSeatId: seat._id })

    const lectures = this.data.selectedLectures
    wx.showModal({
      title: '确认预约',
      content: `座位 ${seat.seatID}（${seat.areaBelong}区），讲次 ${lectures.map(l => l + 1).join(',')}，是否确认？`,
      success: (res) => {
        if (res.confirm) {
          wx.showLoading({ title: '预约中...' })
          wx.cloud.callFunction({
            name: 'occupySeat',
            data: {
              seatId: seat._id,
              dayType: this.data.dayType,
              lectures: lectures,
              date: this.data.dateStr
            }
          }).then(result => {
            wx.hideLoading()
            if (result.result.code === 0) {
              wx.showToast({ title: '预约成功', icon: 'success' })
              this.setData({ selectedSeatId: '' })
              if (this.data.showMap) {
                this.loadAreaMap()
              } else {
                this.searchSeats()
              }
            } else if (result.result.code === 409) {
              // 冲突类错误（座位被占或用户已有预约），用弹窗展示详细信息
              wx.showModal({
                title: '预约失败',
                content: result.result.message,
                showCancel: false
              })
            } else {
              wx.showToast({ title: result.result.message, icon: 'none' })
            }
          }).catch(err => {
            wx.hideLoading()
            console.error(err)
            wx.showToast({ title: '预约失败', icon: 'none' })
          })
        } else {
          // 取消弹窗 → 清除选中
          this.setData({ selectedSeatId: '' })
        }
      }
    })
  }
})
