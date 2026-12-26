# 西南交大空间预约系统

一个覆盖 **教室租借** 与 **图书馆座位预约** 双场景的微信小程序，基于微信云开发（云函数 + 云数据库）。
面向师生：学生在线申请教室或预约座位，管理员审核、管理数据、查看统计。

---

## 功能

### 学生端
- **微信登录**：头像昵称授权，`openid` 由服务端获取，绑定学号（8–12 位数字）
- **教室租借**：三步向导（选时间 → 选教室 → 填事由），讲次强制连续；`searchAvailableClassrooms` 按容量贴合度 / 收藏 / 历史使用智能排序
- **我的申请**：状态筛选、详情、取消；审核通过后 2 小时内可被撤回
- **教室签到**：讲次开始前 30 分钟至结束后 20 分钟内可签到（手动 / 扫码 / 定位）
- **座位预约**：今天 / 明天 × 13 讲次，楼层 → 区域 → 座位三级筛选
- **我的预约**：查看、取消
- **通知中心**：未读角标、分页、标记已读

### 管理端
- **仪表盘**：统计卡片、30 天申请趋势、教室占用热力图
- **审核**：待审核列表、详情、批准 / 拒绝、替代教室推荐、2 小时内撤回审核
- **通知中心**：管理员通知
- **用户管理**：分页用户列表、搜索、黑名单操作
- **数据管理**：教室 / 课表 / 座位批量导入、初始化测试数据、统计校验

### 定时任务
| 函数 | 频率 | 作用 |
|---|---|---|
| `dailyReset` | 每天 01:00 | 周轮转、过期申请状态流转（已完成 / 爽约）、爽约自动拉黑 |
| `dailySeatProgress` | 每天 00:00 | 座位矩阵日推 |
| `expireReservations` | 每 5 分钟 | 回收过期座位预约 |
| `processReviewNotifications` | 每 5 分钟 | 审核通过 2 小时后的撤回窗口关闭 |

---

## 技术架构

```
miniprogram/            小程序前端（原生 WXML/WXSS/JS）
  pages/                主包 12 页
  pages/admin/          管理端分包 7 页
  utils/                request / api / admin-api / auth / lectures / subscribe ...
cloudfunctions/         云函数 56 个
  _shared/              共享模块真源（date / auth / guard / course / subscribe / response / constants）
  <function>/           每个云函数目录（含所需共享模块的副本）
scripts/                开发与校验脚本
docs/                   设计文档、阶段说明、压测与验收材料
```

### 关键设计
- **身份**：业务云函数统一用 `cloud.getWXContext().OPENID`，不信任客户端传入的 openid；管理端用 `requireAdmin`（真实 openid 优先，兼容模式下回退到 `currentUserID`）
- **课表真源**：`Courses` 集合是唯一真源，教室的 5×13 状态矩阵（0 空闲 / 1 有课 / 2 已租）由它派生，派生时保留租借占用
- **并发安全**：教室审批、取消与撤回使用事务；座位预约使用用户讲次锁与版本号 CAS，并在建账失败时补偿
- **时间**：云函数运行在 UTC，所有日期计算走 `_shared/date.js`（北京时间）
- **节次时刻表**：唯一真源在 `_shared/constants.js`，前端镜像在 `miniprogram/utils/lectures.js`（13 节，来自官方校历）
- **通知**：一人一条文档（fan-out），兼容历史 `targetUsers` 数组

---

## 快速开始

### Cloud Studio 网页演示

Node.js 18 及以上，在项目根目录执行 `node web-demo/server.js`（或 `npm start`），打开 3000 端口。**不需要安装第三方依赖**。
Cloud Studio 已提供 `.vscode/preview.yml`，可从「运行」打开主预览端口。

学生演示账号 `student1` / `student2`，管理员 `admin1`，统一密码 `Demo123!`。
仅使用合成内存数据，重启后重置；通过适配层执行仓库中现有云函数，微信云数据库不受影响。
微信登录、订阅消息、扫码与定位仍在小程序中检查。详见 [系统运行说明](docs/系统运行说明_第二学期.md)。

### 微信小程序

1. 用微信开发者工具打开本项目（项目根目录需包含 `project.config.json`）
2. 确认云开发环境：`project.config.json` 中 `env.default.envId`
3. 上传云函数（右键 `cloudfunctions` → 上传并部署：云端安装依赖）
   - 2026-12-18 后 `sax@2` 与 Node.js 16 不兼容，可造成 `145 code exit unexpected`。
   - 所有函数显式固定 `sax: 1.8.1`，并保留 `overrides`；旧版云端安装器可能忽略单独的 `overrides`。
   - `wx-server-sdk` 原 `latest` 已固定为此次云端核实的 `4.0.2`。修改后必须重新安装云端依赖并部署。
   - 云环境套餐到期隔离也会使请求失败，部署前应确认环境可访问。
