/**
 * 把设备配置校验的内部报错改成用户能看懂的下发失败原因。
 */

const IPV4_HOST = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function ifaceList(cfg: Record<string, unknown> | undefined, key: string): Array<Record<string, unknown>> {
  const list = cfg?.[key];
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [];
}

function explainAddressSchema(msg: string, cfg?: Record<string, unknown>): string | null {
  const hit = msg.match(/\/(interfaces_[^/\s]+)\/(\d+)\/(ipv4_static|ipv6_static)/);
  if (!hit || !msg.includes('does not match the regex pattern')) return null;
  const list = ifaceList(cfg, hit[1]);
  const item = list[Number(hit[2])];
  const field = hit[3];
  const name = item?.name != null ? String(item.name).trim() : '';
  const value = item?.[field] != null ? String(item[field]).trim() : '';
  const where = name ? `接口 ${name}` : '接口';
  if (field === 'ipv4_static') {
    if (value && IPV4_HOST.test(value)) {
      return `${where} 的 IPv4「${value}」没有填写掩码，请改成 ${value}/24 这种格式后再下发。`;
    }
    return `${where} 的 IPv4 地址格式不正确，必须带掩码，例如 10.1.1.1/24。`;
  }
  if (value && !value.includes('/')) {
    return `${where} 的 IPv6「${value}」没有填写前缀长度，请改成 ${value}/64 这种格式后再下发。`;
  }
  return `${where} 的 IPv6 地址格式不正确，必须带前缀长度，例如 2100::100/64。`;
}

/** 返回可直接放进提示框的整句，已带「下发失败：」。 */
export function formatVrConfigPushError(raw: unknown, cfg?: Record<string, unknown>): string {
  const msg = String(raw ?? '')
    .replace(/^下发失败[:：]\s*/, '')
    .trim();
  const explained = explainAddressSchema(msg, cfg);
  return `下发失败：${explained || msg || '未知错误'}`;
}
