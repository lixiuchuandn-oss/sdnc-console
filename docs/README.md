# 文档 Hub（`AGENTS.md` 子文档）

> **`AGENTS.md`** 为入口；本目录为可提交的技术说明（非对外写作/白皮书）。

| 文档 | 说明 |
| ---- | ---- |
| [cleanup-note.md](./cleanup-note.md) | **全局清理执行 Note**（无用代码/ESLint；进行中） |
| [ci.md](./ci.md) | CI 与本地复现 |
| [code-quality.md](./code-quality.md) | 代码质量合入清单 |
| [frontend-layout.md](./frontend-layout.md) | 前端布局、`.std-table`、工具栏 |
| [internetwork-routing-domain.md](./internetwork-routing-domain.md) | 网际路由域、SDN 导航 IA |
| [vr-sase-downstream-notice.md](./vr-sase-downstream-notice.md) | VR / SASE 下游对接 |
| [srv6-baseline-recompute.md](./srv6-baseline-recompute.md) | SRv6 baseline / recompute |
| [srv6-config-ledger-and-drift.md](./srv6-config-ledger-and-drift.md) | **SRv6 账本 / 叠加 / 漂移**（弹窗 vs 黄标、语义比较、对账修复边界） |
| [srv6-hub-pe-spec.md](./srv6-hub-pe-spec.md) | SRv6 Hub PE 约束 |
| [ibr-srv6-nd-proxy-design.md](./ibr-srv6-nd-proxy-design.md) | **IBR PE WAN SRv6 Locator ND Proxy 设计与演进**（一阶段单 VRF `function=1` 推导已落地；二阶段实态回读动态 SID 与多 VRF 拓展评估） |
| [ibr-srv6-runtime-topology.md](./ibr-srv6-runtime-topology.md) | **SRv6 隧道运行态展示**（localsid 双向流量、拓扑叠加口径、local-web 计数接口；方案已定待开发） |
| [srv6-release-notes.md](./srv6-release-notes.md) | SRv6 发版说明 |
| [srv6-testcases.md](./srv6-testcases.md) | SRv6 冒烟清单 |
| [sdnc-tower-integration-api.md](./sdnc-tower-integration-api.md) | Tower ↔ SDNC 联部署（可选；独立 SDNC 可忽略） |
| [sdnc-stack-integration.md](./sdnc-stack-integration.md) | **SDNC 全栈整合**（Tower + CSMCTL + Mongo，交付与数据边界） |
| [sdnc-oneclick-offline-install.md](./sdnc-oneclick-offline-install.md) | **离线安装规范**（`01`/`02` 目录与镜像命名；操作入口 [`../tools/offline-pkg/README.md`](../tools/offline-pkg/README.md)；`03` 设备 agent 另包） |
| [sdnc-offline-upgrade-design.md](./sdnc-offline-upgrade-design.md) | **SDNC 容器化离线升级设计**（宿主机 `sdnc-updater` + `console`/`csmctl` 双组件持久化热补丁 + 整镜像页面升级；已实施） |
| [sdnc-offline-upgrade-e2e-report.md](./sdnc-offline-upgrade-e2e-report.md) | **离线升级端到端测试报告**（2026-12-11，A–D 与 A-05；上线评审见该文第 5 节） |
| [sdnc-business-config-guide.md](./sdnc-business-config-guide.md) | **IBR 业务配置简要指南**（装完之后：身份与网卡 → 注册 → 角色基线 → HA/SRv6 → 巡检与拓扑） |
| [ibr-vr-config-deploy.md](./ibr-vr-config-deploy.md) | **IBR VR 配置下发**（分域 merge、漂移、NAT/ACL；初始化通道边界） |
| [bgp-rr-design.md](./bgp-rr-design.md) | **BGP Route Reflector（RR）** 产品定义、与 SRv6 共存与 config_json 合并（设计；功能未实现）；RR 域导入模板见 [`templates/rr-domain-import-template.csv`](./templates/rr-domain-import-template.csv) |
| [ibr-stack-components.md](./ibr-stack-components.md) | **IBR 全栈组件**（SDNC / CSMCTL / agent / 设备 Console 对照与联调） |
| [ibr-identity-registration.md](./ibr-identity-registration.md) | **IBR 设备身份**（Paas 接入与身份 vs vrctl-agent 注册、uuid 主键、仍可手改文件） |
| [ibr-instance-delete-lifecycle.md](./ibr-instance-delete-lifecycle.md) | **IBR 实例删除收口**（引用门闩、Layer −1、账本/VR2 分离、专家入口；**R1 删除必回退设备**见该文档 §19；落地与回归见 §18） |
| [ibr-orphan-instance-removal.md](./ibr-orphan-instance-removal.md) | **IBR 失联实例摘除、删除清身份与源头防重名（R1.2 正式设计方案）**（实时 VR1/VR3 + 设备核验快速通道、常规删后清设备身份、CSMCTL/Paas 防重名与选择器兜底；待按分期修正代码） |
| [ibr-ha-vrrp-health-and-rollback.md](./ibr-ha-vrrp-health-and-rollback.md) | **IBR 高可用组 VRRP**（健康检查、下发漂移、解散回退并剥离隧道指纹；与 SRv6 隧道账本隔离；H0/H1/H5 已落地） |

**同仓组件**：[`../csm-controller/README.md`](../csm-controller/README.md) — CSMCTL 构建、API 与 Tower 联调。

源码旁：`frontend/src/STRUCTURE.md`、`backend/src/STRUCTURE.md`。
