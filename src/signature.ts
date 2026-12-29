import { ethers } from 'ethers';
import * as process from 'process';
import { createPublicClient, fallback, http } from 'viem';
import { optimism } from 'viem/chains';
import { CCIP_ADDRESS, ENVIRONMENT, OP_ALCHEMY_SECRET, WARPCAST_ADDRESS } from './env.js';

// Test and dev may use the default signer. Other environments must set their own MNEMONIC.
export const DEFAULT_MNEMONIC = 'test test test test test test test test test test test junk';
export const DEFAULT_FID = 14045;
const allowDefaultSigner = ENVIRONMENT === 'test' || ENVIRONMENT === 'dev';

if (!allowDefaultSigner && !process.env.MNEMONIC) {
  throw new Error('MNEMONIC missing from .env');
}
export const signer = ethers.Wallet.fromPhrase(process.env.MNEMONIC || DEFAULT_MNEMONIC);
export const signerAddress = signer.address;
if (!allowDefaultSigner && signerAddress === ethers.Wallet.fromPhrase(DEFAULT_MNEMONIC).address) {
  throw new Error('MNEMONIC must not be the default test mnemonic');
}

// FID is optional and defaults to DEFAULT_FID.
if (process.env.FID && !/^[1-9][0-9]*$/.test(process.env.FID)) {
  throw new Error('FID must be a positive integer');
}
export const signerFid = process.env.FID ? parseInt(process.env.FID) : DEFAULT_FID;

type KeyToFid = {
  [key: number]: string;
};

export const ADMIN_KEYS: KeyToFid = {
  [signerFid]: signerAddress, // FName server
  14046: WARPCAST_ADDRESS, // Warpcast backend
};

// The fid comes from an unvalidated JSON body. ADMIN_KEYS[fid] also finds inherited properties, such as "__proto__" and
// "toString", so look at own properties only.
export function getAdminAddress(fid: number): string | undefined {
  return Object.hasOwn(ADMIN_KEYS, fid) ? ADMIN_KEYS[fid] : undefined;
}

const hub_domain = {
  name: 'Farcaster name verification',
  version: '1',
  chainId: 1,
  // TODO: When changing, remember to also update on the backend!
  verifyingContract: '0xe3be01d99baa8db9905b33a3ca391238234b79d1', // name registry contract, will be the farcaster ENS CCIP contract later
} as const;
const ccip_domain = {
  name: 'Farcaster name verification',
  version: '1',
  chainId: 1,
  verifyingContract: CCIP_ADDRESS,
};
const types = {
  UserNameProof: [
    { name: 'name', type: 'string' },
    { name: 'timestamp', type: 'uint256' },
    { name: 'owner', type: 'address' },
  ],
};

export async function generateSignature(userName: string, timestamp: number, owner: string, signer: ethers.Signer) {
  const userNameProof = {
    name: userName,
    timestamp,
    owner: owner,
  };
  return Buffer.from((await signer.signTypedData(hub_domain, types, userNameProof)).replace(/^0x/, ''), 'hex');
}

export async function generateCCIPSignature(userName: string, timestamp: number, owner: string, signer: ethers.Signer) {
  const userNameProof = {
    name: userName,
    timestamp,
    owner: owner,
  };
  return Buffer.from((await signer.signTypedData(ccip_domain, types, userNameProof)).replace(/^0x/, ''), 'hex');
}

export async function verifySignature(
  userName: string,
  timestamp: number,
  owner: string,
  signature: string,
  signerAddress: string
) {
  const userNameProof = {
    name: userName,
    timestamp,
    owner: owner,
  };

  const rpcUrl = `https://opt-mainnet.g.alchemy.com/v2/${OP_ALCHEMY_SECRET}`;
  const client = createPublicClient({
    chain: optimism,
    transport: fallback([http(rpcUrl), http()]),
  });

  const verifyResult = await client.verifyTypedData({
    domain: hub_domain,
    types: types,
    message: userNameProof,
    primaryType: 'UserNameProof',
    signature: signature as `0x${string}`,
    address: signerAddress as `0x${string}`,
  });

  return verifyResult;
}

export function verifyCCIPSignature(
  userName: string,
  timestamp: number,
  owner: string,
  signature: string,
  signerAddress: string
) {
  const userNameProof = {
    name: userName,
    timestamp,
    owner: owner,
  };
  const signer = ethers.verifyTypedData(ccip_domain, types, userNameProof, signature);
  return signer.toLowerCase() === signerAddress.toLowerCase();
}
