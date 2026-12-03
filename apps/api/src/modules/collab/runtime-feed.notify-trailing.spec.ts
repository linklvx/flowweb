// apps/api/src/modules/collab/runtime-feed.notify-trailing.spec.ts
// feed-hint 通知尾沿节流（gate-collab S3 3b 根修）。修前=前沿丢弃：窗口内到达的 notifyProject
// 直接 return 无补发——S3 实证：节点 1 error 通知 :54.731 后节点 2 loading 事件 :55.122 落窗
// （间隔 391ms<1s）被整条丢弃，B 端 trace 在 :54.734 拉取后 30s 零增量请求、直到节点 2 error
// 通知（窗外）:56.751 才追平，「生成中」从未可见（expectNodeLoading 30s 红）。
// 修后=尾沿合并补发：窗内到达不丢，标记 pending，窗口到期补发一次（取补发时刻 latestFeedSeq
// ——窗口内多事件天然合并为一次水位）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaService } from '../../prisma/prisma.service';
import { RuntimeFeedService } from './runtime-feed.service';

const prisma = {} as unknown as PrismaService;

describe('feed-hint 通知尾沿节流：窗内到达不丢，窗到期补发一次', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('窗内第二次通知不立即扇出（前沿节流维持）且窗口到期后恰补发一次', async () => {
    const seqs: bigint[] = [1n];
    const sink = vi.fn();
    const feed = new RuntimeFeedService(prisma);
    feed.setNotifySink(sink);
    vi.spyOn(feed as unknown as { latestFeedSeq: () => Promise<bigint> }, 'latestFeedSeq')
      .mockImplementation(async () => seqs[seqs.length - 1]);

    feed.notifyProject('p1');                 // 前沿：立即扇出 seq=1
    await vi.advanceTimersByTimeAsync(400);  // 前沿 async 链路（latestFeedSeq.then→sink）排空
    expect(sink).toHaveBeenCalledTimes(1);

    seqs.push(3n);
    feed.notifyProject('p1');                 // 距前沿 400ms<1s：窗内——修前整条丢弃
    await vi.advanceTimersByTimeAsync(100);
    expect(sink).toHaveBeenCalledTimes(1);     // 窗内不扇出（合并窗语义维持）

    await vi.advanceTimersByTimeAsync(500);   // 前沿起 1s 窗到期
    await vi.advanceTimersByTimeAsync(50);     // 补发链路排空（latestFeedSeq.then→sink）
    expect(sink).toHaveBeenCalledTimes(2);     // 补发恰一次（修前=1 次即红）
    expect(sink).toHaveBeenLastCalledWith('p1', '{"type":"feed-hint","latestFeedSeq":"3"}');   // 补发取到期时刻水位——窗内两事件合并
  });

  it('窗到期补发后，下一通知重新起窗（前沿+新尾沿）', async () => {
    const sink = vi.fn();
    const feed = new RuntimeFeedService(prisma);
    feed.setNotifySink(sink);
    vi.spyOn(feed as unknown as { latestFeedSeq: () => Promise<bigint> }, 'latestFeedSeq')
      .mockImplementation(async () => 7n);

    feed.notifyProject('p1');
    await vi.advanceTimersByTimeAsync(400);
    feed.notifyProject('p1');                  // 窗内——挂起补发
    await vi.advanceTimersByTimeAsync(700);    // 窗到期+补发
    expect(sink).toHaveBeenCalledTimes(2);

    feed.notifyProject('p1');                  // 补发后新前沿（不再被旧窗吞）
    await vi.advanceTimersByTimeAsync(400);
    expect(sink).toHaveBeenCalledTimes(3);
  });

  it('窗内无新通知则无补发（尾沿只在有 pending 时触发）', async () => {
    const sink = vi.fn();
    const feed = new RuntimeFeedService(prisma);
    feed.setNotifySink(sink);
    vi.spyOn(feed as unknown as { latestFeedSeq: () => Promise<bigint> }, 'latestFeedSeq')
      .mockImplementation(async () => 1n);

    feed.notifyProject('p1');
    await vi.advanceTimersByTimeAsync(400);
    await vi.advanceTimersByTimeAsync(1_500);  // 远超窗——无 pending 无补发
    expect(sink).toHaveBeenCalledTimes(1);
  });

  it('不同项目互不节流（per-project 窗独立）', async () => {
    const sink = vi.fn();
    const feed = new RuntimeFeedService(prisma);
    feed.setNotifySink(sink);
    vi.spyOn(feed as unknown as { latestFeedSeq: () => Promise<bigint> }, 'latestFeedSeq')
      .mockImplementation(async () => 2n);

    feed.notifyProject('p1');
    await vi.advanceTimersByTimeAsync(400);
    feed.notifyProject('p2');                 // 另一项目——不落 p1 的窗
    await vi.advanceTimersByTimeAsync(400);
    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenNthCalledWith(1, 'p1', expect.any(String));
    expect(sink).toHaveBeenNthCalledWith(2, 'p2', expect.any(String));
  });
});
