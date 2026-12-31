import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderSrv6ListCeCell, renderSrv6ListPeCell } from './index';

jest.mock('../../../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { role: 'super_admin', permissions: [] } }),
}));

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
  useLocation: () => ({ pathname: '/admin/interconnect/srv6', search: '' }),
}));

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

describe('SRv6 list endpoint cell text separation', () => {
  const vrLabel = (id?: string | null) => (id === 'ce2' ? 'vr-CE2' : id === 'pe1' ? 'vr-PE1' : String(id || ''));

  it('separates CE device name and HA badge with whitespace', () => {
    const view = renderSrv6ListCeCell('ce2', 'CE1-CE2', undefined, vrLabel);
    const text = stripHtml(renderToStaticMarkup(<>{view}</>));
    expect(text).toBe('vr-CE2 CE1-CE2');
  });

  it('separates CE device name, offline tag, and HA badge with whitespace', () => {
    const view = renderSrv6ListCeCell('ce2', 'CE1-CE2', { healthStatus: 'OFFLINE' }, vrLabel);
    const text = stripHtml(renderToStaticMarkup(<>{view}</>));
    expect(text).toBe('vr-CE2 离线 CE1-CE2');
  });

  it('separates PE device name and offline tag with whitespace', () => {
    const view = renderSrv6ListPeCell('pe1', { healthStatus: 'OFFLINE' }, vrLabel);
    const text = stripHtml(renderToStaticMarkup(<>{view}</>));
    expect(text).toBe('vr-PE1 离线');
  });
});
