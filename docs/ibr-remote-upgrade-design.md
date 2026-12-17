# IBR 实例远程离线升级架构设计（立项参考 · 一期 PaaS 闭环）

> **状态**：草案（待评审 · 立项参考；当前 4 项倾向性决策仍可能随评审与业务需求调整）  
> **日期**：2026-12-17  
> **适用范围**：SDNC 控制台（`sdnc-console`）纳管 IBR 实例设备侧远程离线升级；**一期锁定 Phase 0 + Phase 1（仅 PaaS 服务 `ibr-local-web` / `02` 包）**，同步收录全栈评估、未来网络拓扑扩展与 Phase 2 / Phase 3 演进路线。  
> **关联文档**：[sdnc-offline-upgrade-design.md](./sdnc-offline-upgrade-design.md)、[sdnc-oneclick-offline-install.md](./sdnc-oneclick-offline-install.md)、[ibr-stack-components.md](./ibr-stack-components.md)、[ibr-ha-vrrp-health-and-rollback.md](./ibr-ha-vrrp-health-and-rollback.md)、[sdnc-stack-integration.md](./sdnc-stack-integration.md)

---

## §1 背景、全栈组件盘点与可行性评估

### 1.1 背景与当前倾向性决策快照

云侧 SDNC 栈（`sdnc-console` + `sdnc-csmctl`）已基于宿主机 `sdnc-updater.service` 建立「持久化热补丁 + 整镜像大版本升级」闭环（见 [sdnc-offline-upgrade-design.md](./sdnc-offline-upgrade-design.md)），并经测试机端到端验证。但该文档 §1.4 明确将设备侧 `02-paas-console` 与 `03-ibr-agent` 划为非目标，目前现场 IBR 实例的 PaaS 服务与设备组件升级仍需逐台登录设备手工执行，在多台 IBR 运维与版本一致性管控场景下效率低、易漏升级或引入配置偏差。

基于当前立项讨论，以下 **4 项倾向性决策**作为本设计基准（当前均标记为「暂定 / 可调整」，最终以立项评审会结论为准）：

| # | 议题 | 当前倾向性决策 | 状态 | 备注 |
|---|---|---|---|---|
| 1 | **一期立项范围** | **Phase 0 + Phase 1（仅 PaaS 服务 `ibr-local-web`）** | 暂定 / 可调整 | `ibr-local-agent` 与 `ipoe-cli` 暂归 Phase 2（§10.2） |
| 2 | **安全基线** | **Phase 1 同步开启 Ed25519 离线包签名 + `/updater/*` 强制鉴权** | 暂定 / 可调整 | 避免先开无保护高危远程写口后再补洞（§2.3） |
| 3 | **现网管理网假设** | 一期按**独立带外管理口且双向连通 `sdnc-console`** 落地 | 暂定 / 可调整 | 暂不实现 NAT 后或单向可达，但在 **§8 预留完整扩展抽象** |
| 4 | **`ipoe-core` 边界** | **暂不纳入控制器**，先保留到设备本机实现 | 暂定 / 可调整 | 涉及数据面重启、脚本离线化整治与业务对照（§1.3、§10.3） |

### 1.2 IBR 设备侧 3 层软件盘点

讨论“设备升级”前需先明确口径：参考 [ibr-stack-components.md](./ibr-stack-components.md) 与 [sdnc-oneclick-offline-install.md](./sdnc-oneclick-offline-install.md)，一台 IBR 一体机采用**非容器化宿主机同机部署**，实际包含 3 层独立软件及底层 OS，并非只有“PaaS 与设备”两层：

| 层级 / 组件 | 部署路径与 systemd 服务 | 运行形态 | 变更频率 | 升级对业务转发面影响 | 远程升级成熟度 |
|---|---|---|---|---|---|
| **1. PaaS 服务**（`ibr-local-web` / `02` 包） | `/opt/paas-vr-v2/`，`paas-vr-v2.service`（`:3000`） | Node 22（ESM）+ Express + Vite 静态页 | 高 | **零中断**（仅运维 UI/API 重启 3–5s） | **高（一期首选）** |
| **2. Agent**（`ibr-local-agent` / `03` 包） | `/rhos/etc/agent/`，`vrctl-agent.service` | `vrctl.agent` + Lua 脚本（`transfer.lua`/`bgp.lua`/`interfaces.lua` 等） | 高 | **零中断**（仅暂停云端下发数秒） | **高（Phase 2 推荐纳入）** |
| **3a. IPOE CLI 补丁**（`ipoe-cli`） | `/rhos/etc/cli`、`/rhos/bin`、`/rhos/script`，`konfd.service` | XML / Shell 脚本 / CLI 工具（`ipoe` 仓 `build_ipoe_pkg.sh` L25 已支持 `cli` 参数） | 中高 | **极低**（不换 VPP 二进制；视变更仅重启 `konfd`） | **中高（Phase 2 可选纳入）** |
| **3b. IPOE 核心整包**（`ipoe-core`） | `vbras`（VPP）、`frr`、`strongswan`、`accel-ppp`、`keepalived` | 系统 `.deb` / `.rpm` 包（多 OS 与 x86_64/aarch64） | 中低 | **直接中断转发面**（停 `vbras`/`frr`/`keepalived` 数十秒至数分钟） | **低（前置改造工作量大）** |
| **4. OS 内核 / 基础 OS** | 如 Ubuntu 20.04 HWE 5.15 内核 | 内核包 + 整机重启 | 极低 | **整机断网重启** | **不建议纳入控制器** |

### 1.3 放在控制器上是否合适：结论、复用基础与 5 项现网硬缺口

#### 结论：合适，但须遵循「统一入口、解耦执行、分层分批、先补安全」

将 IBR 实例升级能力纳入 `sdnc-console` 是 SDNC/SD-WAN 控制器的标准演进方向，且本仓已有较高复用度：
- **分片上传与校验**：[UpgradeUploadService.ts](../backend/src/services/UpgradeUploadService.ts) 已实现 4 MiB 分片上传、分片 SHA256 与合并包 SHA256 核验。
- **设备台账与双向通道**：[VRConfig.ts](../backend/src/entities/vRouter/VRConfig.ts) 持久化记录 `managementIp`；`sdnc-console` 通过 [ibrLocalWebClient.ts](../backend/src/services/vrouter/ibrLocalWebClient.ts) 向下访问设备 `:3000`，设备侧通过 [managementIpReporter.ts](../ibr-local-web/server/src/lib/managementIpReporter.ts) 周期性向上连接 `sdnc_console_base`。
- **权限、审计与拓扑感知**：已有 RBAC 权限体系、操作审计日志，以及 `IbrHaGroup` / `SRv6Tunnel` 数据模型，后续可扩展 HA 组防双断编排。
- **升级规范与执行模板**：已有 [sdnc-updater.py](../tools/sdnc-updater/sdnc-updater.py) 守护进程模板与 Schema v2 `manifest.json` 规范。

但从代码实测来看，设备侧升级不是把 `sdnc-updater.py` 原样复制到 IBR 即可工作，**必须先正视并解决以下 5 项现网硬缺口**：

1. **职责边界与进程防自杀**：
   - 云侧是“1 套容器、同机 UDS”，设备侧是“1 对 N 跨网络裸机”。
   - 控制器不应保存全网 IBR 的 `root` SSH 密码或私钥去做推送（一旦泄露等同全网 root 跳板，且控制器自身重启会丢失执行态）。
   - 不能由 `ibr-local-web` 自己覆写 `/opt/paas-vr-v2` 并重启自身（自杀重启无法完成启动后健康验收与失败自动回滚，道理同 [sdnc-offline-upgrade-design.md](./sdnc-offline-upgrade-design.md) §2.2）。
   - 不应复用 `sdnc-csmctl`（`8016`/`8015`）：CSMCTL 定位为配置 JSON 控制面，无分片包库，8015 `ExecuteUtil` 为裸命令通道。

2. **“同步升级”的工程语义澄清**：
   - 用户提出的“同步实现平台与 IBR 升级”应落为**「统一控制台入口 + 版本矩阵对齐 + 独立异步任务」**，绝不能做成“单事务同时升级云端与设备”。
   - 云侧容器升级会短暂重启 `sdnc-console`，若与设备升级混在同一事务中，既无法追踪设备状态，云侧回滚时还会把设备留在半新半旧中间态。正确做法是**分 Tab、分批次**：先升云侧并验收通过，再对设备预分发与分批滚动升级；涉及 HA 组时须先备后主。

3. **北向控制通道缺少强制鉴权与加密传输（高危阻塞项）**：
   - 核查 [northAuth.ts](../ibr-local-web/server/src/middleware/northAuth.ts)（L1–L40）：当未配置 `SDNC_NORTH_API_KEY` 时，中间件**默认放行所有 `/api/north/v1/*` 请求**；而 [docker-compose.yml](../docker-compose.yml)（L46–L55）默认未注入该环境变量。
   - 核查 [deploy-remote.mjs](../ibr-local-web/scripts/deploy-remote.mjs)（L186–L202）：`paas-vr-v2.service` 默认以 `root` 身份运行；同时 [ibrLocalWebClient.ts](../backend/src/services/vrouter/ibrLocalWebClient.ts)（L35）使用明文 HTTP 访问 `:3000`。
   - 只读 BGP/VRRP 时风险可控，但一旦暴露“下载包并以 root 安装”的升级接口，未强制鉴权与包签名就等价于**全网无鉴权远程代码执行（RCE）**。

