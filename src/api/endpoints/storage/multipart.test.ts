import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { allocationsClient } from '../../../db/client';
import { DEFAULT_STORE_ID, SECONDARY_STORE_ID } from '../../utils/stores';

const MIB = 1024 * 1024;
const PART = 5 * MIB;
const TOKEN = 'secret';

interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, unknown>;
  body: string;
}

// An S3 store holding one upload, `up-1`, with the part sizes in `parts`. The
// gateway talks to it with the real S3 client.
class FakeStore {
  requests: Request[] = [];
  parts = new Map<number, number>();
  // More <Part> entries, listed after those of `parts`.
  extra = '';
  open = true;
  pageSize = 1000;
  // Answer every part listing as truncated, with the next-page marker at 1.
  stuck = false;
  fail?: { status: number; code: string; on?: string };
  url = '';
  #server?: Server;

  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const url = new URL(req.url ?? '', 'http://store');
        const request = {
          method: req.method ?? '',
          path: url.pathname,
          query: url.searchParams,
          headers: req.headers,
          body
        };
        this.requests.push(request);
        const [status, answer] = this.#answer(request);
        res.writeHead(status, { 'content-type': 'application/xml' });
        res.end(status === 204 ? undefined : answer);
      });
    });
    await new Promise<void>((r) => this.#server?.listen(0, '127.0.0.1', r));
    const { port } = this.#server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
    return this;
  }

  stop(): void {
    this.#server?.closeAllConnections();
    this.#server?.close();
  }

  #answer({ method, query }: Request): [number, string] {
    const error = (status: number, code: string): [number, string] => [
      status,
      `<Error><Code>${code}</Code><Message>no</Message></Error>`
    ];
    if (this.fail && (this.fail.on ?? method) === method)
      return error(this.fail.status, this.fail.code);
    if (query.has('uploads')) return [200, '<R><UploadId>up-1</UploadId></R>'];
    if (!this.open || query.get('uploadId') !== 'up-1')
      return error(404, 'NoSuchUpload');
    if (method === 'GET' && this.stuck)
      return [
        200,
        '<R><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker></R>'
      ];
    if (method === 'GET') {
      const after = Number(query.get('part-number-marker') ?? 0);
      const rest = [...this.parts].filter(([n]) => n > after);
      const page = rest.slice(0, this.pageSize);
      const xml = page.map(
        ([n, size]) =>
          `<Part><PartNumber>${n}</PartNumber><Size>${size}</Size><ETag>"e${n}"</ETag></Part>`
      );
      // A last page also carries a marker, as some stores send it.
      return [
        200,
        `<R>${xml.join('')}${this.extra}<IsTruncated>${rest.length > page.length}</IsTruncated><NextPartNumberMarker>${page.at(-1)?.[0] ?? 0}</NextPartNumberMarker></R>`
      ];
    }
    this.open = false;
    return method === 'DELETE' ? [204, ''] : [200, '<R><ETag>"all"</ETag></R>'];
  }
}

const entry = (n: number, size: number, etag: string, day: string): string =>
  `<Part><PartNumber>${n}</PartNumber><Size>${size}</Size><ETag>"${etag}"</ETag><LastModified>${day}T00:00:00.000Z</LastModified></Part>`;

let store: FakeStore;
let second: FakeStore;
let app: ReturnType<typeof api>;
let allocate: ReturnType<typeof vi.spyOn>;
let record: ReturnType<typeof vi.spyOn>;
let rewrite: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  store = await new FakeStore().start();
  second = await new FakeStore().start();
  vi.stubEnv('S3_BUCKET', 'tams');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'first');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
  vi.stubEnv('S3_ENDPOINT_URL', store.url);
  vi.stubEnv('S3_SECONDARY_ENDPOINT_URL', second.url);
  vi.stubEnv('S3_SECONDARY_ACCESS_KEY_ID', 'second');
  vi.stubEnv('S3_SECONDARY_SECRET_ACCESS_KEY', 'test');
  allocate = vi.spyOn(allocationsClient, 'bulk').mockResolvedValue([]);
  // No allocation record, unless a test gives the upload one.
  record = vi
    .spyOn(allocationsClient, 'get')
    .mockRejectedValue({ statusCode: 404 });
  rewrite = vi
    .spyOn(allocationsClient, 'insert')
    .mockResolvedValue({ ok: true, id: 'tams/obj', rev: '2-b' });
  app = api({ title: 'test', apiToken: TOKEN, enableUi: false });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  store.stop();
  second.stop();
  await app.close();
});

