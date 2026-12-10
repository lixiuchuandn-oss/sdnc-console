# SDNC 离线交付包说明

目标系统：Ubuntu 20.04 x86_64。三个包互相独立，按角色安装，不要在同一台机器上混装云侧和设备数据面。

| 包 | 装在哪 | 用途 |
|----|--------|------|
| `01-sdnc-csmctl-mongo-1.0.3-ubuntu2004` | 云侧管理机 | SDNC 控制台 + CSMCTL + MongoDB |
| `02-paas-console-2.0.0-ubuntu2004` | IBR 设备 | 设备本机 PaaS Console（Web） |
| `03-ibr-agent-1.9.9-ubuntu2004` | IBR 设备 | 设备数据面 / IBR agent（vbras 1.9.9） |

`01` 与 `02` 已在干净环境用包内 `install.sh` 验证：不访问镜像仓库、不访问 npm。`03` 不是同一类纯离线包，见下文。

解压后在**该包目录内**以 root 执行安装脚本（`sudo -i`）。装完后的业务顺序：现场交付目录放 `业务配置指南.md`；仓库内权威副本为 [`docs/sdnc-business-config-guide.md`](../../docs/sdnc-business-config-guide.md)。

---

## 01 云侧（SDNC + CSMCTL + Mongo）

装管理机。由 [build-01-offline-pkg.sh](./build-01-offline-pkg.sh) 标准化组装，包内已含三份镜像（`sdnc/console:1.0.3`、`sdnc/csmctl:1.0.3`、`mongo:4.4`）、宿主机升级守护载荷 `updater/`（`sdnc-updater.py`、`sdnc-updater.service`、`install-sdnc-updater.sh`）、Ubuntu 20.04 的 Docker 离线 deb、Compose 插件。现场只 `docker load` + `compose up`，不会 `docker pull` / `docker build`。

```bash
tar -xzf 01-sdnc-csmctl-mongo-1.0.3-ubuntu2004.tar.gz
cd 01-sdnc-csmctl-mongo-1.0.3-ubuntu2004
bash install.sh
```

- 本机没有 Docker 时，脚本用包内 deb 安装并拉起 `docker.socket` / `docker`。不要改走在线 `apt install docker`。
- 端口：控制台 `5001`，CSMCTL `8016`，Mongo `27017`。安装前确认未被占用。
- 验收：`curl -sS http://127.0.0.1:5001/health` 返回 `"status":"OK"`，且 `dependencies.csmctl.reachable` 为 true。
- 浏览器：`http://<管理机>:5001`，默认 `admin` / `admin123`。首次安装会把编排固定落位到 `/opt/sdnc-stack/compose/`（`docker-compose.yml` 与 `.env`，固化 `COMPOSE_PROJECT_NAME`、镜像 Tag 与随机 `SDNC_UPDATER_TOKEN`），并注册拉起宿主机升级守护服务 `sdnc-updater.service`，生产环境修改 `.env` 中的 `JWT_SECRET` 后执行 `docker compose up -d`。
- 卸载：`bash uninstall.sh`（默认保留数据卷）。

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
