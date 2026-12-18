# IBR 失联实例摘除、删除清身份与源头防重名设计方案（R1.2）

> **状态**：**正式设计方案**（2026-12-04，经跨仓源码核验与全局评审定稿；待按分期执行代码修正与验证）。  
> **读者**：产品、研发、测试、运维。  
> **关联**：删除主流程与 R1 规范见 [`ibr-instance-delete-lifecycle.md`](./ibr-instance-delete-lifecycle.md)；身份与注册见 [`ibr-identity-registration.md`](./ibr-identity-registration.md)；栈组件见 [`ibr-stack-components.md`](./ibr-stack-components.md)。  
> **冲突口径**：与 [`ibr-instance-delete-lifecycle.md`](./ibr-instance-delete-lifecycle.md) §19（R1「删除必回退设备」）冲突时，**仅在本文限定的失联实例摘除场景内**以本文为准，其余场景仍按 R1 执行；与 §7「删后只清 `.registration_finish`、同一 uuid 自动重登」冲突时，以本文模块 B（常规删除联动清除设备身份）为准。

---

## 1. 背景与问题闭环

当前产品尚未上线，无历史包袱，适合一次性从源头收口现场已暴露的三类耦合痛点：

1. **出厂或失联实例在 SDNC 删不掉**：  
   设备恢复出厂或销毁后，`vrctl.agent` 停止使用旧 `uuid` 注册和上报，随后以新 `uuid` 重新登记（例如同管理 IP 下出现旧的已停止记录与新的运行中记录）。对旧 `uuid` 执行 R1 删除时，SDNC 推送快照并等待 `report_config_status=applied`，必然在 90 秒后超时报 `not_applied`（若无快照则直接 `409 no_snapshot`），导致列表长期残留死记录。
2. **常规删除后设备自动“复活”**：  
   当前常规 R1/R1.1 删除注销后，仅调用设备 `POST /api/public/registration/clear-finish` 删除 `.registration_finish`，刻意保留 `registervr.conf` 且主动触发 `pokeVrctlAgent()` 与 `kickManagementIpReport()`。设备在下一轮轮询立刻用原身份重新 `POST VR1/register`，造成“删了又报上来”或反复产生冗余记录。运维真实预期是：**删除实例 = 退网/作废，需人工在 Paas 侧重新标定身份后才可再次纳管**。
3. **重名实例混入与业务选择器选错**：  
   CSMCTL 的 `VR_CONTROLLER_DEVICE` 仅按 `uuid` 查重，未拦截重名；当平台存在同名但 `uuid` 不同的新旧实例时，SDNC 业务配置向导（SRv6、HA 组、IPsec 等）下拉仅按 `name + management_ip` 展示，极易将业务下发到已停止的旧 `uuid` 上。

---

## 2. 跨仓源码实证与旧设计修订说明

初稿曾设想「本地 SQLite 缓存 + `VR1.updateDate` / `VR1.createDate` + 连续 3 次读 VR2 非 `applied` + 区分同 IP 孤儿（15m）与长期失联（24h）」。经对照 `sdnc-console`、`csm-controller`、`ibr-controller`、`Paas-VRv2` 与设备侧 `vrctl.agent` 源码核验，发现三项核心事实导致初稿无法在现网正确闭环，正式方案作如下根本修订：

### 2.1 三项跨仓源码事实

1. **VR1 无 `createDate`/`updateDate`，且 `VR1.updateDate` 会被定时任务每秒刷新**：  
   - CSMCTL `GET /V2/ctcontrol/VR1/pagelist` 经 `VrServiceImpl.VrDeviceBeanToVO` 返回 `VrDeviceVo`（见 `csm-controller/.../bean/vo/VrDeviceVo.java` 与 `ibr-controller/.../bean/vo/VrDeviceVo.java`），**仅包含 `id`、`uuid`、`pool_id`、`pool_name`、`vm_id`、`mac`、`name`、`version`、`type`、`health_status`、`resourceIndicators`，不包含 `createDate` 与 `updateDate`**。  
   - 更关键的是，CSMCTL `VrHealthSchedule`（每 10 秒运行一次）遍历所有 `VrDeviceBean` 并调用 `VrDao.updateVrDeviceHealth`，该方法无条件执行 `bean.setUpdateDate(new Date())`。因此即便未来 `VrDeviceVo` 透出 `updateDate`，已 `OFFLINE` 的旧实例其 `VR1.updateDate` 依然永远停留在 10 秒内。  
   - **唯一权威的无上报时间源**：`VrHealthSchedule` 自身判定 `ONLINE`/`OFFLINE` 的依据是 **VR3**（`VrConfigAndStatusBean.updateDate`），设备断联或停报后 VR3 `updateDate` 不再刷新。  
   - **登记时间来源**：优先读取 `VR1.createDate`（若未来 CSMCTL 补透出），缺失时解析 `VR1.id`（MongoDB 24 位 hex `ObjectId` 前 8 位为插入时的 Unix 秒级时间戳）；`VrConfigAndStatusDao.updateVrSrv6` 采用整文档覆盖，不可信任 `VR3.createDate`。
