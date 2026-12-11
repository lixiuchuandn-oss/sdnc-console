import axios from 'axios';
import https from 'https';
import { SDNC_DEFAULT_CSMCTL_ADDRESS } from '../../constants/csmctlDefaults';
import { isSdncProduct } from '../../constants/productFlavor';

const httpsAgent = new https.Agent({ rejectUnauthorized: false });

/**
 * 同机三容器为首推：compose 注入 CSMCTL_ADDRESS=https://sdnc-csmctl:8016。
 * 取址顺序：环境变量 → SDNC 内置默认。不读 system-settings.json。
 */
export function resolveCsmctlAddressRaw(): string {
  const fromEnv = String(process.env.CSMCTL_ADDRESS || '').trim();
  if (fromEnv) return fromEnv;
  if (isSdncProduct()) return SDNC_DEFAULT_CSMCTL_ADDRESS;
  return '';
}

export function normalizeCsmctlBaseUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('CSMCTL 地址未配置');
  }
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withProto.replace(/\/+$/, '');
}

/** 供 vrController / apiProxy 使用的基址 */
export function getCsmctlBaseUrl(): string {
  return normalizeCsmctlBaseUrl(resolveCsmctlAddressRaw());
}

export type CsmctlProbeResult = {
  configured: boolean;
  address?: string;
  reachable: boolean;
  httpStatus?: number;
  error?: string;
};

/**
 * 探活：能收到 HTTP 响应即视为可达（含鉴权 4xx）。
 * /health 用于运维展示，不因 CSMCTL 不可达返回 503。
 */
export async function probeCsmctlHealth(): Promise<CsmctlProbeResult> {
  const raw = resolveCsmctlAddressRaw();
  if (!raw) {
    return { configured: false, reachable: false, error: 'CSMCTL 地址未配置' };
  }
  const address = normalizeCsmctlBaseUrl(raw);
  try {
    const url = `${address}/V2/ctcontrol/VR1/pagelist?page_size=1&page_num=1`;
    const resp = await axios.get(url, {
      httpsAgent,
      timeout: 5000,
      validateStatus: () => true,
    });
    const reachable = resp.status > 0 && resp.status < 502;
    return {
      configured: true,
      address,
      reachable,
      httpStatus: resp.status,
      ...(reachable ? {} : { error: `unexpected status ${resp.status}` }),
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { configured: true, address, reachable: false, error: message };
  }
}