4. **现网 `ipoe` 安装/升级脚本存在多处缺陷（导致 `ipoe-core` 一期不适合远程无人值守）**：
   - 核查 `ipoe` 仓 `install_ipoe_deb.sh`：
     - **强依赖外网**：L76–L92 直接执行 `apt-get update` / `apt-get install -y ...`，L108 回退在线 `luarocks install`，L158 与 L171 执行 `apt --fix-broken install -y`，无法在纯离线现场无人值守运行。
     - **脚本缺陷导致配置被覆盖**：L5 将原配置备份为 `/etc/vbras/startup.conf.bak`，但 **L185 拼写错误写成了 `/etc/vbras/startup-conf.bak`**（多了一个连字符），导致恢复失败并直接被 L183 拷贝的包内默认 `startup.conf` 覆盖；L199–L200 直接执行 `rm /etc/keepalived/* -rf` 与 `rm /rhos/keepalived/* -rf`，会清空现网 HA/VRRP 运行配置。
     - **无续跑能力的整机重启**：L128–L134 检测到内核 `< 5.15` 时直接执行 `shutdown -r -t 30` 并要求重启后人工重新运行脚本，无状态续跑机制。
     - **缺少错误中止与回滚**：未启用 `set -e` / `set -o pipefail`，中途失败仍继续执行后续步骤且无备份回滚。
   - 核查 `ipoe` 仓 `build_ipoe_pkg.sh`：L47 将 `ipoe-cli` 版本写死为 `1.4.0`，产包固定命名为 `ipoe_pkg.tar.gz` / `ipoe_pkg_debug.tar.gz`，无 `manifest.json`、SHA256 与目标 OS/架构声明。
   - 核查 `ipoe` 仓 `upgrade_ipoe_rpm.sh`（及 `install_ipoe_rpm.sh`）：同样无 `set -e`，先 `rpm -e` 卸载旧包再安装新包（中途失败即留下半残运行环境），且 L42 直接覆盖 `/etc/vbras/startup.conf` 未恢复原配置。

5. **设备侧版本上报不真实与存量环境 Bootstrap 缺口**：
   - 核查 [metaRoutes.ts](../ibr-local-web/server/src/routes/api/metaRoutes.ts)（L67–L69）：`GET /api/version` **硬编码返回 `version: '2.0.0'`**，无法反映实际运行版本与提交号。
   - 核查 [statusRoute.ts](../ibr-local-web/server/src/routes/api/statusRoute.ts)（L84）：`version` 取自 `vbras` CLI 的 `show version`，当 `vbras` 停机或未运行时无法获取设备底层版本；`ibr-local-agent` 完全没有独立版本元文件。
   - 存量 IBR 上尚未部署升级守护服务，首次落地前需通过一次离线补装脚本接入。此外，`Paas-VRv2` 独立仓与本仓 `ibr-local-web/`、`ibr-local-agent/`、`ipoe` 存在多仓源码并存，发版打包需先收口唯一来源。

### 1.4 备选方案对比

| 方案 | 核心机制 | 优点 | 缺点与风险 | 结论 |
|---|---|---|---|---|
| **方案 A（推荐）** | **控制器包库编排 + 设备 `ibr-updater.service`（UDS）+ HTTP Range Pull 拉包** | 与 `sdnc-updater` 完全同构；不存全网 SSH 密码；支持先预分发再维护窗秒级切换；断网可本地自治回滚；天然适配后续 NAT 轮询扩展 | 存量设备需做一次离线补装注入 `ibr-updater`（含公钥与密钥） | **推荐采用** |
| **方案 B** | 控制器保存各 IBR 的 SSH 用户名/密码/私钥，经 `ssh/scp` 推送安装 | 存量设备零预装 | 控制器变成全网高危 `root` 凭证库；密码变更即失控；控制器重启会打断升级且无本地自治回滚 | **不推荐**（仅限运维终端一次性补装脚本使用） |
| **方案 C** | `ibr-local-web` 进程内直接覆盖自身代码并自重启，或走 `csmctl` 8015 `ExecuteUtil` | 无需额外守护进程 | 升级自身时进程自杀，无法做启动后健康验收与失败自动回滚；`ExecuteUtil` 无流控与验签，不符合安全与稳定性基线 | **不推荐** |

### 1.5 一期目标（In Scope）与非目标（Out of Scope）

**一期（Phase 0 + Phase 1）目标：**
1. 落地 `product: "ibr"` 的 Schema v2 升级包规范、Ed25519 离线签名校验与 `/api/north/v1/updater/*` 强制鉴权。
2. 落地设备侧真实版本元信息（`.paas-meta.json` 必填，同步预留 `.agent-meta.json` / `.ipoe-meta.json` 采集字段）与管理口心跳附带版本上报缓存。
3. 落地设备侧 `ibr-updater.service`、`ibr-local-web` UDS 代理及 `/opt/paas-vr-v2` 的 `releases/current/shared` 原子发布结构，打通 `paas-hotfix` 与 `paas-full` 双模式升级、健康验收与自动/手工回滚。
4. 落地 `sdnc-console` 设备包库（4 MiB 分片上传）、单机/批量（默认串行 + 失败即止）预分发与升级任务状态机、前端页面及 `build-ibr-paas-bundle.mjs` 打包工具链。

**一期明确非目标：**
- 不包含 `ibr-local-agent`（`03` 包）、`ipoe-cli`、`ipoe-core`（`vbras`/`frr`/`strongswan`/`keepalived`）与 OS 内核的远程升级执行。
- 一期不实现 NAT 后轮询或仅云端下连推送的运行态代码，但在 §8 冻结抽象接口，避免二期重构。
- 禁止在设备现场执行 `npm install`、`tsc`、`vite build` 等构建或联网操作。

---

## §2 总体架构与安全设计

### 2.1 总体架构拓扑

沿用 [sdnc-offline-upgrade-design.md](./sdnc-offline-upgrade-design.md) §2 的安全隔离思路：由设备本机常驻的 **`ibr-updater.service`** 作为唯一的安装目录变更、systemd 重启与版本回滚执行者；`ibr-local-web` 仅作为受严密鉴权保护的北向 UDS 代理；`sdnc-console` 负责分片收包、签名预检、持久化包库、批次编排、短期下载鉴权与审计。

```text
+-------------------------------------------------------------------------+
|  云侧管理节点 (sdnc-console :5001)                                        |
|                                                                         |
|  [Web UI: 平台升级 | IBR设备升级]                                        |
|         │ 4 MiB 分片上传 / 选机 / 预检 / 预分发 / 滚动执行 / 轮询          |
|         ▼                                                               |
|  [DeviceUpgradeService + Orchestrator + SQLite]                         |
|    ├── 包库卷: /opt/sdnc/device-bundles/<bundleId>.zip                  |
|    ├── 公钥卷: /opt/sdnc/ibr-trusted-keys/<keyId>.pem (:ro)             |
|    ├── ① 控制指令 (HTTP POST + X-SDNC-North-Key, 仅传 bundleId/相对路径) ─┼──┐
|    └── ② 分片/断点拉包口 (/api/public/device-upgrade/.../download, Bearer) ◀┼─┐│
+-------------------------------------------------------------------------+ ││
                                                                            ││
                     独立带外管理网（一期假设双向可达）                       ││
                                                                            ││
+-------------------------------------------------------------------------+ ││
|  IBR 实例节点 (Ubuntu 20.04 x86_64)                                      │ ││
|                                                                         │ ││
|  [ibr-local-web :3000 (paas-vr-v2.service)]                             │ ││
|    ├── /api/north/v1/updater/*  <── requireStrictNorthKey (503/401) ◀───┼─┼┘
|    └── UDS 转发 (socketPath: /run/ibr-updater/updater.sock)             │ │
|         │                                                               │ │
|         ▼                                                               │ │
|  [ibr-updater.service (Python 3 标准库 + openssl)]                      │ │
|    ├── 验签: Ed25519 (manifest.sig) + 重复 entry 检查 + SHA256          │ │
|    ├── 拉包: 拼接本地 sdnc_console_base + 相对 downloadPath (Range Pull)┼─┘
|    ├── 原子切换: /opt/paas-vr-v2/releases/<id>  <── current 软链         |
|    ├── 共享配置: /opt/paas-vr-v2/shared/server.env                      |
|    ├── 验收: systemctl is-active + GET 127.0.0.1:3000/api/public/health |
|    └── 自治回滚: 恢复上一 release 软链 + 台账 /var/lib/ibr-updater/     |
+-------------------------------------------------------------------------+
```

### 2.2 为什么独立 `ibr-updater.service`

1. **避免自身升级自杀**：`ibr-local-web` 升级重启时若由自己执行替换和 `systemctl restart paas-vr-v2`，进程会被 `SIGTERM` 终止，无法完成重启后健康检查、版本比对与失败回滚。
2. **特权最小化隔离**：`ibr-local-web` 不直接操作 `/opt/paas-vr-v2/current` 或执行任意 `systemctl` / Shell 命令；UDS 仅暴露固定白名单原语，不接受任何绝对路径或命令字符串。
3. **本地自治与断网自愈**：即使升级瞬间管理网闪断或 `sdnc-console` 同步维护，`ibr-updater` 仍会在本地完成 60s 验收，超时或启动崩溃立即自动回滚到上一版本并落盘 `history.jsonl`。

### 2.3 四道安全防线（Phase 1 强制同步落地）

#### 防线一：设备北向控制通道强制 Fail-Closed 鉴权

由于 [northAuth.ts](../ibr-local-web/server/src/middleware/northAuth.ts)（L31–L40）在未配置 `SDNC_NORTH_API_KEY` 时默认直接放行，继续沿用该默认行为将使 `/api/north/v1/updater/*` 裸奔。

