# IBR PE WAN SRv6 Locator ND Proxy 设计与演进

> 状态：**一阶段（单 VRF `function = 1` 动态 SID 推导）已落地并通过单测；二阶段（基于底层实态获取动态 SID 与多 VRF 拓展）处于评估定稿阶段，待按需排期启动。**

---

## 1. 背景与全链路现状

在 IBR（PE 模式）场景下，设备的 SRv6 Locator SID 通常未配在公网 WAN 接口 IP 上，但对端 PE / 公网侧路由把 Locator 网段指向本端 WAN 口作为下一跳（或直连三层域解析）。因此需要在 PE WAN 接口下发 `ipv6 nd proxy <SID主机地址>`，使 WAN 接口能够对外代答该 SRv6 SID 的 IPv6 NS/NA 邻居请求。

当前系统涉及四层组件，各自边界如下：

| 层级 | 核心文件 | 当前职责与边界 |
|---|---|---|
| **SDNC 前端** | `frontend/src/pages/sdncc/ibr/srv6/srv6SidPrefix.ts`<br>`frontend/src/pages/sdncc/ibr/routers/peWizardNdProxy.ts`<br>`frontend/src/pages/sdncc/ibr/routers/wizards/PEWizard.tsx`<br>`frontend/src/pages/sdncc/ibr/routers/peWizardReferencedPatch.ts` | 校验 SRv6 SID Prefix（16-bit `function` 须全 0）；推导单 VRF 下 `ipv6_nd_proxy` 代答地址；在全量保存、confirm 预览及“隧道引用窄通道补丁”中维护 WAN 接口 `ipv6_nd_proxy` 及意图元数据（`pe.publicConfig.wanNdProxy` / `wanNdProxyIfNames`）。 |
| **SDNC 后端** | `backend/src/services/vrouter/vrConfigDeploy.ts`<br>`backend/src/utils/stripVrrpOwnedFields.ts`<br>`backend/src/routes/sdn/srv6.roleWizardBaseline.ts` | 不负责推导 `ipv6_nd_proxy`。SRv6 隧道账本下发/叠加合并（`merge`）时若未显式带该字段则保留设备现网值不被冲掉；HA 切片剥离（`stripHaVrrpSlice`）保留 `ipv6_nd_proxy`；SRv6 漂移比对（`detectDeployDrift`）忽略接口 `ipv6_nd_proxy`；角色向导基线提取包含该接口键。 |
| **CSMCTL / ibr-controller** | `csm-controller/src/main/resources/Srv6ConfigSchema.json`<br>`csm-controller/src/main/java/cn/com/rivercloud/bean/VrConfigAndStatusBean.java`<br>`csm-controller/src/main/java/cn/com/rivercloud/service/impl/VrServiceImpl.java` | Schema 定义接口下 `ipv6_nd_proxy` 为**单值字符串**（`"type": "string", "format": "ipv6"`）；`VrServiceImpl.checkIpv6NdProxy` 校验其不能包含 `/` 且必须是合法 IPv6 主机地址后直接透传给设备侧。 |
| **设备侧 Agent** | `ibr-local-agent/tools/lua/interfaces.lua` | `add_interface_part` 与 `compare_interface_part` 均调用 `sync_interface_nd_proxy(ifName, current, desired)`：仅在 `normalize_nd_proxy` 后不一致时下发增量 `clish` 命令（`no ipv6 nd proxy <current>` / `ipv6 nd proxy <desired>`），并跳过 `lo` / `Loopback*` 接口。 |

---

## 2. 一阶段方案（已落地）：Locator 校验 + 单 VRF 动态 SID 推导（`function = 1`）

### 2.1 问题根因

设备侧使能 `auto_assign_sid: 'enable'` 后，用户页面填写的 SRv6 SID Prefix（如 `2100::100`）只是 Locator 基址（其紧跟前缀的 16-bit `function` 位为 `0`），而 FRR/设备实际分配给首个 VRF 业务的动态 LocalSID 会从默认 `function = 0` 递增、首次分配为 `function = 1`（例如 `2100::1:0:0:100`）。此前前端直接将 Locator 去掉 `/掩码` 写入 `ipv6_nd_proxy`，导致代答地址与设备真实动态 SID 不匹配。

### 2.2 前置校验约束

