import axios from 'axios';
import https from 'https';
import { SDNC_DEFAULT_CSMCTL_ADDRESS } from '../../constants/csmctlDefaults';
import { isSdncProduct } from '../../constants/productFlavor';

const httpsAgent = new https.Agent({ rejectUnauthorized: false });

export type CsmctlAddressSource = 'env' | 'default' | 'none';

/**
 * 解析 CSMCTL 地址：环境变量 CSMCTL_ADDRESS → SDNC 内置默认。
 * 部署级配置，不读 system-settings.json（老版本写入的 CSMCTL_ADDRESS 键会被忽略）。
 */
export function resolveCsmctlAddress(): { address: string; source: CsmctlAddressSource } {
  const fromEnv = String(process.env.CSMCTL_ADDRESS || '').trim();
  if (fromEnv) return { address: fromEnv, source: 'env' };
  if (isSdncProduct()) return { address: SDNC_DEFAULT_CSMCTL_ADDRESS, source: 'default' };
  return { address: '', source: 'none' };
}

export function resolveCsmctlAddressRaw(): string {
  return resolveCsmctlAddress().address;
}

export function normalizeCsmctlBaseUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('CSMCTL_ADDRESS 未配置，请通过部署环境变量 CSMCTL_ADDRESS 设置');
  }
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withProto.replace(/\/+$/, '');
}

/** 供 vrController / apiProxy 使用的基址（含 SDNC 默认） */
export function getCsmctlBaseUrl(): string {
  return normalizeCsmctlBaseUrl(resolveCsmctlAddressRaw());
}

export type CsmctlProbeResult = {
  configured: boolean;
  source: CsmctlAddressSource;
  address?: string;
  reachable: boolean;
  httpStatus?: number;
  error?: string;
};

/**
 * 探活：能收到 HTTP 响应即视为可达（含鉴权 4xx）。
 * Tower /health 用于运维展示，不因 CSMCTL 不可达返回 503。
 */
export async function probeCsmctlHealth(): Promise<CsmctlProbeResult> {
  const { address: raw, source } = resolveCsmctlAddress();
  if (!raw) {
    return { configured: false, source, reachable: false, error: 'CSMCTL_ADDRESS 未配置' };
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
      source,
      address,
      reachable,
      httpStatus: resp.status,
      ...(reachable ? {} : { error: `unexpected status ${resp.status}` }),
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { configured: true, source, address, reachable: false, error: message };
  }
}
