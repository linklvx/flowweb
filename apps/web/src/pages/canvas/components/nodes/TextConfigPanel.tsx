import { memo, useCallback, useState, useEffect, useRef } from 'react';
import { useRemoteTextareaResync, attachImeCompositionMark } from './useRemoteTextareaResync';
import { useViewport } from '@xyflow/react';
import { useNodeStore } from '@/stores/nodeStore';
import { selectExecStatus, selectExecEntry } from '@/stores/execStatusView';
import { retryLabelOf } from './config-panel/retryLabel';
import { execErrorText } from './config-panel/execErrorText';
import { useCanvasStore } from '@/stores/canvasStore';
import { canExecute } from '@/stores/syncStatus';
import { enqueueWorkflow } from '@/api/executionApi';
import { gestureToken, storedToken, rotateToken, markGestureConsumed, restoreRotatedToken, isGestureConsumed } from '@/utils/regen-token';

interface ModelInfo {
  id: string; name: string;
}

interface Props {
  nodeId: string;
}

function TextConfigPanelComponent({ nodeId }: Props) {
  const nodeData = useNodeStore((s) => s.nodes[nodeId]?.data) as any;
  // Y2 B3：setStatus 取用删——data.status 禁键；入队中=既有本地 executing 态，HTTP 失败=本地 submitError 态
  // Y0b-2 T6（Z79）：投影单源——status 三态/entry 轮换判据（ImageConfigPanel 同型）
  const status = useNodeStore((s) => selectExecStatus(s, nodeId));
  const entry = useNodeStore((s) => selectExecEntry(s, nodeId));
  const { zoom } = useViewport();
  // Y0b-2 T7：canExecute 硬态（断连/只读/冻结禁执行——selector 布尔化只在翻转时重渲）
  const canExec = useCanvasStore(canExecute);

  const [models, setModels] = useState<ModelInfo[]>([]);
  const [creditCost, setCreditCost] = useState<number>(0);
  const [executing, setExecuting] = useState(false);
  // Y2 B3：入队 HTTP 失败的本地即时提示态（data.status 禁写后 error 兜底归本地）
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Y1c T15：prompt=Y.Map{text:Y.Text} 迁移——ns/读模型形态={text:string}
  const [prompt, setPrompt] = useState(() => nodeData?.prompt?.text ?? '');
  const [listening, setListening] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const recognitionRef = useRef<any>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Q-I-3(b)：IME 组段标记（重同步让位面——useRemoteTextareaResync 消费）
  useEffect(() => attachImeCompositionMark(textareaRef), [textareaRef]);
  // Y1c T16 挂账#2（Q-I-3 裁定 b）：远端 prompt.text 变更（非聚焦/非 IME）重同步本地 state
  //——消灭 mount-once 陈旧基线；残余=聚焦中并发（登记——见 useRemoteTextareaResync 头注）
  const docPromptText = useNodeStore((s) => ((s.nodes[nodeId]?.data as { prompt?: { text?: string } } | undefined)?.prompt?.text) ?? '');
  useRemoteTextareaResync(docPromptText, setPrompt, textareaRef);
  const promptRef = useRef(prompt);
  promptRef.current = prompt; // Keep ref in sync for recognition callback
  const model = nodeData?.model ?? '';

  // Y0b-2 T6（Z95 轮换）：投影 done 或 error∧rearmable:false ⇒ 丢弃持有（判据单源=doc 投影）
  // Y3 Task4（v3.1 合同二）：有 execSeq 的终态必传（同 execSeq 只轮换一次+更小忽略）；无 execSeq 维持旧形态
  // Y3 清理批（Ruling 5——restore 接线迁本 effect）：终态档→rotateToken（真轮换清消费标记在彼内）；
  // 非终态档→restoreRotatedToken 携槽上值+消费标记读取（回滚三条件按 regen-token API 原样判）——两档互斥。
  useEffect(() => {
    const pid = useCanvasStore.getState().projectId;
    if (!pid) return;
    if (entry?.status === 'done' || (entry?.status === 'error' && entry.rearmable === false)) {
      rotateToken(pid, nodeId, entry.execSeq);
    } else if (entry?.status !== undefined) {
      restoreRotatedToken(pid, nodeId, {
        status: entry.status,
        ...(entry.rearmable !== undefined ? { rearmable: entry.rearmable } : {}),
        ...(entry.execSeq !== undefined ? { execSeq: entry.execSeq } : {}),
        tokenConsumed: isGestureConsumed(pid, nodeId),
      });
    }
  }, [entry?.status, entry?.rearmable, entry?.execSeq, nodeId]);
  const selectedModel = models.find((m) => m.id === model);

  // Close model dropdown on outside click
  useEffect(() => {
    if (!modelOpen) return;
    const handler = (e: MouseEvent) => setModelOpen(false);
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [modelOpen]);

  // Prevent wheel events on textarea from bubbling to React Flow canvas
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => { e.stopPropagation(); };
    el.addEventListener('wheel', onWheel);
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Load text models
  useEffect(() => {
    fetch('/api/node-types/text/models')
      .then(r => r.json())
      .then(json => {
        if (json.code === 0) {
          const list: ModelInfo[] = json.data;
          setModels(list);
          if (!nodeData?.model && list.length > 0) {
            // 批2-2：收口 wrapper（readOnly 早退——输入不落 store）
            useNodeStore.getState().applyNodeDataPatch(nodeId, { model: list[0].id });
          }
        }
      })
      .catch(() => {});
  }, []);

  // Calculate price
  const updatePrice = useCallback(async (modelId: string) => {
    try {
      const res = await fetch(`/api/pricing/calculate?modelId=${modelId}`);
      const json = await res.json();
      if (json.code === 0) setCreditCost(json.data);
    } catch { setCreditCost(0); }
  }, []);

  useEffect(() => {
    if (model) updatePrice(model);
  }, [model]);

  const handleModelSelect = useCallback(
    (modelId: string) => {
      // 批2-2：收口 wrapper（readOnly 早退——输入不落 store）
      useNodeStore.getState().applyNodeDataPatch(nodeId, { model: modelId });
      updatePrice(modelId);
      setModelOpen(false);
    },
    [nodeId, updatePrice],
  );

  // Voice input via Web Speech API
  const toggleVoice = useCallback(() => {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) return;

    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }

    const originalPrompt = promptRef.current; // Capture base text before voice input
    const recognition = new SpeechRecognition();
    recognition.lang = 'zh-CN';
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.addEventListener('result', (event: any) => {
      // Rebuild full transcript from ALL results
      let transcript = '';
      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        if (result && result[0]) {
          transcript += result[0].transcript;
        }
      }
      setPrompt(originalPrompt + transcript);
    });

    recognition.addEventListener('error', () => {
      setListening(false);
    });

    recognition.addEventListener('end', () => {
      setListening(false);
    });

    recognitionRef.current = recognition;
    recognition.start();
    setListening(true);
  }, [listening]);

  const handleGenerate = useCallback(async () => {
    if (!prompt.trim()) return;
    setExecuting(true);
    setSubmitError(null);
    // Y2 B3：setStatus('loading') 删——入队中由本地 executing 态承载
    const projectId = useCanvasStore.getState().projectId;
    try {
      // Y1c T2（bug②）：删生成时 {content: prompt} 覆盖写——正文语义归正文（tiptap 正文/上游注入），
      // prompt 供给归执行读点（execution.service resolvePromptText 读 data.prompt:string——
      // 每键击 :211 持久化即 doc 单源，无请求参数）。
      if (!projectId) return;
      // Y0b-2 T6（Z79/Z118）：held 一律上送（error 后重试=免费 rearm）；done/EXHAUSTED 无 held=新"重新生成"手势；
      // 否则无 token 普通执行（内容键——服务端②回放最新）
      const held = storedToken(projectId, nodeId);
      const token = held
        ?? ((status === 'done' || entry?.rearmable === false) ? gestureToken(projectId, nodeId) : undefined);
      // Y3 Task4（v3.1 合同二②）：真发受理请求的那一次——消费标记在案（渲染读不算消费）
      if (token) markGestureConsumed(projectId, nodeId);
      const { jobId } = await enqueueWorkflow({ projectId, nodeId, ...(token ? { regenToken: token } : {}) });
      console.log('[TextPanel] enqueued job:', jobId);
      // Socket.io will update status → done/error with AI response（失败态由服务端 exec 投影接管——轮换 useEffect 单源）
    } catch {
      // Y2 B3：入队失败本地提示（服务端 exec 投影接管长链）
    setSubmitError('任务提交失败，请稍后重试');
    } finally {
      setExecuting(false);
    }
  }, [nodeId, prompt, status, entry?.rearmable]);

  return (
    <div
      className={`nodrag bg-[var(--canvas-controls-bg)] rounded-xl w-[650px] shadow-xl relative ${maximized ? 'h-[350px]' : 'h-[140px]'}`}
      style={{
        transform: `scale(${1 / zoom})`,
        transformOrigin: 'top center',
        border: '1px solid var(--canvas-controls-border)',
      }}
    >
      {/* Maximize / Restore button — top-right corner */}
      <button
        type="button"
        className="absolute top-2 right-2 shrink-0 focus:outline-none p-1 text-text-dim-3 shadow-none outline-none"
        data-testid="canvas-node-text-config-panel-maximize-button"
        data-state={maximized ? 'open' : 'closed'}
        onClick={() => setMaximized((v) => !v)}
      >
        {maximized ? (
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M12.9811 2.31442C13.1763 2.11915 13.4928 2.11915 13.6881 2.31442C13.8834 2.50968 13.8834 2.82618 13.6881 3.02145L10.5416 6.16793H12.0013C12.2774 6.16793 12.5013 6.39179 12.5013 6.66793C12.5013 6.94407 12.2774 7.16793 12.0013 7.16793H9.3346C9.05845 7.16793 8.8346 6.94407 8.8346 6.66793V4.00126C8.8346 3.72512 9.05845 3.50126 9.3346 3.50126C9.61074 3.50126 9.8346 3.72512 9.8346 4.00126V5.4609L12.9811 2.31442ZM7.16793 12.0013C7.16793 12.2774 6.94407 12.5013 6.66793 12.5013C6.39179 12.5013 6.16793 12.2774 6.16793 12.0013V10.5416L3.02145 13.6881C2.82618 13.8834 2.50968 13.8834 2.31442 13.6881C2.11915 13.4928 2.11915 13.1763 2.31442 12.9811L5.4609 9.8346H4.00126C3.72512 9.8346 3.50126 9.61074 3.50126 9.3346C3.50126 9.05845 3.72512 8.8346 4.00126 8.8346H6.66793C6.94407 8.8346 7.16793 9.05845 7.16793 9.3346V12.0013Z" fill="currentColor" fillOpacity="0.9" />
          </svg>
        ) : (
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path fillRule="evenodd" clipRule="evenodd" d="M6.47949 8.81348C6.67475 8.61821 6.99126 8.61821 7.18652 8.81348C7.38179 9.00874 7.38179 9.32525 7.18652 9.52051L3.95703 12.75H6.25C6.52614 12.75 6.75 12.9739 6.75 13.25C6.75 13.5261 6.52614 13.75 6.25 13.75H2.75C2.47386 13.75 2.25 13.5261 2.25 13.25V9.75C2.25 9.47386 2.47386 9.25 2.75 9.25C3.02614 9.25 3.25 9.47386 3.25 9.75V12.043L6.47949 8.81348ZM13.25 2.25C13.5261 2.25 13.75 2.47386 13.75 2.75V6.25C13.75 6.52614 13.5261 6.75 13.25 6.75C12.9739 6.75 12.75 6.52614 12.75 6.25V3.95703L9.52051 7.18652C9.32525 7.38179 9.00874 7.38179 8.81348 7.18652C8.61821 6.99126 8.61821 6.67475 8.81348 6.47949L12.043 3.25H9.75C9.47386 3.25 9.25 3.02614 9.25 2.75C9.25 2.47386 9.47386 2.25 9.75 2.25H13.25Z" fill="currentColor" fillOpacity="0.9" />
          </svg>
        )}
      </button>

      <div className="pt-3 px-3 pb-1.5 flex flex-col gap-2 h-full">
        {/* Prompt */}
        <textarea
          ref={textareaRef}
          value={prompt}
          onChange={(e) => {
            setPrompt(e.target.value);
            // Persist to nodeStore immediately so text survives panel hide/show
            // 批2-2：收口 wrapper（readOnly 早退——输入不落 store）。Y1c T15：prompt=Y.Map{text:Y.Text}
            // ——patch {text} 形态经 splice 单一 seam 落内层 Y.Text 最小 diff（canvasIntents 写 seam）
            useNodeStore.getState().applyNodeDataPatch(nodeId, { prompt: { text: e.target.value } });
          }}
          placeholder="描述你要生成的内容、场景或角色设定。例如：星际宇航员，站在月球表面眺望蓝色地球。"
          className="flex-1 bg-transparent border-0 rounded-md text-xs text-[#ccc] pl-2.5 pr-4 py-2 focus:outline-none resize-none scrollbar-dark"
        />

        {/* Model (left) + Credits + Execute (right) */}
        <div className="flex items-center justify-between">
          {/* Model selector — styled button + dropdown */}
          <div className="relative">
            <button
              type="button"
              data-testid="canvas-node-text-model-select"
              onClick={(e) => { e.stopPropagation(); setModelOpen((v) => !v); }}
              className="inline-flex items-center justify-center whitespace-nowrap font-medium transition-colors focus-visible:outline-none disabled:opacity-50 h-9 gap-1 hover:bg-overlay-2 active:bg-overlay-2 px-2 py-1 text-sm rounded-lg text-[#f5f5f5]"
            >
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 shrink-0">
                <path d="M8.99805 2.38477C9.53893 3.90621 10.4105 5.29349 11.5566 6.44238L11.5586 6.44336C12.5481 7.43013 13.7171 8.21841 15.0029 8.76562C15.2029 8.8518 15.4064 8.9289 15.6113 9.00195C14.0914 9.54303 12.7055 10.4153 11.5576 11.5605L11.5566 11.5615C10.412 12.7102 9.5406 14.0963 8.99902 15.6162C8.45764 14.0958 7.58633 12.7095 6.44043 11.5615L6.43945 11.5605L6.17578 11.3066C5.08059 10.2858 3.78911 9.50275 2.38281 9.00195C3.90333 8.45997 5.29032 7.58857 6.43945 6.44336L6.44043 6.44238C7.58587 5.29322 8.45678 3.90579 8.99805 2.38477Z" stroke="#A3A3A3" strokeWidth="1.33" />
              </svg>
              <span className="whitespace-nowrap text-xs">{selectedModel?.name || '选择模型'}</span>
            </button>
            {modelOpen && (
              <div
                className="absolute left-0 bottom-full mb-1 bg-[#2a2a2a] border border-overlay-2 rounded-lg py-1 shadow-xl z-50 min-w-[160px]"
                onMouseDown={(e) => e.stopPropagation()}
              >
                {models.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => handleModelSelect(m.id)}
                    className={`w-full text-left px-3 py-1.5 text-xs transition-colors hover:bg-overlay-2 bg-transparent text-[#ccc] ${
                      m.id === model ? 'bg-overlay-2' : ''
                    }`}
                  >
                    {m.name}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="flex items-center gap-3">
            {/* Voice input */}
            <button
              aria-label="语音输入"
              onClick={toggleVoice}
              className={`size-7 shrink-0 flex items-center justify-center rounded-lg transition-colors hover:bg-overlay-2 active:bg-overlay-2 disabled:opacity-50 disabled:cursor-not-allowed ${
                listening ? 'bg-overlay-3 text-[var(--fw-accent-text)]' : 'bg-transparent text-text-dim-3'
              }`}
              title={listening ? '停止录音' : '语音输入'}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M8.00052 12.2041V14.0048M8.00052 12.2041C9.11488 12.2041 10.1836 11.7614 10.9716 10.9735C11.7595 10.1855 12.2022 9.11678 12.2022 8.00242V6.80193M8.00052 12.2041C6.88616 12.2041 5.81745 11.7614 5.02948 10.9735C4.24151 10.1855 3.79883 9.11678 3.79883 8.00242V6.80193M8.00052 2C8.99503 2 9.80125 2.80621 9.80125 3.80073V8.00242C9.80125 8.99693 8.99503 9.80314 8.00052 9.80314C7.00601 9.80314 6.1998 8.99693 6.1998 8.00242V3.80073C6.1998 2.80621 7.00601 2 8.00052 2Z" stroke="currentColor" strokeOpacity="0.9" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            {/* Divider */}
            <div className="w-px h-4 bg-overlay-2 shrink-0" />
            <span className="flex shrink-0 items-center gap-[2px] text-[#919191]">
              <svg width="10" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" className="pointer-events-none">
                <g transform="translate(2.2857 0) scale(0.933347)">
                  <path d="M6.79577 0.652118C7.72979 -0.427779 8.49498 -0.136386 8.49498 1.30348V7.47438H11.0956C12.2734 7.47448 12.6016 8.21128 11.8192 9.1111L5.44909 16.491C4.51536 17.5703 3.74914 17.2787 3.74889 15.8396V9.66872H1.14928C-0.0287394 9.66872 -0.356821 8.9309 0.425648 8.03102L6.79577 0.652118Z" fill="currentColor" />
                </g>
              </svg>
              <span className="min-w-5 text-center text-[12px] font-normal leading-[15px]">{creditCost || '—'}</span>
            </span>
            <button
              onClick={handleGenerate}
              disabled={executing || !canExec}
              title={retryLabelOf(entry) ?? (status === 'done' ? '重新生成' : '执行')}
              aria-label={retryLabelOf(entry) ?? (status === 'done' ? '重新生成' : '执行')}
              className="size-7 shrink-0 flex items-center justify-center rounded-lg bg-[var(--canvas-controls-bg)] transition-[filter,opacity] hover:brightness-110 active:brightness-95 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {executing ? '⏳' : (
                <svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" className="size-3 text-[#999]" width="12" height="12" viewBox="0 0 18 18">
                  <path d="M8.29289 0.292893C8.68342 -0.0976311 9.31658 -0.0976311 9.70711 0.292893L17.7071 8.29289C18.0976 8.68342 18.0976 9.31658 17.7071 9.70711C17.3166 10.0976 16.6834 10.0976 16.2929 9.70711L10 3.41421V17C10 17.5523 9.55229 18 9 18C8.44772 18 8 17.5523 8 17V3.41421L1.70711 9.70711C1.31658 10.0976 0.683418 10.0976 0.292893 9.70711C-0.0976311 9.31658 -0.0976311 8.68342 0.292893 8.29289L8.29289 0.292893Z" fill="currentColor" />
                </svg>
              )}
            </button>
          </div>
        </div>
        {(execErrorText(entry) ?? submitError) && (
          <p role="alert" className="text-xs text-red-400 mt-1">{execErrorText(entry) ?? submitError}</p>
        )}
      </div>
    </div>
  );
}

export const TextConfigPanel = memo(TextConfigPanelComponent);
