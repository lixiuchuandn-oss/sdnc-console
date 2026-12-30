import React from 'react';
import { render, screen } from '@testing-library/react';
import { useVrListColumns, type VrListRow } from './useVrListColumns';

const TARGET_COLUMN_KEYS = ['status', 'wan_ip', 'cpu', 'memory', 'rx_total', 'tx_total'] as const;

const ColumnsProbe: React.FC<{ row: VrListRow }> = ({ row }) => {
  const columns = useVrListColumns({
    rolesLoading: false,
    getActionMenu: () => [],
    onRowAction: () => undefined,
  });

  return (
    <div>
      {TARGET_COLUMN_KEYS.map((key) => {
        const col = columns.find((item) => item.key === key);
        const content = col?.render ? col.render(undefined, row, 0) : null;
        return (
          <div key={key} data-testid={`col-${key}`}>
            {content as React.ReactNode}
          </div>
        );
      })}
    </div>
  );
};

function makeSampleRow(overrides: Partial<VrListRow> = {}): VrListRow {
  return {
    uuid: 'vr-uuid-ce2',
    name: 'vr-CE2',
    health_status: 'ONLINE',
    role: 'CE',
    management_ip: '10.23.5.102',
    vr_tower_vrctl: {
      config_json: JSON.stringify({
        ce: { publicConfig: { wanName: 'GigabitEthernet 0/7/0' } },
      }),
    },
    resourceIndicators: {
      cpuTotal: 2,
      cpuUsed: 51.6,
      memoryTotal: 7.8,
      memoryUsed: 66.8,
    },
    interfaces: [
      {
        name: 'GigabitEthernet 0/7/0',
        ipv4_static: '32.1.1.2/24',
        receivePacketsPerSecond: 120,
        receiveRateBps: 56000,
        transmitPacketsPerSecond: 80,
        transmitRateBps: 32000,
      },
    ],
    ...overrides,
  };
}

describe('useVrListColumns', () => {
  it.each([
    { label: 'OFFLINE health_status', overrides: { health_status: 'OFFLINE' } },
    { label: 'stopped status fallback', overrides: { health_status: undefined, status: 'stopped' } },
  ])('hides runtime metrics with dash while keeping WAN IP when instance is stopped ($label)', ({ overrides }) => {
    render(<ColumnsProbe row={makeSampleRow(overrides)} />);

    expect(screen.getByTestId('col-status')).toHaveTextContent('已停止');
    expect(screen.getByTestId('col-wan_ip')).toHaveTextContent('IPv4: 32.1.1.2/24');
    expect(screen.getByTestId('col-wan_ip')).toHaveTextContent('IPv6: -');

    for (const metricKey of ['cpu', 'memory', 'rx_total', 'tx_total'] as const) {
      const cell = screen.getByTestId(`col-${metricKey}`);
      expect(cell).toHaveTextContent('—');
      expect(cell.textContent).not.toMatch(/51\.6%|66\.8%|core|GiB|pps|bps/i);
    }

    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('renders dash for WAN IP when device has interfaces but no role configuration', () => {
    render(
      <ColumnsProbe
        row={makeSampleRow({
          role: undefined,
          vr_tower_vrctl: undefined,
        })}
      />,
    );
    expect(screen.getByTestId('col-wan_ip')).toHaveTextContent('—');
    expect(screen.getByTestId('col-wan_ip').textContent).not.toContain('32.1.1.2');
  });

  it('renders multiple WAN IPs for HUB_PE with _towerHubInventory.wan', () => {
    render(
      <ColumnsProbe
        row={makeSampleRow({
          role: 'HUB_PE',
          vr_tower_vrctl: {
            config_json: JSON.stringify({
              _towerHubInventory: {
                wan: [
                  { ifName: 'GigabitEthernet 0/7/0' },
                  { ifName: 'GigabitEthernet 0/a/0' },
                ],
              },
            }),
          },
          interfaces: [
            { name: 'GigabitEthernet 0/7/0', ipv4_static: '32.1.1.2/24' },
            { name: 'GigabitEthernet0/a/0', ipv4_static: '10.16.163.179/29', ipv6_static: '240e::a/64' },
          ],
        })}
      />,
    );
    const wanCell = screen.getByTestId('col-wan_ip');
    expect(wanCell).toHaveTextContent('GigabitEthernet 0/7/0');
    expect(wanCell).toHaveTextContent('32.1.1.2/24');
    expect(wanCell).toHaveTextContent('GigabitEthernet 0/a/0');
    expect(wanCell).toHaveTextContent('10.16.163.179/29');
    expect(wanCell).toHaveTextContent('240e::a/64');
  });

  it('renders WAN IP, CPU, memory and traffic rates normally when instance is running', () => {
    render(<ColumnsProbe row={makeSampleRow({ health_status: 'ONLINE' })} />);

    expect(screen.getByTestId('col-status')).toHaveTextContent('运行中');
    expect(screen.getByTestId('col-wan_ip')).toHaveTextContent('IPv4: 32.1.1.2/24');
    expect(screen.getByTestId('col-cpu')).toHaveTextContent('51.6%');
    expect(screen.getByTestId('col-cpu')).toHaveTextContent('1.03 core / 2.00 core');
    expect(screen.getByTestId('col-memory')).toHaveTextContent('66.8%');
    expect(screen.getByTestId('col-memory')).toHaveTextContent('5.21 GiB / 7.80 GiB');
    expect(screen.getByTestId('col-rx_total')).toHaveTextContent('120 pps');
    expect(screen.getByTestId('col-rx_total')).toHaveTextContent('56.00 Kbps');
    expect(screen.getByTestId('col-tx_total')).toHaveTextContent('80 pps');
    expect(screen.getByTestId('col-tx_total')).toHaveTextContent('32.00 Kbps');
    expect(screen.getAllByRole('progressbar')).toHaveLength(2);
  });

  it('keeps runtime metrics visible when instance health_status is warning', () => {
    render(<ColumnsProbe row={makeSampleRow({ health_status: 'warning' })} />);

    expect(screen.getByTestId('col-status')).toHaveTextContent('警告');
    expect(screen.getByTestId('col-cpu')).toHaveTextContent('51.6%');
    expect(screen.getByTestId('col-memory')).toHaveTextContent('66.8%');
    expect(screen.getByTestId('col-rx_total')).toHaveTextContent('120 pps');
    expect(screen.getByTestId('col-tx_total')).toHaveTextContent('80 pps');
  });
});