前后端与 CSMCTL 三端统一执行 SRv6 SID Prefix 一阶段校验：
- **不带掩码**：设备侧默认前缀长度为 `/64`（`SRV6_SID_DEFAULT_PLEN = 64`）；
- **带掩码**：仅允许前缀长度 `plen ∈ [40, 88]`（`SRV6_SID_PREFIX_PLEN_MIN` ～ `SRV6_SID_PREFIX_PLEN_MAX`）；
- **16-bit `function` 约束**：从 MSB 第 `effectivePlen` 位起连续 `16 bit`（`[effectivePlen, effectivePlen + 16)`）**必须全为 `0`**，否则拒绝保存或隧道创建。

### 2.3 按位推导规则与典型样例

`deriveSrv6DynamicSidFromPrefix(sidPrefix, functionIndex = 1)` 先通过 `validateSrv6SidPrefixPhase1` 校验与 `parseIpv6ToHextets` 解析，再将 `[effectivePlen, effectivePlen + 16)` 位按大端写入 `functionIndex`（默认 `1`），保持前缀位和后续接口后缀位不变，最后通过 `formatIpv6FromHextets` 按 RFC 5952 标准小写压缩输出：

| 输入 Locator（`sidPrefix`） | `effectivePlen` | `functionIndex` | 输出动态 SID（`ipv6_nd_proxy`） | 说明 |
|---|---|---|---|---|
| `2100::100` | `64` | `1` | `2100::1:0:0:100` | `/64` 对齐第 4 组（bit `64..79`）写 `0x0001` |
| `2100::100/64` | `64` | `1` | `2100::1:0:0:100` | 同上 |
| `240e:398:8507:1::301` | `64` | `1` | `240e:398:8507:1:1::301` | 压缩第 5–6 组全 0 |
| `2400:1234:5678::/48` | `48` | `1` | `2400:1234:5678:1::` | `/48` 对齐第 3 组（bit `48..63`）写 `0x0001` |
| `2400:1234:5600::/40` | `40` | `1` | `2400:1234:5600:100::` | `/40` 跨第 2 组低 8 位与第 3 组高 8 位 |

#### 非 16-bit 对齐场景推算说明（以 `2400:1234:5600::/40 → 2400:1234:5600:100::` 为例）

当 `plen = 40` 时，`16 bit` 的 `function` 处于 bit `40..55`，跨过 16-bit 组边界：

| 组号 | bit 范围 | 原始十六进制 | 按位意义 | 写入 `function = 0x0001` 后 |
|---|---|---|---|---|
| 第 0 组 | `0..15` | `2400` | Locator 前缀（bit `0..15`） | `2400` |
| 第 1 组 | `16..31` | `1234` | Locator 前缀（bit `16..31`） | `1234` |
| 第 2 组 | `32..47` | `56` **`00`** | 高 8 位 `56` 属 Locator；低 8 位（`40..47`）为 **`function` 高 8 位**（写入 `0x00`） | `5600` |
| 第 3 组 | `48..63` | **`00`** `00` | 高 8 位（`48..55`）为 **`function` 低 8 位**（写入 `0x01`）；低 8 位（`56..63`）保持 `0x00` | `0100`（压缩去掉前导 0 为 `100`） |
| 第 4–7 组 | `64..127` | `0000:0000:0000:0000` | 后续保持 `0` | `::` |

合起来为 `2400:1234:5600:0100::`，按 RFC 5952 压缩即为 `2400:1234:5600:100::`。同理 `/56`、`/72`、`/88` 等非 16 整数倍前缀也全部由统一按位算法处理。

### 2.4 一阶段实现边界与防陷阱设计

1. **避免二次推导陷阱**：`patchVrConfigWanNdProxy` 传给 `applyWanNdProxy` 时统一使用原始 `values.sidPrefix`；禁止将已写出 `function = 1` 的结果再次喂给 `validateSrv6SidPrefixPhase1`（否则因 function 非 0 会被拒）。
2. **IPv6 语义比较**：`wanNdProxyIntentDiffers` 使用 `normalizeIpv6Host` 将待比对值通过 `parseIpv6ToHextets` + `formatIpv6FromHextets` 归一化后再比较，避免设备回读写法差异（如 `2100:0:0:0:1::100` vs `2100::1:0:0:100`）误判为配置漂移。
3. **无旧错值兼容负担**：因现网尚未实际启用 `2100::100` 这类未加 function 的旧误填值，一阶段不做历史兼容洗数逻辑。
4. **UI 可视化与扩展预留**：PE 向导在 Hub WAN 与 Spoke WAN 的 ND Proxy 勾选框旁实时显示 `（代答地址：<推导值>）` 并在确认页展示；`deriveSrv6DynamicSidFromPrefix` 与 `ndProxySidHostFromPrefix` 均已将 `functionIndex` 作为可选参数预留。

---

## 3. 二阶段评估 A：从底层实态获取动态 SID 再下发（解决单 VRF `function != 1` 漂移）

