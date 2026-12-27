import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelKey } from '../src/channel-credentials.js';
import { sanitizeWeChatFileName } from '../src/wechat/inbound.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Unit 5: ChannelKey Windows ACL/dedup and WeChat Windows filename hardening', () => {
  it('deduplicates concurrent ChannelKey.load() case-insensitively on win32 and invokes protectWindowsKey hook', async () => {
    const dir = await makeTempDir('nano-chkey-win-');
    const protectSpy = vi.fn(async () => {});
    const lowerPath = join(dir, 'channel-key.pem');
    const upperPath = join(dir, 'CHANNEL-KEY.PEM');

    const [k1, k2] = await Promise.all([
      ChannelKey.load(lowerPath, { platform: 'win32', protectWindowsKey: protectSpy }),
      ChannelKey.load(upperPath, { platform: 'win32', protectWindowsKey: protectSpy }),
    ]);
    expect(k1).toBe(k2);
    expect(k1.registration.credential_key_id).toBe(k2.registration.credential_key_id);
    expect(protectSpy).toHaveBeenCalledTimes(1);
  });

  it('neutralizes Windows reserved device names and trailing dots/spaces in sanitizeWeChatFileName', () => {
    expect(sanitizeWeChatFileName('CON.txt', 'file.bin')).toBe('_CON.txt');
    expect(sanitizeWeChatFileName('nul', 'file.bin')).toBe('_nul');
    expect(sanitizeWeChatFileName('LPT1.pdf', 'file.bin')).toBe('_LPT1.pdf');
    expect(sanitizeWeChatFileName('COM9.log', 'file.bin')).toBe('_COM9.log');
    expect(sanitizeWeChatFileName('report. .', 'file.bin')).toBe('report');
    expect(sanitizeWeChatFileName('...  ', 'file.bin')).toBe('file.bin');
    expect(sanitizeWeChatFileName('invoice.pdf', 'file.bin')).toBe('invoice.pdf');
  });
});
