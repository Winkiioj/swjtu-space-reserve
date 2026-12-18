# 云函数 API 定义

> 本文档为**现行版本**（2026-12-18 清理后，共 **51** 个云函数）。
> 清理前的旧版本文档引用了已删除的 `getClassroomApplications`、`addToBlacklist`、`weeklyProgressTask` 等函数，已失效，现全部重写。

---

## 0. 公共约定

### 0.1 响应格式

所有业务云函数统一返回：

```json
{ "code": 0, "message": "success", "data": { ... } }
```

| code | 含义 |
|---:|---|
| 0 | 成功 |
| 400 | 参数缺失 / 校验失败 |
| 401 | 未获取到微信身份 |
| 403 | 无权限 / 黑名单 / 超出可预约范围 |
| 404 | 资源不存在 |
| 409 | 冲突（时段被占、学号已绑定、并发写冲突） |
| 500 | 服务端错误 |

前端 `utils/request.js` 对 `code !== 0` 统一弹提示；`code === 401` 会清登录态并跳登录页。

### 0.2 鉴权

- **学生端**：身份一律取自 `cloud.getWXContext().OPENID`，不信任客户端传入的 openid。
- **管理端**：`requireAdmin(db, currentUserID)` —— 先按真实 openid 查 `identity: 'admin'`；兼容模式下回退到客户端 `currentUserID`（`manager-login` 登录取的 `userID`）；设置环境变量 `REQUIRE_REAL_OPENID=true` 后只认真实 openid。
- **运维工具**：管理员 + 环境变量 `ALLOW_TEST_TOOLS=true`。
- 云开发控制台直接测试云函数时没有微信上下文，需显式传 `currentUserID`。

### 0.3 分页

统一用 `page`（1 起）/ `pageSize`（上限 50），返回 `{ data: [...], total, page, pageSize, hasMore }`。

### 0.4 共享模块

`_shared/` 是唯一真源，每个云函数目录持有其所需模块的副本（`node scripts/sync-shared.js` 同步）。
`date.js`（北京时间）、`auth.js`、`guard.js`、`course.js`、`subscribe.js`、`response.js`、`constants.js`（含 13 节时刻表）。

---

## 1. 学生端

| 函数 | 说明 |
|---|---|
| `wechatLogin` | 微信登录（唯一入口），用 `code` 换 openid，返回用户信息 |
| `bindStudentId` | 绑定学号/工号，认领 `openid` 为空的预置档案（已被绑定则 409） |
| `getUserInfo` | 获取当前用户信息 |
| `updateUserInfo` | 更新用户信息（字段白名单，不能改 `identity`） |
| `getUserStats` | 用户申请统计 |
| `getUserApplications` | 我的申请（分页 + 状态筛选） |
| `getApplicationDetail` | 申请详情 + 替代教室推荐 |
| `submitApplication` | 提交租赁申请（日期/周次/星期/讲次连续性/容量 80% 校验） |
| `cancelApplication` | 取消申请（事务，恢复教室占用） |
| `checkIn` | 教室签到（`manual` / `qrcode` / `geo`） |
| `searchAvailableClassrooms` | 查询可用教室（容量贴合 → 收藏 → 历史 → `_id` 排序） |
| `getAllClassrooms` | 全部教室列表 |
| `getClassroomDetail` | 教室详情 |
| `getClassroomStatus` | 教室周状态矩阵（5×13，0 空闲 / 1 有课 / 2 已租） |
| `getClassroomSchedule` | 教室课表 |
| `getUserSchedule` | 用户课表 |
| `toggleFavoriteClassroom` | 收藏 / 取消收藏教室 |
| `searchAvailableSeats` | 查询可用座位 |
| `getAreaSeats` | 某层座位列表 |
| `occupySeat` | 预约座位（事务；要求已绑定学号、未拉黑） |
| `cancelReservation` | 取消座位预约（已开始不可取消） |
| `getUserReservations` | 我的座位预约 |
| `getUserNotifications` | 通知列表（分页，兼容历史 `targetUsers` 数组） |
| `getUnreadNotificationCount` | 未读通知数 |
| `markNotificationRead` | 标记单条已读 |
| `markAllNotificationsRead` | 全部标记已读 |