### 3.1 问题提出

即使只有一个业务 VRF，若设备侧发生过 VRF / BGP 配置增删、顺序调整或局部重构，FRR `auto_assign_sid` 动态递增机制可能导致当前实际生效的 `function` 变为 `2`、`3` 或更高序号。此时继续依赖控制面静态推算 `function = 1`，将与设备真实 LocalSID 脱节。

### 3.2 底层数据源盘点（系统内已有现成接口）

经代码核验，不需要新开设备接口即可获取真实动态 SID：

| 数据源 | 所在位置与调用方式 | 返回数据形态 | 评估结论 |
|---|---|---|---|
| **设备本地运行态 `GET /forwarding/srv6/counters`（最推荐）** | `backend/src/routes/sdn/srv6.runtime.ts`（通过 `ibrLocalWebNorthRequest` 请求设备 `managementIp`） | `VrCounters`：`{ sampledAtMs, localsids: [{ address, behavior, table, good, bad }], policies }` | **最佳数据源**：结构化返回设备当前所有生效的 `localsids`，含真实分配地址 `address`、行为类型 `behavior`（如 `End.DT4`/`End.DT46`）与关联 VRF 表 `table`，天然支持单 VRF 飘号与多 VRF。 |
| 设备本地原文 `GET /forwarding/srv6` | `backend/src/services/vrouter/ibrLocalWebClient.ts` (`getForwardingSrv6Status`) | `{ raw?, cloud?, error? }` | 原文需二次正则解析，不如 `/forwarding/srv6/counters` 稳定。 |
| CSMCTL VR3 上报 `srv6.localsid` | `csm-controller/.../bean/VrConfigAndStatusBean.java` (`Srv6.localSid`, `Srv6.vpn`) | 单值字符串 `localsid` + `vpn` | 定时上报存在延迟，且仅单值字符串无法直接覆盖多 VRF 列表。 |

### 3.3 首次下发的时序瓶颈（“先有鸡还是先有蛋”）

在 PE 向导首次设置角色或修改 Locator 前缀时：
- `PEWizard` 在**同一次 VR2 下发**中同时写入 `segment_routing_srv6`、`vrf`、`bgp`（`auto_assign_sid: 'enable'`）及 WAN `ipv6_nd_proxy`；
- 下发前设备上尚不存在新 Locator 与 VRF 的动态 SID，无法在保存前直接从 `/forwarding/srv6/counters` 查到结果；
- 只有等 VR2 配置下发至 `vrctl-agent` 并由 FRR 完成分配（通常 1～数秒）后，设备才会产生真实 `localsid`。

此外，核查 `ibr-local-agent/tools/lua/interfaces.lua` 可确认：`compare_interface_part` 在仅 `ipv6_nd_proxy` 字段变化时，**只会通过 `sync_interface_nd_proxy` 增量执行 `no ipv6 nd proxy` / `ipv6 nd proxy` CLISH 命令**，不会删除重建接口 IPv4/IPv6 地址，也不会触发接口状态重置。

### 3.4 三种落地路线对比与选型建议

| 方案 | 流程设计 | 优点 | 缺点 / 前置确认项 |
|---|---|---|---|
| **方案 1：SDNC 后端两阶段自动回填（无感自动，较推荐）** | 1. 首次提交先下发 VR2（携带一阶段 `function = 1` 推导值或暂留空）；<br>2. SDNC 后端短轮询目标设备 `GET /forwarding/srv6/counters`（如间隔 1–2s、超时 10–15s），按 Locator 前缀 + VRF `table` + `behavior` 匹配真实 `localsid`；<br>3. 若真实 `address` 与已下发 `ipv6_nd_proxy` 不一致，后端自动合并更新 `ipv6_nd_proxy` 补发一次 VR2；若设备管理口不可达或超时，保留推导值并记录警告。 | 对用户完全透明；彻底消除 `function = 2/3` 失配；无需改设备侧 Agent 与 CSMCTL 协议。 | 首次提交总耗时增加数秒；需在实机联调确认二次增量 VR2 下发仅改 `ipv6_nd_proxy` 时无 BGP/业务瞬断。 |
| **方案 2：设备侧 Agent 闭环自动联动（架构终态）** | 控制面仅下发“在指定 WAN 口启用针对该 Locator 的 ND Proxy”开关意图（或由设备侧监听本机 FRR `localsid` 变更），由 `vrctl-agent` 本地查询 FRR 实际分配结果后自动维护 `ipv6 nd proxy`。 | 无二次下发、无控制面-转发面时序竞态、天然支持运行时动态增删 VRF。 | 需改造 CSMCTL `Srv6ConfigSchema.json` 与设备侧 `ibr-local-agent`，跨组件开发测试成本最高。 |
| **方案 3：保留推导 + 编辑页实态比对与一键同步（最轻量）** | 首次下发维持一阶段 `function = 1` 推导；在 PE 编辑页回读/巡检时查询 `/forwarding/srv6/counters`，若发现真实 `localsid` 与接口 `ipv6_nd_proxy` 不一致，界面给出明确不一致告警与“同步设备真实 SID”动作，经已有隧道引用窄通道修补。 | 实现成本最低、不改动首次配置耗时与链路、绝对安全无二次下发副作用。 | 非全自动，当发生 `function != 1` 时需人工进入编辑页点击一次同步（可辅以隧道健康巡检项提示）。 |

