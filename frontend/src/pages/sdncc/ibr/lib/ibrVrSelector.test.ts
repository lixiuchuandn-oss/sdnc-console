import {
  formatIbrVrShortUuid,
  getVrHealthStatusKey,
  ibrVrRowHealthStatusKey,
  isIbrVrStopped,
  type IbrVrRow,
} from './ibrVrCatalog';
import { buildIbrVrSelectOptions } from './ibrVrSelector';

describe('ibrVrCatalog health & short uuid helpers', () => {
  it('normalizes stopped/active health status and falls back to _raw_csmctl_info', () => {
    expect(getVrHealthStatusKey('stopped')).toBe('stopped');
    expect(getVrHealthStatusKey('Offline')).toBe('stopped');
    expect(getVrHealthStatusKey('error')).toBe('stopped');
    expect(getVrHealthStatusKey('FAILED')).toBe('stopped');
    expect(getVrHealthStatusKey('unhealthy')).toBe('stopped');
    expect(getVrHealthStatusKey('warning')).toBe('warning');
    expect(getVrHealthStatusKey('running')).toBe('running');
    expect(getVrHealthStatusKey('')).toBe('unknown');

    const topEmptyWithRawStopped: IbrVrRow = {
      uuid: 'uuid-1',
      health_status: '',
      _raw_csmctl_info: { health_status: 'offline' },
    };
    expect(ibrVrRowHealthStatusKey(topEmptyWithRawStopped)).toBe('stopped');
    expect(isIbrVrStopped(topEmptyWithRawStopped)).toBe(true);
  });

  it('formatIbrVrShortUuid returns tail 6 chars or full trimmed string when <= 6', () => {
    expect(formatIbrVrShortUuid('  abcdef123456  ')).toBe('123456');
    expect(formatIbrVrShortUuid('ab12')).toBe('ab12');
    expect(formatIbrVrShortUuid('123456')).toBe('123456');
  });
});

