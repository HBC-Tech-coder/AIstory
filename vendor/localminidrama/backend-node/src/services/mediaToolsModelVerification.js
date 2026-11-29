'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FILE = 'model-verification-v1.json';
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const HASH = /^[a-f0-9]{64}$/;
const OPERATION = /^(understand-(text|image|video|audio)|generate-(text|image|video|speech|sound))$/;

function credentialScope(config) {
  if (!config || typeof config.api_key !== 'string' || !config.api_key || typeof config.base_url !== 'string') return null;
  return crypto.createHash('sha256').update(JSON.stringify([config.base_url, config.api_key])).digest('hex');
}

function registryPath(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
  return path.join(root, FILE);
}

function read(root) {
  const file = registryPath(root);
  if (!file) return [];
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) return [];
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || doc.schemaVersion !== 1 || !Array.isArray(doc.entries)) return [];
    return doc.entries.filter(entry => entry && Number.isSafeInteger(entry.configId) && entry.configId > 0
      && MODEL.test(entry.model || '') && typeof entry.verifiedAt === 'string'
      && HASH.test(entry.credentialScope || '') && (!entry.operation || OPERATION.test(entry.operation))
      && entry.evidence && HASH.test(entry.evidence.remoteTaskSha256 || ''));
  } catch { return []; }
}

function find(root, configId, model, resolution, scope) {
  return read(root).find(entry => entry.configId === Number(configId) && entry.model === model
    && (!entry.operation || entry.operation === 'generate-video') && entry.credentialScope === scope
    && (resolution === undefined || entry.evidence.resolution === resolution)) || null;
}

function resolutions(root, configId, model, scope) {
  return [...new Set(read(root).filter(entry => entry.configId === Number(configId) && entry.model === model
    && (!entry.operation || entry.operation === 'generate-video') && entry.credentialScope === scope)
    .map(entry => entry.evidence.resolution).filter(value => typeof value === 'string' && value))];
}

function findOperation(root, configId, model, operation, scope) {
  if (!OPERATION.test(operation || '') || !HASH.test(scope || '')) return null;
  if (operation === 'generate-video') return find(root, configId, model, undefined, scope);
  return read(root).find(entry => entry.configId === Number(configId) && entry.model === model
    && entry.operation === operation && entry.credentialScope === scope) || null;
}

function writeEntries(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ schemaVersion: 1, entries }), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function record(root, evidence) {
  const file = registryPath(root);
  if (!file || !evidence || !Number.isSafeInteger(evidence.configId) || evidence.configId <= 0
    || !MODEL.test(evidence.model || '') || typeof evidence.remoteId !== 'string' || !evidence.remoteId
    || !HASH.test(evidence.credentialScope || '')) return false;
  const resolution = evidence.resolution || null;
  const entries = read(root).filter(entry => !(entry.configId === evidence.configId && entry.model === evidence.model
    && (!entry.operation || entry.operation === 'generate-video')
    && entry.evidence.resolution === resolution && entry.credentialScope === evidence.credentialScope));
  entries.push({
    configId: evidence.configId,
    model: evidence.model,
    credentialScope: evidence.credentialScope,
    verifiedAt: new Date().toISOString(),
    evidence: {
      remoteTaskSha256: crypto.createHash('sha256').update(evidence.remoteId).digest('hex'),
      status: 'succeeded',
      resolution,
      ratio: evidence.ratio || null,
      duration: Number.isFinite(Number(evidence.duration)) ? Number(evidence.duration) : null,
    },
  });
  writeEntries(file, entries);
  return true;
}

function recordOperation(root, evidence) {
  const file = registryPath(root);
  if (!file || !evidence || !Number.isSafeInteger(evidence.configId) || evidence.configId <= 0
    || !MODEL.test(evidence.model || '') || !OPERATION.test(evidence.operation || '')
    || evidence.operation === 'generate-video' || !HASH.test(evidence.credentialScope || '')
    || typeof evidence.resultId !== 'string' || !evidence.resultId) return false;
  const entries = read(root).filter(entry => !(entry.configId === evidence.configId
    && entry.model === evidence.model && entry.operation === evidence.operation
    && entry.credentialScope === evidence.credentialScope));
  entries.push({
    configId: evidence.configId, model: evidence.model, operation: evidence.operation,
    credentialScope: evidence.credentialScope, verifiedAt: new Date().toISOString(),
    evidence: {remoteTaskSha256: crypto.createHash('sha256').update(evidence.resultId).digest('hex'),
      status:'succeeded', resolution:null},
  });
  writeEntries(file, entries);
  return true;
}

module.exports = { FILE, credentialScope, find, findOperation, read, record, recordOperation, registryPath, resolutions };
