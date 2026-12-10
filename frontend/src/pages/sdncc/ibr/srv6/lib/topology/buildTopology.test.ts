import { abbrIfName, buildHubTopology, buildP2pTopology, summarizeTopology } from './buildTopology';
import { NODE_W, layoutTopology, pickLayout } from './layout';
import { toFlowElements, type CeNodeData, type PeNodeData } from './TopoNodes';
import { offsetQuadPath, parallelOffset } from './TunnelEdge';

const hubStatus = (tunnels: any[]): any => ({
  vrUuid: 'HUB',
  tunnelCount: tunnels.length,
  isHub: true,
  tunnels,
  portRegistry: [],
  hubInventory: {},
  hubInventoryUi: {},
});

const ht = (id: string, spoke: string, wan: string, ceHub = 'CEH', ceSpoke = `CE-${spoke}`) => ({
  tunnelId: id,
  tunnelName: `t-${id}`,
  slot: 'peA',
  tunnelTopology: 'H',
  hubPeSlot: 'peA',
  ceA: ceHub,
  ceB: ceSpoke,
  hubBindings: { hubPeUuid: 'HUB', spokePeUuid: spoke, hubPeSlot: 'peA', wanIf: wan, peerPublicNeighbor: '' },
});

describe('buildTopology', () => {
  it('p2p renders four ends with WAN/LAN ports, symmetric clearance, and border handles', () => {
    const topo = buildP2pTopology(
      {
        id: 't1',
        name: 'pe3-pe4',
        peA: 'A',
        peB: 'B',
        ceA: 'CA',
        ceB: 'CB',
        tunnelTopology: 'S',
        peAInnerIf: 'GigabitEthernet 0/8/0',
        peBInnerIf: 'GigabitEthernet 0/8/0',
        peAWanIf: 'GigabitEthernet 0/7/0',
        peBWanIf: 'GigabitEthernet 0/7/0',
        ceAWanIf: 'GigabitEthernet 0/7/0',
        ceBWanIf: 'GigabitEthernet 0/7/0',
      },
      't1',
    );
    expect(topo.mode).toBe('p2p');
    expect(summarizeTopology(topo)).toMatchObject({ pe: 2, ce: 2, tunnels: 1 });
    expect(topo.attaches).toHaveLength(2);
    expect(topo.tunnels[0]?.sourceWanIf).toBe('GigabitEthernet 0/7/0');
    expect(topo.tunnels[0]?.targetWanIf).toBe('GigabitEthernet 0/7/0');
    expect(topo.attaches[0]?.ceWanIf).toBe('GigabitEthernet 0/7/0');

    const pos = layoutTopology(topo);
    const ceAGap = pos['pe:A']!.x - (pos['ce:CA']!.x + NODE_W.ce);
    const ceBGap = pos['ce:CB']!.x - (pos['pe:B']!.x + NODE_W.pe);
    expect(ceAGap).toBe(ceBGap);
    expect(ceAGap).toBeGreaterThanOrEqual(90);

    const { nodes, edges } = toFlowElements(topo, (u) => `vr-${u}`, {
      attachLive: {
        'A|CA': { privateBgp: 'up' },
        'B|CB': { privateBgp: 'up' },
      },
    });
    const peANode = nodes.find((n) => n.id === 'pe:A')!.data as PeNodeData;
    const peBNode = nodes.find((n) => n.id === 'pe:B')!.data as PeNodeData;
    const ceANode = nodes.find((n) => n.id === 'ce:CA')!.data as CeNodeData;
    expect(peANode.wanPorts?.[0]?.ifName).toBe('GE 0/7/0');
    expect(peANode.lanPorts?.[0]?.ifName).toBe('GE 0/8/0');
    expect(peANode.lanFirst).toBe(true);
    expect(peBNode.lanFirst).toBe(false);
    expect(peANode.portLayout).toBe('bottom');
    expect(peBNode.portLayout).toBe('bottom');
    expect(ceANode.portPosition).toBe('bottom');
    expect(ceANode.wanPorts?.[0]?.ifName).toBe('GE 0/7/0');

    const attEdgeA = edges.find((e) => e.id === 'att:pe:A|ce:CA')!;
    const attEdgeB = edges.find((e) => e.id === 'att:pe:B|ce:CB')!;
    const tunEdge = edges.find((e) => e.id === 't:t1')!;
    expect(attEdgeA.sourceHandle).toBe('l');
    expect(attEdgeA.targetHandle).toBe('r');
    expect(attEdgeB.sourceHandle).toBe('r');
    expect(attEdgeB.targetHandle).toBe('l');
    expect(attEdgeA.data?.label).toBe('私网正常');
    expect(attEdgeA.data?.subLabel).toBeUndefined();
    expect(attEdgeA.data?.labelT).toBe(0.5);
    expect(tunEdge.sourceHandle).toBe('r');
    expect(tunEdge.targetHandle).toBe('l');
  });

  it('dedupes spoke PE and reused hub CE; groups parallel tunnels', () => {
    const topo = buildHubTopology(
      hubStatus([
        ht('1', 'S1', 'GigabitEthernet0/7/0'),
        ht('2', 'S1', 'GigabitEthernet0/7/1'),
        ht('3', 'S2', 'GigabitEthernet0/7/0'),
      ]),
      [],
      '2',
    );
    const sum = summarizeTopology(topo);
    expect(sum).toMatchObject({ hub: 1, spoke: 2, tunnels: 3 });
    // CEH 复用 + CE-S1 + CE-S2
    expect(sum.ce).toBe(3);
    const s1 = topo.tunnels.filter((t) => t.target === 'pe:S1');
    expect(s1.map((t) => t.groupSize)).toEqual([2, 2]);
    expect(s1.map((t) => t.groupIndex)).toEqual([0, 1]);
    expect(topo.nodes.find((n) => n.id === 'pe:S1')?.focus).toBe(true);
  });

  it('tiered and multihub layouts place ports vertically by link direction and use t/b handles', () => {
    const tiered = buildHubTopology(
      hubStatus([
        {
          ...ht('1', 'S1', 'GigabitEthernet 0/7/0', 'CEH', 'CES1'),
          peAInnerIf: 'GigabitEthernet 0/8/0',
          peBInnerIf: 'GigabitEthernet 0/8/0',
        },
        {
          ...ht('2', 'S2', 'GigabitEthernet 0/a/0', 'CEH', 'CES2'),
          peAInnerIf: 'GigabitEthernet 0/8/0',
          peBInnerIf: 'GigabitEthernet 0/8/0',
        },
      ]),
      [
        {
          id: '1',
          name: 't-1',
          peA: 'HUB',
          peB: 'S1',
          ceA: 'CEH',
          ceB: 'CES1',
          peAWanIf: 'GigabitEthernet 0/7/0',
          peBWanIf: 'GigabitEthernet 0/7/0',
          ceAWanIf: 'GigabitEthernet 0/7/0',
          ceBWanIf: 'GigabitEthernet 0/7/0',
        },
        {
          id: '2',
          name: 't-2',
          peA: 'HUB',
          peB: 'S2',
          ceA: 'CEH',
          ceB: 'CES2',
          peAWanIf: 'GigabitEthernet 0/a/0',
          peBWanIf: 'GigabitEthernet 0/7/0',
          ceAWanIf: 'GigabitEthernet 0/7/0',
          ceBWanIf: 'GigabitEthernet 0/7/0',
        },
      ],
      '1',
    );
    expect(pickLayout(tiered)).toBe('tiered');
    const { nodes, edges } = toFlowElements(tiered, (u) => `vr-${u}`);
    const hubPe = nodes.find((n) => n.id === 'pe:HUB')!.data as PeNodeData;
    const spokePe = nodes.find((n) => n.id === 'pe:S1')!.data as PeNodeData;
    const hubCe = nodes.find((n) => n.id === 'ce:CEH')!.data as CeNodeData;
    const spokeCe = nodes.find((n) => n.id === 'ce:CES1')!.data as CeNodeData;

    expect(hubPe.portLayout).toBe('vertical-lan-top');
    expect(spokePe.portLayout).toBe('vertical-wan-top');
    expect(hubCe.portPosition).toBe('bottom');
    expect(spokeCe.portPosition).toBe('top');

    const hubAttach = edges.find((e) => e.id === 'att:pe:HUB|ce:CEH')!;
    const spokeAttach = edges.find((e) => e.id === 'att:pe:S1|ce:CES1')!;
    const tunEdge = edges.find((e) => e.id === 't:1')!;
    expect(hubAttach.sourceHandle).toBe('t');
    expect(hubAttach.targetHandle).toBe('b');
    expect(spokeAttach.sourceHandle).toBe('b');
    expect(spokeAttach.targetHandle).toBe('t');
    expect(tunEdge.sourceHandle).toBe('b');
    expect(tunEdge.targetHandle).toBe('t');

    const h1 = hubStatus([ht('1', 'S1', 'GE0/0/0'), ht('2', 'S2', 'GE0/0/0')]);
    const h2 = {
      ...hubStatus([
        {
          ...ht('3', 'S1', 'GE0/0/1', 'CEH2'),
          hubBindings: { ...ht('3', 'S1', 'GE0/0/1').hubBindings, hubPeUuid: 'HUB2' },
        },
      ]),
      vrUuid: 'HUB2',
    };
    const multi = buildHubTopology([h1, h2], [], '1');
    expect(pickLayout(multi)).toBe('multihub');
    const multiFlow = toFlowElements(multi, (u) => `vr-${u}`);
    expect((multiFlow.nodes.find((n) => n.id === 'pe:HUB')!.data as PeNodeData).portLayout).toBe('vertical-lan-top');
    expect((multiFlow.nodes.find((n) => n.id === 'pe:S1')!.data as PeNodeData).portLayout).toBe('vertical-wan-top');
    expect((multiFlow.nodes.find((n) => n.id === 'ce:CE-S1')!.data as CeNodeData).portPosition).toBe('top');
    expect(multiFlow.edges.find((e) => e.id === 't:1')!.sourceHandle).toBe('b');
    expect(multiFlow.edges.find((e) => e.id === 't:1')!.targetHandle).toBe('t');

    const dualHubCe = buildHubTopology(
      hubStatus([
        ht('1', 'S1', 'GigabitEthernet 0/7/0', 'CEH1', 'CES1'),
        ht('2', 'S2', 'GigabitEthernet 0/a/0', 'CEH2', 'CES2'),
      ]),
      [],
      '1',
    );
    const dualPos = layoutTopology(dualHubCe);
    expect(NODE_W.hub).toBe(248);
    expect(NODE_W.pe).toBe(200);
    expect(Math.abs(dualPos['ce:CEH1']!.x - dualPos['ce:CEH2']!.x)).toBe(NODE_W.ce + 24);
  });

  it('radial layout keeps compact bottom ports and center c handles', () => {
    const many = buildHubTopology(
      hubStatus(Array.from({ length: 6 }, (_, i) => ht(String(i), `S${i}`, 'GE0/0/0'))),
      [],
      '0',
    );
    expect(pickLayout(many)).toBe('radial');
    const { nodes, edges } = toFlowElements(many, (u) => `vr-${u}`);
    expect((nodes.find((n) => n.id === 'pe:HUB')!.data as PeNodeData).portLayout).toBe('bottom');
    expect((nodes.find((n) => n.id === 'pe:S0')!.data as PeNodeData).portLayout).toBe('bottom');
    expect((nodes.find((n) => n.id === 'ce:CE-S0')!.data as CeNodeData).portPosition).toBe('bottom');
    edges.forEach((e) => {
      expect(e.sourceHandle).toBe('c');
      expect(e.targetHandle).toBe('c');
    });
  });

  it('layout picks by spoke count and positions all nodes', () => {
    const many = buildHubTopology(
      hubStatus(Array.from({ length: 6 }, (_, i) => ht(String(i), `S${i}`, 'GE0/0/0'))),
      [],
      '0',
    );
    expect(pickLayout(many)).toBe('radial');
    const pos = layoutTopology(many);
    many.nodes.forEach((n) => expect(pos[n.id]).toBeDefined());
  });

  it('multi-hub merges shared spoke and picks multihub layout', () => {
    const h1 = hubStatus([ht('1', 'S1', 'GE0/0/0'), ht('2', 'S2', 'GE0/0/0')]);
    const h2 = { ...hubStatus([{ ...ht('3', 'S1', 'GE0/0/1', 'CEH2'), hubBindings: { ...ht('3', 'S1', 'GE0/0/1').hubBindings, hubPeUuid: 'HUB2' } }]), vrUuid: 'HUB2' };
    const topo = buildHubTopology([h1, h2], [], '1');
    const sum = summarizeTopology(topo);
    expect(sum).toMatchObject({ hub: 2, spoke: 2, tunnels: 3 });
    expect(pickLayout(topo)).toBe('multihub');
    const pos = layoutTopology(topo);
    topo.nodes.forEach((n) => expect(pos[n.id]).toBeDefined());
  });

  it('abbrIfName', () => {
    expect(abbrIfName('GigabitEthernet0/7/0')).toBe('GE0/7/0');
    expect(abbrIfName('XGigabitEthernet1/0/1')).toBe('XGE1/0/1');
    expect(abbrIfName('')).toBe('');
  });

  it('parallel offset is symmetric', () => {
    expect(parallelOffset(0, 1)).toBe(0);
    expect(parallelOffset(0, 2)).toBe(-parallelOffset(1, 2));
    const { labelY } = offsetQuadPath(0, 0, 100, 0, 10);
    expect(labelY).toBe(10);
  });
});
