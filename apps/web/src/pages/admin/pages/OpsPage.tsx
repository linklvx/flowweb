import { useEffect, useState } from 'react';
import { PageContainer, ProCard } from '@ant-design/pro-components';
import { App as AntdApp, Button, Descriptions, Form, Input, Spin, Tabs, Typography } from 'antd';
import {
  fetchOpsLog, fetchOpsSettings, fetchOpsStatus, saveOpsSettings,
  type OpsLogName, type OpsLogResult, type OpsProbe, type OpsStatus,
} from '@/api/adminApi';

const LOG_TABS: Array<{ key: OpsLogName; label: string }> = [
  { key: 'collab-health', label: '巡检日志' },
  { key: 'pg-dump', label: 'dump 日志' },
  { key: 'pg-basebackup', label: 'base 备份日志' },
];

const fmtMs = (ms: number | null) => (ms === null ? '无' : new Date(ms).toLocaleString('zh-CN'));

/** 七块各自 `{ok:true,value}` / `{ok:false,error}`；失败只回 API 侧三句固定文案 */
function probeText<T>(p: OpsProbe<T>, render: (v: T) => string): string {
  return p.ok ? render(p.value) : p.error;
}

/** 面板自己拉自己的日志：首次显示一次、点「刷新」再一次，参数只有自己的 name（不做轮询） */
function LogPanel({ name }: { name: OpsLogName }) {
  const [result, setResult] = useState<OpsLogResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try { setResult(await fetchOpsLog(name)); }
    catch (e) { setResult(null); setError((e as Error).message); }
  };

  // 只在面板挂载（=该标签第一次显示）时拉一次；load 只闭包 name，重跑条件就是 name 变
  useEffect(() => {
    let cancelled = false;
    setError(null);
    fetchOpsLog(name)
      .then((r) => { if (!cancelled) setResult(r); })
      .catch((e: unknown) => { if (!cancelled) { setResult(null); setError((e as Error).message); } });
    return () => { cancelled = true; };
  }, [name]);

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="text-xs opacity-60">
          {result?.truncatedBy === 'bytes'
            ? '已截断（末尾 256KB）'
            : result?.truncatedBy === 'lines' ? '已截断（末尾 500 行）' : null}
        </div>
        <Button size="small" autoInsertSpace={false} onClick={() => void load()}>刷新</Button>
      </div>
      {error !== null ? (
        <Typography.Text type="danger">{error}</Typography.Text>
      ) : result === null ? (
        <Spin size="small" />
      ) : result.missing ? (
        <Typography.Text type="secondary">文件不存在</Typography.Text>
      ) : (
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs">{result.content}</pre>
      )}
    </div>
  );
}

function StatusCards({ status }: { status: OpsStatus }) {
  const stale = status.health.ok && status.health.value.ageSeconds > 900;
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
      <ProCard bordered size="small" title={<Typography.Text type={stale ? 'danger' : undefined}>巡检</Typography.Text>}>
        {probeText(status.health, (v) => `心跳 ${String(v.ageSeconds)} 秒前（mtime ${fmtMs(v.mtimeMs)}）`)}
      </ProCard>
      <ProCard bordered size="small" title="备份">
        {probeText(status.backups, (v) => `daily ${fmtMs(v.dailyMaxMtimeMs)} · base ${fmtMs(v.baseMaxMtimeMs)}`)}
      </ProCard>
      <ProCard bordered size="small" title="磁盘">
        {probeText(status.disk, (v) => `${String(v.usedPct)}%`)}
      </ProCard>
      <ProCard bordered size="small" title="归档">
        {probeText(status.archive, (v) => `archive_mode=${v.archiveMode} · archive_timeout=${String(v.archiveTimeoutS)}s · failed=${String(v.failedCount)} · 最近归档 ${fmtMs(v.lastArchivedAtMs)} · ${v.archiveCommand}`)}
      </ProCard>
      <ProCard bordered size="small" title="进程">
        {probeText(status.process, (v) => `${v.activeState} · MemoryMax ${v.memoryMax}`)}
      </ProCard>
      <ProCard bordered size="small" title="cron">
        {probeText(status.cron, (v) => `巡检行 ${v.health ? '已装' : '缺失'} · dump 行 ${v.dump ? '已装' : '缺失'} · base 行 ${v.base ? '已装' : '缺失'}`)}
      </ProCard>
      <ProCard bordered size="small" title="charter">
        {probeText(status.charter, (v) => `${v.trafficTier}（改值请改仓库 scripts/production-charter.json）`)}
      </ProCard>
    </div>
  );
}

