import { Static, Type } from '@sinclair/typebox';
import { FastifyPluginCallback } from 'fastify';
import ErrorResponse from '../../utils/error-response';
import { Storage } from '../../../db/schemas/storage/Storage';
import { v4 as uuidv4 } from 'uuid';
import createS3URL from '../../utils/createS3URL';
import { stores } from '../../utils/stores';
import httpError from '../../utils/http-error';

const PostStorageErrorBody = Type.Intersect([
  ErrorResponse,
  Type.Object({ id: Type.String() })
]);

// Server-side cap on how many media objects one request may allocate. Without
// an upper bound, a large `limit` makes the allocation loop below run unbounded
// and OOM the process (a real DoS, surfaced by conformance fuzzing sending huge
// limits). Over-limit requests are rejected with 400 by schema validation.
const MAX_LIMIT = 1000;

const PostStorageBody = Type.Object({
  // The spec sets no minimum; allow 0 (request no objects) to stay compatible.
  // `maximum` is a server-side DoS guard (see MAX_LIMIT), not a spec value.
  limit: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_LIMIT })),
  content_type: Type.Optional(Type.String()),
  // The storage backend to allocate in (/service/storage-backends); the default
  // store when absent.
  storage_id: Type.Optional(Type.String())
});

const PostStorageReply = Storage;

const PostStorageParams = Type.Object({
  id: Type.String()
});

const opts = {
  schema: {
    tags: ['Storage & Segments'],
    description:
      'Allocate media object storage and return presigned PUT and GET URLs',
    body: PostStorageBody,
    response: {
      201: PostStorageReply
    }
  }
};

const DEFAULT_LIMIT = 1;
const DEFAULT_CONTENT_TYPE = 'video/mp2t';
// Seconds. Longer than the PUT's 900 s, which only bounds when an upload may
// start: a client checking what it stored may do so long after.
const GET_URL_TTL = 12 * 60 * 60;

// Allocate media objects in the pre-provisioned bucket (S3_BUCKET) and return
// presigned PUT URLs. The bucket must already exist; the gateway never creates
// buckets. object_id is `<bucket>/<key>` so the same value resolves to a GET
// URL when segments are listed. Each object also carries a presigned GET URL, so
// a client can check the upload before it registers a segment. The flow is not
// looked up.
const postStorage: FastifyPluginCallback = (fastify, _, next) => {
  fastify.post<{
    Body: Static<typeof PostStorageBody>;
    Reply: Static<typeof PostStorageReply | typeof PostStorageErrorBody>;
    Params: Static<typeof PostStorageParams>;
  }>('/flows/:id/storage', opts, async (request, reply) => {
    const bucket = process.env.S3_BUCKET as string;
    const { storage_id } = request.body;
    const store = storage_id
      ? stores().find((s) => s.id === storage_id)
      : stores()[0];
    if (!store) throw httpError(400, `Unknown storage_id "${storage_id}"`);
    const limit = request.body.limit ?? DEFAULT_LIMIT;
    const contentType = request.body.content_type ?? DEFAULT_CONTENT_TYPE;

    const media_objects = [];
    for (let i = 0; i < limit; i++) {
      const object_id = `${bucket}/${uuidv4()}`;
      media_objects.push({
        object_id,
        put_url: {
          url: await createS3URL('PUT', object_id, undefined, store),
          'content-type': contentType
        },
        get_url: {
          url: await createS3URL(
            'GET',
            object_id,
            { expiresIn: GET_URL_TTL },
            store
          ),
          storage_id: store.id
        }
      });
    }

    // Per the TAMS spec, allocated storage locations are returned with 201.
    reply.code(201).send({ media_objects });
  });
  next();
};

export default postStorage;