- **设计硬约束**：在 `ibr-local-web` 新增独立中间件 `requireStrictNorthKey` 专用于 `/api/north/v1/updater/*`（不改变现有只读排障路由的既有兼容逻辑，避免存量环境旧巡检功能突然中断）：
  - 若设备本机未配置有效 `SDNC_NORTH_API_KEY`（空字符串或缺失），**直接返回 `503 Service Unavailable`**（`北向升级鉴权密钥未配置，拒绝执行`）；
  - 若请求头 `X-SDNC-North-Key` 缺失或与配置不匹配（`crypto.timingSafeEqual` 校验），**返回 `401 Unauthorized`**。
- **密钥粒度演进**：一期优先推荐「每台 IBR 独立 Token（随补装生成并在注册/上报或平台台账关联）」；若受限于存量注入方式需先用「环境级共享 `SDNC_NORTH_API_KEY`」，须同步在 `VRConfig` 与设备端配置预留每机独立覆盖字段以便平滑升级。

#### 防线二：Ed25519 离线包数字签名与双重独立验签

即使管理网采用明文 HTTP 或控制面凭据局部泄露，只要发版私钥未泄露，攻击者也无法伪造可被 `ibr-updater` 接受的升级包。

- **签名对象与格式（规避跨语言 JSON 序列化差异）**：
  - 对 **`manifest.json` 原始 UTF-8 字节流**直接计算 Ed25519 签名（不经过“解析后重新 `JSON.stringify`”规范化），将 **64 字节原始二进制签名**写入压缩包根目录 **`manifest.sig`**。
  - `manifest.json` 中显式绑定元数据，禁止通过修改或删除字段做算法降级：
    ```json
    "signature": {
      "alg": "ed25519",
      "keyId": "ibr-rel-2026q4",
      "file": "manifest.sig"
    }
    ```
- **零 pip 依赖验签实现**：
  - **Python 3.8 标准库不包含 Ed25519 原语**（`hashlib`/`hmac` 不支持非对称验签）；设备侧 `ibr-updater.py` 既不引入 `cryptography`/`PyNaCl` 等三方依赖，也不调用可能正在被升级的 Node。
  - 利用 Ubuntu 20.04 原生内置的 `openssl`（`>= 1.1.1`，通过 `subprocess` 参数列表执行、禁止 `shell=True`）：
    ```bash
    openssl pkeyutl -verify -pubin \
      -inkey /etc/ibr-updater/trusted-keys/<keyId>.pem \
      -rawin -in <tmp>/manifest.json -sigfile <tmp>/manifest.sig
    ```
    要求退出码为 `0` 且标准输出为 `Signature Verified Successfully` 方可通过。
  - `sdnc-console` 上传合并阶段使用 Node 20 内置 `node:crypto` 的 `crypto.verify(null, manifestBytes, pubKeyObj, sigBytes)` 做前置验签，不合格的包直接拒绝入库；`ibr-updater` 在设备侧做**独立二次验签**。
- **Zip 结构防篡改硬校验**（先于验签与解压执行）：
  1. **拒绝重复 Zip Entry 名称**：遍历 `zipfile.infolist()` 若发现重名条目直接报错拒绝（防止 `zip.read()` 与后续解压覆盖读到不同条目绕过验签）。
  2. **大小与命名约束**：要求 `manifest.json`（`<= 1 MiB`）与 `manifest.sig`（严格 `== 64` 字节）均存在；校验 `signature.alg === "ed25519"`、`signature.file === "manifest.sig"`、`signature.keyId` 匹配 `^[a-zA-Z0-9._-]+$` 且对应公钥存在。
  3. **产物强校验**：依次核验 `artifacts[]` 每个条目的精确 `sizeBytes` 与 `sha256`，解压强制校验路径不越界且拒绝符号链接/特殊文件节点。

#### 防线三：短期下载 Token（防包库未授权下载）

- 下载口 `GET /api/public/device-upgrade/bundles/:bundleId/download` 属于 `/api/public/*` 跨机路径，不走用户浏览器 Cookie/JWT，必须通过请求头 **`Authorization: Bearer <downloadToken>`** 鉴权（**严禁放到 URL query 参数**，避免被接入日志/反向代理持久化泄露）。
- 控制器在 `STAGING` 触发时生成 32 字节随机 Token，数据库 `ibr_upgrade_tasks` 仅落盘 `SHA256(token)` 与过期时间（默认 **TTL 15 分钟**），绑定 `(bundleId, vrUuid, taskId)` 三元组。
- 为支持断点续传，同一 `taskId` 在 `STAGING` 状态期间允许复用该 Token 发起多个 HTTP `Range` 请求；一旦任务离开 `STAGING`（进入 `STAGED`/`FAILED`/取消），立即清空 `downloadTokenHash` 使之失效。

#### 防线四：防 SSRF 与防绝对路径传递

- 控制器向设备下发 `POST /v1/stage` 指令时，**严禁传递完整下载 URL（如 `http://...`）或任何绝对路径**，仅传递安全标识符 `bundleId`（校验 `^[a-zA-Z0-9._-]+$`）与相对路径 `downloadPath`（如 `/api/public/device-upgrade/bundles/<bundleId>/download`）。
- `ibr-updater` 自行读取设备本地 `vrwizard` / `sdncServiceConfig` 配置的 `sdnc_console_base`（或 `/etc/ibr-updater/updater.env` 中白名单 `ALLOWED_BUNDLE_ORIGINS`）拼接目标地址，拒绝重定向到白名单之外的主机，防止 SSRF 攻击设备内网。

### 2.4 密钥生命周期与管理规范

| 环节 | 规范要求 |
|---|---|
| **私钥保管** | 仅驻留发布机/离线签名机（或 CI 受保护 Secret）；**严禁**提交到 Git 仓库、打入容器镜像、存放于 `sdnc-console` 宿主机或任何 IBR 设备 |
| **环境隔离** | 开发测试私钥（如 `ibr-dev-test`）与生产发版私钥（如 `ibr-rel-2026q4`）严格分离；生产公钥目录绝不预置开发测试公钥 |
| **公钥分发** | 存放在设备 `/etc/ibr-updater/trusted-keys/<keyId>.pem`（权限 `0444`，属主 `root:root`），及控制器 `/opt/sdnc-stack/ibr-trusted-keys/<keyId>.pem`（容器只读挂载） |
| **平滑轮换** | 支持目录内同时保留多把 `.pem` 公钥：先通过发版/维护窗新增新 `keyId` 公钥 → 切换签名机用新私钥签名 → 待全网不再回滚旧包后移除旧公钥 |

### 2.5 RBAC 与审计

- 沿用 [definitions.ts](../backend/src/permissions/definitions.ts) 中的 `system.upgrade:read` 与 `system.upgrade:write` 权限（是否需拆分为独立设备权限列为 §10.5 待确认议题）。
- 所有关键动作（包上传/验签失败/删除、批次创建/预分发/启动/暂停/取消、单机回滚）均写入平台操作审计日志（记录操作人、源 IP、`bundleId`、目标版本、`vrUuid` 列表与终态）；设备侧操作台账由 `ibr-updater` 落盘为唯一本地事实源。

---

## §3 设备侧目录布局、版本元数据与 PaaS 升级机制

### 3.1 统一版本元信息（彻底替换硬编码）

1. **PaaS 版本元文件 `/opt/paas-vr-v2/current/.paas-meta.json`**（随每次构建产出）：
   ```json
   {
     "component": "paas",
     "version": "2.1.0",
     "buildId": "20261217-a1b2c3d4",
     "gitCommit": "a1b2c3d4",
     "builtAt": "2026-12-17T06:00:00Z",
     "nodeVersion": "22.17.0",
     "depLockSha256": "<sha256 of ibr-local-web lock + server package.json>",
     "bundleType": "paas-full"
   }
   ```
2. **改造 `ibr-local-web` 现有版本接口**：
   - `GET /api/version`（[metaRoutes.ts](../ibr-local-web/server/src/routes/api/metaRoutes.ts) L67–L69）：不再硬编码 `'2.0.0'`，改为优先读取 `.paas-meta.json`，缺失时回退读取 `package.json`。
   - `GET /api/public/health`（[index.ts](../ibr-local-web/server/src/index.ts) L32–L34）：在不泄露敏感环境信息的原则下，补充只读字段 `version`、`buildId`、`gitCommit`、`depLockSha256`，供 `ibr-updater` 重启后免登录验收（无需额外向设备开放特权凭证）。
3. **预留 Agent 与 IPOE 版本采集口径**（Phase 0 同步打通探测字段）：
   - Agent：预留读取 `/rhos/etc/agent/.agent-meta.json`（若尚未接入升级，标为 `unmanaged`）。
   - IPOE：结合 `/rhos/.ipoe-meta.json` 与 `dpkg-query -W`（`vbras`、`frr`、`strongswan`）或 `rpm -q` 采集，同时采集 `os`（`/etc/os-release`）、`arch`（`uname -m`）、`kernel`（`uname -r`），**即使 `vbras` 停机也能准确上报，不再单纯依赖 `show version`**。

### 3.2 版本上报与控制台缓存

- 扩展 [managementIpReporter.ts](../ibr-local-web/server/src/lib/managementIpReporter.ts) 向控制器发送的 `POST /api/public/vr-config/report-management-ip` 载荷，新增可选字段 `software_versions`：
  ```json
  "software_versions": {
    "paas": { "version": "2.1.0", "buildId": "20261217-a1b2c3d4", "gitCommit": "a1b2c3d4", "depLockSha256": "..." },
    "agent": { "version": null, "managed": false },
    "ipoe": { "vbras": "...", "frr": "9.1.2", "os": "ubuntu-20.04", "arch": "x86_64", "kernel": "5.15.0-..." },
    "updater": { "available": true, "version": "1.0.0", "keyIds": ["ibr-rel-2026q4"] }
  }
  ```
