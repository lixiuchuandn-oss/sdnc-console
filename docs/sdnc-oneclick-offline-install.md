# SDNC 一键离线安装包（目录与安装步骤）

> **状态**：`01`/`02` 安装脚本已在 Ubuntu 20.04 测试机用 `install.sh` 验证；现场操作以 [`../tools/offline-pkg/README.md`](../tools/offline-pkg/README.md) 为准。本文保留目录、镜像命名与验收清单。  
> **目标 OS**：Ubuntu 20.04（x86_64）  
> **范围**：`01-sdnc-csmctl-mongo`（云侧）+ `02-paas-console`（设备侧）。**`03` IBR agent/ipoe 单独成包**，与 01/02 并列交付、不打进这两个包。装完后的业务顺序见 [sdnc-business-config-guide.md](./sdnc-business-config-guide.md)。  
> **关联**：[sdnc-stack-integration.md](./sdnc-stack-integration.md)、[ibr-stack-components.md](./ibr-stack-components.md)

---

## 1. 原则（已拍板）

| # | 原则 |
|---|------|
| 1 | **两个独立包**：`01` 装云端管理机；`02` 与 **IBR 设备版本**同批交付、装在设备上。物理可同一次发版目录并列，**安装入口与生命周期分离**。 |
| 2 | **目标 OS**：Ubuntu 20.04 x86_64。 |
| 3 | **`01` = 纯 image 交付**：现场只 `docker load` + `compose up`，**禁止**客户机 `docker compose build`。 |
| 4 | **`02` = 带离线依赖的一键包**：含 Node 运行时 + 已打好的 `node_modules` 应用包 + 安装脚本；现场**不访问** npm / nodejs.org。 |
| 5 | **宿主机不预装** Node / JDK / Maven / 本机 Mongo（均在镜像或 `02` 包内解决）。`01` 现场只需 Docker Engine + Compose（可由包内预装物料解决）。 |

---

## 2. 版本与镜像命名（规范）

### 2.1 版本权威

| 包 | 版本权威字段 | 当前仓库参考值 | 说明 |
|----|--------------|----------------|------|
| **01**（SDNC 栈） | `backend/package.json` → `version` | `1.0.3` | 与前端 `frontend/package.json` **同级对齐**；`csmctl` 镜像 **同打此 tag**（栈同发） |
| **02**（PaaS） | `ibr-local-web/package.json` → `version` | `2.0.0` | 与 **IBR 设备发版号/列车** 在发版说明中交叉标注；不强制与 `01` 同号 |
| Mongo 基础镜像 | 固定上游 tag | `mongo:4.4` | 随 01 的 `manifest.json` 钉死；升级须改规范并回归 |

发版时：

- 改 `backend` / `frontend` 的 `version` → 重建并打标 **01** 内全部自建镜像。
- 改 `ibr-local-web` 的 `version`（或设备列车号）→ 重建 **02**。
- 两个包各自带 `manifest.json`；若同一次对外交付，可在发版说明中写「01=`x.y.z` / 02=`a.b.c` / 设备列车=`…`」。

### 2.2 镜像仓库内名称（本地 load 后的 tag）

| 组件 | 镜像名:tag | 来源 |
|------|------------|------|
| SDNC 控制台 | `sdnc/console:<platformVer>` | 本仓根 `Dockerfile` 构建后 `docker tag` |
| CSMCTL | `sdnc/csmctl:<platformVer>` | `ibr-controller/Dockerfile` 构建后 `docker tag` |
| MongoDB | `mongo:4.4` | 上游官方镜像（构建机有网时 `docker pull`，再 `save`） |

示例（`platformVer=1.0.3`）：

```text
sdnc/console:1.0.3
sdnc/csmctl:1.0.3
mongo:4.4
```

**禁止**在离线 `docker-compose.yml` 中保留 `build:`；仅 `image:`。

### 2.3 发行包文件名

```text
01-sdnc-csmctl-mongo-<platformVer>-ubuntu2004.tar.gz
02-paas-console-<paasVer>-ubuntu2004.tar.gz
```

示例：

```text
01-sdnc-csmctl-mongo-1.0.3-ubuntu2004.tar.gz
02-paas-console-2.0.0-ubuntu2004.tar.gz
```

---

## 3. 包目录结构

### 3.1 `01-sdnc-csmctl-mongo`（云侧 · 纯 image）

