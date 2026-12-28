import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import i18n from 'i18next';
import zh from '../../src/i18n/locales/zh.json';
import { invoke } from '@tauri-apps/api/core';
import { CanvasError } from '@/platform/web/transport';
import {
  formatCanvasMediaImportFailures, prepareCanvasMediaImportBatch,
} from '@/features/canvas/application/canvasMediaImport';

vi.mock('@/platform/runtime', async (original) => ({
  ...await original<typeof import('@/platform/runtime')>(), isDesktop: () => false,
}));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));

const upload = vi.mocked(invoke);
const mb = 1024 * 1024;
function file(name: string, type: string, size = 1) {
  const input = new File(['x'], name, { type });
  Object.defineProperty(input, 'size', { value: size });
  return input;
}
let width: number;
beforeEach(async () => {
  await i18n.init({ lng: 'zh', resources: { zh: { translation: zh } } });
  upload.mockReset().mockImplementation(async command => command === 'prepare_node_image_binary'
    ? { imagePath: 'image', aspectRatio: '1:1' } : 'media');
  width = 10000;
  vi.stubGlobal('Image', class {
    naturalWidth = width;
    naturalHeight = 5000;
    onload!: () => void;
    set src(_: string) { this.onload(); }
  });
});
afterEach(() => vi.unstubAllGlobals());

async function batch(...files: File[]) {
  const { items, failures } = await prepareCanvasMediaImportBatch(files, 'project', true);
  return { names: items.map(item => item.fileName), message: formatCanvasMediaImportFailures(i18n.t, failures) };
}

it('groups local rejections, skipping their uploads and keeping successes at the exact limits', async () => {
  const { names, message } = await batch(
    file('大图.jpg', 'image/jpeg', 20 * mb + 1), file('封面.PNG', 'image/png', 20 * mb),
    file('视频.mp4', 'video/mp4', 35 * mb + 1), file('音乐.wav', 'audio/wav', 35 * mb + 1),
    file('插图.gif', 'image/gif'), file('说明.txt', 'text/plain'), file('片头.mov', 'video/quicktime'),
    file('配音.mp3', 'audio/mpeg', 35 * mb), file('短片.mp4', '', 35 * mb),
  );
  expect(names).toEqual(['封面.PNG', '配音.mp3', '短片.mp4']);
  expect(upload).toHaveBeenCalledTimes(3);
  expect(message).toContain('20 MB');
  expect(message).toContain('大图.jpg');
  expect(message.match(/35 MB/g)).toHaveLength(1);
  expect(message).toContain('视频.mp4、音乐.wav');
  expect(message).toContain('插图.gif、说明.txt、片头.mov');
  expect(message).toContain('JPG、PNG、WebP、MP4、MP3、WAV');
  expect(message).not.toMatch(/封面|配音|短片/);
});

it('rejects images above 50 million pixels before sending bytes', async () => {
  width = 10001;
  const { message } = await batch(file('海报.webp', 'image/webp'));
  expect(message).toMatch(/像素.*缩小/);
  expect(message).toContain('海报.webp');
  expect(upload).not.toHaveBeenCalled();
});

it('uses server status or mapped code for size and hides ambiguous validation details', async () => {
  upload.mockRejectedValueOnce(new CanvasError('input_too_large', false, 'http', 413))
    .mockRejectedValueOnce(new CanvasError('input_too_large', false, 'http', 400, 'payload_too_large'))
    .mockRejectedValueOnce(new CanvasError('invalid_input', false, 'http', 422, 'validation_failed'))
    .mockRejectedValueOnce(new DOMException('private path', 'NotReadableError'));
  const { message } = await batch(file('a.mp4', 'video/mp4'), file('b.wav', 'audio/x-wav'),
    file('c.mp3', 'audio/mpeg'), file('d.wav', 'audio/wav'));
  expect(message).toContain('35 MB');
  expect(message).toContain('a.mp4、b.wav');
  expect(message).toContain('文件损坏或无法读取');
  expect(message).toContain('c.mp3、d.wav');
  expect(message).not.toMatch(/413|422|validation_failed|invalid_input|private path/);
  upload.mockRejectedValueOnce(new CanvasError('input_too_large', false, 'http', 413));
  expect((await batch(file('a.jpeg', 'image/jpeg'))).message).toContain('20 MB');
});

it('groups interrupted and timed out requests with a retry instruction', async () => {
  upload.mockRejectedValueOnce(new CanvasError('control_plane_unavailable', true, 'network'))
    .mockRejectedValueOnce(new CanvasError('upstream_timeout', true, 'timeout'));
  const { message } = await batch(file('a.mp4', 'video/mp4'), file('b.mp3', 'audio/mpeg'));
  expect(message).toMatch(/网络.*重试/);
  expect(message).toContain('a.mp4、b.mp3');
  expect(message).not.toContain('timeout');
});

it('claims a web clipboard batch without dropping non-images or capturing plain text', async () => {
  const { handleCanvasImagePaste } = await import('@/features/canvas/application/canvasClipboard');
  const { CanvasImageClipboardSession } = await import('@/features/canvas/application/imageClipboard');
  const pasteFiles = vi.fn();
  const ports = { imageHandled: { current: false }, hasCopiedNodes: () => false,
    pasteNodes: vi.fn(), pasteImage: vi.fn(), pasteFiles };
  const clipboard = new CanvasImageClipboardSession();
  const paste = (files: File[]) => {
    const event = new Event('paste', { cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files } });
    handleCanvasImagePaste(event as ClipboardEvent, clipboard, ports);
    return event.defaultPrevented;
  };
  const files = [file('笔记.txt', 'text/plain'), file('配图.png', 'image/png')];
  expect(paste([])).toBe(false);
  expect(paste(files)).toBe(true);
  expect(ports.imageHandled.current).toBe(true);
  await Promise.resolve();
  expect(pasteFiles).toHaveBeenCalledExactlyOnceWith(files);
  expect(ports.pasteImage).not.toHaveBeenCalled();
  expect(paste([files[0]])).toBe(true);
});

it('keeps the image limit for a clipboard file with a MIME type and no extension', async () => {
  upload.mockRejectedValueOnce(new CanvasError('input_too_large', false, 'http', 413));
  const { message } = await batch(file('剪贴板', 'image/png'));
  expect(message).toContain('20 MB');
  expect(message).toContain('剪贴板');
});
