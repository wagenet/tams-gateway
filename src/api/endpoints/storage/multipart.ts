import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  ListPartsCommand,
  type Part,
  type S3Client
} from '@aws-sdk/client-s3';
import { Static, Type } from '@sinclair/typebox';
import { FastifyPluginCallback } from 'fastify';
import { v4 as uuidv4 } from 'uuid';
import { allocationsClient } from '../../../db/client';
import { buildAllocation } from '../../../db/schemas/allocations/Allocation';
import GetUrl from '../../../db/schemas/storage/GetUrl';
import getOrUndefined from '../../../db/getOrUndefined';
import withCouchRetry from '../../../db/withCouchRetry';
import createS3URL from '../../utils/createS3URL';
import { buildClient, parseObjectId } from '../../utils/deleteS3Objects';
import ErrorResponse from '../../utils/error-response';
import httpError from '../../utils/http-error';
import { MULTIPART_UPLOAD_WINDOW_SEC } from '../../utils/minObjectTimeout';
import { stores, type Store } from '../../utils/stores';

// Upload of one media object in parts, so that a client on a poor connection can
// resume. Not in the TAMS spec. The gateway keeps no state of an upload beyond the
// object's allocation record: the client passes back its object_id, upload_id and
// storage_id, and the store knows which parts it holds.

// The smallest part S3 accepts anywhere but at the end.
const MIN_PART_SIZE = 5 * 1024 * 1024;
const MAX_PARTS = 1000;
const DEFAULT_CONTENT_TYPE = 'video/mp2t';
// Seconds. Long, because a client may read the object well after it began the
// upload. A part URL has the default 900 s, in which its PUT must start.
const GET_URL_TTL = 12 * 60 * 60;
// Per attempt until the store starts its answer, and for a whole call.
const REQUEST_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 60_000;

const CreateBody = Type.Object({
  content_type: Type.Optional(Type.String()),
  storage_id: Type.Optional(Type.String())
});
const CreateReply = Type.Object({
  object_id: Type.String(),
  upload_id: Type.String(),
  // Answers 404 until the upload is complete.
  get_url: GetUrl
});

const UploadBody = Type.Object({
  object_id: Type.String(),
  upload_id: Type.String({ minLength: 1 }),
  storage_id: Type.Optional(Type.String())
});
// Sizes are in bytes. Every part but the last is `part_size` long.
const SizedUploadBody = Type.Object({
  ...UploadBody.properties,
  size: Type.Integer({ minimum: 1 }),
  part_size: Type.Integer({ minimum: MIN_PART_SIZE })
});
const PartsReply = Type.Object({
  parts: Type.Array(
    Type.Object({ part_number: Type.Integer(), url: Type.String() })
  )
});
const CompleteReply = Type.Object({ get_url: GetUrl });

const schema = (description: string, body: object, response: object) => ({
  schema: { tags: ['Storage & Segments'], description, body, response }
});

const storeFor = (storageId?: string): Store => {
  const store = storageId
    ? stores().find((s) => s.id === storageId)
    : stores()[0];
  if (!store) throw httpError(400, `Unknown storage_id "${storageId}"`);
  return store;
};

const locationOf = (objectId: string): { Bucket: string; Key: string } => {
  const parsed = objectId.startsWith(`${process.env.S3_BUCKET}/`)
    ? parseObjectId(objectId)
    : undefined;
  if (!parsed) throw httpError(400, `Unknown object_id "${objectId}"`);
  return { Bucket: parsed.bucket, Key: parsed.key };
};

// The size each part must have, by index: part n is at n - 1.
const partSizes = (size: number, partSize: number): number[] => {
  const count = Math.ceil(size / partSize);
  if (count > MAX_PARTS)
    throw httpError(
      400,
      `More than ${MAX_PARTS} parts; use a larger part_size`
    );
  return Array.from({ length: count }, (_, i) =>
    Math.min(partSize, size - i * partSize)
  );
};

const errorName = (err: unknown): string | undefined =>
  err instanceof Error ? err.name : undefined;

