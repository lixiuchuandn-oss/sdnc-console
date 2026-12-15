import {
  Column,
  CreateDateColumn,
  Entity,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { IbrHaGroupMember } from './IbrHaGroupMember';

export type IbrHaGroupMode = 'active-standby';
export type IbrHaGroupStatus = 'draft' | 'configured' | 'degraded' | 'unknown';

@Entity({ name: 'ibr_ha_group' })
export class IbrHaGroup {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description?: string | null;

  @Column({ type: 'varchar', length: 32, default: 'active-standby' })
  mode!: IbrHaGroupMode;

  /** 组级 VRRP 意图（JSON 字符串）；P1 下发使用 */
  @Column({ type: 'text', nullable: true })
  vrrpIntentJson?: string | null;

  @Column({ type: 'varchar', length: 32, default: 'draft' })
  status!: IbrHaGroupStatus;

  @OneToMany(() => IbrHaGroupMember, (member) => member.group, { cascade: true })
  members!: IbrHaGroupMember[];

  /** 最近一次手动运行时巡检完整报告 JSON（仅由 live 巡检写入，与配置健康 / 生命周期解耦） */
  @Column({ type: 'text', nullable: true })
  lastLiveReportJson?: string | null;

  /** 最近一次手动运行时巡检结论（healthy / failover_active / degraded_takeover / critical / unknown） */
  @Column({ type: 'varchar', length: 32, nullable: true })
  lastLiveStatus?: string | null;

  /** 最近一次手动运行时巡检时间 */
  @Column({ type: 'datetime', nullable: true })
  lastLiveCheckedAt?: Date | null;

  @CreateDateColumn({ type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'datetime' })
  updatedAt!: Date;
}