**阶段建议**：若以控制面独立交付为主且实机验证二次增量无副作用，优先采用 **方案 1**；若追求极简零风险或配合隧道巡检先行上线，可先采纳 **方案 3**；若设备侧团队后续排期支持多 VRF 与底层重构，建议直接演进到 **方案 2**。

---

## 4. 二阶段评估 B：多 VRF 场景拓展方案

### 4.1 多 VRF 下的两个核心卡点

1. **协议与设备侧接口为单值字段**：
   - `csm-controller/.../Srv6ConfigSchema.json` 中 `ipv6_nd_proxy` 类型是单个字符串 `"type": "string"`；
   - `VrServiceImpl.checkIpv6NdProxy` 与 `VrConfigAndStatusBean` 均按单字符串校验/反序列化；
   - `ibr-local-agent/tools/lua/interfaces.lua` 的 `normalize_nd_proxy` 与 `sync_interface_nd_proxy` 当前只处理单值字符串而非数组（且需确认设备侧 `clish` 同一接口下多条 `ipv6 nd proxy <addr>` 的覆盖或共存语义）。
2. **多 VRF 动态 `function` 顺序不可猜**：
   - 多个 VRF 先后创建、删除重建后，各 VRF 对应的 `function`（`1, 2, 3...`）依赖设备动态分配历史，前端无法仅凭 VRF 列表下标可靠推断。

### 4.2 多 VRF 演进路线

- **路线 A（推荐终态：基于前缀或列表的实态同步）**：
  - 优先评估设备底层是否支持按 Locator 前缀代答；若设备仅支持主机 SID 逐条下发，则将 `ipv6_nd_proxy` 从 `string` 扩展为 `string[]`（同时升级 `Srv6ConfigSchema.json`、`VrServiceImpl`、`interfaces.lua` 与前端形态），并结合第 3 节 `/forwarding/srv6/counters` 的 VRF(`table`) ↔ `localsid` 实态映射，自动或由用户勾选需要开启公网 ND Proxy 的业务 VRF，批量同步对应真实 SID。
- **路线 B（确定性映射过渡方案）**：
  - 若要求下发期即完全确定且不依赖设备回读，需在 VRF/BGP 下发通道支持显式指定每个 VRF 对应的静态 `functionIndex`（或固定映射规则），并将 `ipv6_nd_proxy` 扩展为字符串数组；前端可直接复用已预留参数 `deriveSrv6DynamicSidFromPrefix(sidPrefix, functionIndex)` 为每个需要曝光的 VRF 生成对应 SID。

---

## 5. 二阶段启动前联调核对清单

开启第 3、4 节相关代码改动前，需先在测试环境实机核验以下 3 项前提：

1. **确认设备侧 `GET /forwarding/srv6/counters` 的 `table` 字段口径**：核实单 VRF 与多 VRF 场景下，`localsids[].table` 与 PE 向导 `lanConfigs[].vrf`（以及 `behavior = End.DT4 / End.DT46`）的精确对应关系，以及 FRR 在多条配置下是否一定在数秒内完成分配。
2. **验证增量修改 `ipv6_nd_proxy` 的无损性**：在真实 IBR 设备验证“仅修改 WAN 口 `ipv6_nd_proxy` 并重新触发 VR2 下发”时，公网 BGP 会话、既有 SRv6 隧道转发与 LAN 侧流量均不中断。
3. **（若上多 VRF）验证设备 CLISH 多条 ND Proxy 语义**：确认设备 `interface <wan>` 下连续执行多条 `ipv6 nd proxy <sid1>` / `ipv6 nd proxy <sid2>` 是共存多条表项还是后者覆盖前者，并据此同步改造 `ibr-local-agent/tools/lua/interfaces.lua` 与 `Srv6ConfigSchema.json`。