```text
01-sdnc-csmctl-mongo-<platformVer>-ubuntu2004/
├── manifest.json
├── README.md                          # 可摘录本文 §4.1
├── images/
│   ├── sdnc-console-<platformVer>.tar
│   ├── sdnc-csmctl-<platformVer>.tar
│   └── mongo-4.4.tar
├── compose/
│   ├── docker-compose.yml             # 仅 image:，见 §3.1.1
│   └── env.example                    # JWT_SECRET 等（勿命名 `.env*`，仓库 gitignore）
├── host-prereq/                       # Ubuntu 20.04 离线 Docker（可选但推荐打进包）
│   ├── README.md                      # 包内 deb 来源与安装顺序
│   ├── debs/                          # containerd / docker-ce / compose-plugin 等 .deb
│   └── bin/
│       └── docker-compose-linux-x86_64  # Compose v2 静态二进制兜底
├── install.sh                         # 一键：装 Docker（若缺）→ load → up → health
└── uninstall.sh                       # 可选：compose down（默认保留 volume）
```

#### 3.1.1 离线 `compose/docker-compose.yml` 约定

与仓库根 `docker-compose.yml` **语义一致**，差异仅交付形态：

- `mongodb.image: mongo:4.4`
- `sdnc-csmctl.image: sdnc/csmctl:<platformVer>`（无 `build`）
- `sdnc-console.image: sdnc/console:<platformVer>`（无 `build`）
- 环境变量、端口、volume 名与现网一致（`5001` / `8016` / `27017`；`CSMCTL_ADDRESS=https://sdnc-csmctl:8016`）
- `JWT_SECRET` 从 `.env` 读取（安装时由 `install.sh` 从 `compose/env.example` 生成并提示修改）

#### 3.1.2 `manifest.json`（01）字段

```json
{
  "package": "01-sdnc-csmctl-mongo",
  "platformVersion": "1.0.3",
  "targetOs": "ubuntu-20.04",
  "arch": "x86_64",
  "builtAt": "2026-12-01T00:00:00Z",
  "gitCommit": "<short-sha>",
  "images": [
    { "name": "sdnc/console:1.0.3", "file": "images/sdnc-console-1.0.3.tar" },
    { "name": "sdnc/csmctl:1.0.3", "file": "images/sdnc-csmctl-1.0.3.tar" },
    { "name": "mongo:4.4", "file": "images/mongo-4.4.tar" }
  ],
  "ports": { "sdnc": 5001, "csmctl": 8016, "mongodb": 27017 },
  "defaultLogin": { "user": "admin", "passwordHint": "admin123（首登后须修改）" }
}
```

### 3.2 `02-paas-console`（设备侧 · 离线依赖一键包）

与 IBR 实例设备版本同批；装在设备 `/opt/paas-vr-v2/`（与现网 `deploy:remote` 一致）。

```text
02-paas-console-<paasVer>-ubuntu2004/
├── manifest.json
├── README.md
├── runtime/
│   └── node-v22.17.0-linux-x64.tar.xz   # 固定 LTS；与现 deploy 默认一致
├── app/
│   └── paas-vr-v2-deploy.tgz            # server/dist + package.json + node_modules + web/dist
├── install.sh                           # 装 Node（若缺）→ 解压 → systemd → 端口
├── uninstall.sh                         # 可选：停服务；默认不删数据目录
└── conf/
    └── env.example                      # LISTEN_HOST / PORT / SSO 等
```

`paas-vr-v2-deploy.tgz` 内容（与 `ibr-local-web/scripts/deploy-remote.mjs` 现口径一致）：

```text
server/dist/
server/package.json
server/node_modules/          # 构建机已 npm install --omit=dev
web/dist/
```

现场**不再**执行 `npm install`。

#### 3.2.1 `manifest.json`（02）字段

```json
{
  "package": "02-paas-console",
  "paasVersion": "2.0.0",
  "nodeVersion": "22.17.0",
  "targetOs": "ubuntu-20.04",
  "arch": "x86_64",
  "installDir": "/opt/paas-vr-v2",
  "serviceName": "paas-vr-v2.service",
  "httpPort": 3000,
  "builtAt": "2026-12-01T00:00:00Z",
  "gitCommit": "<short-sha>",
  "deviceTrainNote": "与同批 IBR 设备离线包列车号在发版说明中交叉标注"
}
```

---

## 4. 安装步骤

### 4.1 云侧 · 安装 `01`

**前置**：Ubuntu 20.04 x86_64；root 或具备 `sudo`；磁盘建议 ≥ 20 GiB 可用；端口 `5001` / `8016` / `27017` 未被占用。

```bash
# 1) 解压
sudo mkdir -p /opt/sdnc-stack
sudo tar -xzf 01-sdnc-csmctl-mongo-<platformVer>-ubuntu2004.tar.gz -C /opt/sdnc-stack
cd /opt/sdnc-stack/01-sdnc-csmctl-mongo-<platformVer>-ubuntu2004

# 2) 一键安装（推荐）
sudo bash install.sh
# 等价手工步骤见下

# 3) 验收
curl -sS http://127.0.0.1:5001/health
# 期望：HTTP 200，JSON 中 dependencies.csmctl 可达
# 浏览器：http://<主机>:5001  默认 admin / admin123
```