4. 按需配置云函数环境变量：

| 变量 | 作用 |
|---|---|
| `ALLOW_TEST_TOOLS=true` | 开启运维/测试工具（管理端「数据管理」页） |
| `REQUIRE_REAL_OPENID=true` | 管理员严格模式，只认真实 openid |
| `ALLOW_DEV_LOGIN=true` | （仅开发）允许 devOpenid 模拟登录 |
| `TMPL_REVIEW_RESULT` / `TMPL_SEAT_REMIND` / `TMPL_WAITLIST` | 订阅消息模板 ID |

5. 首次使用：用真实微信登录 → 在数据库 `Users` 中把自己那条记录的 `identity` 设为 `admin` → 即可通过登录页连点 Logo 3 次进入管理员登录

---

## 校验与压测

完整本地校验：`node scripts/verify.js`，覆盖共享模块、依赖、页面及基础断言与集成测试。
网页演示性能采样：`node scripts/perf-web-demo.js docs/test-results/web-performance.json`。
结果只代表本机 HTTP 与内存适配器，不代表微信云端或 Cloud Studio 的性能上限。
Cloud Studio部署验收：`node scripts/check-cloudstudio.js <实际预览地址> --exercise docs/test-results/cloudstudio-acceptance.json`。
仅对明确声明为合成演示模式的服务执行预约与取消测试；本次外网21项检查通过。

```bash
# 静态一致性
node scripts/check-requires.js          # 所有云函数的相对 require 可解析
node scripts/sync-shared.js --check     # 共享模块副本与真源一致
node scripts/check-pages.js             # 页面注册完整、跳转目标有效

# 回归测试（共 179 项断言）
node scripts/test-date.js               # 北京时间换算与座位矩阵（62）
node scripts/test-course.js             # 课表真源与派生矩阵（41）
node scripts/test-lectures.js           # 节次时刻表（42）
node scripts/test-loadtest.js           # 压测纯逻辑（34）
```

压测数据工厂（详见 `docs/数据规格说明书.md`）：

```bash
node scripts/gen-test-data.js           # 生成 450 教室 / 2000 用户 / 1.6 万条记录（固定种子）
node scripts/build-seed-package.js      # 打包进 cloudfunctions/bulkSeed/data/
# 上传 bulkSeed → 控制台调用 { action: 'clean' } → { action: 'run' } → { action: 'verify' }
```

并发压测：上传 `loadTest`（超时改 60 秒），调用 `{ action: 'run', scenario: 'classrooms', concurrency: 10, total: 50 }`。

---

## 文档

| 文档 | 内容 |
|---|---|
| [系统设计文档.md](docs/系统设计文档.md) | 架构与模块设计 |
| [数据库设计文档.md](docs/数据库设计文档.md) | 集合与字段说明 |
| [云函数API定义.md](docs/云函数API定义.md) | 云函数接口与鉴权约定 |
| [阶段改动说明](docs/第一阶段改动说明.md) · [第二阶段](docs/第二阶段改动说明.md) | 代码审查后的修复记录 |
| [验证与验收指南.md](docs/验证与验收指南.md) | 自动化检查与手工验收清单 |
| [数据规格说明书.md](docs/数据规格说明书.md) | 压测数据参数与分布 |
| [压测数据校验报告.md](docs/压测数据校验报告.md) | 数据导入后的 10 项校验 |
| [并发压测报告.md](docs/并发压测报告.md) | 压测方法与索引优化前后对比 |
| [内部试用启动包.md](docs/内部试用启动包.md) | 内部试用任务与台账 |
| [向老师汇报_阶段性总结.md](docs/向老师汇报_阶段性总结.md) | 阶段性汇报稿 |
| [项目清理清单.md](docs/项目清理清单.md) | 收尾清理记录 |

---

## 说明

- `docs/演示视频流程文档.md` 记录的是优化前版本，**已作废**，请以 `docs/演示计划与说明.md` 为准
- `待交材料/` 为课程提交材料（不入库）
- 部署前请确认每个云函数目录包含其所需的共享模块副本；改动 `_shared/` 后请运行 `node scripts/sync-shared.js` 再上传