- 将 `software_versions` 摘要指纹纳入 `shouldSkipDuplicateManagementIpReport()`（`managementIpReporter.ts` L294–L319）的去重条件：无变化时不增加心跳请求量；`paas-vr-v2.service` 升级重启时走 `label === 'startup'` 强制实报，秒级刷新控制器台账。
- `VRConfig` 实体（[VRConfig.ts](../backend/src/entities/vRouter/VRConfig.ts)）新增 2 个可空列：`softwareVersionsJson`（`text`）与 `softwareVersionsUpdatedAt`（`datetime`），沿用 `paasNicIdentityJson` 惯例，在 [database.ts](../backend/src/config/database.ts) 通过幂等 `PRAGMA table_info` + `ALTER TABLE` 启动补齐，兼容 `DB_SYNC=false` 生产库。

### 3.3 `/opt/paas-vr-v2` 原子发布目录布局与 ESM 约束

经核查 [vrwizard.ts](../ibr-local-web/server/src/vrwizard.ts)（L120–L129），IBR 的业务状态文件全部位于 `/opt/paas-vr-v2/` 之外（`/var/lib/vrwizard/state.json`、`/usr/local/src/vrconf/nic_roles.conf`、`registervr.conf`、`vrcontrol.conf`）。`/opt/paas-vr-v2/` 内部唯一需要跨版本保留的是运行时配置 **`server/.env`**（及可选根目录 `.env`）。

因此对设备端 `/opt/paas-vr-v2` 采用标准的 **`releases/ + current + shared/` 原子发布结构**：

```text
/opt/paas-vr-v2/
├── current -> /opt/paas-vr-v2/releases/2.1.0-20261217a1b2c3   # 原子软链切换
├── shared/
│   └── server.env                                              # 持久化环境变量 (PORT/SDNC_NORTH_API_KEY等)
└── releases/
    ├── 2.0.0-legacy/                                           # 存量补装迁入基线
    └── 2.1.0-20261217a1b2c3/
        ├── .paas-meta.json
        ├── web/
        │   └── dist/
        └── server/
            ├── .env -> /opt/paas-vr-v2/shared/server.env       # 指向共享 .env
            ├── package.json                                    # 必须保留! 含 "type": "module"
            ├── dist/
            └── node_modules/
```

**两项关键实现约束（踩坑预防）：**
1. **必须保留每个 release 下的 `server/package.json`**：核查 [ibr-local-web/server/package.json](../ibr-local-web/server/package.json)（L4），后端使用原生 ES Module（`"type": "module"`），运行时依赖仅 4 个轻量包（`cors`、`dotenv`、`express`、`jose`）。不同于 `sdnc-console`（CommonJS，热补丁严禁携带 `package.json`），`paas-vr-v2` 若缺失 `server/package.json` 会导致 Node 将 `dist/*.js` 误按 CommonJS 解析而直接崩溃启动失败。
2. **原子切链方式**：先在临时软链 `current.next` 指向新 release，再通过 `os.replace(tmp_link, current_link)`（底层等效 `mv -T`）原子替换，避免 `ln -sfn` 在极短时间窗内产生断链；同时 `paas-vr-v2.service` 固定配置：
   - `WorkingDirectory=/opt/paas-vr-v2/current/server`
   - `EnvironmentFile=-/opt/paas-vr-v2/shared/server.env`
   - `ExecStart=/usr/local/bin/node dist/index.js`

### 3.4 `paas-hotfix` 与 `paas-full` 双模式

两者共用同一套 `releases/<releaseId>` 创建与 `current` 原子切换流水线，区别仅在包体内容与依赖处理：

| 模式 | 典型包体积 | 包内载荷 | 预检约束 | `node_modules` 与 Node 处理 |
|---|---|---|---|---|
| **`paas-hotfix`** | 约 **5–10 MB** | `server/dist/`、`server/package.json`、`web/dist/`、`.paas-meta.json` | 强校验包内 `dependencyLockHash.paas` 与设备当前 `current/.paas-meta.json` 的 `depLockSha256` 完全一致 | 新建 `releases/<id>` 后直接 `cp -a` 复用 `current/server/node_modules`（4 个小包，毫秒级），再覆盖新 `dist`；不改 Node |
| **`paas-full`** | 不含 Node 约 **10–15 MB**；含 Node 运行时约 **40 MB** | `server/dist/`、`server/package.json`、`server/node_modules/`、`web/dist/`、`.paas-meta.json` + 可选 `node-runtime.tar.xz` | 校验 `targetOs`、`arch`、`minFromVersion`、`minNodeVersion` | 完整解压自包含 `server/node_modules/`；若携带新 Node 运行时，先解至 `/opt/node-<ver>`，切换时更新 `/usr/local/bin/node` 软链（回滚时同步切回旧 Node 版本） |

- **`depLockSha256` 计算口径**：取规范化为 LF 换行的 [ibr-local-web/package-lock.json](../ibr-local-web/package-lock.json) 与 [ibr-local-web/server/package.json](../ibr-local-web/server/package.json) 组合 SHA256。

### 3.5 `ibr-updater` 自身升级预留

`ibr-updater.py` 为单文件 Python 3 标准库实现，一期不纳入批量 UI 升级流程（可通过 `02` 离线包或运维补装更新），但架构上预留扩展能力：未来支持 `components: ["updater"]` 时，新脚本先原子写入 `/opt/ibr-updater/ibr-updater.py.next` 并语法自检（`python3 -m py_compile`），保存旧版到 `.bak`，再通过 `systemd-run --no-block` 异步重启 `ibr-updater.service` 并由本地健康检测失败时自动回退 `.bak`。

---

## §4 统一升级包规范与打包工具链

### 4.1 `manifest.json`（Schema v2，`product: "ibr"`）与 `manifest.sig`

延续 [sdnc-offline-upgrade-design.md](./sdnc-offline-upgrade-design.md) §4.1 的 Schema v2 骨架，新增面向裸机设备的 OS/架构与 Ed25519 签名描述字段：

```json
{
  "schemaVersion": 2,
  "product": "ibr",
  "bundleType": "paas-hotfix",
  "targetVersion": "2.1.0-hf.20261217.1",
  "baseVersion": "2.1.0",
  "minFromVersion": "2.0.0",
  "targetOs": "ubuntu-20.04",
  "arch": "x86_64",
  "minKernel": null,
  "minNodeVersion": "22.0.0",
  "components": ["paas"],
  "rollbackSupported": true,
  "builtAt": "2026-12-17T06:00:00Z",
  "gitCommit": "a1b2c3d4",
  "buildId": "20261217-a1b2c3d4",
  "releaseNotes": "修复网卡身份校验、补充软件版本上报",
  "dependencyLockHash": {
    "paas": "sha256:..."
  },
  "artifacts": [
    {
      "component": "paas",
      "kind": "paas-app-tar",
      "path": "paas/paas-app.tar.gz",
      "sizeBytes": 6291456,
      "sha256": "..."
    }
  ],
  "signature": {
    "alg": "ed25519",
    "keyId": "ibr-rel-2026q4",
    "file": "manifest.sig"
  }
}
```

关键字段说明：
- `product`：固定 `"ibr"`，防止与云侧 `"sdnc"` 升级包混传（两类上传接口各自严格校验 `product`）。
- `bundleType`：一期允许 `"paas-hotfix"`、`"paas-full"`；二/三期扩展 `"agent"`、`"ipoe-cli"`、`"ipoe-core"`。
- `targetOs` / `arch` / `minKernel`：`paas-hotfix` 为平台无关纯 JS 时可标 `"any"`（`arch: "any"`），含原生依赖或 Node 运行时的 `paas-full` 与后续 `ipoe` 包必须显式声明（如 `"ubuntu-20.04"` / `"x86_64"`）。

### 4.2 包命名与目录布局

```text
ibr-paas-hotfix-2.1.0-hf.20261217.1-base2.1.0.zip
├── manifest.json
├── manifest.sig                     # 64 字节 Ed25519 原始二进制签名
└── paas/
    └── paas-app.tar.gz              # .paas-meta.json + server/dist + server/package.json + web/dist

ibr-paas-full-2.1.0-ubuntu2004-x86_64.zip
├── manifest.json
├── manifest.sig
└── paas/
    ├── paas-app.tar.gz              # 含 server/node_modules (npm install --omit=dev)
    └── node-runtime.tar.xz          # 可选: Node 22 LTS 离线运行时
```

### 4.3 打包与签名工具链

1. **`tools/build-ibr-paas-bundle.mjs`**：正式取代临时脚本 [\_build\_02\_paas\_offline.mjs](../tools/_build_02_paas_offline.mjs)，参考 [build-sdnc-hotfix-bundle.mjs](../tools/build-sdnc-hotfix-bundle.mjs)：
   - 支持 `--mode=hotfix|full`、`--target-version`、`--base-version`、`--base-ref`、`--key-id`、`--private-key`；
   - `--mode=hotfix` 时自动执行 `git diff <base-ref>..HEAD` + 工作区依赖锁检查（命中 `ibr-local-web/package-lock.json` 或 `ibr-local-web/server/package.json` 变更即中止，强制要求改打 `paas-full`）；
   - 生成确定性 `.paas-meta.json` 与 `paas-app.tar.gz`，计算 SHA256 后写出 `manifest.json` 并签名生成 `manifest.sig`。
2. **`tools/ibr-bundle-sign.mjs`**：基于 `node:crypto` 提供 `keygen`（生成 PKCS#8 私钥 + SPKI 公钥 `.pem` 与 `keyId`）、`sign`、`verify` 子命令。
3. **多仓同步纪律**：鉴于团队同时存在 `Paas-VRv2` 独立仓与本仓 `ibr-local-web/`，正式打包脚本应绑定明确源码路径并核对 Git 状态，避免旧代码误打入正式发布包（同步机制列为 §10.5 议题）。

---

## §5 接口协议、数据模型与双层状态机

