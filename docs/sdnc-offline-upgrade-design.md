# SDNC 容器化离线升级架构设计（双组件持久化热补丁 + 整镜像大版本升级）

> **状态**：已实施（2026-12-11 端到端测试完成，见 [sdnc-offline-upgrade-e2e-report.md](./sdnc-offline-upgrade-e2e-report.md)；正式发版前仍须按该报告第 5 节重打 01 包）  
> **日期**：2026-12-10  
> **适用范围**：云侧 SDNC 全栈部署（`sdnc-console` + `sdnc-csmctl` + `mongodb`）  
> **关联文档**：[sdnc-oneclick-offline-install.md](./sdnc-oneclick-offline-install.md)、[sdnc-stack-integration.md](./sdnc-stack-integration.md)、[ibr-stack-components.md](./ibr-stack-components.md)

---

## §1 背景、现状诊断与重构目标

### 1.1 背景与问题源起

当前「系统设置 → 离线升级」功能最早源于 Compute Tower 单机虚拟机（VM）部署形态，其核心假设是：前后端运行在同一宿主操作系统进程中，升级包直接覆盖本机静态目录与 Node 构建产物并由进程管理命令重启。

随着 SDNC 迁移为标准多容器全栈架构（[docker-compose.yml](../docker-compose.yml)：`sdnc-console` + `sdnc-csmctl` + `mongodb`），生产现场需要同时满足两类离线运维诉求：
1. **高频补丁 / 热更新**（类似研发手工替换前端 `build`、后端 `dist` 与 `csmctl` JAR 的日常交付）：包体小（10–25 MB）、页面上传即生效、服务重建不丢失，同时覆盖 **`sdnc-console` 与 `sdnc-csmctl`**。
2. **大版本 / 全栈容器镜像升级**：涉及第三方依赖变化（npm / Maven）、基础镜像或 JRE/Node 升级时，通过 Web 页面引导完成整镜像升级，支持单组件或全栈增量镜像包。

### 1.2 现有实现诊断（为什么不可直接沿用）

经核查 [OfflineUpgradeService.ts](../backend/src/services/OfflineUpgradeService.ts)、[routes/system.ts](../backend/src/routes/system.ts)、[OfflineUpgradeSettings.tsx](../frontend/src/pages/settings/OfflineUpgradeSettings.tsx)、[build-offline-upgrade-bundle.ps1](../tools/build-offline-upgrade-bundle.ps1) 与容器编排配置，旧实现存在以下 6 项结构性缺陷：

