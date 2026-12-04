// scripts/check-paid-queue-attempts.test.mjs —— 批 A：付费队列 attempts:1 门禁的 fixture 测试。
// 纯函数式：传虚拟文件表，不起 Redis、不读真实仓库。CLI 侧才读真实仓库（同一导出函数）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkPaidQueueAttempts } from './check-paid-queue-attempts.mjs';

/** 最小文件表构造：presence 名单 + 队列常量 + options 常量 + 被测 module。 */
const files = ({ presence = '', constants = '', options = '', modules = {} } = {}) => ({
  'apps/api/src/modules/worker-presence/worker-presence.service.ts': presence,
  'apps/api/src/config/queue.constants.ts': constants,
  'apps/api/src/modules/execution/execution.queue-options.ts': options,
  ...modules,
});

const PRESENCE = `export const PAID_QUEUE_NAMES = [QUEUE_NAMES.EXECUTION, QUEUE_NAMES.AI_IMAGE_EDIT] as const;`;
const CONSTANTS = `export const QUEUE_NAMES = { EXECUTION: 'execution', AI_IMAGE_EDIT: 'ai-image-edit' } as const;`;

describe('批 A：check-paid-queue-attempts（付费队列每一处 registerQueue 都要 attempts:1）', () => {
  it('正控：标识符 name 解到 execution，展开 EXECUTION_JOB_OPTIONS（attempts:1）；旁路非付费队列 attempts:3 不报', () => {
    const res = checkPaidQueueAttempts(files({
      presence: PRESENCE,
      constants: CONSTANTS,
      options: `export const EXECUTION_JOB_OPTIONS = { attempts: 1 } as const;`,
      modules: {
        'apps/api/src/modules/execution/execution-core.module.ts': `
import { EXECUTION_JOB_OPTIONS } from './execution.queue-options';
import { EXECUTION_QUEUE_NAME } from './execution.constants';
@Module({ imports: [
  BullModule.registerQueue({ name: EXECUTION_QUEUE_NAME, defaultJobOptions: { ...EXECUTION_JOB_OPTIONS } }),
  BullModule.registerQueue({ name: 'banner-cleanup' }),
] }) export class M {}
`,
        'apps/api/src/modules/execution/execution.constants.ts': `export const EXECUTION_QUEUE_NAME = QUEUE_NAMES.EXECUTION;`,
      },
    }));
    assert.equal(res.exitCode, 0, JSON.stringify(res.violations));
  });

  it('负控①：付费队列 defaultJobOptions 缺省 → 违规', () => {
    const res = checkPaidQueueAttempts(files({
      presence: PRESENCE, constants: CONSTANTS,
      modules: { 'apps/api/src/modules/execution/x.module.ts': `BullModule.registerQueue({ name: 'execution' });` },
    }));
    assert.equal(res.exitCode, 1);
    assert.ok(res.violations.some((v) => v.includes('execution')));
  });

  it('负控②：付费队列 attempts:3 → 违规', () => {
    const res = checkPaidQueueAttempts(files({
      presence: PRESENCE, constants: CONSTANTS,
      modules: { 'apps/api/src/modules/execution/x.module.ts': `BullModule.registerQueue({ name: 'execution', defaultJobOptions: { attempts: 3 } });` },
    }));
    assert.equal(res.exitCode, 1);
  });

  it('负控③：展开的常量文件是 attempts:3 → 违规（不许因为写了常量名就放行）', () => {
    const res = checkPaidQueueAttempts(files({
      presence: PRESENCE, constants: CONSTANTS,
      options: `export const EXECUTION_JOB_OPTIONS = { attempts: 3 } as const;`,
      modules: {
        'apps/api/src/modules/execution/x.module.ts': `
import { EXECUTION_JOB_OPTIONS } from './execution.queue-options';
BullModule.registerQueue({ name: 'execution', defaultJobOptions: { ...EXECUTION_JOB_OPTIONS } });
`,
      },
    }));
    assert.equal(res.exitCode, 1);
  });

  it('负控④：registerQueue(非付费对象, 付费对象) 第二实参缺 attempts → 违规（只扫第一实参会假绿）', () => {
    const res = checkPaidQueueAttempts(files({
      presence: PRESENCE, constants: CONSTANTS,
      modules: {
        'apps/api/src/modules/worker-presence/worker-presence.module.ts': `
BullModule.registerQueue({ name: 'banner-cleanup' }, { name: 'ai-image-edit' });
`,
      },
    }));
    assert.equal(res.exitCode, 1);
    assert.ok(res.violations.some((v) => v.includes('ai-image-edit')));
  });

  it('负控⑤：名单派生——fixture 的 PAID_QUEUE_NAMES 多一个名字，对应注册缺 attempts → 违规', () => {
    const presence = `export const PAID_QUEUE_NAMES = [QUEUE_NAMES.EXECUTION, QUEUE_NAMES.AI_IMAGE_EDIT, QUEUE_NAMES.BANNER_CLEANUP] as const;`;
    const constants = `export const QUEUE_NAMES = { EXECUTION: 'execution', AI_IMAGE_EDIT: 'ai-image-edit', BANNER_CLEANUP: 'banner-cleanup' } as const;`;
    const res = checkPaidQueueAttempts(files({
      presence, constants,
      modules: { 'apps/api/src/modules/subscription/x.module.ts': `BullModule.registerQueue({ name: QUEUE_NAMES.BANNER_CLEANUP });` },
    }));
    assert.equal(res.exitCode, 1);
    assert.ok(res.violations.some((v) => v.includes('banner-cleanup')));
  });

  it('结构档：名字解不出 → 退出码 2', () => {
    const res = checkPaidQueueAttempts(files({
      presence: PRESENCE, constants: CONSTANTS,
      modules: { 'apps/api/src/modules/execution/x.module.ts': `BullModule.registerQueue({ name: unknownConst });` },
    }));
    assert.equal(res.exitCode, 2);
  });
});