2. **`VR2.report_config_status` 为静态字段，出厂后永久保留 `"applied"`**：  
   - `VrConfigDao` 中 `report_config_status` 仅在 SDNC 重新 `POST /V2/ctcontrol/VR2/VRConfig` 或设备上报状态时修改，设备恢复出厂或离线后 CSMCTL **不会清除**该字段。  
   - 若以“连续 3 次读 VR2 不为 `applied`”作为判定前提：有快照的出厂实例首删必先误入 R1、白等 90 秒超时才能进例外路径；无快照的出厂/失联实例则因永不改写 VR2 而**永久死锁删不掉**。且 `GET VR2/VRConfig` 只查 Mongo 静态表而不探活设备，连读 3 次（阻塞 4 秒）并无探测意义。
3. **本地 SQLite 缓存存在最高 5 分钟滞后与清表间隙**：  
   - `VRCacheService.syncAll()` 默认 5 分钟同步一次，且 `syncBasicCache` 采用非事务 `clear() + save()`。直接以本地缓存裁决不可逆删除，可能将刚恢复在线的设备误判为失联而误删。

### 2.2 业务模型简化：合并「孤儿」与「长期失联」

原方案通过“同管理 IP 存在登记更晚的运行中实例”推断“新老替代”，但实际场景中同管理 IP 后继者可能是其他角色的独立实例，且设备刚出厂尚未重新注册时并不存在“后继者”，导致该区分既脆弱又造成双套阈值（15 分钟 / 24 小时）与双套交互复杂度。

正式方案取消「孤儿 vs 长期失联」二元区分，统一收敛为**单一「失联实例摘除」路径**，并采用**设备口主动身份核验（0 等待快速通道）+ 实时 CSMCTL 静默老化兜底（默认 30 分钟）**。

---

## 3. 全链路闭环架构

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│                         IBR 全生命周期身份与删除闭环                           │
└──────────────────────────────────────────────────────────────────────────────┘

  [1. 设备接入与防重名（模块 C）]
      Paas-VRv2 保存身份 (POST /api/sys/register)
        ├─ 若 CSMCTL 可达 → 预检 GET /V2/vrcontrol/VR1/check-name（3s 超时）
        │                    冲突即秒级 409 拦截提示；不可达不阻塞离线预配
        └─ 写盘 → agent POST /V2/vrcontrol/VR1/register
                     └─ CSMCTL VrInServiceImpl.register 强制校验 name 唯一（trim + 忽略大小写）
                        不同 uuid 重名 → 拒绝注册并返回占用方 uuid

  [2. 业务配置选择（模块 D）]
      SDNC 业务向导（SRv6 / HA / IPsec / ACL / NAT）
        ├─ 新建业务：过滤或禁选 health_status = stopped 的实例
        └─ 编辑存量：保留已绑定旧 uuid（标注「已停止」）以便解绑；同名补短 uuid 区分

  [3. 实例删除统一入口（DELETE /api/vr-instances/:uuid）]
      ├─ 先决门闩：listVrInstanceBinders(uuid) 非空 → 409 binders（永优先）
      │
      ├─ 常规路径（模块 B：有快照 R1 / 从未配置 R1.1）
      │    ├─ R1：快照 POST → 等 applied（≤90s）→ 注销 CSMCTL → 清平台 SQLite
      │    ├─ R1.1：注销 CSMCTL → 清平台 SQLite
      │    └─ 联动清除设备身份：POST http://<mgmtIp>:3000/api/public/registration/reset-identity
      │         └─ 先写空 registervr.conf → 删 .registration_finish & 缓存 → poke agent
      │            （不补报 managementIp，设备停留在 OFFLINE 待人工重新标定）
      │
      └─ 失联摘除路径（模块 A：R1.2 统一例外，不碰设备配置）
           ├─ 实时拉取 CSMCTL VR1 + VR3（失败 → 503 device_read）
           ├─ 条件 1：实时 VR1 health_status 归一为 stopped
           ├─ 条件 2a（快速通道）：调设备 GET /api/public/registration/identity-status（2s）
           │    ├─ 可达且本机 uuid 为空或 != 目标 uuid → 实锤已出厂/换身份，0 等待放行
           │    └─ 可达且本机 uuid == 目标 uuid → 标记 same_identity_alive（阈值内保护，超时回落 2b）
           ├─ 条件 2b（统一静默兜底）：实时 VR3 updateDate 静默 ≥ 阈值（默认 30 分钟）→ 放行 quiet_timeout
           └─ 摘除动作：后端复判 → unregisterVrFromCsm → cleanupVrPlatformRows → 审计
                        （不下发、不等 applied、绝对不调用设备清身份接口）
