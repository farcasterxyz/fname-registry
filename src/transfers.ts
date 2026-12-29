import { createHash } from 'crypto';
import { Kysely, Selectable, Transaction, sql } from 'kysely';
import { Database, TransfersTable } from './db.js';
import { generateSignature, getAdminAddress, signer, verifySignature } from './signature.js';
import { reservedUsername } from './reserved.js';
import { bytesToHex, currentTimestamp, hexToBytes } from './util.js';
import { bytesCompare, validations } from '@farcaster/hub-nodejs';
import { log } from './log.js';
import { IdRegistry } from './abi/index.js';
import { toNumber } from 'ethers';

const PAGE_SIZE = 100;
export const TIMESTAMP_TOLERANCE = 10 * 60; // 5 minute
export const NAME_CHANGE_DELAY = 28 * 24 * 60 * 60; // 28 days in seconds

type TransferRequest = {
  timestamp: number;
  username: string;
  owner: string;
  from: number;
  to: number;
  userSignature: string;
  userFid: number;
};

export type TransferHistoryFilter = {
  fromTs?: number;
  fromId?: number;
  name?: string;
  fid?: number;
};

type ErrorCode =
  | 'USERNAME_TAKEN'
  | 'USERNAME_RESERVED'
  | 'TOO_MANY_NAMES'
  | 'UNAUTHORIZED'
  | 'USERNAME_NOT_FOUND'
  | 'INVALID_SIGNATURE'
  | 'INVALID_USERNAME'
  | 'INVALID_FID_OWNER'
  | 'THROTTLED'
  | 'INVALID_TIMESTAMP';
export class ValidationError extends Error {
  public readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(`Validation error: ${code}`);
    this.code = code;
  }
}

export async function createTransfer(req: TransferRequest, db: Kysely<Database>, idContract: IdRegistry) {
  // These checks call external RPCs and do not read the transfers table, so they run before the transaction to keep
  // it short
  await validateRequest(req, idContract);

  return await db.transaction().execute(async (trx) => {
    await lockNameAndFid(trx, req);

    const existing_matching_transfer_id = await validateTransfer(req, trx);
    if (existing_matching_transfer_id) {
      return { id: existing_matching_transfer_id };
    }
    const serverSignature = await generateSignature(req.username, req.timestamp, req.owner, signer);
    const transfer = {
      ...req,
      serverSignature,
      owner: hexToBytes(req.owner),
      userSignature: hexToBytes(req.userSignature),
    };
    return await trx.insertInto('transfers').values(transfer).returning('id').executeTakeFirst();
  });
}

// Advisory lock keys are 64-bit integers. Hash a prefixed string so that a name and a fid do not share a key.
function advisoryLockKey(kind: 'name' | 'fid', value: string | number) {
  return createHash('sha256').update(`${kind}:${value}`).digest().readBigInt64BE(0).toString();
}

// validateTransfer reads the current state and the insert changes it. Without a lock, concurrent requests for one
// name or one fid all read the same state and all pass. These locks are released when the transaction ends. Every
// transaction takes the name lock first and at most one fid lock, so two transactions cannot deadlock.
async function lockNameAndFid(trx: Transaction<Database>, req: TransferRequest) {
  // Do not hold a connection forever if another transaction is stuck
  await sql`SET LOCAL lock_timeout = '5s'`.execute(trx);
  await sql`SELECT pg_advisory_xact_lock(${advisoryLockKey('name', String(req.username))}::bigint)`.execute(trx);
  if (Number(req.to) !== 0) {
    await sql`SELECT pg_advisory_xact_lock(${advisoryLockKey('fid', Number(req.to))}::bigint)`.execute(trx);
  }
}