`install.sh` 应完成的顺序：

1. 检测 `docker` / `docker compose`；缺失则按 `host-prereq/` 离线安装（deb 或落入 `cli-plugins` 的 compose 二进制）。
2. 拉起 `docker.socket` 再启动 `docker`（离线 dpkg 可能留下 deny-all 的 `policy-rc.d`，脚本会临时放开）。
3. `docker load -i images/*.tar`（三个 tar）。
4. 若无 `.env`，从 `compose/env.example` 复制并提示修改 `JWT_SECRET`。
5. `docker compose -f compose/docker-compose.yml --env-file .env up -d`。
6. 轮询 `GET /health` 至成功或超时报错。

**手工等价（排障用）**：

```bash
docker load -i images/mongo-4.4.tar
docker load -i images/sdnc-csmctl-<platformVer>.tar
docker load -i images/sdnc-console-<platformVer>.tar
cp -n compose/env.example .env   # 编辑 JWT_SECRET
docker compose -f compose/docker-compose.yml --env-file .env up -d
docker compose -f compose/docker-compose.yml ps
```

**升级（同大版本换补丁）**：新包覆盖镜像 tar → `docker load` → `compose up -d`（volume 保留）。破坏性升级须单独发迁移说明。

**跨网段私有云 IBR 接入前置条件（能力池宿主机一次性配置）**：若纳管跨网段私有云 IBR，需提前在 SDNC 宿主机通过独立 netplan 配置（如 `/etc/netplan/99-sdnc-ibr-mgmt-routes.yaml`）持久化到 IBR 管理网段的回程路由（已有覆盖聚合路由可复用），并在宿主机 UFW / 云安全组中按 **IBR 管理网段**放行入向 `5001/tcp`、`8016/tcp` 及出向 `3000/tcp`（禁止对外开放 `27017`）。完整命令与验收方式见 [`../tools/offline-pkg/README.md`](../tools/offline-pkg/README.md)。

**卸载（保留数据）**：

```bash
sudo bash uninstall.sh
# 或：docker compose -f compose/docker-compose.yml down
# 清数据另加：docker volume rm …（须运维明确确认）
```

### 4.2 设备侧 · 安装 `02`

**前置**：与 IBR 实例同机的 Ubuntu 20.04（或设备约定 OS）；root；管理口可达；端口 `3000`（可改）。

```bash
sudo mkdir -p /opt/paas-vr-v2-release
sudo tar -xzf 02-paas-console-<paasVer>-ubuntu2004.tar.gz -C /opt/paas-vr-v2-release
cd /opt/paas-vr-v2-release/02-paas-console-<paasVer>-ubuntu2004

sudo bash install.sh
# 默认安装目录 /opt/paas-vr-v2，服务 paas-vr-v2.service，端口 3000
```

`install.sh` 应完成的顺序：

1. 若无可用 `node`（或版本不满足下限），将 `runtime/node-v22.17.0-linux-x64.tar.xz` 解到 `/opt/node-v22.17.0` 并链到 `/usr/local/bin/node|npm|npx`。
2. 解压 `app/paas-vr-v2-deploy.tgz` 到 `/opt/paas-vr-v2/`。
3. 写入/合并 `server/.env`（`LISTEN_HOST=0.0.0.0`、`PORT=3000`；测试环境可按需 `SSO_DEV_BYPASS`——生产默认关闭）。
4. 安装并 `enable --now` `paas-vr-v2.service`。
5. 尽力放行防火墙 `3000/tcp`（firewalld / iptables，失败不阻断）。
6. `curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/` 验收。

**与 IBR 实例包关系**：本包装 Console 进程；ipoe / agent 等仍走设备列车离线包。顺序建议：先设备基础（ipoe+agent）→ 再 `02`；云侧 `01` 可并行。

---

## 5. 构建机打包口径（研发 / CI）

> 构建机**需要**外网（或内网镜像缓存）。客户机不需要。

### 5.1 打 `01`

1. 确认 `backend` / `frontend` `version` 已 bump 且一致 → 记为 `<platformVer>`。
2. 构建并打标：

```bash
docker build -t sdnc/console:<platformVer> -f Dockerfile .
docker build -t sdnc/csmctl:<platformVer> -f ibr-controller/Dockerfile ibr-controller
docker pull mongo:4.4
```