describe('buildIbrVrSelectOptions (Module D selector safeguard)', () => {
  const sampleRows: IbrVrRow[] = [
    {
      uuid: '11111111-1111-1111-1111-aaaaaaaaaaaa',
      name: 'edge-01',
      role: 'CE',
      management_ip: '10.10.0.11',
      health_status: 'running',
    },
    {
      uuid: '22222222-2222-2222-2222-bbbbbbbbbbbb',
      name: 'edge-stopped',
      role: 'CE',
      management_ip: '10.10.0.12',
      health_status: 'stopped',
    },
    {
      uuid: '33333333-3333-3333-3333-cccccccccccc',
      name: 'edge-offline',
      role: 'CE',
      health_status: 'OFFLINE',
    },
    {
      uuid: '44444444-4444-4444-4444-dddddddddddd',
      name: 'edge-warn',
      role: '标准',
      health_status: 'warning',
    },
    {
      uuid: '55555555-5555-5555-5555-eeeeeeeeeeee',
      name: 'edge-unknown',
      role: 'HUB_PE',
    },
  ];

  it('create mode hides all stopped/offline/error rows while keeping running, warning, and unknown', () => {
    const extraStopped: IbrVrRow[] = [
      ...sampleRows,
      { uuid: '66666666-6666-6666-6666-ffffffffffff', name: 'e1', health_status: 'error' },
      { uuid: '77777777-7777-7777-7777-000000000000', name: 'e2', health_status: 'failed' },
      {
        uuid: '88888888-8888-8888-8888-999999999999',
        name: 'e3',
        _raw_csmctl_info: { health_status: 'unhealthy' },
      },
    ];

    const opts = buildIbrVrSelectOptions(extraStopped);
    expect(opts.map((o) => o.value)).toEqual([
      '11111111-1111-1111-1111-aaaaaaaaaaaa',
      '44444444-4444-4444-4444-dddddddddddd',
      '55555555-5555-5555-5555-eeeeeeeeeeee',
    ]);
    expect(opts.every((o) => !o.isStopped && !o.disabled && !o.label.includes('[已停止]'))).toBe(
      true,
    );
  });

  it('edit mode preserves bound stopped uuid at the end with [已停止] and disabled=true, hiding unbound stopped rows', () => {
    const opts = buildIbrVrSelectOptions(sampleRows, {
      preserveUuids: ['22222222-2222-2222-2222-bbbbbbbbbbbb'],
    });
    expect(opts.map((o) => o.value)).toEqual([
      '11111111-1111-1111-1111-aaaaaaaaaaaa',
      '44444444-4444-4444-4444-dddddddddddd',
      '55555555-5555-5555-5555-eeeeeeeeeeee',
      '22222222-2222-2222-2222-bbbbbbbbbbbb',
    ]);
    const preserved = opts[3];
    expect(preserved.isStopped).toBe(true);
    expect(preserved.disabled).toBe(true);
    expect(preserved.label).toBe('edge-stopped [已停止]');
  });

  it('disambiguates duplicate names (case/whitespace insensitive) across visible options', () => {
    const dupRows: IbrVrRow[] = [
      {
        uuid: 'aaaa0000-0000-0000-0000-000000111111',
        name: 'vr-ce1',
        role: 'CE',
        management_ip: '10.0.1.10',
        health_status: 'running',
      },
      {
        uuid: 'bbbb0000-0000-0000-0000-000000222222',
        name: '  VR-CE1 ',
        role: 'SPOKE_PE',
        management_ip: '10.0.1.20',
        health_status: 'running',
      },
      {
        uuid: 'cccc0000-0000-0000-0000-000000333333',
        name: 'vr-ce2',
        role: 'CE',
        management_ip: '10.0.1.30',
        health_status: 'running',
      },
    ];

    const opts = buildIbrVrSelectOptions(dupRows);
    expect(opts[0].isDuplicateName).toBe(true);
    expect(opts[0].label).toBe('vr-ce1 (#111111 · CE · 10.0.1.10)');
    expect(opts[1].isDuplicateName).toBe(true);
    expect(opts[1].label).toBe('VR-CE1 (#222222 · Spoke PE · 10.0.1.20)');
    expect(opts[2].isDuplicateName).toBe(false);
    expect(opts[2].label).toBe('vr-ce2');
  });

  it('does not add duplicate suffix when the second same-name instance is stopped and filtered out', () => {
    const rows: IbrVrRow[] = [
      {
        uuid: 'aaaa0000-0000-0000-0000-000000111111',
        name: 'vr-ce1',
        role: 'CE',
        management_ip: '10.0.1.10',
        health_status: 'running',
      },
      {
        uuid: 'bbbb0000-0000-0000-0000-000000222222',
        name: 'vr-ce1',
        role: 'CE',
        management_ip: '10.0.1.10',
        health_status: 'stopped',
      },
    ];

    const createOpts = buildIbrVrSelectOptions(rows);
    expect(createOpts).toHaveLength(1);
    expect(createOpts[0].isDuplicateName).toBe(false);
    expect(createOpts[0].label).toBe('vr-ce1');

    const editOpts = buildIbrVrSelectOptions(rows, {
      preserveUuids: ['bbbb0000-0000-0000-0000-000000222222'],
    });
    expect(editOpts).toHaveLength(2);
    expect(editOpts[0].label).toBe('vr-ce1 (#111111 · CE · 10.0.1.10)');
    expect(editOpts[1].label).toBe('vr-ce1 (#222222 · CE · 10.0.1.10) [已停止]');
    expect(editOpts[1].disabled).toBe(true);
  });

  it('suppresses redundant role/mgmtIp in duplicate suffix when baseLabelAlreadyHasRole/MgmtIp is set', () => {
    const rows: IbrVrRow[] = [
      {
        uuid: 'aaaa0000-0000-0000-0000-000000111111',
        name: 'vr-ce1',
        role: 'CE',
        management_ip: '10.0.1.10',
        health_status: 'running',
      },
      {
        uuid: 'bbbb0000-0000-0000-0000-000000222222',
        name: 'vr-ce1',
        role: '标准',
        management_ip: '10.0.1.20',
        health_status: 'running',
      },
    ];

    const haLikeOpts = buildIbrVrSelectOptions(rows, {
      baseLabelAlreadyHasRole: true,
      baseLabelAlreadyHasMgmtIp: true,
      formatBaseLabel: ({ name, role, managementIp }) =>
        `${name} [${role}]${managementIp ? ` · ${managementIp}` : ''}`,
    });
    expect(haLikeOpts[0].label).toBe('vr-ce1 [CE] · 10.0.1.10 (#111111)');
    expect(haLikeOpts[1].label).toBe('vr-ce1 [标准] · 10.0.1.20 (#222222)');
  });

  it('includeStopped mode keeps stopped options selectable (not disabled) with [已停止] at the end', () => {
    const filterOpts = buildIbrVrSelectOptions(sampleRows, { includeStopped: true });
    expect(filterOpts).toHaveLength(5);
    expect(filterOpts.slice(0, 3).every((o) => !o.isStopped && o.disabled === undefined)).toBe(true);
    expect(filterOpts.slice(3).every((o) => o.isStopped && o.disabled === undefined && o.label.endsWith('[已停止]'))).toBe(true);
  });

  it('deduplicates repeated uuid entries and skips rows without uuid', () => {
    const rows: IbrVrRow[] = [
      { name: 'no-id', health_status: 'running' },
      { uuid: 'dup-id', name: 'first', health_status: 'running' },
      { uuid: 'dup-id', name: 'second', health_status: 'running' },
    ];
    const opts = buildIbrVrSelectOptions(rows);
    expect(opts).toHaveLength(1);
    expect(opts[0].value).toBe('dup-id');
    expect(opts[0].label).toBe('first');
  });
});
