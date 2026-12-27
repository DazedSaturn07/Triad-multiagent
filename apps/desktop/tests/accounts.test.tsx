// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountConnect } from '../src/renderer/components/AccountConnect.js';
import { bridge, ok } from './bridge.js';

const flow = {
  providerId: 'personal',
  phase: 'waiting',
  message: 'Waiting for a code',
  canOpenBrowser: true,
  needsCode: true,
};
const profile = {
  id: 'personal',
  name: 'Local profile',
  vendor: 'codex',
  status: 'signed_in',
  enabled: true,
  shared: false,
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function accounts(status: unknown = null) {
  const api = bridge();
  api.responses['accounts.list'] = [profile];
  api.responses['accounts.status'] = status;
  const reload = vi.fn(async () => {});
  const view = render(
    <StrictMode>
      <AccountConnect providers={[]} dirty={false} onReload={reload} />
    </StrictMode>,
  );
  await screen.findByText(profile.name);
  return { ...api, ...view, reload };
}

it('resumes a pending flow on mount, sends a trimmed code, and reloads exactly once after connection', async () => {
  const { invoke, responses, reload, unmount } = await accounts(flow);
  const field = await screen.findByLabelText<HTMLInputElement>('Provider sign-in code');
  responses['accounts.code'] = true;
  responses['accounts.openBrowser'] = true;
  await act(async () => {
    fireEvent.click(screen.getByText('Open sign-in page'));
  });
  expect(invoke).toHaveBeenCalledWith('accounts.openBrowser', {});
  fireEvent.change(field, { target: { value: '  fixture-code  ' } });
  await act(async () => {
    fireEvent.click(screen.getByText('Confirm code'));
  });
  expect(invoke).toHaveBeenCalledWith('accounts.code', { code: 'fixture-code' });
  expect(field.value).toBe('');
  responses['accounts.status'] = { ...flow, phase: 'connected', message: 'Ready' };
  await screen.findByText('Ready', {}, { timeout: 3500 });
  expect(reload).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText('Provider sign-in code')).toBeNull();
  unmount();
});

it('retries sign-in after a simulated Windows installation and supports cancellation', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT');
  const { invoke, responses } = await accounts();
  invoke.mockResolvedValueOnce({
    ok: false,
    error: { code: 'CLI_NOT_INSTALLED', message: 'Missing CLI' },
  });
  const add = screen.getAllByText('Add account')[0];
  if (!add) throw new Error('Account button missing');
  fireEvent.click(add);
  const install = await screen.findByText('Install CLI and sign in');
  expect(screen.getByRole('alert').textContent).toContain('Missing CLI');
  responses['accounts.install'] = true;
  responses['accounts.start'] = flow;
  responses['accounts.status'] = flow;
  fireEvent.click(install);
  const cancel = await screen.findByText('Cancel');
  expect(invoke).toHaveBeenCalledWith('accounts.install', { vendor: 'codex' });
  expect(invoke.mock.calls.filter(([channel]) => channel === 'accounts.start')).toHaveLength(2);
  invoke.mockResolvedValueOnce(ok(true));
  await act(async () => {
    fireEvent.click(cancel);
  });
  expect(invoke).toHaveBeenCalledWith('accounts.cancel', {});
});

it('disables and removes the selected identity without changing another profile', async () => {
  const { invoke, responses, reload } = await accounts();
  responses['accounts.list'] = [{ ...profile, enabled: false }];
  const toggle = screen.getByLabelText<HTMLInputElement>('Use Local profile in Triad');
  await act(async () => {
    fireEvent.click(toggle);
  });
  expect(invoke).toHaveBeenCalledWith('accounts.setEnabled', {
    providerId: profile.id,
    enabled: false,
  });
  expect(toggle.checked).toBe(false);
  responses['accounts.list'] = [];
  await act(async () => {
    fireEvent.click(screen.getByLabelText('Remove Local profile'));
  });
  expect(invoke).toHaveBeenCalledWith('accounts.remove', { providerId: profile.id });
  expect(screen.queryByText(profile.name)).toBeNull();
  expect(reload).toHaveBeenCalledTimes(2);
});
