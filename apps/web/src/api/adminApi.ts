import { apiFetch } from './client';
import type { PresignResponse } from './storageApi';
import type {
  AnnouncementInfo, HomeBannerInfo,
  CreateAnnouncementDto, UpdateAnnouncementDto,
  CreateHomeBannerDto, UpdateHomeBannerDto,
} from '@flowweb/shared';

export interface NodeTypeData {
  id: string; name: string; key: string; description?: string; active: boolean;
}

export interface ModelData {
  id: string; nodeTypeId: string; name: string; provider: string; apiUrl: string;
  /** Y0b-2 T2：provider=adapter slug（moonshot/tencent/dashscope）；apiModelName=provider 侧模型 id；
   *  apiKey 供列表"外呼就绪"标记（Z117①——面向运维看密钥；明文下发安全债已登记） */
  apiModelName?: string | null;
  providerLabel?: string | null;
  apiKey?: string | null;
  sortOrder: number; recommended: boolean; active: boolean;
  resolutions: { id: string; label: string; width: number; height: number }[];
  durations: { id: string; label: string; seconds: number }[];
}

export interface PricingRuleData {
  id: string; nodeTypeId: string; modelId: string;
  resolutionId?: string; durationId?: string;
  creditCost: number; active: boolean;
  model?: { name: string };
  resolution?: { label: string };
  duration?: { label: string };
}

export async function fetchNodeTypes(): Promise<NodeTypeData[]> {
  return apiFetch('/admin/node-types');
}

export async function fetchModels(nodeTypeId: string): Promise<ModelData[]> {
  return apiFetch(`/admin/node-types/${nodeTypeId}/models`);
}

export async function createModel(nodeTypeId: string, data: any): Promise<ModelData> {
  return apiFetch(`/admin/node-types/${nodeTypeId}/models`, { method: 'POST', body: JSON.stringify(data) });
}

export async function updateModel(id: string, data: any): Promise<ModelData> {
  return apiFetch(`/admin/models/${id}`, { method: 'PUT', body: JSON.stringify(data) });
}

export async function toggleModel(id: string): Promise<ModelData> {
  return apiFetch(`/admin/models/${id}/toggle`, { method: 'POST' });
}

export async function deleteModel(id: string): Promise<void> {
  return apiFetch(`/admin/models/${id}`, { method: 'DELETE' });
}

export async function addResolution(modelId: string, data: { label: string; width: number; height: number }) {
  return apiFetch(`/admin/models/${modelId}/resolutions`, { method: 'POST', body: JSON.stringify(data) });
}

export async function addDuration(modelId: string, data: { label: string; seconds: number }) {
  return apiFetch(`/admin/models/${modelId}/durations`, { method: 'POST', body: JSON.stringify(data) });
}

export async function fetchPricingRules(nodeTypeId?: string, modelId?: string): Promise<PricingRuleData[]> {
  const params = new URLSearchParams();
  if (nodeTypeId) params.set('nodeTypeId', nodeTypeId);
  if (modelId) params.set('modelId', modelId);
  return apiFetch(`/admin/pricing-rules?${params}`);
}

export async function createPricingRule(data: any): Promise<PricingRuleData> {
  return apiFetch('/admin/pricing-rules', { method: 'POST', body: JSON.stringify(data) });
}

export async function deletePricingRule(id: string): Promise<void> {
  return apiFetch(`/admin/pricing-rules/${id}`, { method: 'DELETE' });
}

/** Y0b-5 T14：定价覆盖度巡检（后端判据与 check-pricing-coverage.mjs 同源表驱动）——admin 定价页
 *  红标数据源（浏览器拿不到 prometheus token，红标必须走 admin 端点）。 */
export interface PricingCoverageMissing {
  modelId: string | null;   // null=kind 级问题（outpaint/erase/redraw/lighting 四键）
  name: string;
  problem: string;
}
export interface PricingCoverage {
  ok: boolean;
  missing: PricingCoverageMissing[];
}
export async function fetchPricingCoverage(): Promise<PricingCoverage> {
  return apiFetch('/admin/pricing/coverage');
}

// ========== 参数配置 ==========

export interface SettingEntry {
  key: string;
  value: string;
}

export type SettingGroup = 'wechat_pay' | 'sms' | 'wechat_login';

