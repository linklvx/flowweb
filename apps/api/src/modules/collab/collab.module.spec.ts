// apps/api/src/modules/collab/collab.module.spec.ts
// Y0c T34（Z45③）：COLLAB_* 装配惰性化——useValue（模块加载期求值，先于 dotenv→
// validateEnv 写回=Z79 违规面）⇒ useFactory（DI 解析期=NestFactory.create 时求值，恒在
// main.ts validateEnv 之后⇒写回等价成立）。
// TD-32/C2 T16：COLLAB_PORT 锚由源码文本改**行为断言**（provider useFactory 调用期解析——
// 0 保留/blank 回退/非法 fail-fast 三档直接驱动工厂，不再依赖源码形态匹配）。
import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { CollabModule } from './collab.module';
import { CollabReadyController } from './collab-ready.controller';
import { CollabDocController } from './collab-doc.controller';
import { CollabReadController } from './collab-read.controller';
import { CollabWriteController } from './collab-write.controller';
import { TelemetryController } from './telemetry.controller';
import { CollabMediaController } from './collab-media.controller';
import { RuntimeFeedController } from './runtime-feed.controller';
import { CollabRecoveryImportController } from './collab-recovery-import.controller';
import { CollabBindingController } from './collab-binding.controller';
import { CollabRecoveryAcceptController } from './collab-recovery-accept.controller';
import { CollabCanvasReadController } from './collab-canvas-read.controller';
import { CollabMaintenanceController } from './collab-maintenance.controller';
import { CollabRestoreController } from './collab-restore.controller';

type ProviderEntry = { provide?: unknown; useFactory?: () => unknown };
const providers = (Reflect.getMetadata('providers', CollabModule) ?? []) as ProviderEntry[];
const factoryOf = (token: string): (() => unknown) | undefined =>
  providers.find((p) => p.provide === token)?.useFactory;

describe('批 A：collab @Module controllers 清单（精确数组——缺失/冗余/换序都红）', () => {
  it('controllers 清单与 @Module 装饰器实参逐项相等', () => {
    const controllers = Reflect.getMetadata('controllers', CollabModule) as unknown[];
    expect(controllers).toEqual([
      CollabReadyController, CollabDocController, CollabReadController, CollabWriteController,
      TelemetryController, CollabMediaController, RuntimeFeedController, CollabRecoveryImportController,
      CollabBindingController, CollabRecoveryAcceptController, CollabCanvasReadController,
      CollabMaintenanceController, CollabRestoreController,
    ]);
  });
});

describe('T34（Z45③）/TD-32 T16：collab 装配 useFactory 惰性化（行为断言）', () => {
  it('COLLAB_PORT useFactory：调用期解析——0 保留/blank 回退 3001/显式值透传/非法 fail-fast', () => {
    const f = factoryOf('COLLAB_PORT');
    expect(typeof f).toBe('function');
    const old = process.env.COLLAB_PORT;
    try {
      process.env.COLLAB_PORT = '0';
      expect(f!()).toBe(0);
      process.env.COLLAB_PORT = '31001';
      expect(f!()).toBe(31001);
      process.env.COLLAB_PORT = '';
      expect(f!()).toBe(3001);
      delete process.env.COLLAB_PORT;
      expect(f!()).toBe(3001);
      process.env.COLLAB_PORT = '0x10';
      expect(() => f!()).toThrow(/非法/);
    } finally {
      if (old === undefined) delete process.env.COLLAB_PORT;
      else process.env.COLLAB_PORT = old;
    }
  });

  it('COLLAB_DEBOUNCE/COLLAB_TIMEOUT 仍 useFactory（Z45③ 形态保持）', () => {
    expect(typeof factoryOf('COLLAB_DEBOUNCE')).toBe('function');
    expect(typeof factoryOf('COLLAB_TIMEOUT')).toBe('function');
  });
});