---

## 2. 管理端

| 函数 | 说明 |
|---|---|
| `getPendingApplications` | 待审核列表 |
| `getReviewedApplications` | 已审核列表（默认全部；传 `onlyMine: true` 只看自己审批的） |
| `approveApplication` | 批准（事务占据教室；支持替代教室；时段冲突可转候补） |
| `rejectApplication` | 拒绝（需原因） |
| `revokeReview` | 撤回审核（通过后 2 小时内；释放占用前检查他人占用） |
| `getAllUsers` | 用户列表（分页，支持关键词搜索，不返回 openid） |
| `setUserBlacklist` | 设置 / 解除黑名单（管理员专享） |
| `getAdminStats` | 仪表盘统计 |
| `getAppTrends` | 近 30 天申请趋势 |
| `getHeatmapData` | 教室占用热力图 |
| `getUserByID` | 按 `userID` 查用户（管理员登录用） |
| `importClassrooms` | 批量导入教室 |
| `importCourses` | 批量导入课表（重算受影响教室矩阵） |
| `importSeats` | 批量导入座位 |
| `initTestClassrooms` | 初始化测试教室（管理端「数据管理」） |
| `initTestData` | 初始化测试用户与申请 |
| `initSeats` | 初始化 180 个测试座位 |
| `dataStats` | 数据概况与校验 |

---

## 3. 定时任务

| 函数 | 触发器 | 作用 |
|---|---|---|
| `dailyReset` | 每天 01:00 | 周轮转；过期申请流转（已完成 / 爽约）；爽约累计 3 次自动拉黑 |
| `dailySeatProgress` | 每天 00:00 | 座位矩阵日推 |
| `expireReservations` | 每 5 分钟 | 回收过期座位预约 |
| `processReviewNotifications` | 每 5 分钟 | 审核通过 2 小时后的撤回窗口关闭 |

---

## 4. 内部与压测

| 函数 | 说明 |
|---|---|
| `promoteWaitlist` | 候补晋升（由 `cancelApplication` / `revokeReview` 内部调用） |
| `bulkSeed` | 压测数据批量导入：`status` / `clean` / `trial` / `run` / `verify`，需 `ALLOW_TEST_TOOLS` 或 `confirm: 'SEED'` |
| `loadTest` | 云端只读并发压测（9 个场景），需 `ALLOW_TEST_TOOLS` 或 `confirm: 'LOAD'` |

---

## 5. 已删除的函数（收尾清理）

以下函数已无调用入口，于 2026-12-18 删除，文档中旧描述同步作废：

`batchCreateApps`、`batchImport`、`initUsers`、`resetDay`、`clearSeats`、`cleanupClassrooms`、`fixSeatMatrix`、`syncCourseMatrices`、`clearTestData`、`manageNoShow`

> 造数/重置能力由 `bulkSeed`（`clean` / `run` / `trial`）替代；管理端「数据管理」页仍使用 `initTestClassrooms`、`initTestData`、`initSeats`、`dataStats`、`importClassrooms`、`importCourses`。

---

## 6. 部署注意

1. **超时时间**：云函数超时在云开发控制台配置（`config.json` 的 `timeout` 不生效）。新建函数默认 3 秒，`bulkSeed` / `loadTest` 需手动改为 60 秒；审批这类多步写入建议不低于 20 秒。
2. **共享模块副本**：每个云函数目录必须包含其所需副本，改动 `_shared/` 后先运行 `node scripts/sync-shared.js` 再上传。
3. **package.json**：每个函数目录都必须有（声明 `wx-server-sdk`），否则云端报 `Cannot find module 'wx-server-sdk'`。
4. **删除云函数**：本地删除后需在控制台同步删除，否则云端仍可被调用。