/** 获取全部配置（按分组） */
export async function fetchAllSettings(): Promise<Record<SettingGroup, SettingEntry[]>> {
  return apiFetch('/admin/settings');
}

/** 获取指定分组的配置 */
export async function fetchSettingsByGroup(group: SettingGroup): Promise<SettingEntry[]> {
  return apiFetch(`/admin/settings/group?name=${group}`);
}

/** 批量保存配置 */
export async function saveSettings(entries: SettingEntry[]): Promise<void> {
  return apiFetch('/admin/settings', { method: 'PUT', body: JSON.stringify(entries) });
}

// ========== 首页配置 ==========

export async function fetchAnnouncements(): Promise<AnnouncementInfo[]> {
  return apiFetch('/admin/announcements');
}

export async function createAnnouncement(data: CreateAnnouncementDto): Promise<AnnouncementInfo> {
  return apiFetch('/admin/announcements', { method: 'POST', body: JSON.stringify(data) });
}

export async function updateAnnouncement(id: string, data: UpdateAnnouncementDto): Promise<AnnouncementInfo> {
  return apiFetch(`/admin/announcements/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
}

export async function deleteAnnouncement(id: string): Promise<void> {
  return apiFetch(`/admin/announcements/${id}`, { method: 'DELETE' });
}

export async function fetchHomeBanners(): Promise<HomeBannerInfo[]> {
  return apiFetch('/admin/home-banners');
}

export async function createHomeBanner(data: CreateHomeBannerDto): Promise<HomeBannerInfo> {
  return apiFetch('/admin/home-banners', { method: 'POST', body: JSON.stringify(data) });
}

export async function updateHomeBanner(id: string, data: UpdateHomeBannerDto): Promise<HomeBannerInfo> {
  return apiFetch(`/admin/home-banners/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
}

export async function deleteHomeBanner(id: string): Promise<void> {
  return apiFetch(`/admin/home-banners/${id}`, { method: 'DELETE' });
}

/** multipart 直传：不能走 apiFetch（硬编码 JSON Content-Type 会冲掉 boundary） */
export async function uploadHomeBannerImage(file: File): Promise<{ imageKey: string }> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await fetch('/api/admin/home-banners/upload', { method: 'POST', body: formData, credentials: 'include' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as { message?: string }).message || '上传失败');
  }
  const body = await res.json();
  return body.data ?? body;
}

// ===== 会员订阅管理（收敛自 SubscriptionTabs 裸 fetch，API 契约不变）=====
// AdminPlanRow 对齐 SubscriptionPlan schema（12 字段，无 seatLimit —— 那是 TeamPlan）
export interface AdminPlanRow {
  id: string; name: string; tier: 'basic' | 'pro' | 'max' | 'ultra';
  monthlyCredits: number; storageLimitBytes: number;
  priceMonthly: number; originalPriceMonthly: number;
  priceQuarterly: number; originalPriceQuarterly: number;
  priceAnnually: number; originalPriceAnnually: number;
  sort: number; isActive: boolean;
}
// 对齐 UserSubscription schema（status 小写枚举；无 startedAt/expiresAt）
export interface AdminSubscriptionRow {
  id: string; userId: string; planId: string;
  tier: string; period: string; status: 'active' | 'expired' | 'upgraded';
  paidAmount: number; totalCredits: number; consumedCredits: number;
  subscribedAt: string; currentPeriodStart: string; currentPeriodEnd: string; nextGrantDate: string;
  plan?: { name: string };
}
export type AdminSubscriptionPage = { items: AdminSubscriptionRow[]; total: number; page: number; pageSize: number };