```

---

## 4. 模块 A：失联实例统一强制摘除（R1.2）

### 4.1 判定规则与保守失败原则

只有唯一后端判定入口 `detectOfflineRemovableInstance`（不信任前端声明）。

#### 前置条件

- **业务引用门闩**：`listVrInstanceBinders(uuid)` 必须为空；存在任何 SRv6 / HA / IPsec 引用一律返回 `409 binders`，绝不进入失联判定。

#### 实时判定步骤

1. **实时拉取 CSMCTL 数据**：  
   直接并发调用 `fetchAllVR1RowsFromCsm` 与 `fetchAllVR3RowsFromCsm`（不依赖可能滞后 5 分钟的本地 SQLite `VRCacheBasic`/`VRCacheExtended`）。任一接口发生传输错误或业务错误（`bizError`），立即抛出 `503 device_read`（保守失败）。
2. **检查实时健康状态**：  
   - 在实时 VR1 中查找目标 `uuid`：若不存在，直接返回不可判定（按原路径处理）。  
   - 按统一口径归一化 `health_status` / `healthStatus` / `status`：  
     - 运行中：`healthy` / `running` / `ok` / `online` / `active`  
     - 警告：`warning` / `degraded`  
     - 停止：`error` / `failed` / `unhealthy` / `offline` / `stopped`  
     - 其他：未知  
   - **仅当归一结果为 `stopped` 时继续**；运行中、警告、未知状态一律不放行。
3. **设备口主动身份核验（0 等待快速通道与阈值内活机保护）**：  
   从本地 `VRConfig`（及 `VRCacheDevice`）读取该实例记录的 `managementIp`。若存在且有效，向设备发出只读探测：  
   `GET http://<managementIp>:3000/api/public/registration/identity-status`（携带 `X-SDNC-North-Key`，超时 `2000ms`）：
   - **设备可达且返回有效 JSON**：
     - 若设备本机 `uuid` 为空串或 `!== targetUuid`：**100% 实锤该设备已恢复出厂或已切换为新身份** → **0 等待立即放行**，判定结论 `offlineReason = 'identity_replaced'`，不再要求等待静默时长，也不依赖 VR3 `updateDate`。
     - 若设备本机 `uuid === targetUuid`：记录 `deviceIdentityCheck = 'same_identity_alive'` 并**继续进入第 4 步静默老化判定**（在静默阈值内保护刚重启/仅监控异常的活机不误删；但当 `vbras` 或 `agent` 长期停服而 PaaS `:3000` 仍存活时，超过静默阈值后不再永久死锁）。
   - **设备不可达 / 超时 / 返回 404（旧版 Paas 未升级）/ 无 `managementIp`**：  
     记录探测状态（`unreachable` / `no_mgmt_ip` / `unsupported`），顺延进入第 4 步静默老化判定。
4. **统一静默老化兜底**：  
   - 从实时 VR3 行查找目标 `uuid` 的 `updateDate`（或 `update_time`），经 `parseVrTimestampMs` 规范化解析（兼容 `+0000` 无冒号时区偏移、无偏移按 UTC、数字毫秒、数字字符串、`{ $date }`）。
   - **保守失败**：VR3 记录缺失、或 `updateDate` 缺失/无法解析，一律返回不可判定（不放行强删；`same_identity_alive` 同样不放行）。
   - 计算 `quietMinutes = Math.max(0, Math.floor((nowMs - updateMs) / 60_000))`。
   - 仅当 `quietMinutes >= offlineQuietMinutes`（默认 **30 分钟**）时放行，判定结论 `offlineReason = 'quiet_timeout'`（此时若先前探测为 `same_identity_alive`，仍保留 `deviceIdentityCheck = 'same_identity_alive'` 供审计与弹窗区分提示，但依然严格禁止触碰设备配置/身份）。
5. **废除项**：  
   - 不再读取 `VR2/VRConfig`、不再执行连续 3 次轮询等待 4 秒。  
   - 不再保留「同 IP 孤儿 vs 24h 长期失联」分支逻辑。

### 4.2 删除执行与绝对禁止动作

用户二次确认提交 `forceOfflineRemove: true` 后：

1. 先检查 `binders`，非空则 `409 binders`。
2. 后端**必须重新执行** `detectOfflineRemovableInstance`（含实时拉取 CSMCTL）：
   - 不成立（含设备已恢复在线、静默不足阈值（含设备仍是同 `uuid` 且未超阈值）、VR3 时间缺失等）→ 返回 **`409`**，`reason: 'not_offline_removable'`。
