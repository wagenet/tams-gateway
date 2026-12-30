import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';

import deleteS3Objects from './deleteS3Objects';

const servers: Server[] = [];
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

afterEach(() => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

// The real S3 client: the time limit is its own.
it('reports the objects of a store that never answers as failed', async () => {
  const deleted = vi.fn();
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
  vi.stubEnv(
    'S3_ENDPOINT_URL',
    await listen(
      createServer((_req, res) => {
        deleted();
        res.setHeader('content-type', 'application/xml');
        res.end(
          '<DeleteResult><Deleted><Key>o1</Key></Deleted></DeleteResult>'
        );
      })
    )
  );
  vi.stubEnv('S3_SECONDARY_ENDPOINT_URL', await listen(createServer(() => {})));
  vi.stubEnv('S3_SECONDARY_ACCESS_KEY_ID', 'test');
  vi.stubEnv('S3_SECONDARY_SECRET_ACCESS_KEY', 'test');

  const result = await deleteS3Objects(['b/o1'], 200);

  expect(deleted).toHaveBeenCalledOnce();
  expect(result.deleted).toEqual([]);
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0].object_id).toBe('b/o1');
});

it('gives up on an answer that stops partway', async () => {
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
  vi.stubEnv(
    'S3_ENDPOINT_URL',
    await listen(
      createServer((_req, res) => {
        res.setHeader('content-type', 'application/xml');
        res.write('<DeleteResult>');
      })
    )
  );

  const result = await deleteS3Objects(['b/o1'], 200);

  expect(result.deleted).toEqual([]);
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0].object_id).toBe('b/o1');
});
