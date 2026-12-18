# SDNC 离线交付包说明

目标系统：Ubuntu 20.04 x86_64。三个包互相独立，按角色安装，不要在同一台机器上混装云侧和设备数据面。

| 包 | 装在哪 | 用途 |
|----|--------|------|
| `01-sdnc-csmctl-mongo-1.1.0-ubuntu2004` | 云侧管理机 | SDNC 控制台 + CSMCTL + MongoDB |
| `02-paas-console-2.0.0-ubuntu2004` | IBR 设备 | 设备本机 PaaS Console（Web） |
| `03-ibr-agent-1.9.9-ubuntu2004` | IBR 设备 | 设备数据面 / IBR agent（vbras 1.9.9） |

`01` 与 `02` 已在干净环境用包内 `install.sh` 验证：不访问镜像仓库、不访问 npm。`03` 不是同一类纯离线包，见下文。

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

## 02 设备 PaaS Console

装在 IBR 设备上，给设备本机 Web。包内已含 Node `22.17.0` 和打好 `node_modules` 的 `paas-vr-v2-deploy.tgz`，现场不执行 `npm install`。

```bash
tar -xzf 02-paas-console-2.0.0-ubuntu2004.tar.gz
cd 02-paas-console-2.0.0-ubuntu2004
bash install.sh
```

- 安装目录 `/opt/paas-vr-v2`，systemd 服务 `paas-vr-v2.service`，监听 `3000`。
- 验收：`systemctl is-active paas-vr-v2` 为 `active`，`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/` 为 `200`。
- 浏览器：`http://<设备>:3000/`。
- 与 `01` 无启动顺序依赖；设备要被云侧纳管时，再按现网流程把设备注册到 SDNC。
- 卸载：`bash uninstall.sh`。

## 03 IBR agent（设备数据面）

装在 **IBR 设备**上，交付 vbras / ipoe **1.9.9**（包内 deb 修订号以 `ipoe_pkg.tar.gz` 为准）。入口脚本是 `install_ipoe_deb.sh`，不是 `install.sh`。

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