3. 判定成立 → 执行 `unregisterVrFromCsm(uuid)`（`already_gone` 视同成功，失败抛 `502 csm_update`）→ 执行 `cleanupVrPlatformRows(uuid)`（清理 `ACLRule`、`ACLGroupBinding`、`ACLGroup`、`NATStaticMapping`、`NATAddressGroup`、`VRConfig`、`VRCacheBasic`、`VRCacheExtended`、`VRCacheDevice`）。
4. **绝对禁止**：
   - 不调用 `updateVRConfig` 下发任何配置，不等待 `applied`。
   - **绝对不调用设备清身份 / clear-finish 接口**：`identity_replaced` 场景下同管理 IP 已跑着新身份实例，虽有设备端 `uuid` 校验兜底，但调用方仍应从流程上禁止触碰设备，且单测源码断言继续守卫。

### 4.3 配置项与上下限钳制

落点：`backend/src/config/systemSettings.ts`

| 配置键 | 默认值 | 后端钳制区间 | 说明 |
| --- | --- | --- | --- |
| `ibr.offline_remove.quiet_minutes` | `30` | `[5, 43200]`（5 分钟 ~ 30 天） | 失联实例静默老化分钟阈值；强钳制下限 5 分钟，高于 CSMCTL 2 分钟离线判定周期，防止重启/闪断误删 |

*(移除原初稿中的 `ibr.orphan.quiet_minutes`、`ibr.orphan.lost_quiet_hours`、`ibr.orphan.vr2_retries`。)*

### 4.4 接口契约与审计

1. **预览接口 `GET /api/vr-instances/:uuid/delete-preview`**：  
   在现有字段外新增/调整：
   - `offlineRemovable?: boolean`
   - `offlineReason?: 'identity_replaced' | 'quiet_timeout' | null`
   - `deviceIdentityCheck?: 'replaced' | 'same_identity_alive' | 'unreachable' | 'no_mgmt_ip' | 'unsupported' | null`
   - `quietMinutes?: number | null`
   - `targetCreateDate?: unknown`（优先实时 `VR1.createDate`，缺失时由 `VR1.id` Mongo ObjectId 解析）
   - `vr3UpdateDate?: unknown`
   - `offlineBlockedBySameIdentity?: boolean`（仅当 `!offlineRemovable && deviceIdentityCheck === 'same_identity_alive'` 时为 `true`，供前端在阈值内拦截并提示「设备仍以当前身份运行且尚未达失联静默阈值，暂不可强制移除」）
2. **删除接口 `DELETE /api/vr-instances/:uuid`**：  
   - body 新增 `forceOfflineRemove?: boolean`。
   - `VrInstanceDeleteReason` 新增 `'not_offline_removable'`（替换原 `'not_orphan'`）。
   - 返回体包含 `deviceReverted: false`、`registrationFinishCleared: false`、`offlineReason`、`quietMinutes`、`thresholds`。
3. **审计日志（`backend/src/routes/sdn/vrInstances.ts`）**：  
   - 成功移除：action 记为 `'IBR Offline Instance Removed'`，details JSON 记录 `{ uuid, offlineReason, deviceIdentityCheck, vr3UpdateDate, quietMinutes, thresholdMinutes, forceOfflineRemove: true }`（`thresholdMinutes` 取自当次判定返回快照，不事后重读配置）。
   - `forceOfflineRemove: true` 被后端拒绝（`409 not_offline_removable`）：同样记录失败审计（`success=false`），便于溯源。

### 4.5 前端交互（`DeleteVrInstanceModal.tsx`）与代码收敛

1. **防同名误删的显式标识**：  
   弹窗顶部始终展示目标实例的 **名称 + `uuid` + 登记时间**（若可取得），避免同名实例列表下点错行。
2. **统一时间格式化**：  
   前端 `fmtDate` 复用与后端一致的 ISO 偏移规范化（处理 `+0000` 与纯数字毫秒字符串），避免跨浏览器解析为 `—`。
3. **两步确认与文案分支**（不出现「快照」「applied」「注销」等内部词）：
   - `offlineReason === 'identity_replaced'`：  
     - 第一步（「继续」）：说明「检测到该设备已恢复出厂或更换身份，当前平台记录已失效。确认后仅移除平台记录，不会影响设备当前运行。」  
     - 第二步（「确认移除」）：二次确认提交 `forceOfflineRemove: true`。
   - `offlineReason === 'quiet_timeout'`：  
     - 第一步（「继续」）：说明「该实例已失联（`quietMinutes` 分钟无上报），平台无法确认设备状态。确认后仅移除平台记录，不会清理设备配置；若设备日后带原身份重新连入，需先在设备侧重置或按当前规则重新纳管。」（当 `deviceIdentityCheck === 'same_identity_alive'` 时提示「设备管理口仍保留原身份，可能为数据面或代理已长期停止」。）  
     - 第二步（「确认移除」）：二次确认提交 `forceOfflineRemove: true`。
   - `offlineBlockedBySameIdentity === true`（优先于 `hasSnapshot` / `neverConfigured` 判断，防止有快照的停机实例误走 90 秒 R1 超时）：给出明确提示「设备当前仍以该身份运行（仅控制面健康上报异常，且尚未达到失联静默阈值），为防止数据面配置残留，暂不允许强制移除。」并禁用删除提交。
