/**
 * 假云数据库（内存实现）—— 仅用于本地单测 seatDb 的并发原语
 *
 * 目标不是"完整模拟微信云数据库"，而是精确复现 seatDb 依赖的 4 个语义：
 *   1. where(cond).update() 的**条件求值与写入是原子的**（V1 实测结论）
 *   2. 固定 _id 的 add 在重复时**抛错**（V2 实测结论）
 *   3. where({version:0}) **匹配不到**缺 version 字段的文档（V5 实测结论）
 *   4. 单次 get() 支持 skip/limit 分页（V4：默认上限 100）
 *
 * 竞态复现：所有读写都是 async 且各让出一个微任务，
 * 因此 Promise.all 并发调用时会真实交错，"读-判-写"能被观测到。
 */

function clone(v) {
  return v === undefined ? v : JSON.parse(JSON.stringify(v))
}

function createFakeDb(initial = {}, opts = {}) {
  const store = new Map()
  for (const [name, docs] of Object.entries(initial)) {
    const m = new Map()
    for (const d of docs) m.set(d._id, clone(d))
    store.set(name, m)
  }

  const defaultLimit = opts.defaultLimit === undefined ? Infinity : opts.defaultLimit
  let autoSeq = 0

  const command = {
    and: (arr) => ({ __op: 'and', value: arr }),
    or: (arr) => ({ __op: 'or', value: arr }),
    exists: (b) => ({ __op: 'exists', value: b }),
    in: (arr) => ({ __op: 'in', value: arr }),
    gte: (v) => ({ __op: 'gte', value: v }),
    lte: (v) => ({ __op: 'lte', value: v }),
    gt: (v) => ({ __op: 'gt', value: v }),
    lt: (v) => ({ __op: 'lt', value: v }),
    neq: (v) => ({ __op: 'neq', value: v })
  }

  function matchValue(docValue, condValue) {
    if (condValue && typeof condValue === 'object' && condValue.__op) {
      switch (condValue.__op) {
        case 'exists':
          return condValue.value ? docValue !== undefined : docValue === undefined
        case 'in':
          return condValue.value.some(v => matchValue(docValue, v))
        case 'gte': return docValue !== undefined && docValue >= condValue.value
        case 'lte': return docValue !== undefined && docValue <= condValue.value
        case 'gt': return docValue !== undefined && docValue > condValue.value
        case 'lt': return docValue !== undefined && docValue < condValue.value
        case 'neq': return docValue !== condValue.value
        default: return false
      }
    }
    if (Array.isArray(docValue) && !Array.isArray(condValue)) {
      // 数组字段包含某值（微信云数据库语义）
      return docValue.includes(condValue)
    }
    return docValue === condValue
  }

  function matchDoc(doc, cond) {
    if (!cond) return true
    if (cond.__op === 'and') return cond.value.every(c => matchDoc(doc, c))
    if (cond.__op === 'or') return cond.value.some(c => matchDoc(doc, c))
    if (cond.__op) return false

    for (const key of Object.keys(cond)) {
      if (!matchValue(doc[key], cond[key])) return false
    }
    return true
  }

  function getMap(name, create = false) {
    if (!store.has(name)) {
      if (!create) {
        const err = new Error(`collection.get:fail -502005 database collection not exists (${name})`)
        err.errCode = -502005
        throw err
      }
      store.set(name, new Map())
    }
    return store.get(name)
  }

  function collection(name) {
    getMap(name, name === 'Seats' || name === 'SeatLocks' || name === 'Reservations')

    const coll = {
      async add({ data }) {
        await Promise.resolve() // 让出微任务，制造交错
        const map = getMap(name, true)
        const id = data._id === undefined ? `auto_${++autoSeq}` : data._id
        if (map.has(id)) {
          const err = new Error('collection.add:fail -502001 duplicate key')
          err.errCode = -502001
          throw err
        }
        map.set(id, clone(Object.assign({}, data, { _id: id })))
        return { _id: id }
      },

      doc(id) {
        return {
          async get() {
            await Promise.resolve()
            const map = getMap(name)
            const d = map.get(id)
            if (!d) {
              const err = new Error('document.get:fail -502004 document not exists')
              err.errCode = -502004
              throw err
            }
            return { data: clone(d) }
          },
          async update({ data }) {
            await Promise.resolve()
            const map = getMap(name)
            const d = map.get(id)
            if (!d) return { stats: { updated: 0 } }
            Object.assign(d, clone(data))
            return { stats: { updated: 1 } }
          },
          async remove() {
            await Promise.resolve()
            const map = getMap(name)
            const removed = map.delete(id) ? 1 : 0
            return { stats: { removed } }
          }
        }
      },

      where(cond) {
        const state = { skip: 0, limit: defaultLimit, orderBy: null }

        const matched = () => {
          const map = getMap(name)
          let list = Array.from(map.values()).filter(d => matchDoc(d, cond))
          if (state.orderBy) {
            const { field, dir } = state.orderBy
            list.sort((a, b) => {
              const x = a[field]
              const y = b[field]
              if (x === y) return 0
              return (x < y ? -1 : 1) * (dir === 'desc' ? -1 : 1)
            })
          }
          return list
        }

        const api = {
          skip(n) { state.skip = n; return api },
          limit(n) { state.limit = n; return api },
          orderBy(field, dir = 'asc') { state.orderBy = { field, dir }; return api },

          async get() {
            await Promise.resolve()
            const list = matched().slice(state.skip, state.skip + state.limit)
            return { data: clone(list) }
          },

          async count() {
            await Promise.resolve()
            return { total: matched().length }
          },

          async update({ data }) {
            await Promise.resolve()
            const list = matched()
            for (const d of list) Object.assign(d, clone(data))
            return { stats: { updated: list.length } }
          },

          async remove() {
            await Promise.resolve()
            const map = getMap(name)
            const list = matched()
            for (const d of list) map.delete(d._id)
            return { stats: { removed: list.length } }
          }
        }

        return api
      }
    }

    // 直连式分页/排序（微信云数据库支持 db.collection(x).skip().limit().get()，
    // 项目既有代码也这么用，例如 fixSeatMatrix / initSeats）
    coll.skip = (n) => coll.where({}).skip(n)
    coll.limit = (n) => coll.where({}).limit(n)
    coll.orderBy = (field, dir) => coll.where({}).orderBy(field, dir)

    return coll
  }

  return {
    collection,
    command,
    // 测试辅助
    __dump(name) {
      const map = store.get(name)
      return map ? Array.from(map.values()).map(clone) : []
    }
  }
}

module.exports = { createFakeDb }
