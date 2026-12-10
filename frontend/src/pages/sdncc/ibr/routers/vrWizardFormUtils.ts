import { message } from 'antd';
import type { FormInstance } from 'antd';

export const VR_LIST_ROUTE = '/admin/interconnect/vr';
export const VR_DISPATCH_REDIRECT_DELAY_MS = 1200;

export const formatDispatchSuccessToast = (baseMsg: string): string =>
  `${String(baseMsg || '配置已下发').replace(/[。！!.,]+$/, '')}，即将返回 IBR 列表`;

export type WizardFieldName = string | (string | number)[];

export function routerIdFromIpv4(value: unknown): string | undefined {
  const address = String(value ?? '').trim().split('/')[0]?.trim();
  return address || undefined;
}

/** 向导 ASN 输入：空串 / 非数字视为未填 */
export function parseWizardAsn(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 私网 LAN 行是否适合回填公网 ASN。
 * 空占位 `{}` 不回填，避免尚未选口时多写出一条无 VRF 的 BGP。
 * 已有接口/VRF/RD/RT/Router-ID，或已填 ASN（含「新增 LAN」预填）则可回填/跟随。
 */
export function lanRowEligibleForAsnBackfill(row: unknown): boolean {
  if (!row || typeof row !== 'object') return false;
  const r = row as Record<string, unknown>;
  if (parseWizardAsn(r.asn) !== undefined) return true;
  if (r.vrf !== undefined && r.vrf !== null && String(r.vrf).trim() !== '') return true;
  if (String(r.ifName ?? '').trim()) return true;
  if (String(r.routeDistinguisher ?? '').trim()) return true;
  if (String(r.routeTarget ?? '').trim()) return true;
  if (String(r.routerId ?? '').trim()) return true;
  return false;
}

/**
 * 推荐单公网 BGP 进程 + 多 VRF 实例共用 ASN。
 * - 当前为空：回填公网 ASN
 * - 当前仍等于上一轮公网 ASN（用户未改）：跟随公网变更
 * - 用户已改成其它值：不覆盖
 * 公网 ASN 清空时不改 LAN。
 */
export function suggestedLanBgpAsn(
  publicAsn: unknown,
  currentAsn: unknown,
  prevPublicAsn: unknown,
): number | undefined {
  const pub = parseWizardAsn(publicAsn);
  const current = parseWizardAsn(currentAsn);
  if (pub === undefined) return current;
  if (current === undefined) return pub;
  const prev = parseWizardAsn(prevPublicAsn);
  if (prev !== undefined && current === prev) return pub;
  return current;
}

/** 表单校验失败时给出首条字段错误提示（避免空 catch 无反馈） */
export function warnFormValidationFailure(err: unknown, fallback = '请先完善当前步骤必填项') {
  const e = err as { errorFields?: { name: (string | number)[]; errors: string[] }[] };
  const first = e?.errorFields?.[0];
  message.warning(first?.errors?.[0] || fallback);
}

/** 从 fromStep 到 toStep（不含）逐步校验；返回 false 表示 beforeAdvance 中断 */
export async function validateWizardStepsThrough(
  form: FormInstance,
  fromStep: number,
  toStep: number,
  fieldsForStep: (step: number) => WizardFieldName[],
  options?: { beforeAdvance?: (step: number) => boolean | Promise<boolean> },
): Promise<boolean> {
  for (let s = fromStep; s < toStep; s++) {
    const fields = fieldsForStep(s);
    if (fields.length > 0) {
      await form.validateFields(fields);
    }
    if (options?.beforeAdvance) {
      const ok = await options.beforeAdvance(s);
      if (!ok) return false;
    }
  }
  return true;
}

/** 侧栏步骤切换：后退直接跳；前进须通过中间各步校验 */
export async function handleWizardStepsChange(
  idx: number,
  current: number,
  setCurrent: (n: number) => void,
  validateThrough: (from: number, to: number) => Promise<boolean>,
) {
  if (idx === current) return;
  if (idx < current) {
    setCurrent(idx);
    return;
  }
  try {
    const ok = await validateThrough(current, idx);
    if (ok) setCurrent(idx);
  } catch (err) {
    warnFormValidationFailure(err);
  }
}