4. **成功提示修正**：  
   - 当走 `offlineRemovable` 分支删除成功时，前端直接弹出 `message.success('已移除平台记录')`（不再因 `registrationFinishCleared=false` 误弹 8 秒黄色 warning）。
   - 提交返回 `409 not_offline_removable` 时，提示「实例状态已变化，请刷新后重试」并触发重新拉取预览。
5. **消除前端重复 API 定义**：  
   `frontend/src/services/vrInstanceDeleteApi.ts` 为预览/删除类型与函数的单一权威定义；`frontend/src/services/virtualRouterApi.ts` 改为直接 re-export，不保留两份重复实现。

---

## 5. 模块 B：常规删除联动清除设备本地身份

### 5.1 触发边界

- **仅适用于常规删除**：
  - 有快照（R1）：`updateVRConfig(快照)` → `waitUntilApplied` 成功 → `unregisterVrFromCsm` → `cleanupVrPlatformRows` → **调用设备清身份**。
  - 从未配置且 VR2 业务为空（R1.1）：`unregisterVrFromCsm` → `cleanupVrPlatformRows` → **调用设备清身份**。
- **不适用**：模块 A（失联摘除）**绝对不调用**。

### 5.2 设备侧改造（`Paas-VRv2` + 同步 `sdnc-console/ibr-local-web`）

在 `Paas-VRv2/server/src/routes/publicRegistrationRoutes.ts`（挂于 `/api/public/registration`，受 `X-SDNC-North-Key` 保护）：

1. **新增只读核验接口 `GET /api/public/registration/identity-status`**（供模块 A 0 等待快速通道使用）：
   - 返回：`{ ok: true, uuid: localIdentity.uuid.trim(), name: localIdentity.name.trim(), registration_status: isAgentRegistrationOnline(paths) ? 'ONLINE' : 'OFFLINE' }`。
2. **新增/升级清身份接口 `POST /api/public/registration/reset-identity`**：
   - 请求体：`{ uuid: string }`（必填）。
   - **身份防误伤校验**：读取本机 `registervr.conf` 的 `uuid`，若本机 `uuid` 为空或 `!== req.body.uuid` → 返回 `409`，不修改任何文件。
   - **严格执行顺序**（复刻 `nicAttachLifecycle.ts` 中 `resetFactoryDeviceIdentity` 的安全顺序）：
     1. 先将 `FACTORY_REGISTER_VR_TEMPLATE`（8 字段齐全，`uuid`/`name`/`vm_id`/`mac`/`pool_id`/`pool_name` 均为空串，`type="VR"`、`version="V1.0"`）写入 `registervr.conf`；若写盘失败直接 500 返回，**不删除** `.registration_finish`，防止残留旧身份被 agent 重新注册。
     2. 写空成功后，删除 `.registration_finish`、清理 agent checksum 与 download 缓存。
     3. 唤醒 `pokeVrctlAgent()` 与 `pokeMonitoringAgent()`，使内存尽快同步为空身份并停止继续用旧 `uuid` 拉配置/报 VR3。
     4. 再次清理 agent 下载缓存，调用 `invalidateManagementIpReportCache()`。
   - **关键禁止**：**绝对不调用 `kickManagementIpReport()`**（`registervr.conf` 已为空，且不能再向 SDNC 写回无效管理口记录）。
   - 为平滑过渡，旧路径 `POST /api/public/registration/clear-finish` 可作为别名或一并迁移（由于系统未上线且两仓同步发布，推荐统一切换为 `reset-identity`，同时清理旧注释中“保留 registervr.conf 以便重登”的语义）。

### 5.3 SDNC 侧与前端交互调整

1. `ibrLocalWebClient.ts`：新增 `getRegistrationIdentityStatus(managementIp)` 与 `resetRegistrationIdentity(managementIp, uuid)`。
2. `vrInstanceDeleteService.ts`：`unregisterAndCleanupPlatform` 在清完 SQLite 后调用 `resetRegistrationIdentity`（替代原先只清 finish）。
3. `DeleteVrInstanceModal.tsx`：
   - 常规删除预览不再展示「删除后设备可能再次出现在列表中，请用登记时间区分」（`REAPPEAR_HINT`）；改为提示「删除后将清除设备注册身份，如需重新纳管请在设备端重新配置身份」。
   - 成功且设备身份已清除：`message.success('已删除，并已清除设备本地注册身份')`。
   - 平台已删但设备不可达或清身份失败：`message.warning('平台记录已删除，但未能清除设备本地身份，请到设备侧重置，否则设备可能以原身份重新注册')`。

