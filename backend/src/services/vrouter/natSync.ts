import { AppDataSource } from '../../config/database';
import { NATAddressGroup } from '../../entities/vRouter/NATAddressGroup';
import { saveDomainSliceToDB } from './vrConfigDeploy';

const groupRepo = () => AppDataSource.getRepository(NATAddressGroup);

export type NatAddressGroupDeviceRow = {
  group_id: number;
  range: string[];
  static_mapping: Array<{
    proto: string;
    inside: string;
    local_port: number;
    outside: string;
    external_port: number;
    vrf?: string;
    twice_nat?: string;
  }>;
};

/** 将平台 NAT 表同步进 vr_config.config_json 的 nat_address_group */
export const syncNatToVRConfig = async (vrId: string): Promise<Record<string, unknown>> => {
  if (!vrId) return {};

  const groups = await groupRepo().find({
    where: { vrId },
    relations: ['mappings'],
    order: { deviceGroupId: 'ASC' },
  });

  const natAddressGroup: NatAddressGroupDeviceRow[] = groups.map((g) => ({
    group_id: g.deviceGroupId,
    range: Array.isArray(g.range) ? g.range : [],
    static_mapping: (g.mappings || [])
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((m) => {
        const row: NatAddressGroupDeviceRow['static_mapping'][number] = {
          proto: m.proto,
          inside: m.inside,
          local_port: m.localPort,
          outside: m.outside,
          external_port: m.externalPort,
        };
        const vrf = String(m.vrf || '').trim();
        const twiceNat = String(m.twiceNat || '').trim();
        if (vrf) row.vrf = vrf;
        if (twiceNat) row.twice_nat = twiceNat;
        return row;
      }),
  }));

  return saveDomainSliceToDB(vrId, { nat_address_group: natAddressGroup }, 'nat');
};

export const parseRangeInput = (input: unknown): string[] => {
  if (Array.isArray(input)) {
    return input.map((x) => String(x).trim()).filter(Boolean);
  }
  const text = String(input ?? '').trim();
  if (!text) return [];
  return text.split(/[\n,;，；\s]+/).map((s) => s.trim()).filter(Boolean);
};
