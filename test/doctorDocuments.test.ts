/** Who may open a doctor's certificates. Runs without a database or S3. */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';

Object.assign(process.env, {
  NODE_ENV: 'test',
  VERCEL: '1',
  MONGO_URI: 'mongodb://127.0.0.1:1/unused',
  JWT_SECRET: 'test-only-secret-test-only-secret-1234',
  JWT_REFRESH_SECRET: 'test-only-secret-test-only-secret-5678',
  AWS_REGION: 'ap-south-1',
  AWS_ACCESS_KEY_ID: 'test',
  AWS_SECRET_ACCESS_KEY: 'test',
  AWS_S3_BUCKET_NAME: 'test-bucket',
});

const OWNER = 'a'.repeat(24);
const OTHER = 'b'.repeat(24);
const admins: Record<string, string> = { ['1'.repeat(24)]: 'SUPER_ADMIN', ['2'.repeat(24)]: 'MODERATOR', ['3'.repeat(24)]: 'FRONT_DESK' };
const doctorRow = () => ({
  _id: OWNER,
  sessionVersion: 0,
  degreeDetails: { degreeName: 'MBBS', documentUrl: 'doctor-kyc/degree.pdf' },
  licenseDetails: { documentUrl: 'doctor-kyc/odd.svg' },
  identityProofUrl: 'https://old.example/id.png',
  createdAt: new Date(0),
});

let base = '';
let close = () => {};
let token: (id: string, role: 'user' | 'doctor' | 'admin') => string;

before(async () => {
  const { default: app } = require('../src/app') as typeof import('../src/app');
  const { Doctor } = require('../src/models/Doctor') as typeof import('../src/models/Doctor');
  const { Patient } = require('../src/models/Patient') as typeof import('../src/models/Patient');
  const { Admin } = require('../src/models/Admin') as typeof import('../src/models/Admin');
  const { s3Client } = require('../src/config/s3') as typeof import('../src/config/s3');
  const { signAccessToken } = require('../src/utils/jwt') as typeof import('../src/utils/jwt');

  const query = (value: unknown) => {
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'populate', 'sort', 'skip', 'limit', 'lean']) q[m] = () => q;
    q.exec = async () => value;
    q.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(value).then(ok, bad);
    return q;
  };
  const stub = (model: object, name: string, fn: (...a: never[]) => unknown) => Object.assign(model, { [name]: fn });
  stub(Doctor, 'findById', (id: string) => query(id === OWNER ? doctorRow() : id === OTHER ? { _id: OTHER, sessionVersion: 0 } : null));
  stub(Doctor, 'find', () => query([doctorRow()]));
  stub(Doctor, 'countDocuments', () => query(1));
  stub(Patient, 'findById', () => query({ sessionVersion: 0 }));
  stub(Admin, 'findById', (id: string) => query(admins[id] ? { _id: id, name: 'A', role: admins[id], clinicIds: [] } : null));
  stub(s3Client!, 'send', async (cmd: { input: { Key: string } }) => ({
    Body: Readable.from([Buffer.from('FILE:' + cmd.input.Key)]),
    ContentType: cmd.input.Key.endsWith('.pdf') ? 'application/pdf' : 'image/svg+xml',
  }));

  token = (id, role) => signAccessToken({ id, role, sv: 0 } as never);
  const server = app.listen(0);
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
after(() => close());

const get = (path: string, auth?: string) => fetch(base + path, { headers: auth ? { Authorization: `Bearer ${auth}` } : {} });
const degree = `/doctor-documents/${OWNER}/degree`;

test('nobody gets in without signing in', async () => {
  assert.equal((await get(degree)).status, 401);
  assert.equal((await get(degree, 'not-a-token')).status, 401);
});

test('the doctor can open their own certificate', async () => {
  const res = await get(degree, token(OWNER, 'doctor'));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'FILE:doctor-kyc/degree.pdf');
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
});

test('super admins and moderators can open it', async () => {
  for (const id of ['1', '2']) assert.equal((await get(degree, token(id.repeat(24), 'admin'))).status, 200);
});

test('other doctors, patients, front desk and removed admins cannot', async () => {
  assert.equal((await get(degree, token(OTHER, 'doctor'))).status, 403);
  assert.equal((await get(degree, token(OWNER, 'user'))).status, 403);
  assert.equal((await get(degree, token('3'.repeat(24), 'admin'))).status, 403);
  assert.equal((await get(degree, token('9'.repeat(24), 'admin'))).status, 403);
});

test('unknown, missing and pre-S3 documents are 404', async () => {
  const auth = token(OWNER, 'doctor');
  assert.equal((await get(`/doctor-documents/${OWNER}/password`, auth)).status, 404);
  assert.equal((await get(`/doctor-documents/${OWNER}/constructor`, auth)).status, 404);
  assert.equal((await get(`/doctor-documents/${OWNER}/identity`, auth)).status, 404);
  assert.equal((await get(`/doctor-documents/${OTHER}/degree`, token(OTHER, 'doctor'))).status, 404);
});

test('file types that can run scripts are download-only', async () => {
  const res = await get(`/doctor-documents/${OWNER}/license`, token(OWNER, 'doctor'));
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(res.headers.get('content-disposition'), 'attachment');
});

test('API responses contain checked addresses, never S3 links or keys', async () => {
  const admin = token('1'.repeat(24), 'admin');
  for (const [path, auth] of [['/doctor/profile', token(OWNER, 'doctor')], ['/admin/doctors', admin], ['/admin/kyc/pending', admin]]) {
    const res = await get(path, auth);
    const body = await res.text();
    assert.equal(res.status, 200, path);
    assert.ok(body.includes(degree), path);
    assert.ok(!/amazonaws|X-Amz|doctor-kyc\//.test(body), path);
  }
});
