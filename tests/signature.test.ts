import { jest } from '@jest/globals';
import { ethers } from 'ethers';

const ENV_KEYS = ['ENVIRONMENT', 'MNEMONIC', 'FID', 'OP_ALCHEMY_SECRET', 'WARPCAST_ADDRESS', 'CCIP_ADDRESS'];
const savedEnv: Record<string, string | undefined> = {};
const DEFAULT_ADDRESS = ethers.Wallet.fromPhrase('test test test test test test test test test test test junk').address;

// The signer is read when the module loads, so every case loads a fresh copy with its own environment.
// An unset key is set to '' and not deleted: dotenv fills deleted keys from a local .env, but keeps keys that exist.
// The code treats '' the same as unset.
const loadSignature = async (env: Record<string, string | undefined>) => {
  jest.resetModules();
  process.env['OP_ALCHEMY_SECRET'] = 'dummy';
  process.env['WARPCAST_ADDRESS'] = 'dummy';
  process.env['CCIP_ADDRESS'] = '0x4ea0be853219be8c9ce27200bdeee36881612ff2';
  for (const key of ['ENVIRONMENT', 'MNEMONIC', 'FID']) {
    process.env[key] = env[key] ?? '';
  }
  return await import('../src/signature.js');
};

beforeAll(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
});

describe('signer configuration', () => {
  const ownMnemonic = ethers.Wallet.createRandom().mnemonic!.phrase;

  test('test and dev use the default signer and FID', async () => {
    // An unset or empty ENVIRONMENT is dev (src/env.ts)
    for (const environment of ['test', 'dev', undefined]) {
      const signature = await loadSignature({ ENVIRONMENT: environment, MNEMONIC: undefined, FID: undefined });
      expect(signature.signerAddress).toBe(DEFAULT_ADDRESS);
      expect(signature.signerFid).toBe(14045);
      expect(signature.ADMIN_KEYS[14045]).toBe(DEFAULT_ADDRESS);
    }
  });

  test('does not start outside test and dev without MNEMONIC', async () => {
    for (const environment of ['prod', 'staging']) {
      for (const mnemonic of [undefined, '']) {
        await expect(loadSignature({ ENVIRONMENT: environment, MNEMONIC: mnemonic })).rejects.toThrow(
          'MNEMONIC missing from .env'
        );
      }
    }
  });

  test('does not start outside test and dev with the default test mnemonic', async () => {
    await expect(
      loadSignature({ ENVIRONMENT: 'prod', MNEMONIC: 'test test test test test test test test test test test junk' })
    ).rejects.toThrow('MNEMONIC must not be the default test mnemonic');
    // ethers rejects a phrase with extra spaces or capitals, so those variants do not start either
    await expect(
      loadSignature({ ENVIRONMENT: 'prod', MNEMONIC: ' TEST test test test test test test test test test test junk' })
    ).rejects.toThrow();
  });

  test('starts in prod with its own MNEMONIC and no FID, as prod is set up', async () => {
    const signature = await loadSignature({ ENVIRONMENT: 'prod', MNEMONIC: ownMnemonic, FID: undefined });
    expect(signature.signerAddress).toBe(ethers.Wallet.fromPhrase(ownMnemonic).address);
    expect(signature.signerAddress).not.toBe(DEFAULT_ADDRESS);
    expect(signature.signerFid).toBe(14045);
    expect(signature.ADMIN_KEYS[14045]).toBe(signature.signerAddress);
    expect(Object.values(signature.ADMIN_KEYS)).not.toContain(DEFAULT_ADDRESS);
  });

  test('only the admin fids have an admin address', async () => {
    const { getAdminAddress, signerAddress } = await loadSignature({ ENVIRONMENT: 'test' });
    expect(getAdminAddress(14045)).toBe(signerAddress);
    expect(getAdminAddress(14046)).toBe('dummy');
    // Inherited properties of a plain object are not admins
    for (const fid of [1, undefined, '__proto__', 'toString', 'constructor', 'hasOwnProperty']) {
      expect(getAdminAddress(fid as number)).toBeUndefined();
    }
  });

  test('treats an empty FID as unset', async () => {
    const signature = await loadSignature({ ENVIRONMENT: 'prod', MNEMONIC: ownMnemonic, FID: '' });
    expect(signature.signerFid).toBe(14045);
  });

  test('uses FID when it is set', async () => {
    const signature = await loadSignature({ ENVIRONMENT: 'prod', MNEMONIC: ownMnemonic, FID: '777' });
    expect(signature.signerFid).toBe(777);
    expect(signature.ADMIN_KEYS[777]).toBe(signature.signerAddress);
    expect(signature.ADMIN_KEYS[14045]).toBeUndefined();
  });

  test('does not start when FID is set but is not a positive integer', async () => {
    for (const environment of ['prod', 'dev']) {
      for (const fid of ['abc', '0', '-1', '12abc', '1.5', '007']) {
        await expect(loadSignature({ ENVIRONMENT: environment, MNEMONIC: ownMnemonic, FID: fid })).rejects.toThrow(
          'FID must be a positive integer'
        );
      }
    }
  });
});