// Run one store operation. An upload the store does not know becomes a 404 and
// any other failure of the store a 502.
const withStore = async <T>(
  store: Store,
  run: (client: S3Client, options: { abortSignal: AbortSignal }) => Promise<T>
): Promise<T> => {
  const client = buildClient(store, REQUEST_TIMEOUT_MS);
  const abortSignal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  try {
    return await run(client, { abortSignal });
  } catch (err) {
    if (err instanceof Error && 'statusCode' in err) throw err;
    if (errorName(err) === 'NoSuchUpload')
      throw httpError(404, 'No such upload');
    const reason = abortSignal.aborted
      ? `timed out after ${CALL_TIMEOUT_MS} ms`
      : err instanceof Error
        ? `${err.name}: ${err.message}`
        : String(err);
    throw httpError(502, `store ${store.id}: ${reason}`);
  } finally {
    client.destroy();
  }
};

type Upload = { Bucket: string; Key: string; UploadId: string };

const storedAt = (part?: Part): number => part?.LastModified?.getTime() ?? 0;

// The stored parts that have the size given for them, by number. A part sent
// twice may be listed twice (SeaweedFS does this; S3 lists the last one), and the
// newest entry of the right size counts.
const listParts = async (
  client: S3Client,
  upload: Upload,
  sizes: number[],
  options: { abortSignal: AbortSignal }
): Promise<Map<number, Part>> => {
  const parts = new Map<number, Part>();
  let PartNumberMarker: string | undefined;
  do {
    const page = await client.send(
      new ListPartsCommand({ ...upload, PartNumberMarker }),
      options
    );
    for (const part of page.Parts ?? []) {
      const number = part.PartNumber ?? 0;
      if (
        part.Size === sizes[number - 1] &&
        storedAt(part) >= storedAt(parts.get(number))
      )
        parts.set(number, part);
    }
    // Some stores send a marker with the last page too.
    const next = page.IsTruncated ? page.NextPartNumberMarker : undefined;
    // A marker that does not move forward would list the same page again.
    if (next && !(Number(next) > Number(PartNumberMarker ?? 0)))
      throw new Error(`part listing stuck at marker ${next}`);
    PartNumberMarker = next;
  } while (PartNumberMarker);
  return parts;
};

// The allocation date of an upload in parts: when its window ends.
const windowEnd = (): number => Date.now() + MULTIPART_UPLOAD_WINDOW_SEC * 1000;

// Restart the window of an upload a client is still working on, so that one
// resumed again and again is not garbage collected under it. Only the record of
// an upload in parts is touched, and one that is gone (the object is registered,
// or was collected) is not written back.
const restartWindow = async (objectId: string): Promise<void> => {
  const record = await getOrUndefined(allocationsClient, objectId);
  if (!record || !('any_flow' in record) || !record.any_flow) return;
  try {
    await allocationsClient.insert({ ...record, allocated_at: windowEnd() });
  } catch (err) {
    // Another call restarted it, or it was just registered or collected.
    if ((err as { statusCode?: number }).statusCode !== 409) throw err;
  }
};

const getUrlFor = async (
  objectId: string,
  store: Store
): Promise<Static<typeof GetUrl>> => ({
  url: await createS3URL('GET', objectId, { expiresIn: GET_URL_TTL }, store),
  storage_id: store.id,
  presigned: true
});