export function fetchAdminPlans(): Promise<AdminPlanRow[]> {
  return apiFetch('/admin/subscription/plans');
}
export function createAdminPlan(data: Partial<AdminPlanRow>): Promise<AdminPlanRow> {
  return apiFetch('/admin/subscription/plans', { method: 'POST', body: JSON.stringify(data) });
}
export function updateAdminPlan(id: string, data: Partial<AdminPlanRow>): Promise<AdminPlanRow> {
  return apiFetch(`/admin/subscription/plans/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
}
export function fetchAdminSubscriptions(params: { page: number; pageSize: number }): Promise<AdminSubscriptionPage> {
  const q = new URLSearchParams({ page: String(params.page), pageSize: String(params.pageSize) });
  return apiFetch(`/admin/subscription/subscriptions?${q}`);
}
export function updateAdminSubscription(id: string, data: Partial<AdminSubscriptionRow>): Promise<AdminSubscriptionRow> {
  return apiFetch(`/admin/subscription/subscriptions/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
}
/** 作废（后端仅认 status==='expired'，其余静默忽略） */
export function cancelAdminSubscription(id: string): Promise<unknown> {
  return apiFetch(`/admin/subscription/subscriptions/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'expired' }) });
}
/** Y0b-2 T8（Z113）：Idempotency-Key 手势幂等——调用方传 key（CreditsPage 表单 useRef 铸造，
 *  失败/在飞保留复用、成功轮换——与 regenToken 同范式）；不传=合法重复面（Z9）维持兼容。 */
export function grantCredits(body: { userId: string; amount: number; creditType: 'regular' | 'subscription' }, idempotencyKey?: string): Promise<void> {
  return apiFetch('/admin/subscription/credits/grant', {
    method: 'POST',
    body: JSON.stringify(body),
    ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
  });
}

// ========== 视频作品管理（spec 2026-09-16 §4.2；C1-1：admin 路径不带 /api——先例 :29 fetchNodeTypes） ==========

export const adminVideoWorkApi = {
  // admin 路径不带 /api（adminApi.ts:29 先例 apiFetch('/admin/node-types')）；adminFetch 不存在，一律 apiFetch（C1-1）
  listWorks: (page = 1, pageSize = 20) => apiFetch(`/admin/video-works?page=${page}&pageSize=${pageSize}`),
  createWork: (data: unknown) => apiFetch('/admin/video-works', { method: 'POST', body: JSON.stringify(data) }),
  updateWork: (id: string, data: unknown) => apiFetch(`/admin/video-works/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteWork: (id: string) => apiFetch(`/admin/video-works/${id}`, { method: 'DELETE' }),
  presignVideo: (data: { fileName: string; fileSize: number; fileType: string }, signal?: AbortSignal): Promise<PresignResponse> =>
    apiFetch('/admin/video-works/presign-video', { method: 'POST', body: JSON.stringify(data), signal }),
  canvasCheck: (id: string): Promise<{ id: string; name: string; ownerName: string | null; updatedAt: string }> =>
    apiFetch(`/admin/video-works/canvas-check?id=${encodeURIComponent(id)}`),
  // 唯一例外：multipart 走裸 fetch 且必须带 /api（apiFetch 硬编码 JSON Content-Type 冲掉 boundary；C1-1，先例 adminApi.ts:133-144）
  uploadCover: async (file: File): Promise<{ key: string }> => {
    const fd = new FormData(); fd.append('file', file);
    const res = await fetch('/api/admin/video-works/upload-cover', { method: 'POST', body: fd, credentials: 'include' });
    // I-1 勘误：补 res.ok 检查（照抄 :133-144 先例被漏抄的错误半边）——否则错误信封 {code:-1,data:null} 走 body.data??body
    // 返回信封本身，key undefined + 调用点弹假成功
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { message?: string }).message || '上传失败');
    }
    const body = await res.json();
    return body.data ?? body;
  },
  listCategories: () => apiFetch('/admin/video-works/categories'),
  createCategory: (d: unknown) => apiFetch('/admin/video-works/categories', { method: 'POST', body: JSON.stringify(d) }),
  updateCategory: (id: string, d: unknown) => apiFetch(`/admin/video-works/categories/${id}`, { method: 'PUT', body: JSON.stringify(d) }),
  deleteCategory: (id: string) => apiFetch(`/admin/video-works/categories/${id}`, { method: 'DELETE' }),
  listTags: () => apiFetch('/admin/video-works/tags'),
  createTag: (d: unknown) => apiFetch('/admin/video-works/tags', { method: 'POST', body: JSON.stringify(d) }),
  updateTag: (id: string, d: unknown) => apiFetch(`/admin/video-works/tags/${id}`, { method: 'PUT', body: JSON.stringify(d) }),
  deleteTag: (id: string) => apiFetch(`/admin/video-works/tags/${id}`, { method: 'DELETE' }),
  getSettings: () => apiFetch('/admin/video-works/settings'),
  updateSettings: (d: unknown) => apiFetch('/admin/video-works/settings', { method: 'PUT', body: JSON.stringify(d) }),
};