---

## 6. 模块 C：源头防重名（CSMCTL + Paas-VRv2）

### 6.1 唯一性口径

- **校验范围**：CSMCTL `VR_CONTROLLER_DEVICE` 集合中全部实例（含 `ONLINE` 与 `OFFLINE`）。
- **判重键**：对 `name` 做 `trim()` 后**忽略大小写**比对；空名称按 `@NotBlank` 拦截。
- **放行条件**：同一 `uuid` 自身更新或改回原名放行；不同 `uuid` 占用同一 `name` 一律拦截。
- **与模块 A 的无死锁保障**：  
  - 设备在 Paas 恢复出厂后想沿用原名重注册：先在 SDNC 删除旧节点——因模块 A 有设备口核验 0 等待快速通道，可直接秒删旧节点并释放名称，随后原名注册一次通过。  
  - 若旧设备管理口已不可达、在 30 分钟静默老化期内急需重建，提示用户临时改名或等待老化后删除旧节点，不会形成永久死锁。

### 6.2 CSMCTL 改造（`csm-controller` + 同步 `sdnc-console/ibr-controller`）

1. **`VrDao.java`**：  
   新增 `findByNameIgnoreCase(String name)`（使用精确转义正则 `^<escaped>$` + `i` 修饰符，或在写入/查询时做规范化匹配并过滤空串）。
2. **`VrInServiceImpl.java`**：  
   `register(...)` 在新增或更新前校验：若存在另一条 `uuid != bean.getUuid()` 且同名（trim + ignoreCase）的记录，拒绝注册，抛出明确的 `ServiceException`（返回业务错误码 + 中文提示，包含冲突实例的 `uuid` 与当前状态）。
3. **`InVrController.java` + `VrInService.java`**：  
   新增轻量南向预检接口 `GET /V2/vrcontrol/VR1/check-name?name=...&uuid=...`（同走南向 HMAC 鉴权路径），返回 `{ available: boolean, conflictUuid?: string, conflictHealthStatus?: string }`，供 Paas-VRv2 保存前即时校验。

### 6.3 Paas-VRv2 改造（`Paas-VRv2` + 同步 `sdnc-console/ibr-local-web`）

1. **`POST /api/sys/register`**（`server/src/routes/api/configSysRoutes.ts`）：  
   - 在写盘前校验提交的 `name`（结构化 `identity` 路径与整文件 `content` 路径均需校验）：  
   - 若本机已配置 `sdnc_csmctl_address`（且有效），向 CSMCTL 发起 `GET /V2/vrcontrol/VR1/check-name`（经 `/api/sign` 签名，超时 `3000ms`）：  
     - 返回冲突（`available === false`）→ **直接返回 HTTP 409**，告知「实例名称已被其他设备（UUID: xxx）占用，请更换名称或先在 SDN Console 删除旧实例」，不落盘、不删 `.registration_finish`、不让用户傻等 45 秒轮询超时。  
     - CSMCTL 不可达 / 超时 → **不阻断离线预配置**，允许先写盘并附带提示「当前无法连接控制器校验重名，将在联网注册时由控制器校验」，后续由 CSMCTL `register` 兜底拦截。
2. **`DeviceServicePage.tsx`**：  
   收到 409 冲突错误时直接展示明确错误提示并停留在表单编辑态，方便运维立即改名保存。

---

## 7. 模块 D：SDNC 业务配置选择器防选错兜底

1. **主列表不做名称去重隐藏**：  
   `GET /api/vr-instances` 与 IBR 实例列表页继续展示所有实例（含 `stopped` 旧行），确保管理员始终能看见并手动摘除残留记录。
2. **业务配置选择器过滤与标注**：  
   覆盖所有“选 IBR 设备做业务配置”的前端选择器（**SRv6 隧道向导、HA 组向导、IPsec VPN、ACL、NAT** 等使用 `loadIbrVrCatalog` / VR 下拉的页面）：
   - **新建模式**：过滤掉（或禁用且排至末尾标注 `[已停止]`）`health_status` 归一为 `stopped` 的实例，防止误选已下线旧节点。
   - **编辑模式**：若存量配置已经绑定了某个目前处于 `stopped` 状态的 `uuid`，选项中**必须保留该已选项**并标注 `[已停止]`，保证详情回显与解绑/删除操作正常进行，不得因过滤导致下拉框退化显示裸 `uuid`。
   - **偶发同名兜底**：当同一选择器列表中出现两个以上同名实例时，在展示文案中自动追加短 `uuid`（如前/后 6 位）及角色/管理 IP，消除歧义。

