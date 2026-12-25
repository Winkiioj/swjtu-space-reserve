const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { createRuntime } = require('./lib/runtime')
const { accounts, createSeed } = require('./lib/seed')

function createDemoServer() {
  const runtime = createRuntime(createSeed())
  const sessions = new Map()
  const publicDir = path.join(__dirname, 'public')
  const publicUser = account => ({ account: account.account, userID: account.userID,
    userName: account.userName, identity: account.identity })
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self' https://*.cloudstudio.net https://cloudstudio.net")
    const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)) }
    try {
      const url = new URL(req.url, 'http://localhost')
      if (req.method === 'GET' && url.pathname === '/health') return json(200, { status: 'ok', mode: 'course-demo', cloudConnected: false })
      if (req.method === 'GET' && url.pathname === '/api/config') return json(200, {
        lectures: require('../cloudfunctions/seat-shared/seatConstants').LECTURE_TIMES
      })
      const token = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('demo_session='))?.slice(13)
      const session = sessions.get(token)
      const account = session && session.expires > Date.now() ? session.account : null
      if (req.method === 'GET' && url.pathname === '/api/session') return json(200, { user: account ? publicUser(account) : null })
      if (req.method === 'POST') {
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return json(403, { message: '来源不匹配' })
        if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(415, { message: '请使用 JSON 请求' })
        let raw = ''
        for await (const chunk of req) {
          raw += chunk
          if (Buffer.byteLength(raw) > 65536) return json(413, { message: '请求过大' })
        }
        const body = JSON.parse(raw || '{}')
        if (url.pathname === '/api/login') {
          const found = accounts.find(a => a.account === body.account && a.password === body.password)
          if (!found) return json(401, { message: '演示账号或密码错误' })
          // 只保存合成演示身份。真实微信身份完全由微信云端校验。
          const id = randomBytes(24).toString('hex')
          if (token) sessions.delete(token)
          for (const [key, value] of sessions) if (value.expires <= Date.now()) sessions.delete(key)
          if (sessions.size > 500) return json(429, { message: '演示会话过多，请稍后重试' })
          sessions.set(id, { account: found, expires: Date.now() + 8 * 3600000 })
          res.setHeader('Set-Cookie', `demo_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`)
          return json(200, { user: publicUser(found) })
        }
        if (url.pathname === '/api/logout') {
          sessions.delete(token)
          res.setHeader('Set-Cookie', 'demo_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0')
          return json(200, { ok: true })
        }
        if (url.pathname === '/api/call') {
          if (!account) return json(401, { code: 401, message: '请先登录演示账号' })
          if (typeof body.name !== 'string' || (body.data && (typeof body.data !== 'object' || Array.isArray(body.data)))) return json(400, { message: '参数格式错误' })
          const result = await runtime.invoke(body.name, { ...body.data, currentUserID: account.userID }, account.openid)
          return json(200, result)
        }
        return json(404, { message: '接口不存在' })
      }
      if (req.method !== 'GET') return json(405, { message: '不支持此方法' })
      const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/styles.css': ['styles.css', 'text/css'] }
      const target = files[url.pathname]
      if (!target) return json(404, { message: '页面不存在' })
      res.writeHead(200, { 'Content-Type': `${target[1]}; charset=utf-8` })
      fs.createReadStream(path.join(publicDir, target[0])).pipe(res)
    } catch (error) {
      console.error('演示请求失败:', error.message)
      if (!res.headersSent) json(error instanceof SyntaxError ? 400 : 500, { message: error instanceof SyntaxError ? 'JSON 格式错误' : '演示服务异常，请重试' })
    }
  })
  return { server, runtime }
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000
  createDemoServer().server.listen(port, '0.0.0.0', () => {
    console.log(`校园空间预约课程演示：http://localhost:${port}`)
    console.log('仅使用合成内存数据；服务重启后重置。微信云端数据不受影响。')
  })
}
module.exports = { createDemoServer }