### 5.1 控制器持久化包库与 SQLite 数据模型

与云侧 `sdnc-updater` “单机消费完即删包”不同，控制器向 N 台 IBR 分批推送升级时包文件必须持久化保存：
- 新增宿主机持久化卷 `/opt/sdnc-stack/device-bundles` → 容器内 `/opt/sdnc/device-bundles`（环境变量 `SDNC_DEVICE_BUNDLES_DIR`）。
- 复用 `UpgradeUploadService` 分片接收逻辑，合并并完成 `manifest.json` / `manifest.sig` / SHA256 验签后移入 `device-bundles/<bundleId>.zip`；保留策略默认保留最近 10 个包，且**被任何非终态 Batch 引用的包禁止删除**。

在 `sdnc-console` SQLite 中新增 3 张表（TypeORM 实体 + `database.ts` 幂等建表，适配 `DB_SYNC=false`）：

| 表名 | 核心字段 | 说明 |
|---|---|---|
| **`ibr_upgrade_bundles`** | `id`, `fileName`, `sizeBytes`, `sha256`, `product`, `bundleType`, `targetVersion`, `baseVersion`, `minFromVersion`, `targetOs`, `arch`, `componentsJson`, `signatureKeyId`, `signatureVerified`, `rollbackSupported`, `manifestJson`, `releaseNotes`, `uploadedBy`, `createdAt` | 持久化设备升级包元信息索引；`signatureVerified` 记录入库验签结果 |
| **`ibr_upgrade_batches`** | `id`, `bundleId`, `mode`（`"stage" \| "apply"`）, `status`, `concurrency`, `failFast`, `totalCount`, `succeededCount`, `failedCount`, `operator`, `createdAt`, `startedAt`, `finishedAt` | 批次级编排任务；默认 `concurrency = 1`、`failFast = true` |
| **`ibr_upgrade_tasks`** | `id`, `batchId`, `vrUuid`, `vrName`, `managementIp`, `seq`, `stageStatus`, `status`, `deviceJobId`, `fromVersion`, `toVersion`, `downloadTokenHash`, `downloadTokenExpiresAt`, `errorMessage`, `logTail`, `startedAt`, `finishedAt`, `updatedAt` | 单台设备的预分发与升级子任务；支持断点续传凭证与重启恢复轮询 |

### 5.2 控制面 Web API 与设备下载口

**管理面接口（前缀 `/api/system/device-upgrade`，RBAC 鉴权）：**

| 接口 | 说明 |
|---|---|
| `GET /devices` / `POST /devices/refresh-versions` | 查询 IBR 实例版本矩阵、Updater 接入状态；支持按需并发拉取选中或全部在线设备 `GET /api/north/v1/updater/status` 并回写 `VRConfig` 缓存 |
| `POST /uploads/init`、`PUT /uploads/:uploadId/chunks/:index`、`POST /uploads/:uploadId/complete` | 4 MiB 分片上传 + Ed25519 前置验签 + 入库，返回 `bundle` 元信息 |
| `GET /bundles` / `DELETE /bundles/:bundleId` | 列表查看已入库设备升级包；删除未被非终态批次引用的包 |
| `POST /batches/preflight` | 传入 `bundleId` + `vrUuids[]`，逐台校验代理可达性、磁盘余量、OS/架构、基础版本与 `depLockSha256` 兼容性，返回逐机预检矩阵 |
| `POST /batches`、`POST /batches/:batchId/stage`、`POST /batches/:batchId/apply` | 创建批次、触发预分发（仅拉包+验签，不重启）、触发滚动应用（若已预分发则直接就地切换） |
| `POST /batches/:batchId/pause`、`resume`、`cancel` | 暂停后续排队设备、恢复执行、取消尚未开始的排队任务 |
| `GET /batches`、`GET /batches/:batchId`、`GET /history` | 分页查询批次、子任务状态与设备日志摘要、历史升级台账 |
| `POST /devices/:vrUuid/rollback` | 对指定单台设备触发手工回滚（下发至设备 `ibr-updater` 执行） |

**设备下载接口（免用户登录，短期 Token 鉴权）：**
- `GET /api/public/device-upgrade/bundles/:bundleId/download`
  - 必须携带请求头 `Authorization: Bearer <downloadToken>`（同时需在请求头或内部查表匹配允许的 `vrUuid`），校验 `SHA256(token) === task.downloadTokenHash` 且未过期且 `task.status === 'STAGING'`。
  - 完整支持 HTTP `Range: bytes=start-end`、`206 Partial Content`、`Accept-Ranges: bytes` 与 `Content-Length`，便于大包流式读取与断点续传。

### 5.3 设备侧北向代理与 `ibr-updater` UDS 内部协议

- **`ibr-local-web` 路由**：挂载 `/api/north/v1/updater/*` 并强制经过 `requireStrictNorthKey` 中间件。内部通过 Node 原生 `http.request({ socketPath: '/run/ibr-updater/updater.sock' })` 转发，携带读取自 `/etc/ibr-updater/updater.env` 的本机共享 `X-Updater-Token`。
- **`ibr-updater.service` UDS 原语**（监听 `/run/ibr-updater/updater.sock`，权限 `0660`；严禁开放任何任意文件路径或命令执行接口）：
  - `GET /v1/status`：返回 `updaterVersion`、trusted keyIds、可用磁盘空间、PaaS 当前版本（`.paas-meta.json`）、`paas-vr-v2.service` 状态、可回滚版本信息、当前运行中/最近任务。
  - `POST /v1/stage`：入参 `{ jobId, bundleId, downloadPath, downloadToken, sha256, sizeBytes }`，落盘任务后后台通过 `Range` 流式下载至 `staging/<bundleId>.part`，校验整包 SHA256 与 Ed25519 签名后原子移入 `bundles/<bundleId>.zip`。
  - `POST /v1/inspect`：入参 `{ bundleId }`，基于本地已下载包再次执行全结构与兼容性预检。
  - `POST /v1/jobs`：入参 `{ jobId, bundleId, mode: "apply", operator }`（若尚未本地 stage 则同时附带 `downloadPath`/`downloadToken`），立即落盘并返回 `202 Accepted`。
  - `GET /v1/jobs/:jobId`：返回设备侧任务当前状态、阶段、日志尾部与结果。
  - `POST /v1/rollback`：入参 `{ jobId, operator }`，回切上一版本 `release` 并验收。
  - `GET /v1/history`、`DELETE /v1/bundles/:bundleId`：读取本机历史台账、清理已预分发未消费包。

### 5.4 双层状态机与并发控制

#### 1. 设备侧单机任务状态机（`ibr-updater`）

```mermaid
stateDiagram-v2
    [*] --> PENDING: "受理 stage 或 apply"
    PENDING --> STAGING: "本地无包，发起 Range Pull"
    PENDING --> VALIDATING: "本地已预分发包"
    STAGING --> STAGED: "仅 stage 模式：SHA256 与验签通过"
    STAGING --> VALIDATING: "apply 模式：拉包完成"
    STAGING --> FAILED: "下载超时/断流或哈希不匹配"
    STAGED --> [*]
    VALIDATING --> BACKING_UP: "Ed25519 验签/版本/依赖/磁盘通过"
    VALIDATING --> FAILED: "验签失败或不兼容"
    BACKING_UP --> APPLYING: "记录 previous release 指针"
    APPLYING --> RESTARTING: "解压新 release 并原子切换 current"
    APPLYING --> ROLLING_BACK: "解压或写文件异常"
    RESTARTING --> VERIFYING: "systemctl restart paas-vr-v2"
    RESTARTING --> ROLLING_BACK: "restart 命令异常"
    VERIFYING --> SUCCEEDED: "连续 2 次健康+版本核验通过"
    VERIFYING --> ROLLING_BACK: "60s 内不健康或版本不匹配"
    ROLLING_BACK --> ROLLED_BACK: "切回 previous release 且健康通过"
    ROLLING_BACK --> ROLLBACK_FAILED: "回滚后仍不健康"
    SUCCEEDED --> [*]
    FAILED --> [*]
    ROLLED_BACK --> [*]
    ROLLBACK_FAILED --> [*]
```

#### 2. 控制器批次与子任务状态机

- **Batch 状态**：`DRAFT` → `STAGING` / `READY` → `RUNNING`（支持 `PAUSED` ↔ `RUNNING`、`CANCELLED`）→ `SUCCEEDED` / `PARTIAL_FAILED` / `FAILED`。
- **Task 状态**：`PENDING` → `STAGING` → `STAGED` → `QUEUED` → `RUNNING` → `SUCCEEDED` / `FAILED` / `ROLLED_BACK` / `ROLLBACK_FAILED` / `SKIPPED`（前序失败触发 `failFast` 熔断时，未开始设备标为 `SKIPPED`）。

#### 3. 并发保护与重启自愈

- **设备侧单飞锁**：`ibr-updater` 同一时刻仅允许 1 个非终态任务，并发触发返回 `409 Conflict`。
- **控制器全局约束**：同台 `vrUuid` 同时仅允许 1 个非终态 `Task`；批量 `apply` 默认 `concurrency = 1`、`failFast = true`。
- **与云侧维护门禁联动**：协同 [upgradeMaintenanceGate.ts](../backend/src/utils/upgradeMaintenanceGate.ts)，云侧自身升级期间（`isUpgradeInProgress()` 为真）禁止启动新的设备 `apply` 批次。
- **重连与断线容忍**：重启 `paas-vr-v2.service` 期间，设备 `:3000` 会短暂出现 3–10s `ECONNREFUSED`，控制器轮询器对此做**指数退避容忍**（默认连续 3 分钟仍失联才判超时，避免重启瞬间误报失败）；`sdnc-console` 自身重启恢复启动后，自动扫描 SQLite 中非终态 `Task` 并继续轮询设备 `GET /v1/jobs/:deviceJobId`。