---

## 8. 跨仓影响面、分期落地顺序与仓库同步纪律

### 8.1 跨仓影响面清单

| 仓库 | 主要改动点 |
| --- | --- |
| **`Paas-VRv2`** | `publicRegistrationRoutes.ts`（`GET /identity-status`、`POST /reset-identity`）；`configSysRoutes.ts`（`POST /api/sys/register` 重名预检）；`DeviceServicePage.tsx`（409 冲突提示）；相关 selftest |
| **`csm-controller`** | `VrDao.java`、`VrInService.java`、`VrInServiceImpl.java`、`InVrController.java`（`register` 防重名 + `GET /VR1/check-name` 预检接口） |
| **`sdnc-console`** | `backend/src/services/vrouter/vrInstanceDeleteService.ts`（模块 A 统一失联判定 + 模块 B 联动清身份）；`ibrLocalWebClient.ts`；`systemSettings.ts`；`routes/sdn/vrInstances.ts`；`DeleteVrInstanceModal.tsx`；`vrInstanceDeleteApi.ts` / `virtualRouterApi.ts`；业务选择器（SRv6/HA/IPsec/ACL/NAT）；单测与 `tests/e2e-manifest.cjs` |
| **镜像目录同步** | `sdnc-console/ibr-local-web/` 须同步 `Paas-VRv2` 改动；`sdnc-console/ibr-controller/` 须同步 `csm-controller` 改动 |

### 8.2 分期落地顺序

1. **Phase 1：模块 A（失联统一摘除）+ 模块 B（常规删除联动清设备身份）**  
   - 先落 `Paas-VRv2` 的 `GET /identity-status` 与 `POST /reset-identity` 并同步到 `sdnc-console/ibr-local-web/`；  
   - 再落 `sdnc-console` 后端/前端按正式方案重构当前工作区 R1.2 代码、补全 P1/P2 修复与单测。
2. **Phase 2：模块 C（源头防重名）**  
   - 先落 `csm-controller` 的 `register` 唯一性拦截与 `check-name` 预检并同步到 `sdnc-console/ibr-controller/`；  
   - 再落 `Paas-VRv2` 保存身份前置校验与前端提示并同步到 `sdnc-console/ibr-local-web/`。
3. **Phase 3：模块 D（SDNC 业务选择器兜底）**  
   - 统一梳理并改造 SRv6、HA 组、IPsec、ACL、NAT 选择器及对应前端单测。

---

## 9. 验收清单

### 9.1 自动化测试

1. **SDNC 后端（`vrInstanceDeleteService.test.ts`、`vrInstances` 路由测试、`deleteRevertFlags.test.ts`）**：
   - `identity_replaced`：实时 VR1 `stopped`，设备 `identity-status` 返回空 `uuid` 或不同 `uuid` → 0 分钟即允许摘除；断言不 POST VR2、不调 `reset-identity`、`unregisterVrFromCsm` 与 `cleanupVrPlatformRows` 被执行。
   - `same_identity_alive`：实时 VR1 `stopped`，设备 `identity-status` 返回同 `uuid`：当静默未达 30 分钟或 VR3 时间缺失时不可摘除（`offlineBlockedBySameIdentity: true`，`forceOfflineRemove: true` 抛 `409 not_offline_removable`）；当静默 ≥ 30 分钟时放行 `quiet_timeout` 摘除（保留 `deviceIdentityCheck: 'same_identity_alive'`，`offlineBlockedBySameIdentity: false`）。
   - `quiet_timeout`：设备不可达、无 `managementIp` 或同身份已达静默阈值，实时 VR3 `updateDate` 距今 ≥ 30 分钟 → 允许摘除；不足 30 分钟 → 不可摘除。
   - 边界与保守失败：实时 VR1/VR3 拉取失败 → `503 device_read`；VR3 `updateDate` 缺失或不可解析 → 保守不判定；`warning`/`unknown` 状态 → 不判定；仍有 `binders` → `409 binders` 优先。
   - 常规删除联动：R1 与 R1.1 成功删除时调用 `resetRegistrationIdentity`；设备不可达时平台仍成功删除并返回提示字段。
   - 时间格式与配置钳制：测试 `+0000`、无偏移 UTC、数字毫秒、Mongo ObjectId 兜底；测试 `ibr.offline_remove.quiet_minutes` 下限钳制（`< 5` 钳制为 `5`）。
   - `previewVrInstanceDelete` 注入可控时钟并**真实断言** `offlineRemovable`、`offlineReason`、`deviceIdentityCheck`、`quietMinutes`。
   - 路由与审计：`DELETE /api/vr-instances/:uuid` 成功与 409 拒绝均写入审计日志且字段完整；`deleteRevertFlags.test.ts` 继续禁止 `revertDevice`/`skipRevert`/`onlyPlatform` 等通用开关。
