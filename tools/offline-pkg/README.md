# SDNC 离线交付包说明

目标系统：Ubuntu 20.04 x86_64。三个包互相独立，按角色安装，不要在同一台机器上混装云侧和设备数据面。

| 包 | 装在哪 | 用途 |
|----|--------|------|
| `01-sdnc-csmctl-mongo-1.1.0-ubuntu2004` | 云侧管理机 | SDNC 控制台 + CSMCTL + MongoDB |
| `02-paas-console-2.0.0-ubuntu2004` | IBR 设备 | 设备本机 PaaS Console（Web） |
| `03-ibr-agent-1.9.9-ubuntu2004` | IBR 设备 | 设备数据面 / IBR agent（vbras 1.9.9） |

`01` 与 `02` 已在干净环境用包内 `install.sh` 验证：不访问镜像仓库、不访问 npm。`03` 不是同一类纯离线包，见下文。

本批核对：`01` 为平台 **1.1.0**，git `b5064bfb`，镜像构建号 `20270101-b5064bfb`。console 依赖锁 `23dc43c8df16a92bd69a8680b64962aded8dd1c7559b4ed7ea651beecce48371`，与热补丁 `sdnc-hotfix-1.1.0-hf.20270101-base1.1.0.zip`（只含 console）相同。`02` 为 Paas-VRv2 **2.0.0**，git `d1703db`。`03` 的 ipoe 提交为 `61e8b29a`，包内 vbras 为 `1.9.9-135~gd37e74f1`。热补丁在 SDNC 发布目录，不在这三个离线包里。

解压后在**该包目录内**以 root 执行安装脚本（`sudo -i`）。装完后的业务顺序见同目录的 `业务配置指南.md`（《IBR 业务配置简要指南》）。仓库内权威副本为 `docs/sdnc-business-config-guide.md`。

---

## 01 云侧（SDNC + CSMCTL + Mongo）

装管理机。由 [build-01-offline-pkg.sh](./build-01-offline-pkg.sh) 标准化组装，包内已含三份镜像（`sdnc/console:1.1.0`、`sdnc/csmctl:1.1.0`、`mongo:4.4`）、宿主机升级守护载荷 `updater/`（`sdnc-updater.py`、`sdnc-updater.service`、`install-sdnc-updater.sh`）、Ubuntu 20.04 的 Docker 离线 deb、Compose 插件。现场只 `docker load` + `compose up`，不会 `docker pull` / `docker build`。

```bash
tar -xzf 01-sdnc-csmctl-mongo-1.1.0-ubuntu2004.tar.gz
cd 01-sdnc-csmctl-mongo-1.1.0-ubuntu2004
bash install.sh
```

- 本机没有 Docker 时，脚本用包内 deb 安装并拉起 `docker.socket` / `docker`。不要改走在线 `apt install docker`。
- 端口：控制台 `5001`，CSMCTL `8016`，Mongo `27017`。安装前确认未被占用。
- 验收：`curl -sS http://127.0.0.1:5001/health` 返回 `"status":"OK"`，且 `dependencies.csmctl.reachable` 为 true。
- 浏览器：`http://<管理机>:5001`，默认 `admin` / `admin123`。首次安装会把编排固定落位到 `/opt/sdnc-stack/compose/`（`docker-compose.yml` 与 `.env`，固化 `COMPOSE_PROJECT_NAME`、镜像 Tag 与随机 `SDNC_UPDATER_TOKEN`），并注册拉起宿主机升级守护服务 `sdnc-updater.service`。
- **跨网段私有云 IBR 接入**：若 SDNC 部署在能力池、IBR 部署在其它网段的私有云/资源池，须按下方「跨网段私有云 IBR 接入前置条件」提前在管理机宿主机打通持久化回程路由及防火墙/安全组策略。
- 生产环境修改 `/opt/sdnc-stack/compose/.env` 里的 `JWT_SECRET`。不要改 `COMPOSE_PROJECT_NAME`（默认 `sdnc-console`），也不要在解压目录里裸跑 `docker compose up -d`。改完后用已落位的编排拉起；项目名不是默认值时，把 `-p` 换成 `.env` 里的 `COMPOSE_PROJECT_NAME`：

```bash
docker compose -p sdnc-console -f /opt/sdnc-stack/compose/docker-compose.yml --env-file /opt/sdnc-stack/compose/.env up -d
```

- 卸载和重装：见下面三种场景。包内 `uninstall.sh` 只对解压目录旁的编排执行 `down` 且保留卷；已经装到 `/opt/sdnc-stack` 的环境，用下面的宿主机命令。

版本基线为 **1.1.0**（镜像 `sdnc/console:1.1.0`、`sdnc/csmctl:1.1.0`），`install.sh` 会自动按包内 `manifest.json` 的 `platformVersion` 校验并写入镜像标签；之后的热补丁和整镜像升级从这条基线往上叠。

### 全新环境

机器上没有 SDNC 容器、没有 `/opt/sdnc-stack`。确认 5001、8016、27017 没被占用后，直接：