const post = (url: string, payload: object, token = TOKEN) =>
  app.inject({
    method: 'POST',
    url,
    payload,
    headers: { authorization: `Bearer ${token}` }
  });
const upload = { object_id: 'tams/obj', upload_id: 'up-1' };
// Three parts, the last one 7 bytes.
const sized = { ...upload, size: 2 * PART + 7, part_size: PART };
const parts = (body: object = sized) => post('/storage/multipart/parts', body);
const complete = (body: object = sized) =>
  post('/storage/multipart/complete', body);
const abort = (body: object = upload) => post('/storage/multipart/abort', body);
const numbers = (res: Awaited<ReturnType<typeof post>>) =>
  res.json().parts.map((p: { part_number: number }) => p.part_number);

describe('POST /flows/:id/storage/multipart', () => {
  it('starts an upload in the bucket and says how to read the object', async () => {
    const res = await post('/flows/f/storage/multipart', {
      content_type: 'video/mp4'
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual([
      'get_url',
      'object_id',
      'upload_id'
    ]);
    expect(body.object_id).toMatch(/^tams\/[0-9a-f-]{36}$/);
    expect(body.upload_id).toBe('up-1');
    expect(body.get_url.storage_id).toBe(DEFAULT_STORE_ID);
    expect(body.get_url.presigned).toBe(true);
    const url = new URL(body.get_url.url);
    expect(url.origin + url.pathname).toBe(`${store.url}/${body.object_id}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('43200');

    const [request] = store.requests;
    expect(request.path).toBe(`/${body.object_id}`);
    expect(request.headers['content-type']).toBe('video/mp4');
  });

  it('records that any flow may register the object, for 12 hours', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const res = await post('/flows/f/storage/multipart', {});
    const { object_id } = res.json();
    expect(allocate).toHaveBeenCalledWith({
      docs: [
        expect.objectContaining({
          _id: object_id,
          flow_id: 'f',
          allocated_at: 43_201_000,
          any_flow: true
        })
      ]
    });
  });

  it('dates the record by MULTIPART_UPLOAD_WINDOW_SEC', async () => {
    vi.stubEnv('MULTIPART_UPLOAD_WINDOW_SEC', '60');
    vi.resetModules();
    const { default: configured } = await import('./multipart');
    const { allocationsClient: client } = await import('../../../db/client');
    const bulk = vi.spyOn(client, 'bulk').mockResolvedValue([]);
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const own = fastify();
    own.register(configured);
    await own.inject({
      method: 'POST',
      url: '/flows/f/storage/multipart',
      payload: {}
    });
    await own.close();

    expect(bulk).toHaveBeenCalledWith({
      docs: [expect.objectContaining({ allocated_at: 61_000 })]
    });
  });

  it('defaults to MPEG-TS', async () => {
    await post('/flows/f/storage/multipart', {});
    expect(store.requests[0].headers['content-type']).toBe('video/mp2t');
  });

  it('starts it in the store named by storage_id', async () => {
    const res = await post('/flows/f/storage/multipart', {
      storage_id: SECONDARY_STORE_ID
    });
    expect(res.statusCode).toBe(201);
    expect(store.requests).toHaveLength(0);
    expect(second.requests).toHaveLength(1);
    expect(res.json().get_url.url.startsWith(second.url)).toBe(true);
    expect(res.json().get_url.storage_id).toBe(SECONDARY_STORE_ID);
  });
});

describe('POST /storage/multipart/parts', () => {
  it('presigns every part of a new upload', async () => {
    const res = await parts();
    expect(res.statusCode).toBe(200);
    expect(numbers(res)).toEqual([1, 2, 3]);
    const url = new URL(res.json().parts[1].url);
    expect(url.origin + url.pathname).toBe(`${store.url}/tams/obj`);
    expect(url.searchParams.get('partNumber')).toBe('2');
    expect(url.searchParams.get('uploadId')).toBe('up-1');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
  });

  it('leaves out stored parts and offers one of the wrong size again', async () => {
    store.parts = new Map([
      [1, PART],
      [2, PART - 1],
      [3, 7]
    ]);
    expect(numbers(await parts())).toEqual([2]);
  });

  it('answers an empty list when every part is stored', async () => {
    store.parts = new Map([
      [1, PART],
      [2, PART]
    ]);
    const res = await parts({ ...sized, size: 2 * PART });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ parts: [] });
  });

  it('takes a file smaller than one part as a single part', async () => {
    expect(numbers(await parts({ ...sized, size: 1 }))).toEqual([1]);
  });

  it('counts a part that is listed with its right and a wrong size', async () => {
    store.parts = new Map([[1, 7]]);
    store.extra = entry(1, 100, 'other', '2026-01-02');
    expect(numbers(await parts({ ...sized, size: 7 }))).toEqual([]);
  });

  it('reads every page of the stored parts', async () => {
    store.pageSize = 1;
    store.parts = new Map([
      [1, PART],
      [2, PART],
      [3, 7]
    ]);
    expect(numbers(await parts())).toEqual([]);
    expect(store.requests).toHaveLength(3);
  });

  it('gives up when the next-page marker does not advance', async () => {
    store.stuck = true;
    const res = await parts();
    expect(res.statusCode).toBe(502);
    expect(res.json().message ?? res.body).toContain('stuck at marker 1');
    expect(store.requests).toHaveLength(2);
  });

  it('uses the store named by storage_id', async () => {
    const res = await parts({ ...sized, storage_id: SECONDARY_STORE_ID });
    expect(second.requests).toHaveLength(1);
    const url = new URL(res.json().parts[0].url);
    expect(url.origin).toBe(second.url);
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^second\//);
  });
});

describe('POST /storage/multipart/complete', () => {
  it("completes with the store's ETags, in order", async () => {
    // Part 4 is beyond the end of the file.
    store.parts = new Map([
      [1, PART],
      [2, PART],
      [3, 7],
      [4, 9]
    ]);
    const res = await complete();
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(['get_url']);
    const { get_url } = res.json();
    expect(get_url.storage_id).toBe(DEFAULT_STORE_ID);
    expect(get_url.presigned).toBe(true);
    const url = new URL(get_url.url);
    expect(url.pathname).toBe('/tams/obj');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('43200');

    const sent = store.requests.at(-1);
    expect(sent?.method).toBe('POST');
    expect(
      [
        ...(sent?.body ?? '').matchAll(/<ETag>(.*?)<\/ETag><PartNumber>(\d+)</g)
      ].map(([, etag, n]) => [n, etag.replaceAll('&quot;', '"')])
    ).toEqual([
      ['1', '"e1"'],
      ['2', '"e2"'],
      ['3', '"e3"']
    ]);
  });

  it.each<[string, [number, number][]]>([
    [
      'missing',
      [
        [1, PART],
        [3, 7]
      ]
    ],
    [
      'the wrong size',
      [
        [1, PART],
        [2, 7],
        [3, 7]
      ]
    ]
  ])('answers 409 and completes nothing if a part is %s', async (_, have) => {
    store.parts = new Map(have);
    expect((await complete()).statusCode).toBe(409);
    expect(store.requests.map((r) => r.method)).toEqual(['GET']);
  });

  it('uses the newest entry of the right size for a part listed twice', async () => {
    store.extra =
      entry(1, 7, 'old', '2026-01-01') +
      entry(1, 7, 'newest', '2026-01-03') +
      entry(1, 7, 'older', '2026-01-02') +
      entry(1, 9, 'wrong-size', '2026-01-04');
    expect((await complete({ ...sized, size: 7 })).statusCode).toBe(200);
    expect(store.requests.at(-1)?.body).toContain('newest');
  });

  it('answers 409 if a part was replaced after the listing', async () => {
    store.parts = new Map([[1, 7]]);
    store.fail = { status: 400, code: 'InvalidPart', on: 'POST' };
    expect((await complete({ ...sized, size: 7 })).statusCode).toBe(409);
  });
});

describe('the upload window', () => {
  const HOUR = 3600_000;
  const held = (extra: object = { any_flow: true }) =>
    record.mockResolvedValue({
      _id: 'tams/obj',
      _rev: '1-a',
      object_id: 'tams/obj',
      flow_id: 'f',
      allocated_at: 1,
      ...extra
    } as never);
  const restarted = expect.objectContaining({
    _rev: '1-a',
    any_flow: true,
    allocated_at: 1_000 + 12 * HOUR
  });

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    store.parts = new Map([
      [1, PART],
      [2, PART],
      [3, 7]
    ]);
  });

  it.each([
    ['parts', parts],
    ['complete', complete]
  ])('restarts on %s', async (_, call) => {
    held();
    expect((await call()).statusCode).toBe(200);
    expect(rewrite).toHaveBeenCalledWith(restarted);
  });

  it('leaves the record of a single upload as it is', async () => {
    held({});
    expect((await parts()).statusCode).toBe(200);
    expect(rewrite).not.toHaveBeenCalled();
  });

  it('does not write back a record that is gone', async () => {
    expect((await parts()).statusCode).toBe(200);
    expect(rewrite).not.toHaveBeenCalled();
  });

  it('does not restart for an upload the store does not know', async () => {
    held();
    store.open = false;
    expect((await parts()).statusCode).toBe(404);
    expect(rewrite).not.toHaveBeenCalled();
  });

  it('answers as usual when another call wrote the record first', async () => {
    held();
    rewrite.mockRejectedValue({ statusCode: 409 });
    expect((await parts()).statusCode).toBe(200);
  });

  it('completes nothing when the window cannot be restarted', async () => {
    held();
    rewrite.mockRejectedValue(
      Object.assign(new Error('down'), { statusCode: 500 })
    );
    expect((await complete()).statusCode).toBe(500);
    expect(store.requests.map((r) => r.method)).toEqual(['GET']);
  });
});

describe('POST /storage/multipart/abort', () => {
  it('aborts the upload, and answers 204 again once it is gone', async () => {
    const res = await abort();
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(store.requests[0].method).toBe('DELETE');
    expect(store.open).toBe(false);
    expect((await abort()).statusCode).toBe(204);
  });

  it('does not report an abort the store refused as done', async () => {
    store.fail = { status: 403, code: 'AccessDenied' };
    expect((await abort()).statusCode).toBe(502);
  });
});

describe.each([
  ['parts', parts],
  ['complete', complete]
])('%s', (_, call) => {
  it('answers 404 for an upload the store does not know', async () => {
    store.open = false;
    expect((await call()).statusCode).toBe(404);
  });

  it('answers 502 for another failure, even a 404', async () => {
    store.fail = { status: 404, code: 'NoSuchBucket' };
    expect((await call()).statusCode).toBe(502);
  });

  it.each([
    ['a part_size under 5 MiB', { part_size: PART - 1 }],
    ['more than 1000 parts', { size: 1000 * PART + 1 }],
    ['an empty file', { size: 0 }]
  ])('rejects %s', async (_name, change) => {
    expect((await call({ ...sized, ...change })).statusCode).toBe(400);
    expect(store.requests).toHaveLength(0);
  });

  it('accepts 1000 parts', async () => {
    expect((await call({ ...sized, size: 1000 * PART })).statusCode).not.toBe(
      400
    );
  });
});

describe.each([
  ['parts', parts],
  ['complete', complete],
  ['abort', abort]
])('%s', (name, call) => {
  it.each([
    ['an object outside the bucket', { object_id: 'other/obj' }],
    ['a bucket with a longer name', { object_id: 'tams2/obj' }],
    ['no key', { object_id: 'tams/' }],
    ['an unknown storage_id', { storage_id: 'nope' }]
  ])('rejects %s', async (_name, change) => {
    expect((await call({ ...sized, ...change })).statusCode).toBe(400);
    expect(store.requests).toHaveLength(0);
  });

  it('needs the token', async () => {
    const res = await post(`/storage/multipart/${name}`, sized, 'wrong');
    expect(res.statusCode).toBe(401);
  });
});

it('create needs the token and a known storage_id', async () => {
  const url = '/flows/f/storage/multipart';
  expect((await post(url, {}, 'wrong')).statusCode).toBe(401);
  expect((await post(url, { storage_id: 'nope' })).statusCode).toBe(400);
  expect(store.requests).toHaveLength(0);
});