// ========== 风格库管理（spec §6.2/D27；admin 路径不带 /api 先例 :194） ==========

export interface AdminStyleCategory { id: string; name: string; sortOrder: number; active: boolean; createdAt: string }
export interface AdminStyle {
  id: string; name: string; categoryId: string; coverKey: string; coverUrl?: string;
  authorName: string | null; isCommercial: boolean; promptText: string;
  sortOrder: number; active: boolean; usageCount: number;
  category?: { name: string };
}

export const adminStylesApi = {
  listCategories: (): Promise<AdminStyleCategory[]> => apiFetch('/admin/style-categories'),
  createCategory: (data: { name: string; sortOrder?: number; active?: boolean }) =>
    apiFetch('/admin/style-categories', { method: 'POST', body: JSON.stringify(data) }),
  updateCategory: (id: string, data: Partial<{ name: string; sortOrder: number; active: boolean }>) =>
    apiFetch(`/admin/style-categories/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteCategory: (id: string) => apiFetch(`/admin/style-categories/${id}`, { method: 'DELETE' }),
  listStyles: (q: { categoryId?: string; search?: string; page?: number; pageSize?: number }): Promise<{ items: AdminStyle[]; total: number }> => {
    const p = new URLSearchParams({ page: String(q.page ?? 1), pageSize: String(q.pageSize ?? 20) });
    if (q.categoryId) p.set('categoryId', q.categoryId);
    if (q.search) p.set('search', q.search);
    return apiFetch(`/admin/styles?${p.toString()}`);
  },
  createStyle: (data: Record<string, unknown>) =>
    apiFetch('/admin/styles', { method: 'POST', body: JSON.stringify(data) }),
  updateStyle: (id: string, data: Record<string, unknown>) =>
    apiFetch(`/admin/styles/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteStyle: (id: string) => apiFetch(`/admin/styles/${id}`, { method: 'DELETE' }),
};

/** multipart 直传（apiFetch JSON Content-Type 冲掉 boundary——:134 先例） */
export async function uploadStyleCover(file: File): Promise<{ key: string }> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await fetch('/api/admin/styles/upload-cover', { method: 'POST', body: formData, credentials: 'include' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as { message?: string }).message || '上传失败');
  }
  const body = await res.json();
  return body.data ?? body;
}

// ========== 运维看板（admin 路径不带 /api——:34 先例；四端点：status/logs/settings 读 + settings 写） ==========

/** 七块各自采集：单块失败只影响该块（error 固定三句之一，由 API 侧产出） */
export type OpsProbe<T> = { ok: true; value: T } | { ok: false; error: string };

export interface OpsStatus {
  health: OpsProbe<{ mtimeMs: number; ageSeconds: number }>;
  backups: OpsProbe<{ dailyMaxMtimeMs: number | null; baseMaxMtimeMs: number | null }>;
  disk: OpsProbe<{ usedPct: number }>;
  archive: OpsProbe<{ archiveMode: string; archiveTimeoutS: number; archiveCommand: string; failedCount: number; lastArchivedAtMs: number | null }>;
  process: OpsProbe<{ activeState: string; memoryMax: string }>;
  cron: OpsProbe<{ health: boolean; dump: boolean; base: boolean }>;
  charter: OpsProbe<{ trafficTier: string }>;
}

export type OpsLogName = 'collab-health' | 'pg-dump' | 'pg-basebackup';
export interface OpsLogResult { name: OpsLogName; content: string; missing: boolean; truncated: boolean; truncatedBy: 'bytes' | 'lines' | null }

export function fetchOpsStatus(): Promise<OpsStatus> {
  return apiFetch('/admin/ops/status');
}

export function fetchOpsLog(name: OpsLogName): Promise<OpsLogResult> {
  return apiFetch(`/admin/ops/logs?name=${encodeURIComponent(name)}`);
}

export function fetchOpsSettings(): Promise<{ value: string; updatedAt: string | null }> {
  return apiFetch('/admin/ops/settings');
}

export function saveOpsSettings(value: string): Promise<{ value: string; updatedAt: string }> {
  return apiFetch('/admin/ops/settings', { method: 'PUT', body: JSON.stringify({ key: 'ALERT_SMS_TO', value }) });
}
