import { afterEach, describe, expect, it, vi } from 'vitest';

const load = () => import('./minObjectTimeout');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('object retention settings', () => {
  it('default to 5 minutes and 12 hours', async () => {
    const settings = await load();
    expect(settings.MIN_OBJECT_TIMEOUT).toBe('300:0');
    expect(settings.MULTIPART_UPLOAD_WINDOW_SEC).toBe(43_200);
  });

  it('are read from the environment', async () => {
    vi.stubEnv('MIN_OBJECT_TIMEOUT_SEC', '86400');
    vi.stubEnv('MULTIPART_UPLOAD_WINDOW_SEC', '172800');
    const settings = await load();
    expect(settings.MIN_OBJECT_TIMEOUT).toBe('86400:0');
    expect(settings.MULTIPART_UPLOAD_WINDOW_SEC).toBe(172_800);
  });

  it.each(['0', '-1', '1.5', '10m'])('refuse %s', async (value) => {
    vi.stubEnv('MIN_OBJECT_TIMEOUT_SEC', value);
    await expect(load()).rejects.toThrow('MIN_OBJECT_TIMEOUT_SEC');
  });
});
