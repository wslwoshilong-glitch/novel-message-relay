import { open, readFile, rename, mkdir, readdir, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

const HASH = /^[0-9a-f]{64}$/;
const INPUT_KEYS = new Set(['message', 'kind', 'chapter', 'revision', 'message_id']);
const IMMUTABLE = new Set(['id', 'input', 'threadId', 'payloadHash', 'createdAt']);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

function assertJson(value, label, depth = 0) {
  if (depth > 64) throw new Error(`${label}: JSON nesting is too deep.`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) throw new Error(`${label}: sparse arrays are not supported.`);
      assertJson(value[i], label, depth + 1);
    }
    return;
  }
  if (!plain(value)) throw new Error(`${label}: only ordinary JSON values are supported.`);
  for (const [key, child] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error(`${label}: unsafe property name.`);
    assertJson(child, label, depth + 1);
  }
}

function normalize(input) {
  if (!plain(input)) throw new Error('Input must be an object.');
  for (const key of Object.keys(input)) if (!INPUT_KEYS.has(key)) throw new Error(`Unsupported input field: ${key}`);
  if (typeof input.message !== 'string' || !input.message.trim()) throw new Error('message must be nonempty text.');
  const kind = input.kind === undefined ? 'message' : input.kind;
  if (!['message', 'draft'].includes(kind)) throw new Error('Invalid message kind.');
  const output = { message: input.message, kind };
  for (const key of ['chapter', 'revision']) {
    if (Object.hasOwn(input, key)) {
      if (!Number.isSafeInteger(input[key]) || input[key] < 1) throw new Error(`${key} must be a positive safe integer.`);
      output[key] = input[key];
    }
  }
  if (kind === 'draft' && (!Object.hasOwn(output, 'chapter') || !Object.hasOwn(output, 'revision'))) {
    throw new Error('Drafts require chapter and revision.');
  }
  if (Object.hasOwn(input, 'message_id')) {
    if (typeof input.message_id !== 'string' || !input.message_id.trim() || input.message_id.length > 1024) {
      throw new Error('message_id must be nonempty text of at most 1024 characters.');
    }
    output.message_id = input.message_id;
  }
  return output;
}

function identity(input, threadId) {
  if (typeof threadId !== 'string' || !threadId.trim()) throw new Error('threadId must be nonempty text.');
  const normalized = normalize(input);
  const payload = { message: normalized.message, kind: normalized.kind };
  for (const key of ['chapter', 'revision']) if (Object.hasOwn(normalized, key)) payload[key] = normalized[key];
  const payloadHash = hash(JSON.stringify(payload));
  // Both variants are scoped to their editor. No message can be reused across branches.
  const id = Object.hasOwn(normalized, 'message_id')
    ? hash(JSON.stringify([threadId, normalized.message_id]))
    : hash(JSON.stringify([threadId, payload]));
  return { input: normalized, payloadHash, id };
}

function assertId(id) {
  if (typeof id !== 'string' || !HASH.test(id)) throw new Error('Record ID must be 64 lowercase hexadecimal characters.');
}

function validate(record, expectedId) {
  if (!plain(record)) throw new Error('Record must be an object.');
  assertJson(record, 'Record');
  assertId(record.id);
  if (record.id !== expectedId) throw new Error('Record ID does not match its filename.');
  if (typeof record.state !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(record.state)) throw new Error('Record has an invalid state.');
  if (typeof record.payloadHash !== 'string' || !HASH.test(record.payloadHash)) throw new Error('Record has an invalid payloadHash.');
  const derived = identity(record.input, record.threadId);
  if (derived.id !== record.id || derived.payloadHash !== record.payloadHash) throw new Error('Record input or identity checksum does not match.');
  for (const key of ['createdAt', 'updatedAt']) {
    if (typeof record[key] !== 'string' || !Number.isFinite(Date.parse(record[key])) || new Date(record[key]).toISOString() !== record[key]) {
      throw new Error(`Record has an invalid ${key}.`);
    }
  }
  if (Date.parse(record.updatedAt) < Date.parse(record.createdAt)) throw new Error('Record updatedAt precedes createdAt.');
  if (Object.hasOwn(record, 'review')) {
    if (!plain(record.review) || typeof record.review.reply !== 'string' || !record.review.reply.trim() || !['approved','approved_with_pending_fixes','revise','needs_author','discussion'].includes(record.review.verdict) || Object.keys(record.review).some(key=>!['reply','verdict','continuity'].includes(key))) {
      throw new Error('Record review must contain text reply and verdict.');
    }
    if (Object.hasOwn(record.review, 'continuity') && record.review.continuity !== null && !plain(record.review.continuity)) {
      throw new Error('Record review continuity must be an object or null.');
    }
  }
  return record;
}

export class RequestStore {
  constructor(directory) {
    if (typeof directory !== 'string' || !directory.trim()) throw new Error('A request-store directory is required.');
    this.directory = path.resolve(directory);
    this.fileOperations = new Map();
  }

