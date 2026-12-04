import { Injectable, Inject } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { availableCredits } from '../team/team.util';
import { isExecutableNode } from './is-executable-node';
import { resolvePricingKey } from './pricing-input.util';
import { PricingResolverService } from './pricing-resolver.service';
import { executable } from './provider-adapters';

/** Y0b-1（E1）：逐节点定价快照——execute 的 claim 消费（预估=plan 同源，TOCTOU 消除）。
 *  五字段即 ClaimPricing 形状（pricing-resolver ResolvedPricing 的投影）。 */
export interface NodePlan {
  nodeId: string;
  pricingRuleId: string;
  modelId: string | null;
  resolutionId: string | null;
  durationId: string | null;
  creditCost: number;
}

/** 批 A：预校验失败结构化条目——错误码由分支位置决定（禁解析 errors[] 文本），供 execute 写节点投影。 */
export interface ValidationErrorEntry {
  nodeId: string;
  error: string;
  errorCode: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  /** 批 A：失败条目必填（成功为 []）——errors[] 保持纯字符串供受理端点 join 不动。 */
  errorEntries: ValidationErrorEntry[];
  totalCost: number;
  /** Y0b-1（E1）：节点解析成功即累计——余额不足档 plans 仍完整（用户恰恰这时最需要看构成）；
   *  仅节点解析错误档为部分集（解析失败的节点无 plan——execute 侧 PLAN_MISSING 显式 4xx 兜底）。 */
  plans: NodePlan[];
}

@Injectable()
export class ValidationService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PricingResolverService) private readonly resolver: PricingResolverService,
  ) {}

  async validateAll(nodes: any[], teamId: string, userId: string): Promise<ValidationResult> {
    const errors: string[] = [];
    const errorEntries: ValidationErrorEntry[] = [];
    let totalCost = 0;
    const plans: NodePlan[] = [];

    for (const node of nodes) {
      if (!isExecutableNode(node)) continue;
      // Y0b-1（E48/E49/Z20/Z21/Z28）：textInput 不再跳过（totalCost 曾系统性少算 text）；
      // 全四键单源 resolvePricingKey（label→id 归一化禁回退；video duration 维预检=实扣同键——
      // 旧实现两形状分叉：预检随机命中 10/18/25、实扣 ?? 0=免费）
      try {
        const key = await resolvePricingKey(this.prisma, node);
        // Y0b-2（Z101）selectable 预检：节点引用模型 !executable（停用/无 adapter/无 apiModelName）
        // ⇒ MODEL_NOT_AVAILABLE——claim 前零冻结零 attempts，且不进定价解析（错误面单义）。
        // executable 无密钥维度（CI 零密钥下可售照跑）；缺密钥属运维故障由 Z93 拒启兜底。
        if (key.modelId) {
          const m = await this.prisma.aIModel.findUnique({ where: { id: key.modelId } });
          if (!m || !executable(m)) {
            const msg = `节点 ${node.id}: MODEL_NOT_AVAILABLE（模型 ${key.modelId} 已停用或无外呼实现——不可售）`;
            errors.push(msg);
            errorEntries.push({ nodeId: node.id, error: msg, errorCode: 'MODEL_NOT_AVAILABLE' });
            continue;
          }
        }
        const r = key.modelId
          ? await this.resolver.resolve({ modelId: key.modelId, resolutionId: key.resolutionId, durationId: key.durationId })
          : await this.resolver.resolveByNodeTypeKey(key.pricingKey!);
        totalCost += r.creditCost;
        plans.push({
          nodeId: node.id, pricingRuleId: r.pricingRuleId, modelId: r.modelId,
          resolutionId: r.resolutionId, durationId: r.durationId, creditCost: r.creditCost,
        });
      } catch (e: any) {
        const msg = `节点 ${node.id}: ${e.message}`;
        errors.push(msg);
        // 批 A：BusinessException.errorCode 即字段名（MODEL_NOT_SELECTED 由此进入条目）
        errorEntries.push({ nodeId: node.id, error: msg, errorCode: e?.errorCode ?? 'VALIDATION_FAILED' });
      }
    }

    if (errors.length > 0) return { valid: false, errors, errorEntries, totalCost: 0, plans };

    // 校验口径与 teamCredit.consume 一致：credits + subscriptionCredits（quota 以 consume 为准，不预校验）
    const balance = await this.prisma.teamBalance.findUnique({ where: { teamId } });
    const available = availableCredits(balance ?? { credits: 0, subscriptionCredits: 0 });
    if (available < totalCost) {
      const msg = `余额不足: 需要 ${totalCost} 积分，当前 ${available} 积分`;
      return {
        valid: false,
        errors: [msg],
        // 批 A：码来自分支位置（不解析文本）——覆盖 plans 全集（含上游可执行节点）
        errorEntries: plans.map((p) => ({ nodeId: p.nodeId, error: msg, errorCode: 'CREDIT_INSUFFICIENT' })),
        totalCost,
        plans, // 余额不足档 plans 照常累计非 []（三轮 M2——构成可见性）
      };
    }

    return { valid: true, errors: [], errorEntries: [], totalCost, plans };
  }
}