### 5.5 现有代码复用清单

| 现有模块 | 复用部分 | 新建 / 改造策略 |
|---|---|---|
| [sdnc-updater.py](../tools/sdnc-updater/sdnc-updater.py) | `safe_extract_zip`、`safe_extract_tar`、`compare_semver`、`SAFE_ID_RE`、状态机落盘与 `history.jsonl` 模式 | 提取/改写为 `ibr-updater.py`（复用约 50%–60% 逻辑，新增 `openssl` Ed25519 验签、`Range` Pull、软链原子发布） |
| [UpgradeUploadService.ts](../backend/src/services/UpgradeUploadService.ts) | 4 MiB 分片上传、SHA256 校验与临时会话目录管理 | 抽象共享上传工具，合并校验后按包类型分别交由云侧或 `device-bundles` |
| [OfflineUpgradeSettings.tsx](../frontend/src/pages/settings/OfflineUpgradeSettings.tsx) | 分片上传交互、阶段条与历史台账展示风格 | 拆出通用分片上传组件，主页面改造为双 Tab |
| [build-sdnc-hotfix-bundle.mjs](../tools/build-sdnc-hotfix-bundle.mjs) | 依赖锁漂移检测与确定性 tar/zip 逻辑 | 参考实现 `tools/build-ibr-paas-bundle.mjs` + `tools/ibr-bundle-sign.mjs` |

---

## §6 健康验收、备份策略与回滚保障

### 6.1 `VERIFYING` 严格验收标准（总超时 `60s`，间隔 `2s`）

1. **进程稳定度**：`systemctl is-active paas-vr-v2.service` 返回 `active`，且通过 `systemctl show -p MainPID,NRestarts` 核验连续两次间隔 `2s` 探测 PID 未跳变、重启计数未增长（防止崩溃循环）。
2. **HTTP 与版本生效核验**：调用 `GET http://127.0.0.1:3000/api/public/health` 返回 HTTP `200`，JSON 中 `ok === true`，且 `version`、`buildId`、`gitCommit` 与升级包 `manifest.json` 完全一致（连续 2 次探测通过）。
3. **软链与配置可读**：核验 `/opt/paas-vr-v2/current` 指向目标 `releases/<id>` 且 `/opt/paas-vr-v2/shared/server.env` 存在可读。

### 6.2 备份目录、磁盘门槛与清理

- **设备侧持久目录 `/var/lib/ibr-updater/`**：
  - `jobs/<jobId>.json`：设备单机任务状态与详细日志（与控制台断联不丢）。
  - `history.jsonl`：设备侧唯一升级/回滚事实源台账。
  - `staging/`（`.part` 断点临时文件，超过 24 小时自动 GC）与 `bundles/`（已消费包在终态后即时清理；仅 `STAGED` 未消费包保留 72 小时或按指令清理）。
- **版本保留策略**：`/opt/paas-vr-v2/releases/` 默认保留最近 **`N = 3`** 个成功版本（自动跳过 `current` 指向版本及上一个可回滚基线）。
- **磁盘预检门槛**：`paas-hotfix` 可用空间 `>= 512 MiB`；`paas-full` 可用空间 `>= bundleSizeBytes * 3 + 512 MiB`（且不低于 `1 GiB`）。

### 6.3 自动回滚、手工回滚与人工应急恢复

| 失败阶段 | 策略 | 终态 |
|---|---|---|
| 下载 / SHA256 / Ed25519 / 兼容性预检失败 | 未改动 `/opt/paas-vr-v2/current`，清理临时 `.part` | `FAILED`（零影响） |
| 解压或复制 `node_modules` 异常 | 清理未完成的新 release 目录，`current` 保持原样 | `FAILED` 或 `ROLLED_BACK` |
| 重启后 60s 内崩溃或版本不匹配 | 自动将 `current` 原子切回升级前 release，若升级过 Node 则同步切回旧 Node，执行 `systemctl restart paas-vr-v2` 并做健康验收 | `ROLLED_BACK` |
| 回滚后自身也健康超时 | 保留现场、记为告警并在任务与控制台暴露 backups 路径 | `ROLLBACK_FAILED` |
| 已完成升级后的业务回归失败 | 管理员在控制台针对单台发起 `POST /devices/:vrUuid/rollback`，切回上一 release 并重新验收 | `ROLLED_BACK` |

**设备本机人工应急恢复 SOP（4 步）：**
1. 查看最近任务记录：`cat /var/lib/ibr-updater/jobs/<jobId>.json` 确认升级前旧版本路径 `/opt/paas-vr-v2/releases/<prev>`。
2. 切回软链：`ln -sfn /opt/paas-vr-v2/releases/<prev> /opt/paas-vr-v2/current`。
3. 重启服务：`systemctl restart paas-vr-v2.service`。
4. 验收：`curl -sS http://127.0.0.1:3000/api/public/health`。

---

## §7 部署集成与存量环境迁移（Bootstrap）

### 7.1 `02-paas-console` 离线包扩展

延续 [sdnc-oneclick-offline-install.md](./sdnc-oneclick-offline-install.md) §3.2 布局，新增 `updater/` 子目录：

```text
02-paas-console-<paasVer>-ubuntu2004/
├── manifest.json
├── README.md
├── runtime/
│   └── node-v22.17.0-linux-x64.tar.xz
├── app/
│   └── paas-vr-v2-deploy.tgz               # 含 .paas-meta.json
├── updater/                                # [新增]
│   ├── ibr-updater.py
│   ├── ibr-updater.service
│   ├── install-ibr-updater.sh
│   └── trusted-keys/
│       └── <keyId>.pem
├── install.sh                              # 改用 releases/<ver> + current + shared/ 布局
└── conf/
    └── env.example                         # 新增 SDNC_NORTH_API_KEY
```

`install.sh` 显式校验 **`python3 >= 3.8`** 与 **`openssl >= 1.1.1`**（并用内置测试矢量验证 `openssl pkeyutl` 支持 Ed25519），按 `releases/<ver>` + `current` + `shared/server.env` 落位，生成 `/etc/ibr-updater/updater.env`（`0600`）与 `SDNC_NORTH_API_KEY`，拉起 `ibr-updater.service` 与 `paas-vr-v2.service`。

### 7.2 存量 IBR 无损补装脚本（解决鸡生蛋）

提供幂等脚本 `tools/ibr-updater/install-ibr-updater.sh`（root 执行，类似云侧 [install-sdnc-updater.sh](../tools/sdnc-updater/install-sdnc-updater.sh)）：
1. 校验 `python3 >= 3.8`、`openssl >= 1.1.1` 及 Ed25519 支持。
2. 探测现网 `/opt/paas-vr-v2`：若尚为旧版直接目录而非 `current` 软链，将原 `server/.env` 迁入 `/opt/paas-vr-v2/shared/server.env`，将现网代码迁入 `/opt/paas-vr-v2/releases/legacy-<ts>/` 并生成 `.paas-meta.json`（标 `legacy: true`），建立 `current` 软链与 `server/.env` 软链。
3. 更新 `/etc/systemd/system/paas-vr-v2.service` 指向 `current/server`，安装 `/opt/ibr-updater/ibr-updater.py`、公钥 `/etc/ibr-updater/trusted-keys/*.pem`、随机生成 `/etc/ibr-updater/updater.env`（`0600`）及写入 `SDNC_NORTH_API_KEY`。
4. 启动 `ibr-updater.service`，重建 `paas-vr-v2.service`，验证 UDS `/run/ibr-updater/updater.sock` 与 `http://127.0.0.1:3000/api/public/health` 均返回 200。

> **存量批量执行方式**：对于现网已装机但尚未跑过该脚本的多台 IBR，运维人员可在**自己的跳板机/终端**用一次性 Ansible 或独立 SSH 批处理脚本并行补装上述离线包；**控制器本身不内置、不保存任何 SSH 密码或私钥**。

### 7.3 云侧 `01` 包与 `docker-compose.yml` 增量变更

- [docker-compose.yml](../docker-compose.yml) `sdnc-console` 服务新增挂载与环境变量：
  - 挂载：`/opt/sdnc-stack/device-bundles:/opt/sdnc/device-bundles`、`/opt/sdnc-stack/ibr-trusted-keys:/opt/sdnc/ibr-trusted-keys:ro`
  - 环境变量：`SDNC_DEVICE_BUNDLES_DIR=/opt/sdnc/device-bundles`、`SDNC_IBR_TRUSTED_KEYS_DIR=/opt/sdnc/ibr-trusted-keys`、`SDNC_NORTH_API_KEY=${SDNC_NORTH_API_KEY:-}`
- 存量 `sdnc-console` 环境可通过更新后的 `install-sdnc-updater.sh`（或 `01` 编排模板）补齐两个卷挂载及环境变量并重建容器。

### 7.4 未接入设备平滑降级

对于尚未完成首次补装的存量 IBR，访问 `/api/north/v1/updater/status` 会返回 `404` 或 `503`（未配置密钥）：
- 控制器将其标记为 **「未接入升级代理（需首次补装）」**；
- 列表页仍正常显示已上报的 IP 与基础信息，批次选机时禁止选中并直接给出补装命令与指南提示，不影响其他已接入设备正常升级。

---

## §8 未来网络拓扑扩展预留

### 8.1 当前前提 vs 未来演进矩阵