| # | 现状缺陷 | 代码位置 | 生产影响 |
|---|---|---|---|
| 1 | **无法自动重启生效**：[docker-compose.yml](../docker-compose.yml#L49) 与 [Dockerfile](../Dockerfile#L62) 默认设置 `TOWER_AUTO_RESTART_ON_UPGRADE=false`；且 [OfflineUpgradeService.ts](../backend/src/services/OfflineUpgradeService.ts#L105-L109) 默认重启命令为 `docker compose restart sdnc-console`，容器内既无 `docker` CLI 也无 Docker socket | `OfflineUpgradeService.ts:99-134` | 上传成功且覆盖了 `/opt/sdnc/dist`，但后端旧代码仍在内存中运行，页面提示“后台将自动重启”与真实行为矛盾 |
| 2 | **完全不支持 `sdnc-csmctl`**：现有协议仅识别 `public/` 和 `server/`（映射到 `/opt/sdnc/public` 与 `/opt/sdnc/dist`），无法触达独立 Java 容器 `sdnc-csmctl` | `OfflineUpgradeService.ts:208-246` | 凡涉及 CSMCTL/IBR 下发引擎变更，客户现场无法通过页面升级，只能手工登机操作 |
| 3 | **热补丁非持久化**：直接覆写容器可写层 `/opt/sdnc/public` 与 `/opt/sdnc/dist` | `OfflineUpgradeService.ts:219-236` | 一旦执行 `docker compose up -d` 重建或迁移容器，所有通过页面打过的小补丁全部回退丢失 |
| 4 | **无基础版本与依赖指纹绑定**：热补丁未记录依赖的基础镜像版本戳与依赖锁指纹 | `OfflineUpgradeService.ts:193-206` | 若日后直接升级大版本镜像而挂载卷保留了旧热补丁，旧代码会反过来覆盖新镜像 |
| 5 | **无升级前备份与失败自动回滚**：覆盖目标目录前不做快照，也不校验服务健康 | `OfflineUpgradeService.ts:219-256` | 错包或坏包会导致容器启动即崩溃，Web 页面不可达，必须人工 SSH 救火 |
| 6 | **大包上传与打包脚本隐患**：`multer` 单次请求硬限制 `512MB`（[system.ts](../backend/src/routes/system.ts#L578)），无分片上传；[build-offline-upgrade-bundle.ps1](../tools/build-offline-upgrade-bundle.ps1#L26-L33) 构建前端未传 `REACT_APP_PRODUCT_FLAVOR=sdnc` | `system.ts:576-586`、`build-offline-upgrade-bundle.ps1:26-33` | 无法承载 300–800 MB 的镜像升级包；直接跑现有脚本会打出非 SDNC 风味的前端页面 |

### 1.3 重构设计目标

1. **双组件覆盖**：同一套页面流程与后台机制，同时支持 `sdnc-console`（Node + 静态前端）与 `sdnc-csmctl`（Java thin JAR + 资源目录）的**持久化热补丁**与**整镜像升级**。
2. **持久化与版本安全隔离**：热补丁落盘至宿主机持久化卷并绑定基础镜像版本及依赖锁指纹；容器重建不丢失，大版本升级后旧热补丁自动失效并归档。
3. **不向 Web 容器暴露 `docker.sock`**：通过宿主机轻量守护服务 `sdnc-updater.service` 经受限 Unix Socket 收口宿主机侧变更，守住容器安全边界。
4. **可观测、可断线重连、可自动回滚**：升级异步化 + 任务状态机持久化；重启 `sdnc-console` 期间前端自动重连拉取结果；健康检查失败自动回滚到上一可运行基线（含镜像失败时同步恢复 SQLite 快照）。
5. **分片上传支持大包**：引入默认 `4 MB` 分片上传与服务端流式合并校验，摆脱 512MB 单请求上限与反代/浏览器超时风险。
6. **开箱即用**：`sdnc-updater` 直接纳入 [01 离线安装包](./sdnc-oneclick-offline-install.md) 一键安装并固化 `COMPOSE_PROJECT_NAME`，同时为存量环境提供无损补装迁移脚本。

### 1.4 明确非目标（Out of Scope）

- 不覆盖设备侧 `02-paas-console` 与 `03-ibr-agent` 的升级（其安装与升级属于设备交付链路）。
- 禁止在客户现场宿主机执行 `docker build`、`npm ci`、`mvn package` 等在线或编译操作；客户机只执行补丁合并或 `docker load` + `compose up`。
- 不将 `mongo:4.4` 纳入常规页面热补丁或增量镜像升级默认流程；如未来必须升级 MongoDB 大版本，须走专用的带库备份迁移方案。

---

## §2 总体架构与安全边界

### 2.1 架构拓扑

由宿主机上常驻的极轻量系统服务 **`sdnc-updater.service`** 作为唯一的 Docker 引擎与持久化卷操控者；`sdnc-console` 容器作为安全受限的控制面入口，通过挂载进来的 Unix Domain Socket（UDS）目录与共享工作目录向 `sdnc-updater` 发起经鉴权与强校验的运维动作。

```mermaid
flowchart TD
    UI["Web 控制台 (OfflineUpgradeSettings)"] -->|"分片上传 / 触发升级 / 轮询进度"| API["sdnc-console 后端 (/api/system/upgrade/*)"]
    API -->|"鉴权 RBAC + 写临时分片与归并包"| WORK["共享工作卷 (/opt/sdnc-stack/updater-work)"]
    API -->|"Unix Socket + Bearer Token (仅传相对 bundleId)"| SOCK["受限 UDS 目录 (/var/run/sdnc-updater)"]
    SOCK --> UPDATER["宿主机守护进程 (sdnc-updater.service)"]
    WORK -->|"realpath 越界校验 + SHA256 二次校验"| UPDATER
    UPDATER -->|"模式 A: 写热补丁并绑定版本/依赖指纹"| HF["持久化热补丁卷 (/opt/sdnc-stack/hotfix)"]
    UPDATER -->|"模式 B/A: docker load / compose up / restart"| DOCKER["宿主机 Docker Engine & Compose"]
    UPDATER -->|"备份 SQLite / .env / 历史台账"| BAK["宿主机备份卷 (/opt/sdnc-stack/backups)"]
    HF -->|"只读挂载 (:ro)"| CONSOLE["容器 sdnc-console"]
    HF -->|"只读挂载 (:ro)"| CSMCTL["容器 sdnc-csmctl"]
    DOCKER --> CONSOLE
    DOCKER --> CSMCTL
```

### 2.2 为什么绝不把 `/var/run/docker.sock` 直接挂进 `sdnc-console`

1. **权限等价隔离**：将宿主机的 `docker.sock` 直接挂载给 Web 容器，等价于把宿主机的 `root` 权限暴露给整个 Node Web 服务；一旦某个普通业务接口出现注入或文件漏洞，攻击者可立即启动特权容器接管宿主机。
2. **生命周期自杀问题**：当升级 `sdnc-console` 自身镜像时，若是由 `sdnc-console` 容器内进程直接执行 `docker compose up -d sdnc-console`，Docker 会立刻发送 `SIGTERM`/`SIGKILL` 杀掉当前容器，导致后续健康验证、失败回滚与状态记录全部中断。
3. **白名单与路径禁传**：引入 `sdnc-updater.service` 后，Unix Socket **仅暴露固定受控原语**（`status`、`inspect`、`jobs`、`job-detail`、`rollback`、`history`、`cleanup-bundle`），不接受任何任意 Shell 命令、Docker 参数或宿主机绝对路径；所有文件操作由宿主机从 `WORK_ROOT/bundles/<bundleId>` 自行拼装并做 `realpath` 越界与 SHA256 核验。

### 2.3 访问控制与操作审计

- **RBAC 权限**：沿用并升级现有权限原子（[definitions.ts](../backend/src/permissions/definitions.ts#L35-L36)）：
  - `system.upgrade:read`：查看双组件运行版本、当前热补丁、Updater 状态与历史台账。
  - `system.upgrade:write`：分片上传离线包、执行预检、清理未应用包、触发升级或手工回滚。
- **操作审计**：所有 `apply`、`rollback` 触发（触发用户、客户端 IP、目标版本、包类型）写入平台操作审计日志；升级/回滚的真实终态台账以宿主机 `sdnc-updater` 为唯一事实源。

---

## §3 双层升级机制（持久化热补丁 + 整镜像大版本）

系统通过包内 `manifest.json` 的 `bundleType` 自动识别升级类型，对用户统一入口、按模式执行不同闭环流程。

### 3.1 模式 A：双组件持久化热补丁（`bundleType: "hotfix"`）

#### 3.1.1 技术可行性（依据现网 Dockerfile）
- **`sdnc-console`**（[Dockerfile](../Dockerfile#L51-L70)）：运行期镜像基于 `node:20-bookworm-slim`，依赖已固化在 `/opt/sdnc/node_modules`，实际业务代码全部集中在 `/opt/sdnc/dist`（约 2–3 MB）与静态前端 `/opt/sdnc/public`（约 15–20 MB）。
- **`sdnc-csmctl`**（[ibr-controller/Dockerfile](../ibr-controller/Dockerfile#L19-L31)）：采用 **thin JAR** 构建模式，运行指令为 `java -cp 'app.jar:lib/*:resources' cn.com.rivercloud.ControllerApplication`，第三方 JAR 都在不变的 `lib/` 目录，业务代码与配置位于 `app.jar`（约 5–10 MB）和 `resources/`（< 1 MB）。
- 因此，只要未变更第三方依赖或基础运行环境，双组件联合热补丁 `.zip` 包体积可控在 **10–25 MB**，秒级即可通过页面上传。

#### 3.1.2 宿主机与容器内映射路径约定（统一口径）

宿主机按组件分目录持久化热补丁，并**直接把各自组件目录只读挂载为容器内的 `/hotfix`**：
- 宿主机 `/opt/sdnc-stack/hotfix/console` → `sdnc-console` 容器内 `/opt/sdnc/hotfix:ro`
- 宿主机 `/opt/sdnc-stack/hotfix/csmctl` → `sdnc-csmctl` 容器内 `/opt/csm-controller/hotfix:ro`

因此，**宿主机视角**与**容器内部视角**的目录结构严格对应如下：

```text
宿主机: /opt/sdnc-stack/hotfix/
├── console/                          # 挂载到 sdnc-console:/opt/sdnc/hotfix:ro
│   ├── active/                       # 容器内路径: /opt/sdnc/hotfix/active/
│   │   ├── patch-meta.json           # baseVersion / depLockSha256 / targetVersion / builtAt / sha256
│   │   ├── dist/                     # 对应 backend/dist（运行时替代镜像内置 dist）
│   │   └── public/                   # 对应 frontend/build（运行时替代镜像内置 public）
│   ├── previous/                     # 上一版热补丁备份（自动/手工回滚用）
│   └── archive/                      # 大版本镜像升级后自动归档的过期热补丁
└── csmctl/                           # 挂载到 sdnc-csmctl:/opt/csm-controller/hotfix:ro
    ├── active/                       # 容器内路径: /opt/csm-controller/hotfix/active/
    │   ├── patch-meta.json
    │   ├── app.jar                   # 若本次包含 csmctl 代码补丁（可选）
    │   └── resources/                # 若本次包含 csmctl 资源补丁（可选）
    ├── previous/
    └── archive/
```

#### 3.1.3 版本与依赖锁绑定 + 容器 Entrypoint 细节（已修复运行时陷阱）

在构建期，[Dockerfile](../Dockerfile) 与 [ibr-controller/Dockerfile](../ibr-controller/Dockerfile) 分别写入内置只读元信息 `/opt/sdnc/.image-meta.json` 和 `/opt/csm-controller/.image-meta.json`：

```json
{
  "component": "console",
  "imageVersion": "1.0.3",
  "imageBuildId": "20261210-e1fa9093",
  "depLockSha256": "<backend+frontend dependency lock sha256>"
}
```

**兼容性绑定原则**：热补丁硬性兼容性锚点为 **`baseVersion` + `depLockSha256`**（`baseImageBuildId` 仅作来源展示与日志参考，**不强制阻断同一版本不同时间构建的镜像**，避免不同 CI 构建出的同版本基础镜像无法共用热补丁）。

两个容器均改用受控 `entrypoint.sh` 启动：

1. **`sdnc-console` 的 `entrypoint.sh`（解决 `resolveBackendRoot()` 只读卷错位问题）**：
   - 检查 `/opt/sdnc/hotfix/active/patch-meta.json` 是否存在且与 `/opt/sdnc/.image-meta.json` 的 `imageVersion`、`depLockSha256` 一致：
   - **校验通过**：
     - 热补丁包**不得携带 `package.json`**；
     - 设置环境变量：`SDNC_APP_ROOT=/opt/sdnc`、`NODE_PATH=/opt/sdnc/node_modules`、`TOWER_RUNTIME_PUBLIC_DIR=/opt/sdnc/hotfix/active/public`、`TOWER_RUNTIME_HOTFIX_META=/opt/sdnc/hotfix/active/patch-meta.json`；
     - 启动命令：`exec node /opt/sdnc/hotfix/active/dist/src/index.js`；
     - 改造 [resolveBackendRoot.ts](../backend/src/utils/resolveBackendRoot.ts) 优先读取 `process.env.SDNC_APP_ROOT`（再回退 `__dirname` 向上查找），同时 [OfflineUpgradeService.ts](../backend/src/services/OfflineUpgradeService.ts) 读取版本号优先依据 `/opt/sdnc/package.json` 与 `patch-meta.json`，确保数据库、`loadEnv.ts`、临时文件等路径始终稳固锚定在 `/opt/sdnc` 而非只读热补丁目录。
   - **校验不匹配**：打印明显告警日志，忽略过期热补丁，直接使用镜像内置 `/opt/sdnc/dist/src/index.js` 与 `/opt/sdnc/public` 启动。

2. **`sdnc-csmctl` 的 `entrypoint.sh`（解决 `/usr/local/src/csm-controller/resources` 绝对路径硬编码问题）**：
   - **代码实锤约束**：核查 [Srv6ConfigJsonValidator.java](../ibr-controller/src/main/java/cn/com/rivercloud/config/validator/Srv6ConfigJsonValidator.java#L29) 可知，CSMCTL 代码通过硬编码绝对路径 `/usr/local/src/csm-controller/resources/Srv6ConfigSchema.json` 加载 Schema（而非只走 classpath），而 [ibr-controller/Dockerfile](../ibr-controller/Dockerfile#L26) 是用软链指向 `/opt/csm-controller/resources`；同时 `/opt/csm-controller/resources` 中还存放了 `keystore.p12`、`application-docker.properties` 等固定资源。
   - **启动决策流程**：
     - 清理并重建容器临时运行时资源目录 `/tmp/csm-runtime-resources`（先 `cp -a /opt/csm-controller/resources/. /tmp/csm-runtime-resources/`）；
     - 检查 `/opt/csm-controller/hotfix/active/patch-meta.json` 是否有效且匹配 `/opt/csm-controller/.image-meta.json`：
       - 若有效且存在 `hotfix/active/resources/`：将其增量覆盖进 `/tmp/csm-runtime-resources/`（保留未被覆盖的 `keystore.p12`、`application*.properties`），然后执行 `ln -sfn /tmp/csm-runtime-resources /usr/local/src/csm-controller/resources`；
       - 否则保持 `/usr/local/src/csm-controller/resources` 指向 `/opt/csm-controller/resources`；
       - 若有效且存在 `hotfix/active/app.jar`：使用 `JAR_PATH=/opt/csm-controller/hotfix/active/app.jar`，否则使用 `/opt/csm-controller/app.jar`；
       - 写出容器运行时生效标记文件 `/tmp/csmctl-runtime-meta.json`（含 `imageVersion`、`activeHotfixVersion`、`jarPath`、`resourcesDir`、`startedAt`）；
       - 最终以 `exec java -cp "/tmp/csm-runtime-resources:${JAR_PATH}:/opt/csm-controller/lib/*" cn.com.rivercloud.ControllerApplication` 启动，**确保 Classpath 与绝对路径双通道 100% 命中热补丁**。

#### 3.1.4 全量补丁策略（非增量叠加）

规范要求：
- **每个热补丁包相对于同一 `baseVersion` 必须是全量自包含交付件**（包含相对 `baseVersion` 的完整业务产物，不做零散单文件 diff 覆盖）。
- 可以只包含 `console`、只包含 `csmctl` 或两者同时包含；宿主机 `sdnc-updater` 采用原子轮转切换（`staging/` 校验 → 现 `active/` 移入 `previous/` → `staging/` 重命名为 `active/`）。
- 本次升级未覆盖的组件，其原有热补丁不自动删除（除非已过期的跨大版本补丁），并可在页面清晰看到两组件各自的生效状态。

---

### 3.2 模式 B：整镜像大版本升级（`bundleType: "image"`）

#### 3.2.1 支持范围、包形态与降级边界
- **增量镜像升级包（推荐日常大版本使用）**：仅包含需要更新的业务镜像（`sdnc/console:<ver>.tar` 和/或 `sdnc/csmctl:<ver>.tar`），不含长期稳定的 `mongo-4.4.tar` 与 OS 离线 deb，体积约 **300–500 MB**。
- **全量镜像升级包**：包含三个镜像（通常用于大版本含基础依赖变更交付）。
- **降级边界约束**：普通「升级」通道默认**禁止跨大版本降级**（要求 `targetVersion >= currentVersion`），防止逆向安装导致 SQLite Schema 不兼容；如需回退到升级前版本，请通过「回滚」功能恢复完整快照（含数据库快照）。

#### 3.2.2 编排参数化约定（不重写 YAML 结构）

重构根目录及离线包的 `docker-compose.yml`，将自建镜像名外置为 `.env` 变量：

```yaml
services:
  sdnc-csmctl:
    image: ${SDNC_CSMCTL_IMAGE:-sdnc/csmctl:1.0.3}
    ...
  sdnc-console:
    image: ${SDNC_CONSOLE_IMAGE:-sdnc/console:1.0.3}
    ...
```

升级镜像时，`sdnc-updater` 在备份 `.env` 后仅原子更新其中的 `SDNC_CONSOLE_IMAGE` / `SDNC_CSMCTL_IMAGE`，然后按固定 `COMPOSE_PROJECT_NAME` 执行 `docker compose up -d <service>`，绝不改写 `docker-compose.yml` 本体语法。

#### 3.2.3 整镜像升级执行顺序

1. **预检**：验证包完整性、SHA256、版本兼容性（`minFromVersion <= currentVersion <= targetVersion`）、磁盘剩余空间。
2. **镜像导入（控制台仍在服务）**：执行 `docker load -i <image.tar>`，校验 `docker image inspect` 确认目标镜像与 `repoTag` 就位。导入失败不停止控制台。
3. **快照备份**：在 `/opt/sdnc-stack/backups/<jobId>/` 生成 `.env`、`docker-compose.yml`、旧镜像 `repoTag` 清单和当前 `hotfix/`。涉及 `sdnc-console` 时，**镜像导入完成后再**停止控制台做 SQLite 冷备（§6.2.2），停机只覆盖冷备和随后的容器切换。
4. **基线切换与清理过期热补丁**：原子写入新 `.env` 镜像 tag，同时把与新镜像不匹配的组件 `hotfix/active/` 归档到 `archive/`。
5. **有序重建容器**：
   - 若包含 `sdnc-csmctl`：先执行 `docker compose up -d --no-deps sdnc-csmctl`，等待 `sdnc-csmctl` 就绪；
   - 若包含 `sdnc-console`：再执行 `docker compose up -d --no-deps sdnc-console`；
   - `mongodb` 及其数据卷 `sdnc-mongo-data`、CSMCTL 卷 `sdnc-csm-logs`/`sdnc-csm-download` 保持不变。
6. **健康验收与失败自愈**：若验收超时失败且 `rollbackSupported === true`，自动恢复 `.env.bak`、`hotfix-snapshot/` **以及本任务备份的 `data.sqlite` 快照**，执行 `docker compose up -d` 退回原版本。

---

## §4 统一升级包规范与打包工具链

### 4.1 统一 `manifest.json`（Schema v2）

所有通过页面上传的升级包必须在根目录包含 `manifest.json`，其中 `artifacts[]` **每一项都必须是确定的单个文件**（解决目录无确定性 SHA256 问题）：

```json
{
  "schemaVersion": 2,
  "product": "sdnc",
  "bundleType": "hotfix",
  "targetVersion": "1.0.3-hf.20261210",
  "baseVersion": "1.0.3",
  "baseImageBuildId": "20261210-e1fa9093",
  "minFromVersion": "1.0.3",
  "components": ["console", "csmctl"],
  "rollbackSupported": true,
  "builtAt": "2026-12-10T07:00:00Z",
  "gitCommit": "e1fa9093",
  "releaseNotes": "修复 IBR 向导地址校验、SRv6 Locator 引用锁与 Hub-Spoke 拓扑对齐",
  "dependencyLockHash": {
    "console": "sha256:...",
    "csmctl": "sha256:..."
  },
  "artifacts": [
    {
      "component": "console",
      "kind": "console-bundle-tar",
      "path": "console/console.tar.gz",
      "sizeBytes": 18432100,
      "sha256": "..."
    },
    {
      "component": "csmctl",
      "kind": "csmctl-app-jar",
      "path": "csmctl/app.jar",
      "sizeBytes": 7120400,
      "sha256": "..."
    },
    {
      "component": "csmctl",
      "kind": "csmctl-resources-tar",
      "path": "csmctl/resources.tar.gz",
      "sizeBytes": 42100,
      "sha256": "..."
    }
  ],
  "signature": null
}
```

关键字段语义约束：
- `product`：必须为 `"sdnc"`，拒绝非本产品离线包误上传。
- `bundleType`：仅允许 `"hotfix"`（热补丁 `.zip`）或 `"image"`（整镜像 `.tar.gz` / `.zip`）。
- `rollbackSupported`：若某次大版本升级伴随不可逆的数据库 Schema 破坏性迁移，发版时显式置为 `false`，页面确认框与结果页给出强提示，禁用自动/手工回滚。
- `dependencyLockHash`：`console` 为 `backend/package-lock.json` 与 `frontend/package-lock.json` 组合 SHA256；`csmctl` 为 `ibr-controller/pom.xml` SHA256。`hotfix` 包预检时必须与运行容器 `.image-meta.json` 中的 `depLockSha256` 严格一致，否则直接拦截。
- `signature`：Schema v2 预留可选字段，供三期扩展 Ed25519 签名校验平滑升级。

### 4.2 包目录布局对比

#### 4.2.1 热补丁包：`sdnc-hotfix-<targetVer>-base<baseVer>.zip`
```text
sdnc-hotfix-1.0.3-hf.20261210-base1.0.3.zip
├── manifest.json                     # bundleType: "hotfix"
├── console/                          # 当 components 含 "console" 时必填
│   └── console.tar.gz                # 内含 dist/ 与 public/（不含 package.json；前端强制 REACT_APP_PRODUCT_FLAVOR=sdnc）
└── csmctl/                           # 当 components 含 "csmctl" 时必填
    ├── app.jar                       # csm-controller-0.0.1-SNAPSHOT.jar（可选，与 resources 至少其一）
    └── resources.tar.gz              # 可选；解压后为增量覆盖的资源文件（如 Srv6ConfigSchema.json）
```

#### 4.2.2 整镜像升级包：`sdnc-image-upgrade-<targetVer>.tar.gz`（或 `.zip`）
```text
sdnc-image-upgrade-1.1.0.tar.gz
├── manifest.json                     # bundleType: "image"
└── images/
    ├── sdnc-console-1.1.0.tar        # 对应 components 中的 console
    └── sdnc-csmctl-1.1.0.tar         # 对应 components 中的 csmctl
```

> 兼容说明：整镜像包同等支持 `.tar.gz` 与 `.zip` 两类封装，后端与 `sdnc-updater` 按包扩展名或魔数识别解压。

### 4.3 研发侧打包工具链与依赖漂移防呆门闩

废弃并替换旧脚本 [build-offline-upgrade-bundle.ps1](../tools/build-offline-upgrade-bundle.ps1)，统一沉淀两套标准化脚本：
1. **`tools/build-sdnc-hotfix-bundle.mjs`**：
   - 支持 `--components console,csmctl --base-version 1.0.3 --base-ref <git-tag-or-sha>`；
   - **强约束 1**：前端构建显式注入 `REACT_APP_PRODUCT_FLAVOR=sdnc`、`GENERATE_SOURCEMAP=false`、`NODE_OPTIONS=--max-old-space-size=4096`；
   - **强约束 2（依赖门闩）**：若传入 `--base-ref`，脚本通过 `git diff <base-ref>..HEAD` 检测是否修改了 `backend/package-lock.json`、`frontend/package-lock.json`、`Dockerfile`、`ibr-controller/pom.xml` 或 `ibr-controller/Dockerfile`；一旦命中，**立即中止并提示必须走镜像打包脚本**；
   - `console/` 打成确定性 `console.tar.gz`（不含 `package.json`），计算每个文件 artifact 的 SHA256 与依赖锁指纹写入 `manifest.json`。
2. **`tools/build-sdnc-image-upgrade.sh`**：
   - 支持 `--components console,csmctl --version <ver>`，使用 `Dockerfile` 与 `ibr-controller/Dockerfile` 编译并写入 `.image-meta.json`（含 `depLockSha256`），`docker save` 后与 `manifest.json` 打包产出 `sdnc-image-upgrade-<ver>.tar.gz`。

---

## §5 接口协议与升级任务状态机

### 5.1 控制面 Web API（`sdnc-console` 暴露，前缀 `/api/system/upgrade`）

为彻底解决 512MB 上传上限、单连接超时以及升级中容器重启断联问题，新 API 分为**状态查询、分片上传与预检、异步执行与轮询、历史与回滚**四组：

| 接口 | 权限 | 说明 |
|---|---|---|
| `GET /api/system/upgrade/status` | `system.upgrade:read` | 返回双组件当前镜像版本、`imageBuildId`、生效热补丁信息、Updater 连通性、以及是否存在进行中任务（`activeJob`） |
| `POST /api/system/upgrade/uploads/init` | `system.upgrade:write` | 初始化分片上传（入参 `fileName`, `totalSize`, `fileSha256`, `chunkSize` 默认 `4MB`），校验磁盘剩余空间，返回 `uploadId` |
| `PUT /api/system/upgrade/uploads/:uploadId/chunks/:index` | `system.upgrade:write` | 上传第 `index` 分片（默认 4 MB/片），支持断点续传与单分片 SHA256 校验 |
| `POST /api/system/upgrade/uploads/:uploadId/complete` | `system.upgrade:write` | 服务端流式合并分片至 `WORK_ROOT/bundles/<bundleId>`、校验整包 `fileSha256`、调用 `sdnc-updater` 预检，返回 `bundleId` 及预检报告 |
| `DELETE /api/system/upgrade/bundles/:bundleId` | `system.upgrade:write` | 预检确认页用户取消时立即清理对应临时包 |
| `POST /api/system/upgrade/apply` | `system.upgrade:write` | 检查并发与业务写锁后设置维护门禁、提交异步升级任务（入参 `bundleId`），立即返回 `jobId` |
| `GET /api/system/upgrade/jobs/:jobId` | `system.upgrade:read` | 查询任务状态机当前阶段、进度百分比、实时日志行（透传自 `sdnc-updater`，支持重启后重连轮询） |
| `POST /api/system/upgrade/rollback` | `system.upgrade:write` | 对最近一次支持回滚的升级提交异步回滚任务，返回 `jobId` |
| `GET /api/system/upgrade/history` | `system.upgrade:read` | 分页返回历史升级与回滚记录（**以宿主机 `sdnc-updater` 持久化台账 `history.jsonl` 为唯一事实源**） |
| `POST /api/system/upgrade/internal/checkpoint` | 内部 UDS Token 校验 | 仅限来自宿主机 `sdnc-updater` 凭证或回环辅助调用：触发 `PRAGMA wal_checkpoint(TRUNCATE)` 以备一致快照 |

### 5.2 宿主机 `sdnc-updater` UDS 内部协议

宿主机服务监听 `/run/sdnc-updater/updater.sock`（容器内挂载为 `/var/run/sdnc-updater/updater.sock`），所有请求均须携带共享请求头 `X-Updater-Token: <UPDATER_TOKEN>`。**协议层严禁传递任何宿主机或容器绝对路径，只传校验过格式的安全标识符 `bundleId`（正则 `^[a-zA-Z0-9._-]+$`）**：

- `GET /v1/status`：返回 `updaterVersion`、宿主机可用磁盘空间、`COMPOSE_PROJECT_NAME` 下两容器当前运行时状态（image、containerStatus、health、runtime hotfix meta）及当前执行中/最近一个任务。
- `POST /v1/inspect`：入参 `{ bundleId }`；宿主机拼接 `WORK_ROOT/bundles/<bundleId>` 并校验 `realpath` 严格位于 `WORK_ROOT/bundles/` 内，解析 `manifest.json`、核验每个 `artifacts[]` 文件 SHA256、比对与当前运行版本的兼容性（`baseVersion`、`dependencyLockHash`、`minFromVersion`、磁盘门槛），返回结构化 `PreflightReport`。
- `DELETE /v1/bundles/:bundleId`：删除未应用的暂存升级包。
- `POST /v1/jobs`：入参 `{ jobId, bundleId, operator }`，落盘 `BACKUP_ROOT/jobs/<jobId>.json` 后在后台工作线程异步执行状态机，HTTP 立即返回 `202 Accepted`。
- `GET /v1/jobs/:jobId`：读取并返回实时任务状态与最近日志（直接读宿主机落盘文件，重启 `sdnc-console` 不丢）。
- `POST /v1/rollback`：入参 `{ targetJobId?, operator }`，生成新回滚 `jobId` 并异步执行回滚。
- `GET /v1/history`：读取并返回宿主机 `BACKUP_ROOT/history.jsonl` 分页记录（唯一事实源）。

### 5.3 升级任务状态机与并发控制

```mermaid
stateDiagram-v2
    [*] --> PENDING: "提交升级任务"
    PENDING --> VALIDATING: "加全局单飞锁并二次校验包"
    VALIDATING --> FAILED: "校验失败/版本不兼容/磁盘不足"
    VALIDATING --> BACKING_UP: "预检通过"
    BACKING_UP --> APPLYING: "完成SQLite/配置/热补丁快照"
    BACKING_UP --> FAILED: "备份写入失败"
    APPLYING --> RESTARTING: "热补丁落盘或docker load完成"
    APPLYING --> ROLLING_BACK: "写入或docker load失败"
    RESTARTING --> VERIFYING: "容器restart或compose up完成"
    RESTARTING --> ROLLING_BACK: "容器启动异常"
    VERIFYING --> SUCCEEDED: "健康检查持续通过"
    VERIFYING --> ROLLING_BACK: "健康超时或生效标记不匹配"
    ROLLING_BACK --> ROLLED_BACK: "恢复旧补丁或旧镜像及SQLite快照并验收通过"
    ROLLING_BACK --> ROLLBACK_FAILED: "自动回滚仍不健康"
    SUCCEEDED --> [*]
    FAILED --> [*]
    ROLLED_BACK --> [*]
    ROLLBACK_FAILED --> [*]
```

并发与业务保护门禁（修复原方案写锁窗口漏洞）：
1. **宿主机单飞互斥锁**：`sdnc-updater` 同一时刻只允许一个非终态任务，并发请求返回 `409 Conflict`。
2. **`sdnc-console` 维护门禁（`upgradeInProgress`）+ 写锁检测**：
   - 在 [sqliteWriteLock.ts](../backend/src/utils/sqliteWriteLock.ts) 暴露 `hasActiveWriteLocks()`，检查当前是否有正在进行的 VR/SRv6/HA 设备下发或 SQLite 写事务；若忙碌则拒绝本次升级请求并提示稍后重试。
   - 一旦预检与锁校验通过并向 `sdnc-updater` 提交升级任务成功，立即置位内存标记 `upgradeInProgress = true`，此后到达的新 VR/SRv6/HA/系统写请求直接拦截并返回 `503 服务正在升级维护中`，消除容器即将重启窗口期内的并发撞车与账本半途写入风险；若任务最终失败未重启（如 `FAILED`）或被取消，释放该门禁。

---

## §6 健康验收、备份策略与回滚保障

### 6.1 严格健康验收标准（`VERIFYING` 阶段）

必须逐层核验业务可达性与**目标代码真实生效**：

1. **`sdnc-csmctl` 变更验收**（当 `components` 含 `csmctl` 时，总超时 `90s`）：
   - 容器运行态 `running`，且本次重启期间 `RestartCount` 稳定不再增长；
   - 通过 `docker exec sdnc-csmctl cat /tmp/csmctl-runtime-meta.json` 精确核验 `activeHotfixVersion`（热补丁模式）或 `imageVersion` 与容器当前 `image`（镜像模式）完全匹配目标版本；
   - 探测 `https://<csmctl>:8016`（或从 `sdnc-console` `/health` 的 `dependencies.csmctl.reachable`）连通为真。
2. **`sdnc-console` 变更验收**（当 `components` 含 `console` 时，总超时 `60s`）：
   - 调用 `GET http://127.0.0.1:5001/health` 返回 HTTP `200`；
   - 响应体 `status === "OK"`，且当 CSMCTL 已配置时 `dependencies.csmctl.reachable === true`；
   - `/health`（或内部探活字段）返回当前运行的 `imageVersion`、`activeHotfixVersion` 以及前端 `.tower-build-stamp.json` 的版本与本次升级包 `targetVersion` 完全一致，且在连续 2 次探测（间隔 `3s`）均通过后置为 `SUCCEEDED`。

### 6.2 备份目录、SQLite 一致性与磁盘门槛

#### 6.2.1 宿主机备份结构（`/opt/sdnc-stack/backups/<jobId>/`）
```text
/opt/sdnc-stack/backups/
├── history.jsonl             # 唯一事实源台账（每行一条 JSON 记录）
├── jobs/
│   └── <jobId>.json          # 任务状态、进度、日志行（Console 重启不丢）
└── <jobId>/
    ├── meta.json             # 升级前版本、组件、rollbackSupported、创建时间
    ├── data.sqlite           # SQLite 一致性快照（见 §6.2.2）
    ├── env.bak               # 原 .env 快照（包含原 SDNC_*_IMAGE tag）
    ├── docker-compose.yml.bak
    └── hotfix-snapshot/      # 升级前 console/active 与 csmctl/active 完整备份
```

#### 6.2.2 Docker Named Volume 下 SQLite 一致性备份与回滚方案
- 由于 `sdnc-app-data` 是 Docker Named Volume，且后端开启了 SQLite WAL 模式（`data.sqlite` + `-wal` + `-shm`），禁止直接在线 `cp data.sqlite`：
  1. **冷备时机**：热补丁在重启目标容器前备份。整镜像升级先 `docker load`（控制台保持服务），导入成功后再 `docker compose stop sdnc-console`，通过 `docker cp <console_container>:/opt/sdnc/data/data.sqlite <backup_dir>/data.sqlite`（同时清理残留 `-wal`/`-shm`）取得一致快照。只升级 `sdnc-csmctl` 时不停止控制台。
  2. **整镜像自动/手工回滚恢复（仅针对 `data.sqlite`）**：当可回滚（`rollbackSupported: true`）的整镜像升级在 `VERIFYING` 失败，或随后由管理员立即触发回滚时，`sdnc-updater` 在停掉新版 `sdnc-console` 容器后，通过 `docker cp <backup_dir>/data.sqlite <console_container>:/opt/sdnc/data/data.sqlite`（同时删除该卷内旧 `-wal`/`-shm`）恢复原库快照，再用 `env.bak` 拉起旧镜像，彻底规避“新版本已改动 SQLite 字段，退回旧镜像时无法读取”的风险。

#### 6.2.3 磁盘检查、孤儿清理与保留策略
- **预检门槛**：
  - `hotfix` 模式：可用空间 **`>= 1 GiB`**；
  - `image` 模式：可用空间 **`>= bundleSizeBytes * 3 + 2 GiB`**（最低不低于 `4 GiB`）。
- **已消费升级包即时清理**：升级任务进入任一终态（`SUCCEEDED` / `FAILED` / `ROLLED_BACK` / `ROLLBACK_FAILED`）后立即删除对应 `WORK_ROOT/bundles/<bundleId>` 并写入任务日志；失败或回滚后重试须重新上传预检，暂存包无复用价值，不随失败现场保留（现场依赖的是 `backups/<jobId>/`）。
- **暂存区孤儿 GC**：`sdnc-updater` 每次启动及每日定时任务自动清理 `WORK_ROOT/uploads/` 与 `WORK_ROOT/bundles/` 中超过 **24 小时** 未消费的分片与暂存包，避免用户中断上传长期占盘。
- **备份保留策略**：默认保留最近 **`N = 3`** 次成功升级前的完整快照与对应旧镜像 tag（超出 3 轮的旧快照及无容器引用的陈旧升级镜像由 `sdnc-updater` 自动清理）。
  - 只计入 `SUCCEEDED` 且未被回滚的 `apply` 任务；`ROLLED_BACK` / `FAILED` 任务的备份在下次清理时回收。
  - 例外：不可回滚整镜像升级 `FAILED` 且 `.env` 仍指向失败目标镜像（现场未人工恢复）时，该任务备份**始终保留**。
  - 每次清理结果写入触发任务日志（「备份保留策略…清理旧备份 / 移除无引用镜像」）。

### 6.3 自动回滚与人工兜底边界

| 失败场景 | 自动回滚策略 | 结果状态 |
|---|---|---|
| 热补丁写入或校验异常 | 未替换 `active/`，直接清理暂存区 | `FAILED`（无需重启） |
| 热补丁重启后健康超时 / 进程崩溃 | 恢复 `previous/` 到 `active/`（若之前无热补丁则清空 `active/` 退回镜像基线）并重启目标容器 + 重新验收 | `ROLLED_BACK` |
| 整镜像升级 `rollbackSupported: true` 且验收失败 | 恢复 `env.bak`、`hotfix-snapshot/` **与本次任务 `data.sqlite` 快照**，执行 `docker compose up -d` 拉回旧镜像并验证 | `ROLLED_BACK` |
| 整镜像升级含不可逆 DB 迁移（`rollbackSupported: false`） | **不自动回退数据库与容器**，保留现场并置为 `FAILED` 报错，附带人工应急恢复指引 | `FAILED` |
| 回滚动作自身也健康超时 | 标记告警并输出备份目录与宿主机应急命令 | `ROLLBACK_FAILED` |

#### 6.3.1 不可回滚升级失败后的人工应急恢复

- **回滚入口锁定**：`.env` 仍指向失败目标镜像期间，`GET /v1/status` 返回 `canRollback=false`、`manualRecovery={jobId,targetVersion,components,backupDir,error}`，`POST /v1/rollback` 拒绝执行（避免误触发其它组件的热补丁回滚）；`.env` 被人工恢复后自动解锁。
- **页面兜底**：失败组件含 `sdnc-console` 时页面本身不可达；任务轮询连续 5 分钟连不上控制台即提示宿主机任务文件 `/opt/sdnc-stack/backups/jobs/<jobId>.json` 与备份目录。控制台恢复后状态卡片展示 `manualRecovery` 告警。
- **恢复步骤**（`B=/opt/sdnc-stack/backups/<jobId>`，`DC="docker compose -p sdnc-console -f /opt/sdnc-stack/compose/docker-compose.yml --env-file /opt/sdnc-stack/compose/.env"`）：
  1. `cp -a $B/env.bak /opt/sdnc-stack/compose/.env`
  2. 对每个受影响组件 `<c>`：删除 `/opt/sdnc-stack/hotfix/<c>/{active,previous}`，再从 `$B/hotfix-snapshot/<c>/` 拷回存在的槽位。
  3. 含 console 时：`$DC stop sdnc-console`；`$DC run --rm --no-deps --entrypoint sh sdnc-console -c 'rm -f /opt/sdnc/data/data.sqlite-wal /opt/sdnc/data/data.sqlite-shm'`；`docker cp $B/data.sqlite <console容器>:/opt/sdnc/data/data.sqlite`。
  4. `$DC up -d --no-deps <受影响服务>`，确认 `curl http://127.0.0.1:5001/health` 为 200 且版本为升级前版本。

---

## §7 离线安装包（`01`）集成与存量环境迁移

### 7.1 `01-sdnc-csmctl-mongo` 离线安装包扩展布局

延续 [sdnc-oneclick-offline-install.md](./sdnc-oneclick-offline-install.md) 的架构约定，`01` 包内新增 `updater/` 目录，**完全保持离线、不引入外网依赖**：

```text
01-sdnc-csmctl-mongo-<platformVer>-ubuntu2004/
├── manifest.json
├── README.md
├── images/
│   ├── sdnc-console-<platformVer>.tar
│   ├── sdnc-csmctl-<platformVer>.tar
│   └── mongo-4.4.tar
├── compose/
│   ├── docker-compose.yml            # 新增挂载与镜像环境变量（§7.2）
│   └── env.example                   # 新增 SDNC_CONSOLE_IMAGE / SDNC_CSMCTL_IMAGE / SDNC_UPDATER_TOKEN
├── updater/                          # [新增] 宿主机升级守护服务离线载荷
│   ├── sdnc-updater.py               # Python 3.8+ 标准库实现（Ubuntu 20.04 原生内置，零三方依赖）
│   ├── sdnc-updater.service          # systemd 单元模板
│   └── install-updater.sh            # 校验 python3 >= 3.8、固化 /etc/sdnc-updater/updater.env、拉起服务
├── host-prereq/
└── install.sh                        # 安装后固定落位到 /opt/sdnc-stack/compose/（§7.3）
```

### 7.2 编排文件（`compose/docker-compose.yml`）与安全硬约束

```yaml
services:
  sdnc-csmctl:
    image: ${SDNC_CSMCTL_IMAGE:-sdnc/csmctl:1.0.3}
    restart: unless-stopped
    volumes:
      - sdnc-csm-logs:/opt/csm-controller/logs
      - sdnc-csm-download:/opt/csm-controller/download
      - /opt/sdnc-stack/hotfix/csmctl:/opt/csm-controller/hotfix:ro

  sdnc-console:
    image: ${SDNC_CONSOLE_IMAGE:-sdnc/console:1.0.3}
    restart: unless-stopped
    environment:
      PRODUCT_FLAVOR: sdnc
      PORT: '5001'
      DB_PATH: /opt/sdnc/data/data.sqlite
      SDNC_APP_ROOT: /opt/sdnc
      SDNC_UPDATER_SOCK: /var/run/sdnc-updater/updater.sock
      SDNC_UPDATER_TOKEN: ${SDNC_UPDATER_TOKEN:-}
      SDNC_UPDATER_WORK_DIR: /opt/sdnc-stack/updater-work
    volumes:
      - sdnc-app-data:/opt/sdnc/data
      - /opt/sdnc-stack/hotfix/console:/opt/sdnc/hotfix:ro
      - /opt/sdnc-stack/updater-work:/opt/sdnc-stack/updater-work
      - /var/run/sdnc-updater:/var/run/sdnc-updater
```

**UDS 与目录挂载两条硬红线**：
1. **必须挂载父目录 `/var/run/sdnc-updater:/var/run/sdnc-updater`，严禁单文件绑定挂载 `updater.sock`**——若单文件挂载 `.sock`，当宿主机重启 `sdnc-updater.service` 并重建 socket 文件产生新 inode 时，容器内挂载点仍指向旧 inode，导致通信彻底中断直到重启容器。
2. **权限兼容**：`sdnc-updater.service` 创建 `/run/sdnc-updater` 与 `updater.sock` 时，需确保容器内进程 UID 可读写（如容器内默认 `root` 运行则设 `0600`/`0660`；若未来容器内降权运行，需在 `/etc/sdnc-updater/updater.env` 统一约定 socket `gid` 并赋予 `0660` 权限）。
3. **热补丁只读挂载**：`/opt/sdnc/hotfix` 与 `/opt/csm-controller/hotfix` 在容器内全部为 `:ro`，防止业务容器篡改持久化补丁。

### 7.3 固化部署目录与 `COMPOSE_PROJECT_NAME`（消除新建空卷隐患）

修改 `01` 包 `install.sh` 行为：
1. 检测并安装 Docker / Compose 插件，校验 `python3 >= 3.8`。
2. `docker load -i images/*.tar`。
3. **无版本号固化部署根目录 `/opt/sdnc-stack/`**：将 `compose/docker-compose.yml` 复制到固定路径 **`/opt/sdnc-stack/compose/docker-compose.yml`**（无论解压包来自哪个版本号目录，运行时唯一基准均位于 `/opt/sdnc-stack/compose/`）。
4. 生成 `/opt/sdnc-stack/compose/.env`，显式固化 **`COMPOSE_PROJECT_NAME=sdnc-console`**（或读取首次环境约定的项目名）及随机 32 字节 **`SDNC_UPDATER_TOKEN`**。
5. 生成 `/etc/sdnc-updater/updater.env`（权限 `0600`），显式写死以下配置供 `sdnc-updater.service` 唯一引用：
   - `COMPOSE_PROJECT_NAME`
   - `COMPOSE_FILE=/opt/sdnc-stack/compose/docker-compose.yml`
   - `ENV_FILE=/opt/sdnc-stack/compose/.env`
   - `HOTFIX_ROOT=/opt/sdnc-stack/hotfix`
   - `BACKUP_ROOT=/opt/sdnc-stack/backups`
   - `WORK_ROOT=/opt/sdnc-stack/updater-work`
   - `SDNC_UPDATER_TOKEN=<同 .env>`
6. 安装并启动 `sdnc-updater.service`，确认 `/run/sdnc-updater/updater.sock` 就绪后，以 `--project-name "${COMPOSE_PROJECT_NAME}" -f /opt/sdnc-stack/compose/docker-compose.yml up -d` 启动全栈并验收。

### 7.4 存量已部署环境（如测试机 `10.23.5.93`）无损迁移

- 提供独立迁移脚本 `tools/sdnc-updater/install-sdnc-updater.sh`（01 包内为 `updater/install-sdnc-updater.sh`），以 root 执行、可重复执行：
  1. 按 Compose service label 探测现网 `sdnc-console` / `sdnc-csmctl` 容器（优先运行中），读取 `com.docker.compose.project`、`com.docker.compose.project.config_files`，**直接继承现有 `COMPOSE_PROJECT_NAME`**，不会触发新建空卷；
  2. 若原编排缺少热补丁（`/opt/sdnc/hotfix`、`/opt/csm-controller/hotfix`）、`updater-work`、UDS（`/var/run/sdnc-updater`）挂载或 `SDNC_CONSOLE_IMAGE` / `SDNC_CSMCTL_IMAGE` 变量（如仓库根目录旧版 `docker compose up`）：
     - 将原 `docker-compose.yml` 与 `.env` 备份到 `/opt/sdnc-stack/backups/migrate-<时间戳>/`；
     - 以 01 标准编排模板（01 包 `compose/docker-compose.yml`，仓库内 `tools/offline-pkg/01/compose/docker-compose.yml`，或环境变量 `SDNC_COMPOSE_TEMPLATE` 指定）生成 `/opt/sdnc-stack/compose/docker-compose.yml`，`.env` 沿用原文件变量；
     - 镜像变量缺失时钉为现网容器正在运行的镜像，避免重建时落到模板默认的 `1.0.3`；
     - 原编排中的自定义端口 / 环境变量不会自动合并，脚本会提示对照备份手工合入；
     - 若 `/opt/sdnc-stack/compose` 已属于另一 Compose 项目则拒绝迁移（同一宿主机仅支持一套 SDNC 栈，`backups/` 台账不区分项目）；
  3. 写入 `/etc/sdnc-updater/updater.env` 并拉起 `sdnc-updater.service`，UDS 探活通过后仅对 `sdnc-csmctl`、`sdnc-console` 执行 `up -d --no-deps --no-build` 重建（`mongodb` 不动），并校验 console 健康与 UDS 挂载；编排已符合标准但容器未挂载 UDS 时同样重建，已就绪环境重复执行不重建；
  4. 对纯开发机或尚未接入 `sdnc-updater` 的环境：后端探测 `SDNC_UPDATER_SOCK` 不可达时，`GET /api/system/upgrade/status` 返回 `updaterAvailable: false` 与部署提示文案，前端页面平滑降级提示而不报 500。

---

## §8 前端页面交互重构设计

重构 [OfflineUpgradeSettings.tsx](../frontend/src/pages/settings/OfflineUpgradeSettings.tsx) 与 [systemApi.ts](../frontend/src/services/systemApi.ts)，去掉模糊的单按钮触发与过时的“请手动重启”文案，改为三段式专业运维控制台：

### 8.1 顶部运行态与健康总览卡片
- 展示 **`sdnc-console` 状态块**：镜像版本、Build ID、当前是否运行热补丁（展示 `targetVersion`、构建时间、Git Commit、依赖指纹）。
- 展示 **`sdnc-csmctl` 状态块**：镜像版本、Build ID、当前是否运行热补丁（读取 `/tmp/csmctl-runtime-meta.json`）、当前连通状态。
- 展示 **宿主机升级服务状态**：`sdnc-updater` 在线状态、宿主机可用磁盘空间；若未接通则展示迁移脚本引导提示。
- 操作区：**刷新**、**回滚到上一版本**（仅当存在 `rollbackSupported: true` 的可回滚快照且无进行中任务时可用，弹窗二次确认）。

### 8.2 四步引导式升级向导
1. **步骤 1 · 分片上传离线包**：选择 `.zip` 或 `.tar.gz` 包，默认按 **`4 MB` 分片**（降低触碰前置 Nginx `client_max_body_size` 限制风险，部署说明亦建议反代至少放宽至 `16m`）并展示上传进度条与断点重试。
2. **步骤 2 · 预检与确认**：展示 `manifest.json` 预检报告——升级模式（热补丁 / 整镜像）、目标版本、受影响组件（`console` / `csmctl`）、`dependencyLockHash` 兼容性检查、磁盘余量、`releaseNotes`、以及不可回滚强警告；提供「取消并清理临时包」按钮调用 `DELETE /bundles/:bundleId`。
3. **步骤 3 · 执行与实时追踪**：展示状态机阶段条与宿主机日志流；当重启 `sdnc-console` 引起短暂断网（5–15 秒）时，页面进入“后台重启恢复中，正在自动重连…”等待状态并指数退避轮询 `/health` 与 `/jobs/:jobId`，**避免误报网络错误弹窗**。
4. **步骤 4 · 验收结果与刷新**：任务变为 `SUCCEEDED` 后展示各组件升级前后版本对比与“立即刷新页面”按钮（带版本 query 强刷清缓存）；若发生 `ROLLED_BACK`，明确展示失败原因日志与已回滚的当前稳态。

### 8.3 历史台账列表
- 从 `GET /api/system/upgrade/history`（宿主机 `history.jsonl` 单一事实源）加载并分页展示每一次升级/回滚的时间、包类型、组件、目标版本、操作人、耗时、终态及错误摘要。

---

## §9 旧实现重构与清理清单

| 现有文件 / 配置 | 当前角色 | 重构动作 |
|---|---|---|
| `backend/src/utils/resolveBackendRoot.ts` | 仅沿 `__dirname` 向上找 `package.json` | **重构**：优先读取 `process.env.SDNC_APP_ROOT`，确保热补丁只读目录启动时不误指后端根目录 |
| `backend/src/utils/resolveStaticPublicRoot.ts` | 仅按相对路径查找 `public` | **扩展**：优先读取环境变量 `TOWER_RUNTIME_PUBLIC_DIR`（由 entrypoint 仅在版本/依赖校验通过后注入） |
| `backend/src/utils/sqliteWriteLock.ts` | `writeChains` 模块私有，无查询口 | **扩展**：导出 `hasActiveWriteLocks()`，配合内存 `upgradeInProgress` 维护门禁拦截下发期间的并发升级 |
| `backend/src/services/OfflineUpgradeService.ts` | 单机覆盖目录 + 无效 `docker compose restart` | **重构**：转为 UDS 客户端与分片管理服务，删除直接覆写 `/opt/sdnc/dist` 与宿主机无效 CLI 调用 |
| `backend/src/routes/system.ts`（L566–624） | `512MB` 单请求 Multer 上传 `/offline-upgrade/apply` | **重构**：拆为独立路由 `backend/src/routes/systemUpgrade.ts`，支持 4MB 分片上传、预检、异步任务、回滚、台账透传与内部 checkpoint 接口 |
| `frontend/src/pages/settings/OfflineUpgradeSettings.tsx` | 单卡片传整包 + 过时文案 | **重构**：双组件运行态总览 + 4 步引导式向导 + 断线重连轮询 + 历史台账 |
| `frontend/src/services/systemApi.ts` | 旧单接口 DTO | **替换**：新分片、预检、Job、Rollback、History DTO 与请求方法 |
| `Dockerfile` & `docker-compose.yml` | 直接启动且 `TOWER_AUTO_RESTART_ON_UPGRADE=false` | **改造**：写入 `.image-meta.json`、设 `SDNC_APP_ROOT` 与 `NODE_PATH`、引入 `entrypoint.sh`、参数化镜像名、挂入 `hotfix:ro`/`updater-work`/UDS 父目录 |
| `ibr-controller/Dockerfile` | 直接 `CMD java -cp ...` | **改造**：写入 `.image-meta.json`，新增 `entrypoint.sh`（支持 `/tmp/csm-runtime-resources` 合并覆盖 + 软链更新 + 输出 `/tmp/csmctl-runtime-meta.json` + 动态 `-cp`） |
| `tools/build-offline-upgrade-bundle.ps1` | 旧版缺少 `REACT_APP_PRODUCT_FLAVOR=sdnc` 与 `csmctl` 的打包脚本 | **废弃并替换**为 `tools/build-sdnc-hotfix-bundle.mjs` 与 `tools/build-sdnc-image-upgrade.sh` |

---

## §10 分阶段实施计划与专家评审决议（已拍板）

### 10.1 分阶段落地计划

1. **第一阶段（底座 + 双组件持久化热补丁闭环，优先级最高）**
   - 交付 `sdnc-updater.py` + `systemd` 单元、两容器 `.image-meta.json` 与 `entrypoint.sh`、`resolveBackendRoot`/`sqliteWriteLock` 改造、后端 4MB 分片上传与任务状态机、前端新版离线升级向导、`build-sdnc-hotfix-bundle.mjs`、`01` 安装脚本固化集成与存量补装脚本（在 `10.23.5.93` 实地验证）。
   - **验收标志**：把前端/后端 + `csmctl` 代码或 `Srv6ConfigSchema.json` 改动打成 `.zip` 通过页面上传，不登宿主机即自动重启并双双生效；容器 `docker compose up -d` 重建后热补丁仍保留；故意上传错误包能自动回滚且服务不宕机。
2. **第二阶段（整镜像大版本页面升级）**
   - 在同一套 `sdnc-updater` 与状态机上扩展 `bundleType: "image"` 的 `docker load`、SQLite 停写冷备与回滚恢复、`.env` 镜像 tag 切换、旧热补丁自动归档，以及 `build-sdnc-image-upgrade.sh`。
   - **验收标志**：不登宿主机，在页面上传 `console` + `csmctl` 新镜像包，全自动完成 SQLite 备份、换包重建、过期热补丁归档与健康验收，并在模拟失败时连同数据库完整回滚到旧镜像。
3. **第三阶段（可选安全加固）**
   - 增加离线包 **Ed25519 数字签名**与公钥校验，启用 `manifest.json` 的 `signature` 字段验证。

### 10.2 专家评审决议清单（已全部拍板）

| # | 评审议题 | 拍板决议 | 关键补充约束 |
|---|---|---|---|
| 1 | `sdnc-updater` 实现技术栈 | ☑ **同意 A：Python 3 标准库** | Ubuntu 20.04 原生内置，`install.sh` 显式校验 `python3 >= 3.8`；零三方依赖 |
| 2 | 热补丁内容模型 | ☑ **同意 A：相对基础镜像全量自包含** | 内层采用 `console.tar.gz` / `resources.tar.gz` 保证 SHA256 确定性；兼容性按 `baseVersion` + `dependencyLockHash` 判定 |
| 3 | 离线包签名校验落地阶段 | ☑ **同意 A：一/二期 SHA256 + 强结构校验，三期补 Ed25519 签名** | Schema v2 预留 `signature` 字段；UDS 仅传相对 `bundleId` 并做 `realpath` 校验 |
| 4 | 业务下发期间触发升级的保护 | ☑ **同意 A：写锁检查 + 维护门禁** | 导出 `hasActiveWriteLocks()`，并在升级任务受理后启用 `upgradeInProgress` 拦截新写入 |
| 5 | 整镜像含不可逆 DB 迁移时的回滚 | ☑ **同意 A：显式标记 `rollbackSupported: false`** | 当 `rollbackSupported: true` 且验收失败自动回滚时，同步恢复本次任务备份的 `data.sqlite` 快照 |
| 6 | 整镜像日常交付形态 | ☑ **同意 A：首次全量 `01` 包 + 页面日常增量镜像包（不含 `mongo`）** | 默认禁用普通路径跨大版本降级；降级只能通过回滚快照完成 |

---

## 修订记录

| 日期 | 版本 | 说明 |
|---|---|---|
| 2026-12-10 | v0.1 | 初版设计草案输出，提交专家评审 |
| 2026-12-10 | v1.0 | 吸收评审 5 项 P0、6 项 P1、3 项 P2 建议并锁定全部 6 项决议，文档升格为「已评审 · 待实施」 |
