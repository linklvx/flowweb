// apps/api/src/modules/artifact-core/fake-artifact.ts —— 批 A：COLLAB_FAKE_AI 夹具字节来源。
//
// 只做两件事：①判据=生产者实况 URL 的两条正则（不是一切 /mock/ 前缀——单测桩 /mock/test.jpg、
// /mock/video.mp4 必须继续走 SafeRemoteFetch）；②命中时给出可被 sniff 识别的夹具字节。
//
// 本模块**不读环境变量**：旗标判断在调用点（commitImage/materializeBytes 各自 fakeAiEnabled()）。
// 生产进程上 COLLAB_FAKE_AI=1 已被 env.ts superRefine 拒启，因此生产结构性打不开短路。
//
// FAKE_VIDEO_BYTES 与 media/sniff.spec.ts 的 MP4_HEAD 逐字节相同：ftypisom 头，sniff 判 video/mp4，
// 但 ffprobe 解不了（无 moov）——fake 档跳过 probeNatural 用固定展示尺寸才是正确收口。

/** 生产者实况：api-caller.service.ts fakeImageUrl `/mock/collab-fake-ai-image_${w}x${h}.jpg`。 */
const FAKE_IMAGE_URL = /^\/mock\/collab-fake-ai-image(?:_\d+x\d+)?\.jpg$/;
/** 生产者实况：callVideoGen fake 档 `/mock/collab-fake-ai-video.mp4`（返回值没有宽高）。 */
const FAKE_VIDEO_URL = /^\/mock\/collab-fake-ai-video\.mp4$/;

/** 图像夹具：与 artifact-commit.int.spec.ts 的 PNG_BUFFER 逐字节相同（PNG 魔数 + 64 字节 0x42）。 */
export const FAKE_IMAGE_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 0x42),
]);

/** 视频夹具：与 media/sniff.spec.ts 的 MP4_HEAD 逐字节相同（36 字节 = 4 + ftypisom 8 + 24）。 */
export const FAKE_VIDEO_BYTES = Buffer.concat([
  Buffer.from([0, 0, 0, 0x20]),
  Buffer.from('ftypisom'),
  Buffer.alloc(24, 0),
]);

/** fake video 的展示尺寸（fixture 自己的，不是 provider 分辨率常量）。 */
export const FAKE_VIDEO_NATURAL = { naturalWidth: 1280, naturalHeight: 720, naturalRotation: null as number | null };

export function isFakeArtifactUrl(url: string): boolean {
  return FAKE_IMAGE_URL.test(url) || FAKE_VIDEO_URL.test(url);
}

/** 命中图像正则 → 字节+image/png；否则 null（视频 URL 不会在这里被当成图片）。 */
export function fakeImageBytes(url: string): { buffer: Buffer; contentType: string } | null {
  return FAKE_IMAGE_URL.test(url) ? { buffer: FAKE_IMAGE_BYTES, contentType: 'image/png' } : null;
}

/** 命中视频正则 → 字节+video/mp4；否则 null（图像 URL 不会在这里被当成视频）。 */
export function fakeVideoBytes(url: string): { buffer: Buffer; contentType: string } | null {
  return FAKE_VIDEO_URL.test(url) ? { buffer: FAKE_VIDEO_BYTES, contentType: 'video/mp4' } : null;
}
