/**
 * 网卡身份（仅管理面 mgmt / control_plane）权威在 state.json；
 * 业务口不再区分 WAN/LAN，统一归入 state.os_nic_attach_pci 数据面业务口池。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { JsonObject, PciNic } from '../../vrwizard.js';

export type NicIdentity = {
	mgmtPci: string | null;
	controlPlanePci?: string | null;
};

function exists(p: string): boolean {
	try {
		return fs.existsSync(p);
	} catch {
		return false;
	}
}

export function normalizePciId(v: unknown): string {
	return typeof v === 'string' ? v.trim() : '';
}

/** sysfs：PCI 网卡驱动名（如 virtio-pci / vfio-pci）。 */
export function readPciDriver(pci: string): string {
	const p = normalizePciId(pci);
	if (!p || process.platform === 'win32') return '';
	const link = path.posix.join('/sys/bus/pci/devices', p, 'driver');
	try {
		if (!exists(link)) return '';
		return path.basename(fs.realpathSync(link));
	} catch {
		return '';
	}
}

/**
 * 仍在 OS 的物理以太网 PCI：有内核 netdev，且 driver ≠ vfio-pci。
 * 用于无会话 / 无默认路由时的最后兜底（禁止全量 pcis[0]）。
 */
export function listOsPhysicalEthernetPcis(
	pciNics: PciNic[],
	readDriverFn: (pci: string) => string = readPciDriver,
): string[] {
	const out: string[] = [];
	for (const d of pciNics) {
		const pci = normalizePciId(d?.pci);
		if (!pci) continue;
		const ifnames = Array.isArray(d.ifnames) ? d.ifnames.filter(Boolean) : [];
		if (ifnames.length === 0) continue;
		const metaDrv = typeof d.driver === 'string' ? d.driver.trim().toLowerCase() : '';
		if (metaDrv === 'vfio-pci') continue;
		const drv = readDriverFn(pci).toLowerCase();
		if (drv === 'vfio-pci') continue;
		out.push(pci);
	}
	out.sort((a, b) => a.localeCompare(b));
	return out;
}

export function defaultMgmtPciFromOs(
	pciNics: PciNic[],
	readDriverFn: (pci: string) => string = readPciDriver,
): string | null {
	const osPhys = listOsPhysicalEthernetPcis(pciNics, readDriverFn);
	return osPhys[0] ?? null;
}

export function readNicIdentity(state: JsonObject | Record<string, unknown> | null | undefined): NicIdentity {
	const s = (state && typeof state === 'object' ? state : {}) as Record<string, unknown>;
	return {
		mgmtPci: normalizePciId(s.mgmt_pci) || null,
		controlPlanePci: normalizePciId(s.control_plane_pci) || null,
	};
}

/** 快照 roles[].role 仅标注管理面身份；业务口统一以 attached: true 标识。 */
export function roleForPci(pci: string, id: NicIdentity): 'mgmt' | 'control_plane' | null {
	const p = normalizePciId(pci);
	if (!p) return null;
	if (id.controlPlanePci && p === id.controlPlanePci && p !== id.mgmtPci) return 'control_plane';
	if (id.mgmtPci && p === id.mgmtPci) return 'mgmt';
	return null;
}

/** 仍绑在 vfio-pci（数据面侧）的 PCI；支持注入 readDriverFn 便于单测。 */
export function listVfioBoundPcis(
	pciNics: PciNic[],
	readDriverFn: (pci: string) => string = readPciDriver,
): string[] {
	const out: string[] = [];
	for (const d of pciNics) {
		const pci = normalizePciId(d?.pci);
		if (!pci) continue;
		const metaDrv = typeof d?.driver === 'string' ? d.driver.trim().toLowerCase() : '';
		const drv = readDriverFn(pci).trim().toLowerCase() || metaDrv;
		if (drv === 'vfio-pci') out.push(pci);
	}
	return out;
}

/**
 * 业务网卡池强一致对齐：待释放/退回 OS 的非管理口集合 =
 * (prevAttachPci ∪ dataplaneCandidatePcis) \ (targetAttachPci ∪ protectedMgmtPcis)
 * 保证 state.os_nic_attach_pci 与实际 vfio-pci/VPP 非管理口 1:1 一致，杜绝幽灵口。
 */
export function resolvePoolReleasePcis(params: {
	prevAttachPci: string[];
	dataplaneCandidatePcis?: string[];
	protectedMgmtPcis?: Iterable<string> | null;
	targetAttachPci: string[];
}): string[] {
	const keep = new Set(params.targetAttachPci.map(normalizePciId).filter(Boolean));
	for (const p of params.protectedMgmtPcis ?? []) {
		const norm = normalizePciId(p);
		if (norm) keep.add(norm);
	}
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of [...(params.prevAttachPci ?? []), ...(params.dataplaneCandidatePcis ?? [])]) {
		const p = normalizePciId(raw);
		if (!p || keep.has(p) || seen.has(p)) continue;
		seen.add(p);
		out.push(p);
	}
	return out;
}
