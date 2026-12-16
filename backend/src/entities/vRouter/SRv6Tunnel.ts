import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import type {
  Srv6EndpointFingerprint,
  Srv6InjectedDelta,
  Srv6RdRtMeta,
  Srv6HubSlotBinding,
  Srv6HubVrfMode,
  Srv6TunnelTopology,
} from './srv6Tunnel.types';

export enum SRv6Status {
  CREATING = 'creating',
  AVAILABLE = 'available',
  DEGRADED = 'degraded',
  DEPLOYING = 'deploying',
  ERROR = 'error',
}

@Entity('srv6_tunnels')
export class SRv6Tunnel {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column()
  name!: string;

  @Column()
  peA!: string;

  @Column()
  peB!: string;

  @Column()
  ceA!: string;

  @Column()
  ceB!: string;

  @Column({
    type: 'simple-enum',
    enum: SRv6Status,
    default: SRv6Status.CREATING,
  })
  status!: SRv6Status;

  /** PE-A 内网口（关系档案） */
  @Column({ type: 'text', nullable: true })
  peAInnerIf?: string | null;

  @Column({ type: 'text', nullable: true })
  peBInnerIf?: string | null;

  @Column({ type: 'simple-json', nullable: true })
  rdRtMeta?: Srv6RdRtMeta | null;

  /** 各 VR 注入条目清单，删除回退依据 */
  @Column({ type: 'simple-json', nullable: true })
  injectedDelta?: Srv6InjectedDelta | null;

  /** 创建/更新时端点关键字段指纹，漂移检测依据 */
  @Column({ type: 'simple-json', nullable: true })
  endpointFingerprint?: Srv6EndpointFingerprint | null;

  /** S=Spoke 点对点；H=Hub–Spoke */
  @Column({ type: 'text', nullable: true })
  tunnelTopology?: Srv6TunnelTopology | null;

  /** Hub 槽位（peA | peB） */
  @Column({ type: 'text', nullable: true })
  hubPeSlot?: 'peA' | 'peB' | null;

  @Column({ type: 'simple-json', nullable: true })
  hubBindings?: Srv6HubSlotBinding | null;

  @Column({ type: 'text', nullable: true })
  hubVrfMode?: Srv6HubVrfMode | null;

  /** PE-A 邻居模式（默认 static） */
  @Column({ type: 'text', nullable: true })
  peANeighborMode?: 'static' | 'rr_domain' | null;

  @Column({ type: 'text', nullable: true })
  peBNeighborMode?: 'static' | 'rr_domain' | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  peARrDomainId?: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  peBRrDomainId?: string | null;

  /** 最近一次手动健康巡检完整报告 JSON（与配置健康 / 生命周期解耦） */
  @Column({ type: 'text', nullable: true })
  lastHealthReportJson?: string | null;

  /** 最近一次手动健康巡检结论（healthy / degraded / critical / unknown） */
  @Column({ type: 'varchar', length: 32, nullable: true })
  lastHealthStatus?: string | null;

  /** 最近一次手动健康巡检时间 */
  @Column({ type: 'datetime', nullable: true })
  lastHealthCheckedAt?: Date | null;

  /** 最近一次 PE localsid 累计入向流量快照 JSON（由健康巡检或拓扑运行态写入，不含瞬时速率） */
  @Column({ type: 'text', nullable: true })
  lastTrafficSnapshotJson?: string | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
