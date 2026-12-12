import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeImageDisplayTiers } from './imageData';

const tauri = vi.hoisted(() => ({ isTauri: vi.fn(() => true) }));
const imageCommands = vi.hoisted(() => ({ createImageDisplayTiers: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: tauri.isTauri,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock('@/commands/image', () => ({
  createImageDisplayTiers: imageCommands.createImageDisplayTiers,
  createImagePreview: vi.fn(),
  loadImage: vi.fn(),
  prepareNodeImageBinary: vi.fn(),
  prepareNodeImageSource: vi.fn(),
  persistImageSource: vi.fn(),
}));

const commandResult = {
  tiers: [
    { edge: 512, path: 'file:///tier-512.jpg', width: 512, height: 256 },
    { edge: 1024, path: 'file:///tier-1024.jpg', width: 1024, height: 512 },
  ],
  topWidth: 2000,
  topHeight: 1000,
};

describe('createNodeImageDisplayTiers', () => {
  beforeEach(() => {
    tauri.isTauri.mockReturnValue(true);
    imageCommands.createImageDisplayTiers.mockReset();
    imageCommands.createImageDisplayTiers.mockResolvedValue(commandResult);
  });

  it('returns null outside Tauri so the backfill skips tier generation', async () => {
    tauri.isTauri.mockReturnValue(false);

    await expect(createNodeImageDisplayTiers({ imageUrl: 'file:///image.jpg' }))
      .resolves.toBeNull();
    expect(imageCommands.createImageDisplayTiers).not.toHaveBeenCalled();
  });

  it('reuses a distinct preview and appends the top tier from the reference image', async () => {
    await expect(createNodeImageDisplayTiers({
      imageUrl: 'file:///image.jpg',
      previewImageUrl: 'file:///preview.jpg',
      referenceImageUrl: 'file:///reference.jpg',
    }, 'project-1')).resolves.toEqual({
      source: 'file:///image.jpg',
      tiers: [
        { edge: 512, url: 'file:///tier-512.jpg', width: 512, height: 256 },
        { edge: 1024, url: 'file:///tier-1024.jpg', width: 1024, height: 512 },
        { edge: 2000, url: 'file:///reference.jpg', width: 2000, height: 1000 },
      ],
    });
    expect(imageCommands.createImageDisplayTiers).toHaveBeenCalledWith(
      'file:///image.jpg',
      'file:///preview.jpg',
      'project-1'
    );
  });

  it('does not reuse a preview that already is the source and falls back to it for the top tier', async () => {
    await expect(createNodeImageDisplayTiers({
      imageUrl: 'file:///image.jpg',
      previewImageUrl: 'file:///image.jpg',
      referenceImageUrl: null,
    })).resolves.toMatchObject({
      source: 'file:///image.jpg',
      tiers: [{ edge: 512 }, { edge: 1024 }, {
        edge: 2000,
        url: 'file:///image.jpg',
        width: 2000,
        height: 1000,
      }],
    });
    expect(imageCommands.createImageDisplayTiers).toHaveBeenCalledWith(
      'file:///image.jpg',
      undefined,
      undefined
    );
  });
});
