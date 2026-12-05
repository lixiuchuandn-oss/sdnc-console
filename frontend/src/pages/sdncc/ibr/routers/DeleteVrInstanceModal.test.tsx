import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import DeleteVrInstanceModal, { formatVrDeleteDate } from './DeleteVrInstanceModal';
import {
  deleteVrInstanceOnPlatform,
  previewVrInstanceDelete,
} from '../../../../services/vrInstanceDeleteApi';
import { message } from 'antd';

const mockNavigate = jest.fn();

jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
}));

jest.mock('../../../../services/vrInstanceDeleteApi', () => ({
  previewVrInstanceDelete: jest.fn(),
  deleteVrInstanceOnPlatform: jest.fn(),
}));

const previewMock = previewVrInstanceDelete as jest.MockedFunction<typeof previewVrInstanceDelete>;
const deleteMock = deleteVrInstanceOnPlatform as jest.MockedFunction<typeof deleteVrInstanceOnPlatform>;

describe('formatVrDeleteDate', () => {
  it('parses +0000 offsets, numeric ms strings and $date wrappers', () => {
    const expected = new Date('2026-12-03T08:50:05.026Z').toLocaleString();
    expect(formatVrDeleteDate('2026-12-03T08:50:05.026+0000')).toBe(expected);
    expect(formatVrDeleteDate(String(Date.parse('2026-12-03T08:50:05.026Z')))).toBe(expected);
    expect(formatVrDeleteDate({ $date: '2026-12-03T08:50:05.026+0000' })).toBe(expected);
    expect(formatVrDeleteDate('')).toBe('—');
    expect(formatVrDeleteDate('bad')).toBe('—');
  });
});

describe('DeleteVrInstanceModal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(message, 'loading').mockImplementation((() => jest.fn()) as unknown as typeof message.loading);
    jest.spyOn(message, 'success').mockImplementation((() => undefined) as unknown as typeof message.success);
    jest.spyOn(message, 'warning').mockImplementation((() => undefined) as unknown as typeof message.warning);
    jest.spyOn(message, 'error').mockImplementation((() => undefined) as unknown as typeof message.error);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows UUID + createDate, performs two-step offline removal, and emits green success', async () => {
    previewMock.mockResolvedValue({
      uuid: 'uuid-old-1',
      binders: [],
      hasSnapshot: true,
      offlineRemovable: true,
      offlineReason: 'identity_replaced',
      deviceIdentityCheck: 'replaced',
      quietMinutes: 2,
      targetCreateDate: '2026-12-03T08:50:05.026+0000',
      neverConfigured: false,
      deviceReverted: false,
      conflicts: [],
    });
    deleteMock.mockResolvedValue({
      data: {
        uuid: 'uuid-old-1',
        deviceReverted: false,
        registrationFinishCleared: false,
        deviceIdentityCleared: false,
        offlineReason: 'identity_replaced',
      },
    });
    const onClose = jest.fn();
    const onDeleted = jest.fn();

    render(
      <DeleteVrInstanceModal
        open
        uuid="uuid-old-1"
        label="vr-CE1"
        onClose={onClose}
        onDeleted={onDeleted}
      />,
    );

    await screen.findByText(/UUID：uuid-old-1/);
    expect(screen.getByText(/登记时间：/)).toBeInTheDocument();
    expect(screen.getByText(/已恢复出厂或更换身份/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /继\s*续/ }));
    await screen.findByText(/请再次确认：将仅移除平台里的这条旧记录/);

    fireEvent.click(screen.getByRole('button', { name: /确认移除/ }));
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledWith('uuid-old-1', {
        acknowledgeDrift: false,
        forceOfflineRemove: true,
      });
    });
    expect(message.success).toHaveBeenCalledWith(
      expect.objectContaining({ content: '已移除平台记录' }),
    );
    expect(message.warning).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(onDeleted).toHaveBeenCalled();
  });

  it('reloads preview when server returns 409 not_offline_removable', async () => {
    previewMock.mockResolvedValue({
      uuid: 'uuid-old-2',
      binders: [],
      hasSnapshot: false,
      offlineRemovable: true,
      offlineReason: 'quiet_timeout',
      quietMinutes: 35,
      neverConfigured: false,
      deviceReverted: false,
      conflicts: [],
    });
    deleteMock.mockRejectedValue({
      status: 409,
      reason: 'not_offline_removable',
      responseData: { reason: 'not_offline_removable' },
    });

    render(
      <DeleteVrInstanceModal
        open
        uuid="uuid-old-2"
        label="vr-CE2"
        onClose={jest.fn()}
        onDeleted={jest.fn()}
      />,
    );

    await screen.findByText(/该实例已失联/);
    fireEvent.click(screen.getByRole('button', { name: /继\s*续/ }));
    fireEvent.click(screen.getByRole('button', { name: /确认移除/ }));

    await waitFor(() => expect(previewMock).toHaveBeenCalledTimes(2));
    expect(message.warning).toHaveBeenCalledWith('实例状态已变化，请刷新后重试。');
  });

  it('shows blocked message for same_identity_alive and identity-reset success on regular delete', async () => {
    previewMock.mockResolvedValueOnce({
      uuid: 'uuid-alive',
      binders: [],
      hasSnapshot: false,
      offlineRemovable: false,
      offlineBlockedBySameIdentity: true,
      deviceIdentityCheck: 'same_identity_alive',
      neverConfigured: false,
      deviceReverted: false,
      conflicts: [],
    });

    const { unmount } = render(
      <DeleteVrInstanceModal
        open
        uuid="uuid-alive"
        label="vr-CE3"
        onClose={jest.fn()}
        onDeleted={jest.fn()}
      />,
    );
    await screen.findByText(/设备当前仍以该身份运行/);
    unmount();

    previewMock.mockResolvedValueOnce({
      uuid: 'uuid-reg',
      binders: [],
      hasSnapshot: true,
      offlineRemovable: false,
      neverConfigured: false,
      deviceReverted: false,
      conflicts: [],
    });
    deleteMock.mockResolvedValueOnce({
      data: {
        uuid: 'uuid-reg',
        deviceReverted: true,
        registrationFinishCleared: true,
        deviceIdentityCleared: true,
      },
    });
    render(
      <DeleteVrInstanceModal
        open
        uuid="uuid-reg"
        label="vr-CE4"
        onClose={jest.fn()}
        onDeleted={jest.fn()}
      />,
    );
    await screen.findByText(/删除后将清除设备注册身份/);
    fireEvent.click(screen.getByRole('button', { name: '确 定' }));
    await waitFor(() =>
      expect(message.success).toHaveBeenCalledWith(
        expect.objectContaining({ content: '已删除，并已清除设备本地注册身份' }),
      ),
    );
  });
});
