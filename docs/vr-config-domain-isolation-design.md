# VR 配置多业务域通用切片隔离分析与设计

> **适用范围**：SDNC · IBR 配置共享账本与统一下发网关（`SRv6`、`HA/VRRP`、`ACL`、`NAT`、`IPsec`）。  
> **关联文档**：[`ibr-vr-config-deploy.md`](./ibr-vr-config-deploy.md)、[`srv6-config-ledger-and-drift.md`](./srv6-config-ledger-and-drift.md)、[`ibr-ha-vrrp-health-and-rollback.md`](./ibr-ha-vrrp-health-and-rollback.md)、[`srv6-baseline-recompute.md`](./srv6-baseline-recompute.md)。  
> **生产边界（2026-12 现状）**：当前 SDNC 上 **SRv6 隧道** 与 **HA（VRRP）** 已投入生产使用；**ACL / NAT / IPsec** 尚处于未转生产状态。

---

## 1. 背景与问题现象

近期验证中出现如下典型跨业务域串扰问题：

1. 某台 IBR 设备曾下发过 NAT 地址组配置（`nat_address_group`）；随后删除该 NAT 配置时，当前 NAT 模块仅修改平台自身业务表/未完整同步清理设备与平台账本残留。
2. 当该设备被用于创建 SRv6 隧道时，平台在 SRv6 下发前检测到配置漂移（涉及 NAT 字段）。
3. 执行 SRv6「对账修复 / 回刷」后，查看平台库 `vr_config.config_json`，发现其中**仍然保留甚至重新恢复了 `nat_address_group` 相关配置**。

根本诉求：参考当前已把 **HA VRRP** 隔离在 SRv6 漂移/对账之外的做法，将 **NAT、ACL、IPsec** 等非 SRv6 邻域配置也在公共层彻底与 SRv6 隔离，同时保证：
- 不需为跨模块隔离而逐个重写 ACL / NAT / IPsec 业务模块；
- 各未转生产模块自身的“删除/编辑同步设备与清库闭环”（业务内聚问题）保留给对应模块后续独立收口；
- **对当前生产在用的 HA（VRRP）与 SRv6 零破坏、低风险**。

---

## 2. 根因拆解（3 条跨业务域串扰链路）

当前平台所有业务域（SRv6、HA VRRP、NAT、ACL、IPsec）共享 `vr_config.config_json` 同一份整机 JSON 文档。此前架构只针对 **HA VRRP** 做了特判隔离，对其余邻域（`acl`、`nat`、`nat_address_group`、`ipsec`）处于“半隔离”状态，形成以下 3 条串扰链路：