  async init() { await mkdir(this.directory, { recursive: true }); }
  // Only the broker holding the editor-wide OS lock may call this startup recovery.
  async recoverAbandonedLocks() {
    for (const name of await readdir(this.directory)) {
      if (!/^[0-9a-f]{64}\.lock$/.test(name)) continue;
      const file=path.join(this.directory,name);
      let owner;try{owner=JSON.parse(await readFile(file,'utf8'));}catch{throw new Error(`Interrupted record lock ${name} needs inspection; no message was resent.`);}
      if(!Number.isSafeInteger(owner.pid)||owner.pid<=0)throw new Error(`Invalid record lock ${name}; no message was resent.`);
      try{process.kill(owner.pid,0);throw new Error(`Record ${name} still has a live writer; no lock was removed.`);}
      catch(error){if(error.code!=='ESRCH')throw error;}
      await unlink(file);
    }
  }
  file(id) { assertId(id); return path.join(this.directory, `${id}.json`); }

  // A status poll must not keep a Windows file handle open during atomic replacement.
  async withFile(id, operation) {
    const prior = this.fileOperations.get(id) ?? Promise.resolve();
    const task = prior.then(operation, operation);
    this.fileOperations.set(id, task);
    try { return await task; }
    finally { if (this.fileOperations.get(id) === task) this.fileOperations.delete(id); }
  }

  async get(id) { return this.withFile(id, () => this.readRecord(id)); }
  async readRecord(id) {
    const file = this.file(id);
    let text;
    try { text = await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try { return validate(JSON.parse(text), id); }
    catch (error) { throw new Error(`Damaged request record ${id}: ${error.message}`, { cause: error }); }
  }

  async locked(id, work) {
    assertId(id);
    const lockPath = path.join(this.directory, `${id}.lock`);
    let handle;
    // Do not reclaim abandoned locks speculatively. A real owner may still be writing.
    for (let attempt = 0; attempt < 250; attempt++) {
      try { handle = await open(lockPath, 'wx'); break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; await wait(10); }
    }
    if (!handle) throw new Error(`Request record ${id} is locked or an interrupted write needs inspection. Nothing was resent.`);
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), 'utf8');
      await handle.sync();
      return await work();
    } finally {
      await handle.close();
      try { await unlink(lockPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  async publish(id, record) { return this.withFile(id, () => this.replaceRecord(id, record)); }
  async replaceRecord(id, record) {
    validate(record, id);
    const temporary = path.join(this.directory, `.${id}-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(temporary, 'wx');
      await handle.writeFile(JSON.stringify(record, null, 2), 'utf8');
      await handle.sync();
      await handle.close(); handle = null;
      for (let retry = 0; ; retry++) {
        try { await rename(temporary, this.file(id)); break; }
        catch (error) { if (!['EPERM', 'EACCES'].includes(error.code) || retry >= 8) throw error; await wait(Math.min(80, 5 * 2 ** retry) + retry); }
      }
    } finally {
      if (handle) await handle.close();
      try { await unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  async claim(input, threadId) {
    await this.init();
    const derived = identity(input, threadId);
    const check = record => {
      if (record.payloadHash !== derived.payloadHash || record.threadId !== threadId) {
        throw new Error('The same message_id was reused with different message content or draft metadata. Use a new message_id.');
      }
      return { record, existing: true };
    };
    const existing = await this.get(derived.id);
    if (existing) return check(existing);
    return this.locked(derived.id, async () => {
      const found = await this.get(derived.id);
      if (found) return check(found);
      const now = new Date().toISOString();
      const record = { id: derived.id, input: derived.input, threadId, payloadHash: derived.payloadHash, state: 'prepared', createdAt: now, updatedAt: now };
      await this.publish(derived.id, record);
      return { record, existing: false };
    });
  }

  async update(id, patch) {
    assertId(id);
    if (!plain(patch)) throw new Error('Record patch must be an object.');
    assertJson(patch, 'Record patch');
    for (const key of Object.keys(patch)) if (IMMUTABLE.has(key)) throw new Error(`Immutable request field: ${key}`);
    return this.locked(id, async () => {
      const record = await this.get(id);
      if (!record) throw new Error(`Request record ${id} was not found.`);
      const now = new Date(Math.max(Date.now(), Date.parse(record.updatedAt))).toISOString();
      const updated = { ...record, ...patch, updatedAt: now };
      await this.publish(id, updated);
      return updated;
    });
  }

  async allRecords() {
    let names;
    try { names = await readdir(this.directory); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const records = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      assertId(id);
      const record = await this.get(id);
      if (!record) throw new Error(`Request record ${id} disappeared while listing.`);
      records.push(record);
    }
    records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    return records;
  }

  async list(limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000) throw new Error('limit must be an integer between 0 and 1000.');
    return (await this.allRecords()).slice(0, limit);
  }

  async recoverInterrupted() {
    const recovered = [];
    // Read all records, not only the default recent twenty.
    for (const record of await this.allRecords()) {
      if (['submitting', 'running', 'cancelling'].includes(record.state)) {
        recovered.push(await this.update(record.id, {
          state: 'delivery_unknown', recovery: { fromState: record.state, at: new Date().toISOString(), message: 'The prior process stopped while delivery or generation was in progress. Do not resend automatically; inspect the editor history first.' }
        }));
      } else if (['prepared', 'awaiting_approval'].includes(record.state)) {
        recovered.push(await this.update(record.id, {
          state: 'cancelled_not_sent', recovery: { fromState: record.state, at: new Date().toISOString(), message: 'The prior process stopped before sending. No automatic resend was performed.' }
        }));
      }
    }
    return recovered;
  }
}
