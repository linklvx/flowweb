// apps/api/src/modules/collab/collab-feed-hint-broadcast.spec.ts
// feed-hint 扇出面（T22 通知通道尾段）。Hocuspocus 4.8 的 Document.connections 是
// Map<Connection, { clients }>——**以连接对象为键**；按 values() 遍历拿到的是 { clients } 包装，
// 其上 sendStateless 恒 undefined，可选调用静默无操作=广播零字节。gate-collab S3 实证：sink 接线
// 之后 B 端仍只靠 10s 心跳追平（trace：job 启动后无任何 events?after= 增量请求）。
import { describe, it, expect, vi } from 'vitest';
import { CollabGateway } from './collab.gateway';

const PAYLOAD = '{"type":"feed-hint","latestFeedSeq":"1"}';

/** 按 Hocuspocus 4.8 addConnection 的真实形态建 doc（连接对象为键、值为 { clients }） */
function docWith(...sendStateless: Array<() => void>) {
  const connections = new Map<unknown, { clients: Set<number> }>();
  for (const send of sendStateless) connections.set({ sendStateless: send }, { clients: new Set<number>() });
  return { connections, getConnections: () => [...connections.keys()] };
}

function broadcast(doc: unknown, projectId = 'p1'): void {
  const name = `project:${projectId}`;
  const fakeGateway = {
    server: { hocuspocus: { documents: new Map([[name, doc]]) } },
    docRegistry: { liveDocName: (pid: string) => `project:${pid}` },
  };
  Reflect.apply(
    CollabGateway.prototype.broadcastStatelessToProject,
    fakeGateway as unknown as CollabGateway,
    [projectId, PAYLOAD],
  );
}

describe('feed-hint 广播：per-doc 全连接各收一次载荷', () => {
  it('连接表为 Map<Connection,{clients}> 时每条连接的 sendStateless 恰被调用一次', () => {
    const a = vi.fn();
    const b = vi.fn();
    broadcast(docWith(a, b));
    expect(a).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenCalledWith(PAYLOAD);
    expect(b).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledWith(PAYLOAD);
  });

  it('已断连接抛错不阻断余连接扇出', () => {
    const broken = vi.fn(() => { throw new Error('socket closed'); });
    const ok = vi.fn();
    broadcast(docWith(broken, ok));
    expect(ok).toHaveBeenCalledTimes(1);
    expect(ok).toHaveBeenCalledWith(PAYLOAD);
  });

  it('doc 未驻留（无连接）静默返回', () => {
    expect(() => broadcast(undefined)).not.toThrow();
  });
});