async function getAndValidateVerifierAddress(req: TransferRequest, idContract: IdRegistry) {
  // Admin transfer
  const adminAddress = getAdminAddress(req.userFid);
  if (adminAddress) {
    return adminAddress;
  }

  // For user transfers, make sure the userFid matches the transfer request if it's present and that the
  // owner address actually owns the fid
  let userFid = -1;
  if (req.from === 0) {
    userFid = req.to;
  } else if (req.to === 0) {
    userFid = req.from;
  }
  if (req.userFid && userFid !== req.userFid) {
    log.warn(`User FID ${req.userFid} does not match FID ${userFid} in transfer request`);
    throw new ValidationError('UNAUTHORIZED');
  }

  let ownerFid: bigint;

  try {
    ownerFid = await idContract.idOf(req.owner);
  } catch (e) {
    log.error(e, `Unable to get fid for owner: ${req.owner}`);
    throw new ValidationError('INVALID_FID_OWNER');
  }

  if (toNumber(ownerFid) !== userFid) {
    log.warn(`Owner for FID ${ownerFid.toString()} does not match owner ${req.owner} in transfer request`);
    throw new ValidationError('INVALID_FID_OWNER');
  }

  return req.owner;
}

// Accepts a positive integer, also as a string such as "14045", because admin requests with a string fid already work
function isValidFid(fid: unknown) {
  if (typeof fid !== 'number' && !(typeof fid === 'string' && /^[1-9][0-9]*$/.test(fid))) {
    return false;
  }
  return Number.isSafeInteger(Number(fid)) && Number(fid) > 0;
}

async function validateRequest(req: TransferRequest, idContract: IdRegistry) {
  // Fid 0 is the mint/burn address, and an address that owns no fid also resolves to fid 0 on-chain. A 0 -> 0
  // transfer would pass the fid ownership check for any such address, so it is never valid. The values come from an
  // unvalidated JSON body, so compare them as numbers.
  if (Number(req.from) === 0 && Number(req.to) === 0) {
    throw new ValidationError('UNAUTHORIZED');
  }

  // The fid is optional, and a null fid counts as no fid. If it is present it must be a fid
  if (req.userFid !== undefined && req.userFid !== null && !isValidFid(req.userFid)) {
    log.warn(`Invalid user FID ${JSON.stringify(req.userFid)} in transfer request`);
    throw new ValidationError('UNAUTHORIZED');
  }

  const verifierAddress = await getAndValidateVerifierAddress(req, idContract);
  if (!verifierAddress) {
    throw new ValidationError('UNAUTHORIZED');
  }

  if (reservedUsername(req.username) && !getAdminAddress(req.userFid)) {
    throw new ValidationError('USERNAME_RESERVED');
  }

  const verifySignatureResult = await verifySignature(
    req.username,
    req.timestamp,
    req.owner,
    req.userSignature,
    verifierAddress
  );

  if (!verifySignatureResult) {
    log.error(`Invalid signature for req ${JSON.stringify(req)}`);
    throw new ValidationError('INVALID_SIGNATURE');
  }

  const validationResult = validations.validateFname(req.username);
  if (validationResult.isErr()) {
    throw new ValidationError('INVALID_USERNAME');
  }
}

export async function validateTransfer(req: TransferRequest, db: Kysely<Database>) {
  const existingTransfer = await getLatestTransfer(db, req.username);

  const existingName = await getCurrentUsername(req.to, db);
  if (existingName) {
    if (
      existingTransfer &&
      existingName === req.username &&
      bytesCompare(hexToBytes(existingTransfer.owner), hexToBytes(req.owner)) === 0
    ) {
      return existingTransfer.id;
    }
    throw new ValidationError('TOO_MANY_NAMES');
  }

  const maxAcceptableTimestamp = currentTimestamp() + TIMESTAMP_TOLERANCE;
  if (req.timestamp > maxAcceptableTimestamp) {
    log.error(`Timestamp ${req.timestamp} was > ${maxAcceptableTimestamp}`);
    throw new ValidationError('INVALID_TIMESTAMP');
  }

  const minAcceptableTimestamp = currentTimestamp() - TIMESTAMP_TOLERANCE;
  if (req.timestamp < minAcceptableTimestamp) {
    log.error(`Timestamp ${req.timestamp} was < ${minAcceptableTimestamp}`);
    throw new ValidationError('INVALID_TIMESTAMP');
  }

  if (existingTransfer && existingTransfer.timestamp > req.timestamp) {
    log.error(`Timestamp ${req.timestamp} < previous transfer timestamp of ${existingTransfer.timestamp}`);
    throw new ValidationError('INVALID_TIMESTAMP');
  }

  // If the username is owned by someone, we need to ensure that only the owner can transfer it
  if (existingTransfer && existingTransfer.to !== 0 && existingTransfer.to !== req.from) {
    log.error(`Trying to transfer username ${req.username} from ${req.from} but it is owned by ${existingTransfer.to}`);
    throw new ValidationError('USERNAME_TAKEN');
  }

  if (req.from === 0) {
    // Mint
    if (existingTransfer && existingTransfer.to !== 0) {
      throw new ValidationError('USERNAME_TAKEN');
    }
  } else if (req.to === 0) {
    // Burn
    if (!existingTransfer || existingTransfer.to === 0) {
      throw new ValidationError('USERNAME_NOT_FOUND');
    }
  } else {
    // Transfer
    if (!existingTransfer) {
      throw new ValidationError('USERNAME_NOT_FOUND');
    }
  }

  // Non-admin users can only change their name once every 28 days
  if (
    existingTransfer &&
    !getAdminAddress(req.userFid) &&
    req.timestamp < existingTransfer.timestamp + NAME_CHANGE_DELAY
  ) {
    throw new ValidationError('THROTTLED');
  }

  // The signed message is only (name, timestamp, owner). It does not cover from, to or fid, and both signatures of a
  // transfer are public. A new transfer must therefore have a strictly newer timestamp than the latest one for the
  // name, so that a signature can produce one transfer only. This check is last so that requests which were already
  // rejected keep their error code.
  if (existingTransfer && !(req.timestamp > existingTransfer.timestamp)) {
    log.error(`Timestamp ${req.timestamp} was already used by transfer ${existingTransfer.id} of ${req.username}`);
    throw new ValidationError('INVALID_TIMESTAMP');
  }
}

