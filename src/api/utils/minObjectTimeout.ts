// Single source of truth for the advertised minimum object timeout and the
// allocation garbage-collection sweep cadence. GET /service advertises
// min_object_timeout; the TAMS spec says a service should garbage collect unused
// Objects after that timeout (spec/TimeAddressableMediaStore.yaml, lines
// 2113-2117). The allocation GC worker (allocationGcWorker.ts) and the
// registration cutover window (postSegments.ts) both derive their grace from the
// same value, so the advertised contract and the enforcement never drift apart.

import { DEFAULT_S3_PUT_URL_TTL } from '../../config';

// A positive whole number of seconds from the environment, or the default when
// unset or empty. Anything else stops the gateway: a typo that fell back to the
// default would delete objects sooner than the deployment asked.
const envSeconds = (name: string, fallback: number): number => {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new Error(
      `${name} must be a positive whole number of seconds, got "${value}"`
    );
  }
  return Number(value);
};

// Advertised minimum object timeout, in seconds.
export const MIN_OBJECT_TIMEOUT_SEC = envSeconds('MIN_OBJECT_TIMEOUT_SEC', 300);

// TAMS Timestamp (<seconds>:<nanoseconds>) advertised at GET /service.
export const MIN_OBJECT_TIMEOUT = `${MIN_OBJECT_TIMEOUT_SEC}:0`;

// How often the allocation GC worker sweeps for expired allocation records.
export const GC_SWEEP_INTERVAL_SEC = 300;

// How long an upload in parts may go untouched before its allocation record starts
// to age towards garbage collection. Such an upload is resumable and can far
// outlast the minimum object timeout.
export const MULTIPART_UPLOAD_WINDOW_SEC = envSeconds(
  'MULTIPART_UPLOAD_WINDOW_SEC',
  12 * 60 * 60
);

// How long an allocation record lives before its object may be reclaimed, in
// seconds. A client may hold the presigned PUT URL for S3_PUT_URL_TTL, and still
// has the advertised timeout to register once the upload ends.
export const allocationGraceSec = (): number => {
  // An empty value means unset, as it does where the URL is signed.
  const configured = Number(
    process.env.S3_PUT_URL_TTL || DEFAULT_S3_PUT_URL_TTL
  );
  const putUrlTtl =
    Number.isFinite(configured) && configured >= 0
      ? configured
      : DEFAULT_S3_PUT_URL_TTL;
  return Math.max(putUrlTtl, GC_SWEEP_INTERVAL_SEC) + MIN_OBJECT_TIMEOUT_SEC;
};