const multipart: FastifyPluginCallback = (fastify, _, next) => {
  // Like POST /flows/:id/storage, this does not look the flow up.
  fastify.post<{
    Body: Static<typeof CreateBody>;
    Reply: Static<typeof CreateReply | typeof ErrorResponse>;
    Params: { id: string };
  }>(
    '/flows/:id/storage/multipart',
    schema('Start a multipart upload of one media object', CreateBody, {
      201: CreateReply
    }),
    async (request, reply) => {
      const store = storeFor(request.body.storage_id);
      const object_id = `${process.env.S3_BUCKET}/${uuidv4()}`;
      const { UploadId } = await withStore(store, (client, options) =>
        client.send(
          new CreateMultipartUploadCommand({
            ...locationOf(object_id),
            ContentType: request.body.content_type ?? DEFAULT_CONTENT_TYPE
          }),
          options
        )
      );
      if (!UploadId)
        throw httpError(502, `store ${store.id}: gave no upload id`);
      // Without this record no flow could register the object.
      const [recorded] = await withCouchRetry(() =>
        allocationsClient.bulk({
          docs: [
            buildAllocation(object_id, request.params.id, windowEnd(), {
              anyFlow: true
            })
          ]
        })
      );
      // bulk resolves when a single document was refused.
      if (recorded?.error) {
        throw httpError(
          502,
          `failed to record the allocation: ${recorded.reason ?? recorded.error}`
        );
      }
      reply.code(201).send({
        object_id,
        upload_id: UploadId,
        get_url: await getUrlFor(object_id, store)
      });
    }
  );

  fastify.post<{
    Body: Static<typeof SizedUploadBody>;
    Reply: Static<typeof PartsReply | typeof ErrorResponse>;
  }>(
    '/storage/multipart/parts',
    schema(
      'Presigned PUT URLs for the parts not yet stored at the right size',
      SizedUploadBody,
      { 200: PartsReply }
    ),
    async (request, reply) => {
      const { object_id, upload_id, storage_id, size, part_size } =
        request.body;
      const store = storeFor(storage_id);
      const upload = { ...locationOf(object_id), UploadId: upload_id };
      const sizes = partSizes(size, part_size);
      const stored = await withStore(store, (client, options) =>
        listParts(client, upload, sizes, options)
      );
      // The store knows the upload, so the client is resuming it.
      await restartWindow(object_id);
      const missing = sizes.flatMap((_, i) =>
        stored.has(i + 1) ? [] : [i + 1]
      );
      const parts = await Promise.all(
        missing.map(async (part_number) => ({
          part_number,
          url: await createS3URL(
            'PUT',
            object_id,
            { query: { partNumber: `${part_number}`, uploadId: upload_id } },
            store
          )
        }))
      );
      reply.code(200).send({ parts });
    }
  );

  fastify.post<{
    Body: Static<typeof SizedUploadBody>;
    Reply: Static<typeof CompleteReply | typeof ErrorResponse>;
  }>(
    '/storage/multipart/complete',
    schema('Join the stored parts into the media object', SizedUploadBody, {
      200: CompleteReply
    }),
    async (request, reply) => {
      const { object_id, upload_id, storage_id, size, part_size } =
        request.body;
      const store = storeFor(storage_id);
      const upload = { ...locationOf(object_id), UploadId: upload_id };
      const sizes = partSizes(size, part_size);
      const Parts = await withStore(store, async (client, options) => {
        const stored = await listParts(client, upload, sizes, options);
        return sizes.map((_, i) => {
          const part = stored.get(i + 1);
          if (!part)
            throw httpError(409, `Part ${i + 1} is missing or the wrong size`);
          return { PartNumber: i + 1, ETag: part.ETag };
        });
      });
      // Before completing: a database failure after it would leave the client
      // retrying an upload the store no longer knows.
      await restartWindow(object_id);
      await withStore(store, async (client, options) => {
        try {
          await client.send(
            new CompleteMultipartUploadCommand({
              ...upload,
              MultipartUpload: { Parts }
            }),
            options
          );
        } catch (err) {
          // A part was replaced after it was listed.
          if (errorName(err) === 'InvalidPart')
            throw httpError(409, 'A part changed while completing');
          throw err;
        }
      });
      reply.code(200).send({ get_url: await getUrlFor(object_id, store) });
    }
  );

  fastify.post<{
    Body: Static<typeof UploadBody>;
    Reply: Static<typeof ErrorResponse> | null;
  }>(
    '/storage/multipart/abort',
    schema('Drop a multipart upload and its parts', UploadBody, {
      204: Type.Null()
    }),
    async (request, reply) => {
      const { object_id, upload_id, storage_id } = request.body;
      const upload = { ...locationOf(object_id), UploadId: upload_id };
      await withStore(storeFor(storage_id), async (client, options) => {
        try {
          await client.send(new AbortMultipartUploadCommand(upload), options);
        } catch (err) {
          if (errorName(err) !== 'NoSuchUpload') throw err;
        }
      });
      reply.code(204).send(null);
    }
  );
  next();
};

export default multipart;