export default function OpsPage() {
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<{ phone: string }>();
  const [status, setStatus] = useState<OpsStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [settings, setSettings] = useState<{ value: string; updatedAt: string | null } | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [activeLog, setActiveLog] = useState<OpsLogName>('collab-health');

  // 状态只进页面时拉一次；不做轮询（本页没有任何 setInterval）
  useEffect(() => {
    fetchOpsStatus()
      .then((s) => { setStatus(s); })
      .catch((e: unknown) => { setStatusError((e as Error).message); });
  }, []);

  // 读取失败必须与「已加载的空值」区分：空串保存 = 停发 P0 短信，GET 瞬时失败不得放出保存按钮
  useEffect(() => {
    fetchOpsSettings()
      .then((s) => { setSettings(s); })
      .catch(() => { setSettingsError('收件号读取失败，刷新页面重试'); });
  }, []);

  const handleSave = async () => {
    const values = await form.validateFields().catch(() => null);
    if (values === null) return;
    setSaving(true);
    try {
      const saved = await saveOpsSettings(values.phone);
      setSettings(saved);
      form.setFieldsValue({ phone: saved.value });
      message.success('下一次巡检（最多 5 分钟）生效');
    } catch (e) { message.error((e as Error).message); }
    finally { setSaving(false); }
  };

  return (
    <PageContainer title="运维看板">
      <ProCard title="状态" headerBordered className="mb-4">
        {statusError !== null ? (
          <Typography.Text type="danger">{statusError}</Typography.Text>
        ) : status === null ? (
          <div className="flex justify-center p-8"><Spin /></div>
        ) : (
          <StatusCards status={status} />
        )}
      </ProCard>

      <ProCard title="只读配置（改道说明）" headerBordered className="mb-4">
        <Descriptions
          column={1}
          size="small"
          items={[
            { key: 'archive', label: 'archive_mode / archive_timeout / archive_command', children: '服务器上的 99-y7-pitr.conf，改完重启 PostgreSQL' },
            { key: 'cron', label: '三条 crontab 行', children: 'crontab，事故时按 Y7 工序摘除和装回' },
            { key: 'memory', label: 'MemoryMax', children: 'flowweb-pm2.service，daemon-reload 后重启 unit' },
            { key: 'tier', label: 'trafficTier', children: '仓库 scripts/production-charter.json，本批维持 dev-test' },
            { key: 'secrets', label: '备份口令 / 库连接串 / Redis 连接串 / 腾讯云密钥', children: '不出现在页面与接口里（仍在服务器 apps/api/.env）' },
          ]}
        />
      </ProCard>

      <ProCard title="日志" headerBordered className="mb-4">
        <Tabs
          activeKey={activeLog}
          onChange={(k) => { setActiveLog(k as OpsLogName); }}
          // 面板只在 activeKey 等于该标签时渲染：rc-tabs 15.4.0 默认把切走的面板留在 DOM（aria-hidden），
          // 不卸载会让三个「刷新」同时存在，且未激活面板也会各拉一次日志。
          items={LOG_TABS.map((t) => ({
            key: t.key,
            label: t.label,
            children: activeLog === t.key ? <LogPanel name={t.key} /> : null,
          }))}
        />
      </ProCard>

      <ProCard title="收件号（ALERT_SMS_TO）" headerBordered subTitle="P0 短信收件人；空串表示停发。" style={{ maxWidth: 760 }}>
        {settingsError !== null ? (
          <Typography.Text type="danger">{settingsError}</Typography.Text>
        ) : settings === null ? (
          <div className="flex justify-center p-8"><Spin /></div>
        ) : (
          <Form form={form} layout="inline" initialValues={{ phone: settings.value }} style={{ rowGap: 8 }}>
            <Form.Item
              label="收件号"
              name="phone"
              rules={[{ pattern: /^\+?[0-9]{6,20}$|^$/, message: '格式不对：6-20 位数字，可带 + 前缀；留空表示停发' }]}
            >
              <Input aria-label="收件号" placeholder="13900000000" style={{ width: 240 }} />
            </Form.Item>
            <Form.Item>
              <Button type="primary" autoInsertSpace={false} loading={saving} onClick={() => { void handleSave(); }}>保存</Button>
            </Form.Item>
            <Form.Item>
              <span className="text-xs opacity-60">
                {settings.updatedAt === null ? '未设置' : `更新于 ${new Date(settings.updatedAt).toLocaleString('zh-CN')}`}
              </span>
            </Form.Item>
          </Form>
        )}
      </ProCard>
    </PageContainer>
  );
}