export async function getLatestTransfer(db: Kysely<Database>, name?: string) {
  const baseQuery = db.selectFrom('transfers').selectAll();
  const query = name ? baseQuery.where('username', '=', name) : baseQuery;
  return toTransferResponse(await query.orderBy('timestamp', 'desc').limit(1).executeTakeFirst());
}

export async function getCurrentUsername(fid: number, db: Kysely<Database>) {
  // fid 0 is the mint/burn address, so it can never have a username
  if (fid === 0) {
    return undefined;
  }
  // To get the current username, we need to get the most recent transfer and ensure the fid is the receiver
  const transfer = await db
    .selectFrom('transfers')
    .select(['username', 'from', 'to'])
    .where(({ or, eb }) => {
      return or([eb('from', '=', fid), eb('to', '=', fid)]);
    })
    .orderBy('timestamp', 'desc')
    .limit(1)
    .executeTakeFirst();

  // The most recent transfer to the fid is the current username. We have validations that ensure there can only be
  // one name per fid
  if (transfer && transfer.to === fid) {
    return transfer.username;
  } else {
    return undefined;
  }
}

function toTransferResponse(row: Selectable<TransfersTable> | undefined) {
  if (!row) {
    return undefined;
  }
  return {
    id: row.id,
    timestamp: row.timestamp,
    username: row.username,
    owner: bytesToHex(row.owner),
    from: row.from,
    to: row.to,
    user_signature: bytesToHex(row.userSignature),
    server_signature: bytesToHex(row.serverSignature),
  };
}

export async function getTransferById(id: number, db: Kysely<Database>) {
  const row = await db.selectFrom('transfers').selectAll().where('id', '=', id).executeTakeFirst();
  return toTransferResponse(row);
}

export async function getTransferHistory(filterOpts: TransferHistoryFilter, db: Kysely<Database>) {
  let query = db.selectFrom('transfers').selectAll();
  if (filterOpts.fromId) {
    query = query.where('id', '>', filterOpts.fromId);
  }
  if (filterOpts.fromTs) {
    query = query.where('timestamp', '>', filterOpts.fromTs);
  }
  if (filterOpts.name) {
    query = query.where('username', '=', filterOpts.name);
  }
  if (filterOpts.fid) {
    const _fid = filterOpts.fid;
    query = query.where(({ or, eb }) => {
      return or([eb('from', '=', _fid), eb('to', '=', _fid)]);
    });
  }

  // If we're filtering by timestamp, we need to order by timestamp first because clients may use that as the high watermark
  if (filterOpts.fromTs) {
    query = query.orderBy('timestamp');
  }

  const res = await query.orderBy('id').limit(PAGE_SIZE).execute();
  return res.map(toTransferResponse);
}
