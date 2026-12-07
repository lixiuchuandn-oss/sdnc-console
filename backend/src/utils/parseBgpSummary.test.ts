import { normalizeBgpSummaryPayload, parseBgpSummaryNeighbors } from './parseBgpSummary';

describe('parseBgpSummary', () => {
  const PE3_RAW = `
IPv4 Unicast Summary (VRF default):
BGP router identifier 30.1.1.100, local AS number 302 vrf-id 0
BGP table version 0
RIB entries 0, using 0 bytes of memory
Peers 1, using 20 KiB of memory

Neighbor        V         AS   MsgRcvd   MsgSent   TblVer  InQ OutQ  Up/Down State/PfxRcd   PfxSnt Desc
2400::1:0:0:100 4        402        67        67        0    0    0 00:59:57            0        0 N/A

Total number of neighbors 1

IPv4 VPN Summary (VRF default):
BGP router identifier 30.1.1.100, local AS number 302 vrf-id 0
BGP table version 0
RIB entries 3, using 288 bytes of memory
Peers 1, using 20 KiB of memory

Neighbor        V         AS   MsgRcvd   MsgSent   TblVer  InQ OutQ  Up/Down State/PfxRcd   PfxSnt Desc
2400::1:0:0:100 4        402        67        67        2    0    0 00:59:57            2        4 N/A

Total number of neighbors 1

IPv4 Unicast Summary (VRF vrf9999):
BGP router identifier 32.1.1.3, local AS number 302 vrf-id 79
BGP table version 4
RIB entries 7, using 672 bytes of memory
Peers 1, using 20 KiB of memory

Neighbor        V         AS   MsgRcvd   MsgSent   TblVer  InQ OutQ  Up/Down State/PfxRcd   PfxSnt Desc
32.1.1.2        4        301        64        64        4    0    0 00:59:56            2        4 N/A

Total number of neighbors 1
`;

  test('parses multi-section FRR show bgp summary including VRF and AFI', () => {
    const rows = parseBgpSummaryNeighbors(PE3_RAW);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      neighbor: '2400::1:0:0:100',
      vrf: 'default',
      afi: 'ipv4-unicast',
      state: 'Established',
      pfx_rcd: '0',
    });
    expect(rows[1]).toMatchObject({
      neighbor: '2400::1:0:0:100',
      vrf: 'default',
      afi: 'ipv4-vpn',
      state: 'Established',
      pfx_rcd: '2',
      pfx_snt: '4',
    });
    expect(rows[2]).toMatchObject({
      neighbor: '32.1.1.2',
      vrf: 'vrf9999',
      afi: 'ipv4-unicast',
      state: 'Established',
      pfx_rcd: '2',
    });
  });

  test('parses FRR wrapped long IPv6 neighbor lines', () => {
    const wrappedRaw = `
IPv4 VPN Summary (VRF default):
BGP router identifier 30.1.1.100, local AS number 302 vrf-id 0

Neighbor        V         AS   MsgRcvd   MsgSent   TblVer  InQ OutQ  Up/Down State/PfxRcd   PfxSnt Desc
2001:db8:1234:5678::1
                4 402 67 67 2 0 0 00:59:57 2 4 N/A

Total number of neighbors 1
`;
    const rows = parseBgpSummaryNeighbors(wrappedRaw);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      neighbor: '2001:db8:1234:5678::1',
      v: '4',
      as: '402',
      state: 'Established',
      pfx_rcd: '2',
      pfx_snt: '4',
      vrf: 'default',
      afi: 'ipv4-vpn',
    });
  });

  test('normalizeBgpSummaryPayload recovers wrapped IPv6 neighbors missed by upstream parser', () => {
    const wrappedRaw = `
IPv4 VPN Summary (VRF default):
Neighbor        V         AS   MsgRcvd   MsgSent   TblVer  InQ OutQ  Up/Down State/PfxRcd   PfxSnt Desc
2001:db8:1234:5678::1
                4 402 67 67 2 0 0 00:59:57 2 4 N/A
32.1.1.2        4        301        64        64        4    0    0 00:59:56            2        4 N/A
`;
    const result = normalizeBgpSummaryPayload({
      raw: wrappedRaw,
      neighbors: [
        { neighbor: '32.1.1.2', vrf: 'default', afi: 'ipv4-vpn', state: 'Established' },
      ],
    });
    expect(result.neighbors).toHaveLength(2);
    expect((result.neighbors as Array<{ neighbor: string }>)[0]?.neighbor).toBe(
      '2001:db8:1234:5678::1',
    );
  });
});