2. **Paas-VRv2**：
   - `GET /identity-status`、`POST /reset-identity`（uuid 匹配清空、不匹配 409、写盘失败不删 finish、不调 `kickManagementIpReport`）单测。
   - `POST /api/sys/register` 调用 `check-name` 冲突返回 409、CSMCTL 不可达降级放行单测。
3. **CSMCTL**：
   - `register` 同 `uuid` 更新放行、不同 `uuid` 同名（含大小写/首尾空格变体）拒绝；`GET /V2/vrcontrol/VR1/check-name` 返回正确。
4. **SDNC 前端**：
   - `DeleteVrInstanceModal.tsx` 展示目标 `uuid` 与登记时间、两步确认、成功弹绿提示、`409 not_offline_removable` 重拉预览、`fmtDate` 解析 `+0000` 与纯数字毫秒。
   - 业务选择器新建屏蔽 `stopped`、编辑保留已绑旧项。

### 9.2 实验室端到端验收

1. **常规删除清身份**：删除一台在线 IBR 实例 → 等待设备回退 `applied` 并注销 → 确认设备 `/usr/local/src/vrconf/registervr.conf` 已回到空模板、`.registration_finish` 已删除、30s 后设备不再自动重报回 SDNC 列表。
2. **出厂残留 0 等待摘除**：在 Paas 侧执行恢复出厂或手动重置身份后，在 SDNC 对旧实例发起删除 → 触发 `identity_replaced` 0 等待两步确认移除；随后以相同名称重新标定身份注册成功。
3. **停机/断网失联老化摘除**：关闭设备或断网超过 30 分钟 → 在 SDNC 触发 `quiet_timeout` 两步确认移除成功。
4. **在线重名拦截**：设备 A 已注册名称 `vr-ce1`；在设备 B 的 Paas「接入与身份」填入 `vr-ce1` 保存 → 立即被提示名称已被占用（409）；直接调 CSMCTL `VR1/register` 同样被拒。
5. **业务选择器**：列表存在 `stopped` 旧行时，新建 SRv6 隧道或 HA 组下拉中不可误选该旧行；已绑旧行的存量业务编辑页仍可正常展示与解绑。

---

## 10. 明确不要

- **不要**把 `forceOfflineRemove` 做成通用「仅删平台」开关，或允许前端绕过后端判定。
- **不要**用本地 SQLite `VRCacheBasic`/`VRCacheExtended` 替代实时 CSMCTL 查询来做不可逆删除裁决。
- **不要**用 `VR1.updateDate` 判断设备失联时长（会被 `VrHealthSchedule` 每 10 秒覆盖），也不要用 `VR2.report_config_status === 'applied'` 阻断失联摘除。
- **不要**在失联摘除路径调用设备 `reset-identity` / `clear-finish`，也不要在 `reset-identity` 里调用 `kickManagementIpReport()`。
- **不要**把 `ibr.offline_remove.quiet_minutes` 下限放开到小于 5 分钟（必须高于 CSMCTL 2 分钟离线判定周期，避免正常重启/闪断误删）。
- **不要**在 `/api/vr-instances` 主列表隐藏同名或 `stopped` 实例（否则管理员无法看到并清理残留记录）。
- **不要**因本方案放宽 SRv6 隧道删除、HA 解散、IPsec 删除的回退规则。

---

## 11. 修订记录

| 日期 | 说明 |
| --- | --- |
| 2026-12-04 | 初稿：区分同 IP 孤儿（15 分钟）与长期失联（24 小时），基于本地缓存 + VR1 字段 + VR2 三次读盘判定 |
| 2026-12-04 | **正式定稿**：经跨仓源码核验与全局评审，推翻 VR1 时间源与 VR2 `applied` 假定；合并「孤儿/长期失联」为统一失联实例摘除（实时 VR1/VR3 + 设备口核验 0 等待快速通道 + 30 分钟短老化兜底）；补齐常规删除联动清设备身份（模块 B）、CSMCTL+Paas 源头防重名（模块 C）与业务选择器防选错兜底（模块 D） |
| 2026-12-18 | **方案 A 口径修订**：修复设备 PaaS `:3000` 存活但 `vbras`/agent 长期停服时 `same_identity_alive` 永久阻断强删及前端 `hasSnapshot` 掩盖拦截分支导致误等 90 秒超时问题——同 `uuid` 仅在静默阈值内保护活机，超时后统一回落 `quiet_timeout` 放行；前端将 `offlineBlockedBySameIdentity` 提升至 `hasSnapshot` / `neverConfigured` 之前拦截 |