```bash
tar -xzf 01-sdnc-csmctl-mongo-1.1.0-ubuntu2004.tar.gz
cd 01-sdnc-csmctl-mongo-1.1.0-ubuntu2004
bash install.sh
```

脚本会安装或复用本机 Docker、`docker load` 三份镜像、写入 `/opt/sdnc-stack/compose/`、注册 `sdnc-updater`，并创建数据卷。

### 已有容器时的更新安装（保留业务数据）

机器上已经跑着 SDNC（无论是上一版 01，还是仓库根目录 `docker compose up`）。这次只换镜像和守护进程，**保留** SQLite、Mongo、CSMCTL 日志卷。

1. 先看出有哪些相关容器和卷，确认项目名（01 默认为 `sdnc-console`；旧方式部署可能是目录名，例如 `sdnc`）：

```bash
docker ps -a --filter label=com.docker.compose.service=sdnc-console --format '{{.Names}} {{.Image}} {{.Label "com.docker.compose.project"}}'
docker volume ls | grep sdnc
```

2. 停掉升级守护进程，再按**实际项目名**删容器和网络。不要加 `-v`，否则会删数据卷：

```bash
systemctl stop sdnc-updater 2>/dev/null || true
docker compose -p <项目名> -f /opt/sdnc-stack/compose/docker-compose.yml --env-file /opt/sdnc-stack/compose/.env down
```

旧方式部署没有 `/opt/sdnc-stack/compose` 时，改到原来的编排目录执行 `docker compose -p <项目名> down`（同样不要 `-v`）。

3. 在新的 01 包目录执行 `bash install.sh`。已有 `/opt/sdnc-stack/compose/.env` 里的 `JWT_SECRET` 和 updater token 会保留；`SDNC_CONSOLE_IMAGE` / `SDNC_CSMCTL_IMAGE` 会改写成包内的 `1.1.0`。容器在原数据卷上重建。

不要对还要保留的卷执行 `docker volume rm`。`sdnc-app-data`（或 `<项目名>_sdnc-app-data`）是控制台库，`sdnc-mongo-data` 是 Mongo。

### 清空后按全新环境重装（会丢数据）

只要测试机或确定不要现网库时才这样做。先停守护进程，再对每个曾经用过的项目名执行带 `-v` 的 down，并删掉残留卷：

```bash
systemctl stop sdnc-updater 2>/dev/null || true
systemctl disable sdnc-updater 2>/dev/null || true
docker compose -p sdnc-console -f /opt/sdnc-stack/compose/docker-compose.yml --env-file /opt/sdnc-stack/compose/.env down -v
docker compose -p <其它旧项目名> down -v
docker volume ls --format '{{.Name}}' | grep -E 'sdnc' 
# 确认都是本产品的卷之后再删，例如：
# docker volume rm sdnc-console_sdnc-app-data sdnc-console_sdnc-mongo-data sdnc-console_sdnc-csm-logs sdnc-console_sdnc-csm-download
rm -rf /opt/sdnc-stack /etc/sdnc-updater /opt/sdnc-updater /run/sdnc-updater
```

然后按「全新环境」执行 `bash install.sh`。

### 跨网段私有云 IBR 接入前置条件（能力池宿主机网络与防护策略）

当 SDNC 部署在能力池虚拟机、而被纳管的 IBR 部署在跨网段私有云或其它资源池时，**SDNC 宿主机侧的管理网回程路由与宿主机防火墙/云安全组放行属于一次性基础设施前置配置**，由能力池/宿主机运维人员完成（SDNC 容器按最小权限运行，不具备也不会篡改宿主机防火墙与内核路由表）。

#### 1. 宿主机管理网段回程路由（须持久化）

1. 先在 SDNC 宿主机确认去往 IBR 管理网段是否已有路由（或已被更大的聚合路由覆盖）：

```bash
ip route get <IBR管理IP，如 10.205.16.232>
```

> 提示：若宿主机已有覆盖该网段的聚合路由（例如 `10.192.0.0/12 via 10.202.8.1 dev ens3 proto static` 已覆盖 `10.192.0.0 ~ 10.207.255.255` 内同下一跳的全部子网），则无需重复增加更细子网路由；否则需要补充到 IBR 管理网段的路由。

2. 若缺失或需指定不同网关，**不要仅手工执行临时 `ip route add`/`replace`**（宿主机重启后会丢失）；建议在 Ubuntu 20.04 上新建独立的 netplan 片段文件（避免改坏 cloud-init 生成的 `50-cloud-init.yaml`）：

```yaml
# /etc/netplan/99-sdnc-ibr-mgmt-routes.yaml
network:
  version: 2
  ethernets:
    ens3:   # 替换为宿主机实际管理网卡名
      routes:
        - to: 10.205.16.0/24   # 替换为私有云 IBR 管理网段（或上级聚合网段）
          via: 10.202.8.1      # 替换为能力池管理网关
```

保存后执行校验并生效：