| 网络场景 | 一期处理策略 | 本架构预留的扩展机制 |
|---|---|---|
| **独立带外管理口，双向直连（现网默认）** | **一期直接落地** | 控制指令直连 `:3000`，`ibr-updater` 反向 `Range` Pull |
| **设备位于 NAT 后 / 仅设备→控制器单向可达** | 一期不开发代码，预留接口 | `ibr-updater` 开启低频轮询 `POST /poll` 领任务 + `Range` Pull 拉包 |
| **严格隔离区 / 仅控制器→设备单向可达** | 一期不开发代码，预留接口 | 控制器主动 4 MiB 分片推送至设备 UDS `PUT /v1/bundles/:id/chunks/:idx` |
| **带内管理（管理口经业务口/VPP 转发）** | 一期 PaaS 升级不中断 `vbras`，风险可控；Phase 3 需严格隔离 | 预留 `mgmtAccessMode: "oob" \| "inband"`，未来 Phase 3 强制本地 Watchdog 自愈 |
| **跨广域弱网 / 大规模（≥ 50 台）** | 一期默认 `concurrency=1` + `Range` 断点续传 | 拆分下载并发池与重启并发池 + 单连接限速 + 站点静态镜像源白名单 |

### 8.2 两大核心抽象接口（Phase 1 编码即固化边界）

为了避免未来适配 NAT 或单向网络时推翻控制器编排逻辑，Phase 1 在 `sdnc-console` 后端服务层即定义并隔离两个接口：

1. **`DeviceCommandTransport`（控制信令通道抽象）**
   ```ts
   interface DeviceCommandTransport {
     fetchStatus(vrUuid: string): Promise<DeviceUpdaterStatus>;
     dispatchStage(vrUuid: string, payload: StageDirective): Promise<void>;
     dispatchApply(vrUuid: string, payload: ApplyDirective): Promise<void>;
     dispatchRollback(vrUuid: string, payload: RollbackDirective): Promise<void>;
     fetchJob(vrUuid: string, deviceJobId: string): Promise<DeviceJobSnapshot>;
   }
   ```
   - **Phase 1 实现**：`NorthHttpPushTransport`（直连 `VRConfig.managementIp:3000/api/north/v1/updater/*`）。
   - **未来扩展**：`PullPollQueueTransport`（指令写入 SQLite 待领队列，设备心跳拉取）或 `WebSocketTransport`。

2. **`DeviceBundleTransfer`（升级包传输策略抽象）**
   ```ts
   interface DeviceBundleTransfer {
     prepareTransfer(task: IbrUpgradeTask, bundle: IbrUpgradeBundle): Promise<TransferTicket>;
     revokeTransfer(task: IbrUpgradeTask): Promise<void>;
   }
   ```
   - **Phase 1 实现**：`DeviceHttpPullTransfer`（签发短期 Bearer Token 与相对 `downloadPath`，设备 Pull）。
   - **未来扩展**：`ControllerChunkPushTransfer`（控制器主动分片推至设备）与 `ExternalMirrorPullTransfer`（指向站内轻量 HTTP 缓存节点，配合设备端 `ALLOWED_BUNDLE_ORIGINS`）。

### 8.3 场景 A：NAT 后设备 / 仅设备→控制器单向可达

- **机制**：在 `ibr-updater.py` 预留 `POLL_INTERVAL_SEC` 配置（一期默认 `0` 关闭；未来启用时设为 `30–60s` + 随机 jitter）。
- **交互**：`ibr-updater` 主动向 `sdnc_console_base` 发起 `POST /api/public/device-upgrade/poll`（携带设备身份与专属 Token，上报当前版本矩阵与进行中任务进度），响应中取回待执行的 `stage` / `apply` / `rollback` 指令；拉包仍走 HTTP `Range` Pull，彻底不依赖控制器主动连设备 IP。
- **大规模演进**：设备量超过 200 台且需秒级触发时，可将 `poll` 升级为带重连的 WebSocket / SSE 长连接唤醒。

### 8.4 场景 B：仅控制器→设备单向可达（设备不可回连 `sdnc-console`）

- **机制**：在 `ibr-updater` UDS 与 `ibr-local-web` 路由设计中预留分片接收端点：
  - `ibr-updater` UDS 预留 `PUT /v1/bundles/:bundleId/chunks/:index` 与 `POST /v1/bundles/:bundleId/complete`；
  - `ibr-local-web` 在转发分片时单独使用 `express.raw({ type: 'application/octet-stream', limit: '8mb' })` 绕开全局 `express.json({ limit: '256kb' })`（[index.ts](../ibr-local-web/server/src/index.ts) L29）限制；
  - 控制器利用已有的 4 MiB 分片切片能力向每台设备主动推送，并支持在无心跳上报时允许管理员手工维护 `managementIp` 与主动拉取版本。

### 8.5 场景 C：带内管理（In-band Management）

- Phase 1 仅重起 `paas-vr-v2.service`，不重启 `vbras`/`frr`/`interfaces`，带内管理口不会中断，影响可控。
- 为未来 Phase 3 铺路，在 `VRConfig` 或台账模型预留 `mgmtAccessMode: "oob" | "inband"` 字段；未来若涉及带内设备重启 `vbras`，须要求设备侧 `ibr-updater` 启用本地 Watchdog（若升级后既未恢复本地健康也未恢复控制器心跳达阈值则自动触发回滚），并在页面给出强风险拦截提示。

### 8.6 场景 D：弱网与大规模并发（≥ 50 台）

- **双并发池隔离**：将编排器的“包分发（`maxDownloadConcurrency`，如 5–10）”与“服务重启切换（`maxApplyConcurrency`，默认 1）”彻底拆分为独立并发池，借助「先预分发、后秒级切换」消除弱网拉包对维护窗口的挤占。
- **单机限速与站点镜像**：`ibr-updater` 预留 `MAX_DOWNLOAD_BYTES_PER_SEC` 限速参数与 `ALLOWED_BUNDLE_ORIGINS` 白名单，未来可在多机房场景引入站点级 Nginx/MinIO 静态包镜像缓存，分担 `sdnc-console` 出口带宽。

---

## §9 前端页面交互设计（Phase 1）

入口定位于现有「系统设置 → 离线升级」（[OfflineUpgradeSettings.tsx](../frontend/src/pages/settings/OfflineUpgradeSettings.tsx)），**重构为双 Tab 结构**（两类升级状态机、权限校验与操作台账完全隔离，互不干扰）；同时在「IBR 实例」列表新增只读「PaaS / 软件版本」摘要列与「前往设备升级」快捷入口。

| Tab / 模块 | 核心界面元素与交互流程 |
|---|---|
| **Tab 1：平台升级（SDNC / CSMCTL）** | 保持现有双组件离线热补丁、整镜像升级与回滚功能完全不变 |
| **Tab 2 · 区域 A：IBR 设备版本总览** | 展示所有纳管 IBR 的管理口 IP、在线状态、PaaS 当前版本（含热补丁/Git 提交/是否 legacy）、Updater 代理接入状态（在线/未接入）、OS/架构；支持版本分布筛选与「刷新全网版本」 |
| **Tab 2 · 区域 B：设备升级包库** | 4 MiB 分片上传 `.zip` 离线包；列表展示 `targetVersion`、`bundleType`（`paas-hotfix`/`paas-full`）、Ed25519 验签状态徽标与 `keyId`、兼容基线、`releaseNotes`；支持清理未引用旧包 |
| **Tab 2 · 区域 C：批量升级与台账** | **4 步引导向导**：① 选目标设备（屏蔽未接入设备并提示补装）与升级包 → ② 逐机预检矩阵（版本、依赖指纹、OS/架构、磁盘）→ ③ **预分发**（可选，先拉包验签并展示 `STAGED` 进度）→ ④ **滚动应用与实时监控**（默认串行 + 失败即止，支持暂停/继续/取消、单机日志抽屉与单机「回滚到上一版本」二次确认） |

---

## §10 后续演进路线、工作量评估与开放议题

> **评估口径**：1 人日 = 1 名熟悉本仓库的研发工程师 1 个有效工作日，**包含**设计细化、编码、单元测试、打包脚本及真机联调/坏包回滚演练；**不含**客户现场逐台首次人工登机操作。使用 AI 辅助编码通常可压缩纯编码工时 30%–40%，但涉及多方脚本整治、安全攻防校验与真机回滚演练的部分压缩空间有限，排期按稳健区间评估。

### 10.1 Phase 0 + Phase 1（本次拟立项范围）工作量与验收标准

| 阶段 | 子项拆分 | 工作量 | 交付物 |
|---|---|---|---|
| **Phase 0：规范、安全与版本底座** | • `manifest.json`（`product: "ibr"`）规范 + `/updater/*` 强制鉴权 + Ed25519 签名/验签工具与一次性下载 Token（1.5–2 人日）<br>• `.paas-meta.json`、`/api/public/health`、`/api/version` 改造、上报版本载荷及 `VRConfig` 落库缓存（1.5–2 人日） | **3–4 人日** | 安全规范、`tools/ibr-bundle-sign.mjs`、`requireStrictNorthKey`、三端版本元数据模型 |
| **Phase 1：PaaS 远程升级闭环** | • 设备侧 `ibr-updater.py`（UDS、`openssl` 验签、`Range` Pull、`releases/current` 切换、60s 验收与自动回滚）+ `install-ibr-updater.sh`（3.5–4.5 人日）<br>• `ibr-local-web` `/api/north/v1/updater/*` UDS 代理（1–1.5 人日）<br>• `sdnc-console` 后端（`device-bundles` 包库、3 张表、API、`NorthHttpPushTransport` + `DeviceHttpPullTransfer`、滚动编排器与重连恢复）（3–4 人日）<br>• `sdnc-console` 前端（双 Tab 重构、包库、预检矩阵、预分发/执行/日志/回滚 UI 与 IBR 列表版本列）（2–2.5 人日）<br>• 打包工具 `tools/build-ibr-paas-bundle.mjs` + `02` 包与 `compose` 卷集成（1–1.5 人日）<br>• 多机真机联调、断网/坏包自动回滚及未接入降级演练（1.5–2 人日） | **12–16 人日** | `ibr-updater` 套件、前后端全套代码、正式打包脚本、真机回归报告 |
| **合计（Phase 0 + 1）** | — | **15–20 人日** | 1 人约 3–4 周；前后端与设备端 2 人并行约 2 周 |

