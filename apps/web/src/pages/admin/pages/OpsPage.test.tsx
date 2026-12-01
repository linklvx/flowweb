// apps/web/src/pages/admin/pages/OpsPage.test.tsx
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { App as AntdApp } from 'antd';
import { it, expect, vi, beforeEach } from 'vitest';
import type { OpsStatus } from '@/api/adminApi'; // 仅类型（擦除后不触发模块加载，vi.hoisted 工厂仍安全）

const { fixture } = vi.hoisted(() => ({
  fixture: (over: Record<string, unknown> = {}) => ({
    health: { ok: true, value: { mtimeMs: 0, ageSeconds: 30 } },
    backups: { ok: true, value: { dailyMaxMtimeMs: 0, baseMaxMtimeMs: null } },
    disk: { ok: true, value: { usedPct: 42 } },
    archive: { ok: true, value: { archiveMode: 'on', archiveTimeoutS: 300, archiveCommand: 'cmd', failedCount: 0, lastArchivedAtMs: null } },
    process: { ok: true, value: { activeState: 'active', memoryMax: '2306867200' } },
    cron: { ok: true, value: { health: true, dump: true, base: true } },
    charter: { ok: true, value: { trafficTier: 'dev-test' } },
    ...over,
  }) as unknown as OpsStatus, // 字面量 ok:true 会被宽化成 boolean；夹具只用于 mock 入参
}));

vi.mock('@/api/adminApi', () => ({
  fetchOpsStatus: vi.fn(async () => fixture()),
  fetchOpsLog: vi.fn(async () => ({ name: 'collab-health', content: '', missing: true, truncated: false })),
  fetchOpsSettings: vi.fn(async () => ({ value: '', updatedAt: null })),
  saveOpsSettings: vi.fn(async () => ({ value: '13900000000', updatedAt: '2026-12-01T00:00:00.000Z' })),
}));

import OpsPage from './OpsPage';

beforeEach(() => vi.clearAllMocks());

it('三块都渲染：状态七块、三个日志标签、收件号（未设置）', async () => {
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  for (const t of ['巡检', '备份', '磁盘', '归档', '进程', 'cron', 'charter']) expect(await screen.findByText(t)).toBeTruthy();
  for (const t of ['巡检日志', 'dump 日志', 'base 备份日志']) expect(screen.getByText(t)).toBeTruthy();
  expect(screen.getByLabelText('收件号')).toBeTruthy();
  // updatedAt === null（夹具里就是 null）→ 显示「未设置」：这一行还没写过
  expect(await screen.findByText('未设置')).toBeTruthy();
  // 面板只在 activeKey 等于该标签时渲染
  expect(screen.getAllByRole('button', { name: '刷新', hidden: true })).toHaveLength(1);
});

it('保存只提交一个值 + 成功文案是「下一次巡检（最多 5 分钟）生效」', async () => {
  const user = userEvent.setup();
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  const input = await screen.findByLabelText('收件号');
  await user.clear(input);
  await user.type(input, '13900000000');
  await user.click(screen.getByText('保存'));
  const { saveOpsSettings } = await import('@/api/adminApi');
  await waitFor(() => expect(saveOpsSettings).toHaveBeenCalledWith('13900000000'));
  expect(vi.mocked(saveOpsSettings).mock.calls[0]).toHaveLength(1);
  expect(await screen.findByText(/下一次巡检（最多 5 分钟）生效/)).toBeTruthy();
  expect(screen.queryByText(/pm2 restart/)).toBeNull();
});

it('某块 ok:false 显示固定文案，其余块仍在', async () => {
  const { fetchOpsStatus } = await import('@/api/adminApi');
  vi.mocked(fetchOpsStatus).mockResolvedValueOnce(fixture({ disk: { ok: false, error: '这台环境没有' }, archive: { ok: false, error: '采集失败' } }));
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  expect(await screen.findByText('这台环境没有')).toBeTruthy();
  expect(screen.getByText('采集失败')).toBeTruthy();
  expect(screen.getByText('巡检')).toBeTruthy();
});

it('ageSeconds > 900 时「巡检」标红', async () => {
  const { fetchOpsStatus } = await import('@/api/adminApi');
  vi.mocked(fetchOpsStatus).mockResolvedValueOnce(fixture({ health: { ok: true, value: { mtimeMs: 0, ageSeconds: 901 } } }));
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  const el = await screen.findByText('巡检');
  expect(el.className).toMatch(/red|danger|error/i);
});

it('刷新只重拉当前标签；无轮询；非法号码前端拦截', async () => {
  const user = userEvent.setup();
  const setIntervalSpy = vi.spyOn(global, 'setInterval');
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  const { fetchOpsLog, saveOpsSettings } = await import('@/api/adminApi');
  // 当前标签第一次显示时拉一次（不能有 3 次——未激活面板不得挂载）
  await waitFor(() => expect(fetchOpsLog).toHaveBeenCalledTimes(1));
  expect(vi.mocked(fetchOpsLog).mock.calls[0]).toEqual(['collab-health']);
  // 点「刷新」新增 1 次，参数仍是当前标签
  await user.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(fetchOpsLog).toHaveBeenCalledTimes(2));
  expect(vi.mocked(fetchOpsLog).mock.calls[1]).toEqual(['collab-health']);
  // 切到「dump 日志」：只拉新标签一次；rc-tabs 把旧面板留在 DOM（aria-hidden），
  // 必须 hidden: true 才量得到真实节点——默认 getByRole 会忽略隐藏节点造成假绿
  await user.click(screen.getAllByRole('tab')[1]);
  await waitFor(() => expect(fetchOpsLog).toHaveBeenCalledTimes(3));
  expect(vi.mocked(fetchOpsLog).mock.calls[2]).toEqual(['pg-dump']);
  expect(screen.getAllByRole('button', { name: '刷新', hidden: true })).toHaveLength(1);
  // RTL 的 waitFor 自身每个实例都注册 setInterval(checkRealTimersCallback, 50)（@testing-library/dom
  // wait-for.js:91），本用例上面三个 waitFor 必留 3 次 50ms 计时器——按字面断言「未调用」任何实现都过不了。
  // 断言改为「除 waitFor 的 50ms 内部计时器外，没有任何 interval 注册」：页面轮询的间隔不会等于 50ms。
  expect(setIntervalSpy.mock.calls.filter(([, delay]) => delay !== 50)).toHaveLength(0);
  setIntervalSpy.mockRestore();

  const input = screen.getByLabelText('收件号');
  await user.clear(input);
  await user.type(input, 'abc');
  await user.click(screen.getByText('保存'));
  expect(saveOpsSettings).not.toHaveBeenCalled();
});

it('收件号读取失败：只显示错误行，不渲染表单/保存（空串=停发，不能被当成已加载）', async () => {
  const user = userEvent.setup();
  const { fetchOpsSettings, saveOpsSettings } = await import('@/api/adminApi');
  vi.mocked(fetchOpsSettings).mockRejectedValueOnce(new Error('network'));
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  expect(await screen.findByText('收件号读取失败，刷新页面重试')).toBeTruthy();
  expect(screen.queryByLabelText('收件号')).toBeNull();
  expect(screen.queryByText('保存')).toBeNull();
  // 页面上没有保存按钮：点任何东西都不可能提交空串
  await user.click(screen.getByText('收件号（ALERT_SMS_TO）'));
  expect(saveOpsSettings).not.toHaveBeenCalled();
});
