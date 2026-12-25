// 仅供课程演示的内存数据库适配器，不连接微信云环境。
// 实现项目演示使用的查询子集；云端性能和事务语义必须另行验证。
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))

function createMemoryDb(initial = {}) {
  let state = clone(initial)
  let sequence = 0
  const command = {}
  const operations = ['gte', 'gt', 'lte', 'lt', 'neq', 'in', 'exists', 'and', 'or', 'push', 'pull', 'inc', 'remove']
  for (const op of operations) {
    command[op] = value => {
      const result = { __op: op, value }
      for (const next of ['gte', 'gt', 'lte', 'lt', 'neq']) {
        result[next] = other => command.and([result, command[next](other)])
      }
      return result
    }
  }
  function matches(value, condition) {
    if (condition && condition.__regex) return new RegExp(condition.regexp, condition.options).test(String(value || ''))
    if (condition && condition.__op) {
      const v = condition.value
      switch (condition.__op) {
        case 'and': return v.every(c => matches(value, c))
        case 'or': return v.some(c => matches(value, c))
        case 'exists': return v ? value !== undefined : value === undefined
        case 'gte': return value !== undefined && value >= v
        case 'gt': return value !== undefined && value > v
        case 'lte': return value !== undefined && value <= v
        case 'lt': return value !== undefined && value < v
        case 'neq': return value !== v
        case 'in': return v.some(c => matches(value, c))
        default: throw new Error(`演示数据库不支持查询操作 ${condition.__op}`)
      }
    }
    if (condition && typeof condition === 'object' && !Array.isArray(condition)) {
      return Object.entries(condition).every(([key, c]) => matches(value && value[key], c))
    }
    if (Array.isArray(value) && Array.isArray(condition)) return JSON.stringify(value) === JSON.stringify(condition)
    return Array.isArray(value) ? value.includes(condition) : value === condition
  }
  function update(document, data) {
    for (const [key, value] of Object.entries(data)) {
      if (value && value.__op) {
        const list = document[key] || []
        if (value.__op === 'push') document[key] = list.concat(clone(value.value))
        else if (value.__op === 'pull') document[key] = list.filter(item => !matches(item, value.value))
        else if (value.__op === 'inc') document[key] = (document[key] || 0) + value.value
        else if (value.__op === 'remove') delete document[key]
        else throw new Error(`演示数据库不支持更新操作 ${value.__op}`)
      } else document[key] = clone(value)
    }
  }
  function api(getState) {
    function collection(name) {
      const rows = () => {
        const tables = getState()
        if (!tables[name]) throw new Error(`collection ${name} not exists`)
        return tables[name]
      }
      function query(condition = {}, config = {}) {
        const settings = { skip: 0, limit: 100, order: [], ...config }
        const selected = () => rows().filter(row => matches(row, condition)).sort((a, b) => {
          for (const [key, dir] of settings.order) {
            if (a[key] !== b[key]) return (a[key] < b[key] ? -1 : 1) * (dir === 'desc' ? -1 : 1)
          }
          return 0
        })
        const q = {
          where: extra => query(command.and([condition, extra]), settings),
          skip: n => query(condition, { ...settings, skip: n }),
          limit: n => query(condition, { ...settings, limit: n }),
          orderBy: (key, dir = 'asc') => query(condition, { ...settings, order: [...settings.order, [key, dir]] }),
          field: fields => query(condition, { ...settings, fields }),
          async get() {
            let data = selected().slice(settings.skip, settings.skip + settings.limit)
            if (settings.fields) data = data.map(row => Object.fromEntries(Object.entries(row)
              .filter(([key]) => key === '_id' || settings.fields[key])))
            return { data: clone(data) }
          },
          async count() { return { total: selected().length } },
          async update({ data }) {
            const docs = selected()
            docs.forEach(row => update(row, data))
            return { stats: { updated: docs.length } }
          },
          async remove() {
            const ids = new Set(selected().map(row => row._id))
            getState()[name] = rows().filter(row => !ids.has(row._id))
            return { stats: { removed: ids.size } }
          }
        }
        return q
      }
      return {
        ...query(),
        async add({ data }) {
          const id = data._id || `demo_${Date.now()}_${++sequence}`
          if (rows().some(row => row._id === id)) throw new Error('duplicate key')
          rows().push({ ...clone(data), _id: id })
          return { _id: id }
        },
        doc(id) {
          return {
            async get() {
              const data = rows().find(row => row._id === id)
              if (!data) throw new Error('document not exists')
              return { data: clone(data) }
            },
            update: args => query({ _id: id }).update(args),
            remove: () => query({ _id: id }).remove()
          }
        }
      }
    }
    return { collection, command, RegExp: options => ({ __regex: true, ...options }),
      serverDate: () => Date.now() }
  }
  const db = api(() => state)
  // 调用方串行执行业务函数，事务使用快照实现提交与回滚。
  db.startTransaction = async () => {
    const snapshot = clone(state)
    let closed = false
    return { ...api(() => snapshot),
      async commit() { if (closed) throw new Error('transaction closed'); state = snapshot; closed = true },
      async rollback() { closed = true } }
  }
  db.dump = () => clone(state)
  return db
}

module.exports = { createMemoryDb }