3. `docker save` 三个镜像到 `images/*.tar`。
4. 生成无 `build:` 的 `compose/docker-compose.yml` 与 `manifest.json`。
5. 收录 Ubuntu 20.04 的 Docker/Compose 离线 deb（或文档写明由运维预装 Docker 20.10+ / Compose v2）。
6. 打包 `01-sdnc-csmctl-mongo-<platformVer>-ubuntu2004.tar.gz`。

后续可落脚本：`tools/build-01-sdnc-stack-offline.sh`（草案阶段可手工，验证后脚本化）。

### 5.2 打 `02`

1. 在 `ibr-local-web/`：`npm run build`；staging 目录 `npm install --omit=dev`；打出含 `node_modules` 的 `paas-vr-v2-deploy.tgz`（与现 `deploy-remote.mjs` 相同布局）。
2. 下载并钉死 `node-v22.17.0-linux-x64.tar.xz` 入 `runtime/`。
3. 写入 `manifest.json`、`install.sh`。
4. 打包 `02-paas-console-<paasVer>-ubuntu2004.tar.gz`。

后续可落脚本：`tools/build-02-paas-console-offline.sh`（或扩展现有 `deploy-remote.mjs` 增加 `--offline-bundle`）。

---

## 6. 验收清单（测试机冒烟）

### 6.1 `01` 云侧

| # | 检查项 | 期望 |
|---|--------|------|
| 1 | 断外网或模拟离线执行 `install.sh` | 成功；无 apt/npm/docker hub 拉取失败 |
| 2 | `docker images` | 可见三镜像正确 tag |
| 3 | `curl http://127.0.0.1:5001/health` | 200；`dependencies.csmctl` 正常 |
| 4 | 浏览器登录 | `admin` / `admin123` 可入；强制改密策略按产品现网 |
| 5 | IBR 列表同步 | 在有注册设备时能拉到列表（无设备则仅探活通过亦可） |
| 6 | 重启宿主机或 `compose restart` | 服务自起；volume 数据仍在 |
| 7 | 跨网段私有云 IBR 接入（如适用） | 宿主机 `ip route get <IBR管理IP>` 走持久化路由；UFW/安全组按网段放行 `5001/8016`；`curl http://<IBR管理IP>:3000/api/public/health` 返回 200 |

### 6.2 `02` 设备侧

| # | 检查项 | 期望 |
|---|--------|------|
| 1 | 离线 `install.sh` | 成功；未访问 npm / nodejs.org |
| 2 | `systemctl status paas-vr-v2` | active |
| 3 | `http://<设备管理IP>:3000/` | 控制台可开 |
| 4 | 与同机 agent / ipoe | 本机运维页可用；不替代云下发链路 |

---

## 7. 明确不做（本草案）

- 不把 IBR 实例（ipoe）打进 `01`/`02`。
- 不把系统设置「离线升级 zip」（`tools/build-offline-upgrade-bundle.ps1`）当作首次安装包；那是**已运行 SDNC 后的补丁升级通道**。
- 不在客户机执行 `docker compose build` / `mvn` / `npm ci`。
- 首期不承诺多架构（arm64）与非 Ubuntu 20.04；扩展另开修订。

---

## 8. 与现有产物对照

| 现有 | 角色 | 与本草案关系 |
|------|------|----------------|
| 根目录 `docker-compose.yml` | 研发/有网 `--build` | 01 的 compose **语义克隆**，去掉 `build:` |
| `tools/build-offline-upgrade-bundle.ps1` | 运行中热升级 | **不替代** 01 首次安装 |
| `ibr-local-web` `deploy:remote` | 有网推设备 | 02 的 app 布局同源；补 Node 离线与本地 `install.sh` |
| `tools/_deploy_test60*.py` | 早期测试机装 Docker | 01 的 `host-prereq` / `install.sh` 吸收其经验（离线化） |

---

## 9. 验证后升格路径

1. 按本文打出首套 `01`/`02` 包（脚本可后补，包结构必须符合 §3）。  
2. 在指定 Ubuntu 20.04 测试机（云侧一台 + 设备或设备模拟机）跑 §6。  
3. 问题记入本文「修订记录」并改结构/脚本。  
4. 通过后：状态改为 **规范**；`install.sh` / 打包脚本入库；发版 checklist 引用本文。

---

## 修订记录

| 日期 | 说明 |
|------|------|
| 2026-12-01 | 初版草案：双包原则、镜像命名、目录、安装/验收、与现产物边界 |
| 2026-12-02 | 01/02 测试机验证；操作入口改指向 `tools/offline-pkg/README.md`；明确 03 并列交付；交叉引用业务配置指南 |
| 2026-12-25 | 补充跨网段私有云 IBR 接入时能力池 SDNC 宿主机的网段回程路由持久化与 UFW/安全组 `5001`/`8016`/`3000` 放行前置条件 |
