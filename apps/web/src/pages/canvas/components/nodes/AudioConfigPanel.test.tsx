import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { AudioConfigPanel } from './AudioConfigPanel';

// Mock @xyflow/react for useViewport
vi.mock('@xyflow/react', () => ({
  useViewport: () => ({ x: 0, y: 0, zoom: 1 }),
  Handle: () => null,
  Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
}));

// Mock stores
const mockUpdateConfig = vi.fn();
let mockNodeData: any = {
  model: 'audio-model-1',
  prompt: '',   // Y1c T15：content:string 同卡迁 prompt（Y.Text 域）
  status: 'idle',
};
// 批 A：exec 投影夹具（buildState 每次读新值——用例内改 Map 即生效）
let mockExecStatus = new Map();

vi.mock('@/stores/nodeStore', async (importOriginal) => {
  // Y1c T1：spread 真模块（生产源现引 NODE_TYPES 常量——mock 面保持原覆写）
  const real = await importOriginal<typeof import('@/stores/nodeStore')>();
  const buildState = () => ({
    nodes: {
      a1: { id: 'a1', type: 'audioGen', position: { x: 0, y: 0 }, data: mockNodeData },
      img1: { id: 'img1', type: 'imageGen', position: { x: 100, y: 0 }, data: { model: 'sdxl' } },
    },
    updateConfig: mockUpdateConfig,
    setStatus: vi.fn(),
    applyNodeDataPatch: vi.fn(), // 批2-2：面板内容写收口 wrapper（mock 面）
    execStatus: mockExecStatus,
  });
  return {
    ...real,
    useNodeStore: Object.assign(
      vi.fn((selector?: any) => {
        const state = buildState();
        if (typeof selector === 'function') return selector(state);
        return state;
      }),
      {
        getState: () => buildState(),
        setState: vi.fn(),
      },
    ),
  };
});

// Y0b-2 T7：canExecute 硬态夹具——组件订阅 useCanvasStore(canExecute)（须可调用+硬态字段，缺省=断连态禁执行）
vi.mock('@/stores/canvasStore', () => {
  const state = {
    hydration: 'ready' as const, collabReadOnly: false, wsAuthNotice: null,
    connStatus: 'connected' as const, writeFrozen: false,
    nodes: [], edges: [], projectId: 'real-pid',
  };
  const useCanvasStore: any = (selector?: any) => (typeof selector === 'function' ? selector(state) : state);
  useCanvasStore.getState = () => state;
  return { useCanvasStore };
});

const { mockEnqueueWorkflow } = vi.hoisted(() => ({
  mockEnqueueWorkflow: vi.fn().mockResolvedValue({ jobId: 'job-1' })
}));

vi.mock('@/api/executionApi', () => ({
  enqueueWorkflow: mockEnqueueWorkflow,
}));

describe('AudioConfigPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecStatus = new Map();
    mockNodeData = {
      model: 'audio-model-1',
      prompt: '',   // Y1c T15：content→prompt 迁移
      status: 'idle',
    };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no fetch in test'));
  });

  // ─── Basic render ───

  it('renders textarea for prompt input', () => {
    render(<AudioConfigPanel nodeId="a1" />);
    const textarea = document.querySelector('textarea');
    expect(textarea).toBeTruthy();
  });

  it('renders maximize button', () => {
    render(<AudioConfigPanel nodeId="a1" />);
    expect(screen.getByTestId('canvas-node-audio-config-panel-maximize-button')).toBeTruthy();
  });

  it('renders audio model select button', () => {
    render(<AudioConfigPanel nodeId="a1" />);
    expect(screen.getByTestId('canvas-node-audio-model-select')).toBeTruthy();
  });

  it('renders voice input button', () => {
    const { container } = render(<AudioConfigPanel nodeId="a1" />);
    expect(container.querySelector('[aria-label="语音输入"]')).toBeInTheDocument();
  });

  it('renders credits display', () => {
    const { container } = render(<AudioConfigPanel nodeId="a1" />);
    expect(container.querySelector('.min-w-5.text-center')).toBeTruthy();
  });

  it('renders generate button', () => {
    const { container } = render(<AudioConfigPanel nodeId="a1" />);
    expect(container.querySelector('button[class*="bg-[var(--canvas-controls-bg)]"]')).toBeTruthy();
  });

  // ─── Maximize behavior ───

  it('maximize button toggles data-state', () => {
    render(<AudioConfigPanel nodeId="a1" />);
    const btn = screen.getByTestId('canvas-node-audio-config-panel-maximize-button');
    expect(btn.getAttribute('data-state')).toBe('closed');
    fireEvent.click(btn);
    expect(btn.getAttribute('data-state')).toBe('open');
    fireEvent.click(btn);
    expect(btn.getAttribute('data-state')).toBe('closed');
  });

  // ─── Panel height toggle ───

  it('should have default height class h-[140px]', () => {
    const { container } = render(<AudioConfigPanel nodeId="a1" />);
    const panel = container.firstElementChild as HTMLElement;
    expect(panel.className).toContain('h-[140px]');
  });

  it('should change to h-[350px] after maximizing', () => {
    const { container } = render(<AudioConfigPanel nodeId="a1" />);
    fireEvent.click(screen.getByTestId('canvas-node-audio-config-panel-maximize-button'));
    const panel = container.firstElementChild as HTMLElement;
    expect(panel.className).toContain('h-[350px]');
  });

  // ─── No thumbnail bar ───

  it('should NOT render thumbnail bar (audio has no image upload)', () => {
    render(<AudioConfigPanel nodeId="a1" />);
    expect(screen.queryByTestId('thumbnail-bar')).not.toBeInTheDocument();
  });

  // ─── Type guard ───

  it('returns null when node not in store', () => {
    const { container } = render(<AudioConfigPanel nodeId="nonexistent" />);
    expect(container.innerHTML).toBe('');
  });

  it('returns null when node type is imageGen (not audioGen)', () => {
    const { container } = render(<AudioConfigPanel nodeId="img1" />);
    expect(container.innerHTML).toBe('');
  });

  // ─── Divider ───

  it('should render divider between model selector and right-side group', () => {
    const { container } = render(<AudioConfigPanel nodeId="a1" />);
    const dividers = container.querySelectorAll('.w-px.h-4');
    expect(dividers.length).toBeGreaterThanOrEqual(1);
  });

  // ─── Generate: flush before enqueue ───

  it('Task15：直接 enqueue（server doc 实时持久化，无 flush）', async () => {
    const order: string[] = [];
        mockEnqueueWorkflow.mockImplementationOnce(async () => { order.push('enqueue'); return { jobId: 'j1' }; });
    const { container } = render(<AudioConfigPanel nodeId="a1" />);
    fireEvent.change(container.querySelector('textarea')!, { target: { value: 'hello audio' } });
    const buttons = container.querySelectorAll('button');
    fireEvent.click(buttons[buttons.length - 1]);

    await act(async () => {});
    expect(mockEnqueueWorkflow).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'real-pid' }));
    expect(order).toEqual(['enqueue']);
  });
  it('批 A：MODEL_NOT_SELECTED 投影 → alert 显示封闭句 + 按钮 title/aria-label 为「重试」', () => {
    mockExecStatus.set('a1', {
      status: 'error',
      errorCode: 'MODEL_NOT_SELECTED',
      error: '请先选择模型',
      attempts: 0,
      rearmable: false,
    });
    render(<AudioConfigPanel nodeId="a1" />);
    expect(screen.getByRole('alert').textContent).toBe('请先选择模型');
    expect(screen.getByTitle('重试')).toBeTruthy();
  });

});