| 链路 | 发生阶段 | 涉及源码位置 | 具体问题表现 |
| :--- | :--- | :--- | :--- |
| **链路 1：基线冻结污染** | 首次创建隧道或向导保存冻结基线时 | [stripVrrpOwnedFields.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/utils/stripVrrpOwnedFields.ts#L30-L53)（`freezeSrv6BaselineJson` / `stripHaVrrpSlice`） | `freezeSrv6BaselineJson` 仅剥离顶层 `vrrp` 与接口行 `vrrp`，**未剥离 `acl / nat / nat_address_group / ipsec`** 及接口行 `acl / nat*`，导致设备当时带有的 NAT 地址组被永久冻进 `srv6BaselineJson`。 |
| **链路 2：对账误报与回刷复活** | SRv6 账本对账（黄标）与修复回写时 | [srv6.reconcile.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/routes/sdn/srv6.reconcile.ts#L48-L62)、[srv6.sync.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/routes/sdn/srv6.sync.ts#L37-L54)、[srv6.merge.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/routes/sdn/srv6.merge.ts#L255-L286) | `srv6LedgerEqual` 只剥离 `stripVrrpOwnedFields`，邻域（如 `nat_address_group`）一旦变化即触发 SRv6 对账不一致（`INVARIANT_DRIFT` / `ORPHAN_BASELINE_DRIFT`）；且 `mergeBaselineWithContributions` 未剥离非 VRRP 邻域、`persistSrv6VrEffectiveConfig` 与 `reconcileSrv6Vr` 回写时仅使用 `stitchHaVrrpSlice` 缝回 VRRP，**直接把冻在 `srv6BaselineJson` 里的旧 `nat_address_group` 盖回 `vr_config.config_json`（“幽灵配置复活”）**。 |
| **链路 3：下发漂移告警 & 整机倒灌** | SRv6 下发前漂移检测与下发后写回平台库时 | [vrConfigDeploy.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/vrConfigDeploy.ts#L17-L20)、[L107-L136](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/vrConfigDeploy.ts#L107-L136)、[L337-L428](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/vrConfigDeploy.ts#L337-L428)、[L597-L621](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/vrConfigDeploy.ts#L597-L621) | ① `SRV6_STALE_HINT_KEYS`（仅排除 `vrrp`）仍对 `acl / nat / nat_address_group / ipsec` 抛出 `PLATFORM_STALE` 告警；<br>② `preserveDeviceIfaceVrrpOnSrv6Overlay` 与 `omitIfaceVrrp` 仅保留/忽略接口行 `vrrp`，未处理接口行 `acl` 与 `nat*`；<br>③ **`pushVRConfig` 整机回写隐藏坑**：SRv6 下发成功后调用 `saveVRConfigToDB(vrId, merged)`，将“以设备态为底稿 merge 出的整份 JSON”直接覆写回 `vr_config.config_json`，把设备侧现存/残留的 `nat_address_group` / `acl` / `ipsec` 倒灌回平台库。 |

### 职责正交说明（公共层 vs 单业务域内聚）

需要明确区分两类问题：
- **公共层问题（本文解决）**：跨业务域互不串扰——SRv6 基线、公式、对账、下发漂移、下发写回均不得读写/感知 NAT、ACL、IPsec、VRRP 切片，各邻域各自也不覆盖其它域。
- **单业务域内聚问题（各模块自行后续处理）**：例如 [nat.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/routes/sdn/nat.ts#L141-L172) 删除 NAT 映射时当前只更新平台表与 `config_json`（未推设备）、某些操作未同步清理设备或平台库，属于 NAT/ACL/IPsec 各模块自身的生命周期闭环策略，可在其各自转生产前独立完善，不阻塞公共层先行隔离。

---

## 3. 关键边界细节核查结论

### 3.1 边界细节 1：各业务域顶层 & 接口行内字段盘点

结合后端下发代码、Agent Lua 实现（[interfaces.lua](file:///D:/200.Dev/sdnc-console/sdnc-console/ibr-local-agent/tools/lua/interfaces.lua)、[acl.lua](file:///D:/200.Dev/sdnc-console/sdnc-console/ibr-local-agent/tools/lua/acl.lua)、[transfer.lua](file:///D:/200.Dev/sdnc-console/sdnc-console/ibr-local-agent/tools/lua/transfer.lua)）及业务现状，各域归属字段盘点如下：

| 业务域 | 生产状态 | 顶层 JSON Key | 接口行内字段（`interfaces_*` / `subinterfaces_*`） | 核查与处理建议 |
| :--- | :--- | :--- | :--- | :--- |
| **`vrrp`（HA）** | **生产在用** | `vrrp` | `vrrp`（已验证：`interfaces.lua` L288/L324/L401） | 维持既有隔离语义；统一归入注册表管理 |
| **`acl`** | 未转生产 | `acl` | **`acl`**（数组 `[{ acl_id, direction }]`，已在 `interfaces.lua` L293/L341/L402/L624 实证存在） | **关键发现**：现网 `vrConfigDeploy.ts` 仅保留接口行 `vrrp`，漏掉了接口行 `acl`；SRv6 整表替换接口时存在误清设备接口 ACL 风险。纳入 `ifaceFields` 后自动在合并/漂移/对账中保留与忽略 |
| **`nat`** | 未转生产 | `nat`、`nat_address_group` | **存在接口行 NAT 字段**（当前仓库镜像 `interfaces.lua` 暂未合入 NAT 接口段，设备底层/后续版本确认有接口行 NAT 绑定字段，如 `nat` / `nat_outbound` / `nat_server` 等） | 注册表 `ifaceFields` 应设计为可扩展声明式清单（如先预留 `nat` 等已知候选项，支持按字段名列表/扩展前缀扩展）；后续 NAT 模块转生产前只需在注册表补齐精确字段名，SRv6 与下发网关自动兼容 |
| **`ipsec`** | 未转生产 | `ipsec` | 无（已确认） | 仅顶层 `ipsec` 切片隔离 |
| **`srv6`** | **生产在用** | 除元数据与上述邻域外的所有业务 key（`bgp`、`vrf`、`segment_routing_srv6`、`ipv4_route`、`ipv6_route`、`pe`、`ce`、`role`、`interfaces_*` 等） | 接口地址/角色字段（`name`、`ipv4_static`、`ipv6_static`、`vrf`、`status`）+ **`ipv6_nd_proxy`** | **注意 `ipv6_nd_proxy` 特例**：属于 PE 角色向导/SRv6 窄通道控制，不属于邻域；维持现状“基线保留、对账忽略、SRv6 缺省时不清空设备值” |

### 3.2 边界细节 2：现有单测受影响范围评估

对 `backend/src/**/*.test.ts` 进行全量检索与逐用例审计，评估结果如下：

1. **仅 1 处既有测试断言需同步调整预期**
   - 文件：[vrConfigDeploy.test.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/vrConfigDeploy.test.ts#L294-L308)
   - 用例名：`detectDeployDrift reports platform stale for srv6 without blocking other domains`
   - 原断言：`expect(conflicts.some((c) => c.kind === 'PLATFORM_STALE' && c.key === 'acl')).toBe(true);`
   - 调整说明：方案 A 将 `acl / nat / nat_address_group / ipsec` 与 `vrrp` 同等看待，从 `SRV6_STALE_HINT_KEYS` 移除后，SRv6 下发不再对邻域产生跨界 `PLATFORM_STALE` 告警。该用例应调整为断言 `conflicts.some((c) => c.key === 'acl') === false`（与同文件第 333–361 行对 `vrrp` 的预期完全对齐）。

2. **0 破坏（保持兼容通过）的既有单测**
   - [stripVrrpOwnedFields.test.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/utils/stripVrrpOwnedFields.test.ts)（8 条用例）：通过在原模块保留兼容导出或委托给新通用域工具，全部原样通过。
   - [vrConfigDeploy.persist.test.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/vrConfigDeploy.persist.test.ts)（2 条用例）：覆盖 `domain: 'vrrp'` + `preMergedConfig` 写库开关，逻辑不变，全部通过。
   - [vrConfigDeploy.test.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/vrConfigDeploy.test.ts) 其余用例（含全部 7 条 HA/VRRP 保护测试）、[srv6.reconcile.test.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/routes/sdn/srv6.reconcile.test.ts)（5 条）、`srv6.sync.test.ts`、`srv6.merge.test.ts`、`srv6.scenarios.test.ts` 以及全部 `ibrHaGroupService*.test.ts`：均完全兼容不受破坏。

3. **方案 A 落地时建议补充的新增单测清单**
   - `vrConfigDomains.test.ts`：覆盖 `stripForeignDomains` / `stitchForeignDomains` / `overlayDomainSlice`（含顶层与接口行 `vrrp` / `acl` / `nat*`，验证输入不可变性与 `ipv6_nd_proxy` 保留）。
   - `vrConfigDeploy.test.ts`：
     - SRv6 合并时保留设备接口行 `acl`、`nat*`；SRv6 漂移检测忽略设备侧顶层及接口行 `acl` / `nat` / `nat_address_group` / `ipsec`；
     - `pushVRConfig({ domain: 'srv6' })` 成功回写平台库时，保留库中原有的 `nat_address_group` / `acl` / `ipsec`，不再把设备侧旧邻域倒灌进 `vr_config.config_json`；而 `domain: 'nat'` / `'acl'` 回写时不覆盖 `srv6` 主体字段。
   - `srv6.reconcile.test.ts`：
     - 验证平台库或基线存在 `nat_address_group` / `acl` / `ipsec`（含历史脏基线）时，`mergeBaselineWithContributions` 自动剔除、`srv6LedgerEqual` 判定一致且回刷保留账本既有邻域不复活旧基线数据。

---

## 4. 解决方案对比：方案 A vs 方案 B

### 4.1 方案 A（推荐近期落地）：统一「配置域归属注册表」+ 公共层切片隔离

以**单一真源（Single Source of Truth）**收敛当前分散在 `stripVrrpOwnedFields.ts`、`vrConfigDeploy.ts`（`OTHER_FEATURE_KEYS`、`SRV6_STALE_HINT_KEYS`）的领域定义，新建公共模块（如 `backend/src/utils/vrConfigDomains.ts`）：

1. **声明式定义各业务域 Ownership**：
   ```ts
   // 概念设计示意
   export const VR_CONFIG_DOMAIN_SLICES = {
     vrrp:  { topKeys: ['vrrp'],                     ifaceFields: ['vrrp'] },
     acl:   { topKeys: ['acl'],                      ifaceFields: ['acl'] },
     nat:   { topKeys: ['nat', 'nat_address_group'], ifaceFields: ['nat'] }, // 待NAT转生产时按实机字段补全
     ipsec: { topKeys: ['ipsec'],                    ifaceFields: [] },
   } as const;
   ```

2. **提供 3 个通用领域原语**（并保留 `stripVrrpOwnedFields.ts` 兼容包装以防内部调用断裂）：
   - `stripForeignDomains(config, targetDomain, opts?)`：剥离非本域的顶层 key 与接口行 `ifaceFields`；对 `'srv6'` 支持可选 `ignoreSrv6CompareOnlyIfaceFields`（即对账/漂移对比时额外忽略 `ipv6_nd_proxy`）。
   - `stitchForeignDomains(formulaOrTarget, sourceConfig, targetDomain)`：把 `sourceConfig` 中全部邻域（顶层 key + 按 `ifaceNamesEqualLoose` 匹配的接口行 `ifaceFields`）无损缝回到 `formulaOrTarget`。
   - `overlayDomainSlice(existingDbConfig, deviceMergedConfig, domain)`：下发成功后回写 `vr_config.config_json` 时，只把 `deviceMergedConfig` 中属于 `domain` 的切片更新到 `existingDbConfig`，保留库里其它业务域切片不倒灌。

3. **仅接入 5 个公共/SRv6 切入点**（ACL / NAT / IPsec / HA 路由零修改）：
   - **基线冻结**（`freezeSrv6BaselineJson`）：调用 `stripForeignDomains(..., 'srv6')`，未来所有新冻结/保存基线不含任何邻域（含 `nat_address_group` / `acl` / `ipsec` / `vrrp`）。
   - **公式重算**（`mergeBaselineWithContributions` in `srv6.merge.ts`）：重算起点即剥离基线中的全部邻域，**天然兼容历史已冻入 `srv6BaselineJson` 的脏 NAT/ACL/IPsec 数据，无需一次性 SQL 清洗**。
   - **对账与回刷**（`srv6.reconcile.ts`、`srv6.sync.ts`）：`srv6LedgerEqual` / `describeLedgerDrift` 比对时剥离全邻域 + `ipv6_nd_proxy`；`persistSrv6VrEffectiveConfig` 与孤儿基线回刷改用 `stitchForeignDomains(formula, currentDbConfig, 'srv6')`。
   - **下发合并与漂移检测**（`vrConfigDeploy.ts`）：
     - `mergeDeviceWithPlatformSlice(..., 'srv6')` 泛化原 `preserveDeviceIfaceVrrpOnSrv6Overlay` 为 `preserveForeignIfaceFieldsOnSrv6Overlay`，除 `vrrp` 外同步保留设备侧接口行 `acl`、`nat*`；
     - `detectDeployDrift(..., 'srv6')` 忽略所有邻域接口字段，并移除 `SRV6_STALE_HINT_KEYS` 跨界 `PLATFORM_STALE` 检查。
   - **下发成功写库**（`vrConfigDeploy.ts` · `pushVRConfig`）：当 `!preMergedConfig && persistPlatform` 时，执行 `saveVRConfigToDB(vrId, overlayDomainSlice(existingDb, merged, domain))`，彻底封堵“SRv6 下发把设备旧 NAT/ACL 倒灌回平台库”的通道。

### 4.2 方案 B（中长期演进）：彻底取消共享 `vr_config.config_json` 多域合写

从数据模型上看，产生串扰的深层原因在于 `vr_config.config_json` 同时充当了“多业务共享意图存储”与“整机配置缓存”，而实际上各域均已拥有独立关系表：
- HA → `ibr_ha_groups`
- NAT → `nat_address_groups` + `nat_static_mappings`
- ACL → `acl_groups` + `acl_rules` + `acl_group_bindings`
- IPsec → `ipsec_vpns`
- SRv6 → `vr_config.srv6BaselineJson` + `srv6_tunnels`

方案 B 的目标是：各域 `pushVRConfig` 直接从各自业务表实时物化本域切片合并到设备，`vr_config.config_json` 退化为纯设备配置快照或仅存角色基础配置，完全取消 `syncACLToVRConfig` / `syncNatToVRConfig` / `saveVRConfigToDB` 对共享 JSON 的合写。

### 4.3 方案 A vs 方案 B 综合对比

| 维度 | 方案 A（统一域注册表 + 切片隔离） | 方案 B（去中心化分表物化） |
| :--- | :--- | :--- |
| **改动范围** | 约 5 个公共/SRv6 基础设施文件 + 单测 | 需改造 ACL / NAT / IPsec / 列表缓存 / 前端预览等全链路 |
| **对未转生产模块侵入** | **零改动**（不碰 `acl.ts` / `nat.ts` / `ipsec.ts` 路由及前端） | 高，且未转生产模块目前还在演进，此时联动成本不划算 |
| **对生产 HA（VRRP）风险** | **极低**（不改动 `ibrHaGroupService.ts` 主路径） | 中，需调整 HA 缓存与配置展示联动 |
| **解决当前问题完整度** | **100%** 解决 SRv6 基线污染、对账误报/回刷复活、跨界漂移、下发倒灌 | 100%（但依赖各业务模块全部改造完毕） |
| **可扩展性与演进关系** | 注册表即为清晰边界，未来向方案 B 演进时可直接复用域定义 | 中长期最终形态 |
| **推荐时机** | **当前阶段（立即推进公共层）** | 后续 ACL/NAT/IPsec 全部转正稳定后再按需演进 |

---

## 5. 方案 A 对生产在用 HA（VRRP）的专项影响评估

当前 SDNC 生产在用业务仅为 **SRv6 隧道** 与 **HA（VRRP）**。以下对方案 A 改动前后 HA 全部核心路径做逐一审计：

| HA 业务路径 / 交汇点 | 当前实现机制 | 方案 A 引入后的变化与影响评估 | 风险等级 |
| :--- | :--- | :--- | :--- |
| **1. HA 组部署**（[ibrHaGroupService.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/ibrHaGroupService.ts#L896-L935)） | 从 `ibr_ha_groups.vrrpIntent` 物化补丁，合并实时设备底稿后传 `pushVRConfig({ domain: 'vrrp', preMergedConfig, skipDriftCheck: true })` | **`preMergedConfig` 路径完全保持原样，代码零修改**。HA 部署既不走 `mergeDeviceWithPlatformSlice`，也不走分域回写覆盖，行为 100% 等价 | **无影响** |
| **2. HA 组解散 / 回滚**（[ibrHaGroupService.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/ibrHaGroupService.ts#L779-L816)） | 同上走 `domain: 'vrrp'`, `preMergedConfig`, `skipDriftCheck: true`, `persistPlatform: false` | 零修改、零影响 | **无影响** |
| **3. HA 健康检查 / 实机巡检 / HA 对账** | 配置健康比对 `vrrpIntent` vs CSMCTL VR2；实机巡检调用 PaaS `do show vrrp`；HA 对账重推 `vrrpIntent` | 完全不依赖 `vr_config.config_json` 与 `srv6.reconcile`，零修改、零影响 | **无影响** |
| **4. SRv6 冻结 / 重算 / 对账 / 回刷与 HA 的交汇** | 基线剥离 `vrrp`；公式合并 `stripHaVrrpSlice`；对账剥离 `vrrp`；回写通过 `stitchHaVrrpSlice` 缝回原账本里的 `vrrp` 片 | 方案 A 用通用的 `stripForeignDomains(..., 'srv6')` / `stitchForeignDomains(..., 'srv6')` 替换原有仅服务 VRRP 的函数：**对 `vrrp` 顶层与 `interfaces_*.vrrp` 的语义完全 1:1 等价**；并通过全部 8 条既有 [stripVrrpOwnedFields.test.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/utils/stripVrrpOwnedFields.test.ts) 与 5 条 [srv6.reconcile.test.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/routes/sdn/srv6.reconcile.test.ts) 回归验证 | **极低（等价替换）** |
| **5. SRv6 下发合并与落库写回与 HA 的交汇**（唯一细微行为变化） | 下发前合并：保留设备侧顶层 `vrrp` 与接口行 `vrrp`，漂移检测忽略 `vrrp`；<br>下发后写回：**此前**把带设备 `vrrp` 的整份 `merged` 写回 `vr_config.config_json`，**方案 A 改为**仅写回 SRv6 切片，保留 `vr_config.config_json` 原有的 `vrrp` 状态 | 合并与漂移行为不变（[vrConfigDeploy.test.ts](file:///D:/200.Dev/sdnc-console/sdnc-console/backend/src/services/vrouter/vrConfigDeploy.test.ts#L119-L250) 中全部 7 条 VRRP 用例继续原样保护）；写库时不再顺手把设备 `vrrp` 覆盖进 `config_json`。鉴于 HA 真源在 `ibr_ha_groups` 与设备 VR2，且 HA 本身部署时仍走 `preMergedConfig` 全量写回、`config_json` 中的 `vrrp` 仅作为非权威旁路保留，**该变化反而是正向收敛（避免 SRv6 误修改平台库里其它域快照）** | **极低（正向收敛）** |

**综合结论**：方案 A 对生产在用 HA（VRRP）业务**没有侵入式改动，回归风险接近于 0**；只需留意 1 点实现细节——`stitchForeignDomains` 与 `overlayDomainSlice` 在拷贝/缝合接口行内字段时必须严格使用与 HA 对齐的 `ifaceNamesEqualLoose`（折叠接口名空格差异，如 `GigabitEthernet 0/8/0` vs `GigabitEthernet0/8/0`），即可与现有 `stitchHaVrrpSlice` 行为完全一致。

---

## 6. 建议的后续实施路线

1. **阶段一 · 公共层通用隔离落地（已完成）**
   - 已新建公共模块 `backend/src/utils/vrConfigDomains.ts`（配置域注册表 + `stripForeignDomains` / `stitchForeignDomains` / `omitNonSrv6IfaceFields` / `preserveDeviceForeignIfaceFieldsOnSrv6Overlay` / `overlayDomainSlice` / `freezeSrv6BaselineJson`），并保留 `stripVrrpOwnedFields.ts` 兼容封装。
   - 已更新 `vrConfigDeploy.ts`、`srv6.baseline.ts`、`srv6.merge.ts`、`srv6.reconcile.ts`、`srv6.sync.ts`、`srv6.delete.ts` 及对应单测。
   - 已通过 `vrConfigDomains.test.ts`、`vrConfigDeploy*.test.ts`、`stripVrrpOwnedFields.test.ts`、`srv6.reconcile.test.ts`、`ibrHaGroupService.test.ts` 与 `tsc --noEmit` 门禁。
2. **阶段二 · 公共层并列多域对称化（已完成）**
   - 注册表拆出 `protectTopKeys` / `deployTopKeys` / `ifaceFields` / `driftPolicy`，抽象通用接口行级合并、漂移检测与分域回写原语，统一 `vr-config:<vrId>` 可重入写锁并收口 NAT / ACL / IPsec 写库与删除路径（详见第 7 节）。
3. **阶段三 · 未转生产模块各自内聚收口（按模块转生产节奏推进）**
   - 当 NAT、ACL、IPsec 准备转生产时：① 在注册表核对并补齐精确的接口行内字段名（与最新设备侧 `interfaces.lua` 对齐）；② 各业务模块自行补全“关系表意图 ↔ 设备实时切片”的增删改闭环与对账能力。

---

## 7. 并列多域对称性分析与 Phase 2 演进路线

在完成阶段一（以 SRv6 为基准隔离 VRRP / ACL / NAT / IPsec 邻域）后，我们从**逆向视角**评审了同一个问题：如果反过来把 **IPsec / NAT / ACL** 作为主业务域，阶段一搭建的公共框架是否同样对称适用？结论是：**顶层隔离已双向生效，但整体尚未达到完全对等的并列域框架。**

### 7.1 已具备双向对称的能力（阶段一即可直接使用）

在 `vrConfigDeploy.ts` 与 `vrConfigDomains.ts` 中，顶层切片的三段式链路已经对各业务域对称：

1. **设备下发合并（`mergeDeviceWithPlatformSlice`）**
   - 下发 `domain: 'acl' | 'nat' | 'ipsec'` 时，均以设备实时配置为底稿，仅覆盖对应顶层切片（`acl` / `nat_address_group` / `ipsec`），设备上的 SRv6（`bgp` / `vrf` / `ipv6_route` / 接口）、`vrrp` 及其他邻域均完整保留。
2. **下发前漂移检测（`detectDeployDrift`）**
   - `acl` / `nat` / `ipsec` 仅比对各自的 `overlayKeys`。SRv6 隧道或 HA VRRP 在设备上的增删改不会对 ACL / NAT / IPsec 触发漂移误报。
3. **下发后分域回写（`saveDomainSliceToDB` / `overlayDomainSlice`）**
   - 非 `vrrp` / 非 `preMergedConfig` 路径推完后，仅把本域顶层切片叠加回 `vr_config.config_json`，不会将设备上的 SRv6 或 HA 配置倒灌覆盖平台库。

### 7.2 以 IPsec / NAT / ACL 为主域时暴露出的 5 处不对称与缺口

| 维度 | SRv6 主域（现状） | ACL / NAT / IPsec 主域（现状） | 根因定位 |
|---|---|---|---|
| **1. 接口行内字段** | 支持按 `ifaceFields` 保护设备邻域字段 | 尚不支持对 `interfaces_*.acl` / `nat*` 进行合并、漂移检测与分域回写 | 公共层目前只有面向 SRv6 的单向保护（`preserveDeviceForeignIfaceFieldsOnSrv6Overlay`），缺少通用接口行切片引擎 |
| **2. 域边界定义** | 补集模型（全量减去已注册邻域） | 白名单模型（仅处理自身声明 key） | 若后续新增第 6 个域且未先登记，SRv6 仍会误当作己方配置；且 NAT 在 `VR_CONFIG_DOMAIN_SLICES`（`nat`, `nat_address_group`）与 `vrConfigDeploy.ts`（`NAT_SLICE_KEYS = ['nat_address_group']`）两处分别维护 |
| **3. 真源与对账模型** | `srv6BaselineJson + Σ贡献` 公式 | 各自拥有独立关系表 | 属于合理差异：HA / ACL / NAT / IPsec 不应复制 SRv6 基线公式，应统一遵循 HA「关系表意图 → 切片物化 → 对比设备实时切片」范式 |
| **4. 漂移阻断粒度** | 纯追加放行（`hasDestructiveSemanticDiff`） | 只要设备切片非空，任何差异均阻断 `409` | NAT/IPsec 在已有规则基础上追加第 2 条条目也会被误拦截；此外 `ipsec.ts` 删除分支调用 `pushVRConfig` 未传 `acknowledgeDrift` 且吞掉异常 |
| **5. 共享库写锁收口** | 走 `saveDomainSliceToDB` + VR 写锁 | IPsec 仍有全量 `saveVRConfigToDB`；`natSync.ts` / `aclGroups.ts` 缺行级写锁 | 并发操作同一台 VR 时存在整行旧值覆盖新值的竞态窗口 |

> [!NOTE]
> 对差异 #3（真源模型）的补充说明：`stripForeignDomains` / `stitchForeignDomains` 目前签名限定 `ownerDomain: 'srv6'` 是合理的——仅 SRv6 因与底座共享接口/BGP/VRF/路由而需要基线快照与增量叠加；ACL、NAT、IPsec 的唯一真源就是各自的关系表（`acl_groups`/`acl_rules`、`nat_address_groups`/`nat_static_mappings`、`ipsec_vpns`），无需引入 `*BaselineJson`。

### 7.3 Phase 2 公共层对称化改进清单（已完成）

Phase 2 已完成以下 3 项公共层改造并通过全量后端回归验证：

1. **升级统一注册表结构（已完成）**：在 `VR_CONFIG_DOMAIN_SLICES`（`backend/src/utils/vrConfigDomains.ts`）为每个非 SRv6 域显式区分 `deployTopKeys`、`protectTopKeys`、`ifaceFields` 与 `driftPolicy`（`'any_diff'` 如顺序敏感的 ACL / VRRP；`'destructive_only'` 如 SRv6 / NAT / IPsec），移除 `vrConfigDeploy.ts` 中的 `NAT_SLICE_KEYS` 等特判常量，`detectDeployDrift` 统一按 `getDomainDriftPolicy(domain)` 判定漂移拦截粒度。
2. **抽象通用接口行级切片引擎（已完成）**：在 `backend/src/utils/vrConfigDomains.ts` 与 `vrConfigDeploy.ts` 落地 `mergeDomainIfaceFieldsOnOverlay`、`collectDomainIfaceDriftTargets` 与对称版 `overlayDomainSlice`：按 `ifaceFields` 在 `interfaces_*` / `subinterfaces_*` 行上支持全业务域的显式绑定、空值解绑、未声明字段零误伤保留，以及接口行级漂移告警与无外域倒灌回写。同时提供 `pickDomainDeploySlice`：由于 ACL / NAT / IPsec 当前仅托管顶层 key，网关读库兜底与路由（`acl.ts` / `nat.ts` / `ipsec.ts`）统一经 `pickDomainDeploySlice` 提取顶层意图切片，接口行切片引擎仅在调用方**显式传入接口行**时生效（Phase 3 模块接入接口绑定时启用），避免库内镜像的接口字段被误当成平台意图复活至设备。
3. **统一收口共享表写入与行锁（已完成）**：在 `backend/src/utils/sqliteWriteLock.ts` 增加基于 `AsyncLocalStorage` 的同上下文重入保护（每次持锁生成独立 `{ active: boolean }` token 并在 `finally` 释放前显式失效，杜绝锁内派生的异步后台任务泄漏锁权绕过后续排队写者）与统一锁键 `vrConfigWriteLockKey(vrId)`（`vr-config:<vrId>`），统一用于 `saveVRConfigToDB`、`saveDomainSliceToDB` 及 SRv6 账本写路径；将 `natSync.ts`、`aclGroups.ts` 与 `ipsec.ts` 中残留的无锁/整行 `saveVRConfigToDB` 收口至 `saveDomainSliceToDB`，并抽取出 `removeIpsecTunnelFromVr`（携带 `acknowledgeDrift: true`，异常显式抛出、未清理干净前不删除实体）。

**Phase 2 覆盖单测与门禁映射**：
- 写锁与重入：`backend/src/utils/sqliteWriteLock.test.ts`
- 注册表拆分与接口切片原语：`backend/src/utils/vrConfigDomains.test.ts`
- 下发策略对称性与接口漂移：`backend/src/services/vrouter/vrConfigDeploy.test.ts`、`backend/src/services/vrouter/vrConfigDeploy.persist.test.ts`
- NAT / ACL / IPsec 分域收口与删除抛错：`backend/src/services/vrouter/domainSyncIsolation.test.ts`、`backend/src/services/vrouter/natSync.test.ts`