```bash
chmod 600 /etc/netplan/99-sdnc-ibr-mgmt-routes.yaml
netplan try   # 确认无误后回车确认，或执行 netplan apply
```

#### 2. 宿主机防火墙（UFW）与云安全组放行

| 方向 | 源 / 目的 | 协议与端口 | 用途 |
| --- | --- | --- | --- |
| **入向（IBR → SDNC）** | 源：`IBR 管理网段` | `5001/tcp` | IBR PaaS 向 SDN Console 上报管理口 IP 与状态 |
| **入向（IBR → SDNC）** | 源：`IBR 管理网段` | `8016/tcp` | `vrctl.agent` 向 SDN CSMCTL 注册、心跳与拉取配置 |
| **入向（禁止外放）** | 外部任意地址 | `27017/tcp` | MongoDB 仅限容器内网使用，严禁对外网/业务网段开放 |
| **出向（SDNC → IBR）** | 目的：`IBR 管理网段` | `3000/tcp` | SDNC 反向调 IBR PaaS 执行健康巡检、删实例前探活与本地身份清理 |

- **UFW 推荐按管理网段 + 最小必要端口一次性放行**，不要每上线一台 IBR 就在宿主机手动逐条追加 `Anywhere ALLOW <单机IP>`（既难维护又会将宿主机全部端口暴露给设备）：

```bash
ufw allow from 10.205.16.0/24 to any port 5001,8016 proto tcp
ufw status numbered
```

- **云安全组与 Docker 网络说明**：能力池若启用了云平台安全组或边界防火墙，须同步放通上述入向 `5001/tcp`、`8016/tcp` 与出向 `3000/tcp`；同时注意 Ubuntu 宿主机上 Docker 映射容器端口时默认直接写入 `iptables`/`DOCKER` 链（可能绕过常规 `ufw` 入站链），建议通过云安全组或 `DOCKER-USER` 链做好访问源收敛。

#### 3. 双向连通验收

在 SDNC 宿主机执行以下三项核对全部通过后，再推进 IBR 注册与角色配置：

```bash
ip route get <IBR管理IP>
ufw status | grep -E '5001|8016'   # 若宿主机启用了 UFW
curl -fsS --connect-timeout 3 http://<IBR管理IP>:3000/api/public/health
```

## 02 设备 PaaS Console

装在 IBR 设备上，给设备本机 Web。包内已含 Node `22.17.0` 和打好 `node_modules` 的 `paas-vr-v2-deploy.tgz`，现场不执行 `npm install`。

```bash
tar -xzf 02-paas-console-2.0.0-ubuntu2004.tar.gz
cd 02-paas-console-2.0.0-ubuntu2004
bash install.sh
```

- 安装目录 `/opt/paas-vr-v2`，systemd 服务 `paas-vr-v2.service`，监听 `3000`。
- 验收：`systemctl is-active paas-vr-v2` 为 `active`，`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/` 为 `200`。
- 浏览器：`http://<设备>:3000/`。接入和身份在 **端点配置及IBR注册**，业务口在 **业务网卡** 接管；设备页不划分 WAN/LAN。
- 与 `01` 无启动顺序依赖；设备要被云侧纳管时，再按现网流程把设备注册到 SDNC。
- 卸载：`bash uninstall.sh`。

## 03 IBR agent（设备数据面）

装在 **IBR 设备**上，交付 vbras / ipoe **1.9.9**。本包 vbras deb 为 `1.9.9-135~gd37e74f1`，ipoe 提交为 `61e8b29a`；安装脚本和 agent 与该提交一致。入口脚本是 `install_ipoe_deb.sh`，不是 `install.sh`。

```bash
tar -xzf 03-ibr-agent-1.9.9-ubuntu2004.tar.gz
cd 03-ibr-agent-1.9.9-ubuntu2004
bash install_ipoe_deb.sh
```

必须在解压后的目录里执行：脚本会在当前目录解开 `ipoe_pkg.tar.gz`。

注意：

- **不要在已安装 01 的云侧管理机上执行。** 脚本会停掉并改写 vpp / vbras / frr / konfd / keepalived，加载 MPLS/VRF 内核模块，并改 sysctl。
- **不是纯离线。** FRR 9.1.2、vbras deb、lua-cjson rock 在包内；`libsnmp-dev`、`gcc`、`lua5.3`、`keepalived`、`jq` 等仍走本机 `apt-get`。设备需要可用的 Ubuntu 20.04 软件源。
- 内核低于 5.15 时会安装 `linux-generic-hwe-20.04`，约 30 秒后重启，**重启后要再执行一次**同一脚本才会装完数据面。
- 会创建本地用户 `netos`（口令写在脚本里，装完后修改），并备份已有 `/rhos/etc/cli/startup-config`、`/etc/vbras/startup.conf`。
- 装完预期拉起：`vbras`、`frr`、`konfd`、`keepalived`、`vbras_prometheus`（存在 `vsw.service` 时也会启动）。

建议同一台设备上的顺序：先 `03`（含可能的内核重启），再 `02`。`01` 只装云侧管理机。