**Phase 0 + Phase 1 量化验收标准：**
1. 未配置 `SDNC_NORTH_API_KEY` 时调用 `/api/north/v1/updater/status` 返回 `503`；错误 Key 返回 `401`。
2. 篡改 `manifest.json` 任一字节、修改包内文件或使用未授权私钥签名时，`sdnc-console` 上传预检与设备侧 `ibr-updater` 均拒绝安装。
3. 从控制台界面完成 2 台以上已接入 IBR 的 `paas-hotfix` 与 `paas-full` 预分发及串行升级，升级后版本、Git 提交与运行态实时刷新且 `shared/server.env` 零丢失。
4. 模拟上传依赖锁变更的 `hotfix` 被打包脚本与设备预检双重拦截；模拟植入启动崩溃的坏包在 60s 内自动回滚到上一版本，且批次按 `failFast` 熔断停止后续设备。
5. 未接入升级代理的存量 IBR 平滑显示引导状态，不阻断整体系统及其他设备。

### 10.2 Phase 2 演进规划（`ibr-local-agent` + `ipoe-cli`，待立项）

| 子项拆分 | 工作量 | 说明 |
|---|---|---|
| • `ibr-updater` 新增 `agent` 与 `ipoe-cli` 执行器 + 快照回滚 | 2.5–3.5 人日 | 严格白名单保留 `registervr.conf`、`vrcontrol.conf`、`.checksum`、`.registration_finish`、`download/`、`startup-config`、`startup.conf`、`/etc/keepalived/` |
| • `agent` 与 `ipoe-cli` 正式打包签名脚本 | 1.5–2 人日 | 消除 `build_ipoe_pkg.sh` 写死的 `1.4.0`，输出规范化 `manifest.json` + `manifest.sig` |
| • 平台/设备最小兼容矩阵预检 + 真机回滚验证 | 2–3.5 人日 | 验证升级 Agent Lua 脚本与 CLI XML 后配置下发及回滚无损 |
| **Phase 2 小计** | **6–9 人日** | **Phase 0–2 累计 21–29 人日**：覆盖日常 80%+ 用户态高频变更，几乎零转发面中断风险，投入产出比最高 |

### 10.3 Phase 3 演进规划（`ipoe-core` 整包 + HA 协同，当前暂缓）

**进入 Phase 3 前必须先完成的 `ipoe` 侧前置准入清单（缺一不可）：**
- [ ] 修复 `ipoe` 仓 `install_ipoe_deb.sh` L185 `startup-conf.bak` 拼写错误及 L199–L200 清空 `/etc/keepalived/` 问题；修复 `upgrade_ipoe_rpm.sh` L42 覆盖 `startup.conf` 问题。
- [ ] 彻底去除安装/升级脚本的在线 `apt-get` / `yum` / `luarocks` 依赖，所有系统依赖预置到离线包。
- [ ] 为全部脚本启用 `set -euo pipefail`；内核不满足要求时**显式报错拒绝安装**（禁止无人值守自动 `shutdown -r`）。
- [ ] `build_ipoe_pkg.sh` 产出真实语义版本号、`targetOs`、`arch`、`minKernel` 与 `manifest.json` + `manifest.sig`。

| 子项拆分 | 工作量 | 说明 |
|---|---|---|
| • `ipoe` 安装/升级脚本离线化整治与包规范化（Ubuntu 20.04 x86_64） | 5–8 人日 | 按上述准入清单逐项清零 |
| • `ibr-updater` `ipoe-core` 执行器与回滚策略 | 3–4.5 人日 | `dpkg`/`rpm` 卸载重装天然难秒级回滚；未备齐旧包缓存或系统快照前须标 `rollbackSupported: false` |
| • 控制器 HA 组**先备后主**协同编排 + `pushVRConfig` 写锁互斥 + SRv6 影响提示与巡检对比 | 3–4.5 人日 | 复用 `IbrHaGroup` 与 `SRv6Tunnel` 模型，组间暂停等待人工确认 |
| • 多机、HA 主备切换及数据面断流回归测试 | 3–5 人日 | — |
| **Phase 3 小计（Ubuntu x86_64）** | **14–22 人日** | *(若需同时覆盖 openEuler/RPM + aarch64，另加 **4–6 人日**)* |

### 10.4 各阶段工作量汇总对比表

| 路线组合 | 覆盖范围 | 估算工作量 | 适用阶段建议 |
|---|---|---|---|
| **Phase 0 + 1（当前拟立项）** | 安全底座 + 版本上报 + **PaaS 服务远程升级闭环** | **15–20 人日** | 先打通全套远程框架与安全规范，风险最低、见效最快 |
| **Phase 0 + 1 + 2** | 在一期基础上纳管 **`ibr-local-agent` 与 `ipoe-cli`** | **21–29 人日** | 覆盖 80% 以上日常缺陷修复与特性交付，建议作为二期首要目标 |
| **Phase 0 + 1 + 2 + 3** | 全量纳管含 **`ipoe-core` 与 HA 先备后主协同**（Ubuntu x86_64；含 RPM/ARM 另 +4–6 人日） | **35–51 人日** *(跨平台 39–57 人日)* | 依赖 `ipoe` 脚本离线化整治完成，当前暂缓 |

### 10.5 待评审 / 可能变动的开放议题清单

| # | 待决策议题 | 可选方案与推荐 | 状态 |
|---|---|---|---|
| 1 | **一期范围是否微调** | 维持仅 PaaS（Phase 0+1） vs 顺带纳入 `ibr-local-agent`（Phase 2a） | [ ] 待定（当前倾向仅 PaaS） |
| 2 | **`/updater/*` 鉴权密钥粒度** | **推荐**：每机独立 Token（随补装生成并入账） vs 环境级共享 `SDNC_NORTH_API_KEY`（配置更简，但单机泄露波及面大） | [ ] 待定 |
| 3 | **RBAC 权限粒度** | **推荐**：一期复用 `system.upgrade:read/write` vs 拆分为独立 `devices.upgrade:read/write` | [ ] 待定 |
| 4 | **`Paas-VRv2` 与 `sdnc-console/ibr-local-web` 协同** | 明确两仓代码合并与发版权威源，避免打包工具链拾取过期源码 | [ ] 待定 |
| 5 | **`ipoe` 现网脚本缺陷前置修复** | 即使 `ipoe-core` 暂留本机手工升级，是否先单独立项修掉 `install_ipoe_deb.sh` L185 拼写错误与 `keepalived` 清理缺陷？ | [ ] 待定 |
| 6 | **Ed25519 签名机制反向复用** | 是否将 §2.3 / §4.3 的签名与验签工具同步纳入云侧 `sdnc` 升级（完成 `sdnc-offline-upgrade-design.md` §10.1 第三阶段）？ | [ ] 待定 |
| 7 | **管理网传输加密演进** | 一期走明文 HTTP + 包体 Ed25519 签名 + Header 鉴权；何时在设备 `:3000` 与控制器间引入 HTTPS / mTLS？ | [ ] 待定 |

---

## §11 风险清单与缓解措施

| # | 风险点 | 严重程度 | 缓解措施 |
|---|---|---|---|
| 1 | **发版私钥泄露或测试公钥误入生产包** | 高 | 私钥严禁入库/入镜像/上控制器；构建脚本强制校验生产 `keyId`；`02` 离线包与补装脚本按环境分套分发公钥 |
| 2 | **存量环境补装后未配置 `SDNC_NORTH_API_KEY` 导致升级口 503** | 中 | `install-ibr-updater.sh` 自动生成强随机密钥并同步校验两端连通；未配置时仅升级口 503 保护，不影响既有监控接口 |
| 3 | **`paas-vr-v2` ESM 依赖或 `package.json` 遗漏导致启动即崩溃** | 高 | `build-ibr-paas-bundle.mjs` 强制打包并校验 `server/package.json` 含 `"type": "module"`；`ibr-updater` 启动崩溃后 60s 内自动回滚 |
| 4 | **`sdnc-console` 宿主机 `device-bundles` 目录持续增长打满磁盘** | 中 | 上传初始化与入库前校验宿主机磁盘余量；引入自动保留上限（默认保留最近 10 个未引用包）与手工删除清理 |
| 5 | **部分 IBR 设备 `openssl` 版本过低不支持 Ed25519 `-rawin`** | 中 | Ubuntu 20.04 默认 OpenSSL `1.1.1f` 已原生支持；`install-ibr-updater.sh` 与 `02` 包安装脚本前置实测验签，不通过则阻断接入 |
| 6 | **多台批处理升级中途操作员同步升级云侧 `sdnc-console`** | 中 | 与 `upgradeMaintenanceGate` 互斥联动；控制台重启恢复后自动扫描未完成 `ibr_upgrade_tasks` 继续轮询接管 |
| 7 | **`Paas-VRv2` 与 `sdnc-console/ibr-local-web` 源码不同步** | 中 | 在正式立项时锁定发版权威源与同步校验步骤（核对 `.paas-meta.json` `gitCommit`） |
| 8 | **存量与已接入设备混部期间运维误操作** | 低 | 未接入设备在 UI 禁用勾选并直接给出补装命令；旧 `ibr-local-web` 缺失新接口时平滑降级展示 |

---

## 修订记录

| 日期 | 版本 | 说明 |
|---|---|---|
| 2026-12-17 | v0.1 | 初版草案，汇总 IBR 远程升级可行性分析、安全设计、Phase 0+1 方案、未来网络拓扑扩展与工作量评估，待立项评审 |
