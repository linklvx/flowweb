// 批 A：fake 物化判据与字节——纯函数，不读环境变量（旗标判断在调用点）。
import { describe, expect, it } from 'vitest';
import {
  FAKE_IMAGE_BYTES, FAKE_VIDEO_BYTES, FAKE_VIDEO_NATURAL,
  fakeImageBytes, fakeVideoBytes, isFakeArtifactUrl,
} from './fake-artifact';

describe('批 A：fake-artifact URL 判据（只认生产者实况两条正则）', () => {
  it('生产者 URL 命中；单测桩与外域不命中', () => {
    expect(isFakeArtifactUrl('/mock/collab-fake-ai-image.jpg')).toBe(true);
    expect(isFakeArtifactUrl('/mock/collab-fake-ai-image_1024x1024.jpg')).toBe(true);
    expect(isFakeArtifactUrl('/mock/collab-fake-ai-video.mp4')).toBe(true);
    // 单测桩必须继续走 SafeRemoteFetch
    expect(isFakeArtifactUrl('/mock/test.jpg')).toBe(false);
    expect(isFakeArtifactUrl('/mock/video.mp4')).toBe(false);
    // 非生产者形态
    expect(isFakeArtifactUrl('https://example.com/mock/collab-fake-ai-image.jpg')).toBe(false);
    expect(isFakeArtifactUrl('/mock/collab-fake-ai-image.jpg.evil')).toBe(false);
    expect(isFakeArtifactUrl('')).toBe(false);
  });

  it('fakeImageBytes 只认图像档；fakeVideoBytes 只认视频档', () => {
    const img = fakeImageBytes('/mock/collab-fake-ai-image_1024x1024.jpg');
    expect(img?.contentType).toBe('image/png');
    expect(img?.buffer.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(fakeImageBytes('/mock/collab-fake-ai-video.mp4')).toBeNull();

    const vid = fakeVideoBytes('/mock/collab-fake-ai-video.mp4');
    expect(vid?.contentType).toBe('video/mp4');
    expect(vid?.buffer).toEqual(FAKE_VIDEO_BYTES);
    expect(fakeVideoBytes('/mock/collab-fake-ai-image.jpg')).toBeNull();
  });

  it('夹具常量与既有 fixture 一致：PNG 前缀+64 字节、MP4 ftypisom 36 字节、natural 1280×720', () => {
    expect(FAKE_IMAGE_BYTES.length).toBe(72);
    expect(FAKE_VIDEO_BYTES.length).toBe(36);
    expect(FAKE_VIDEO_BYTES.subarray(4, 12).toString()).toBe('ftypisom');
    expect(FAKE_VIDEO_NATURAL).toEqual({ naturalWidth: 1280, naturalHeight: 720, naturalRotation: null });
  });
});
