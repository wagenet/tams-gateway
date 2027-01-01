// Single source of truth for the advertised minimum object timeout and the
// allocation garbage-collection sweep cadence. GET /service advertises
// min_object_timeout; the TAMS spec says a service should garbage collect unused
// Objects after that timeout (spec/TimeAddressableMediaStore.yaml, lines
// 2113-2117). The allocation GC worker (allocationGcWorker.ts) and the
// registration cutover window (postSegments.ts) both derive their grace from the
// same value, so the advertised contract and the enforcement never drift apart.

import { resolveS3PutUrlTtlSec } from '../../config';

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

// Grace before an allocated-but-unregistered object is eligible for GC, in
// seconds, and the matching post-upgrade cutover window used by postSegments.
// The object must outlive the PUT URL it was handed: a writer may hold a
// presigned PUT URL for its full S3_PUT_URL_TTL before uploading, and a sweep
// may land a whole interval after the URL expires, so the object is kept until
// the URL has certainly expired (plus one more sweep in which a late upload could
// still register). Counting the grace from the end of the URL, not its start,
// closes issue #175, where the default 900s URL outlived the allocation record.
//
// Using the same S3_PUT_URL_TTL resolver as the signing path (postStorage, via
// resolveS3PutUrlTtlSec) guarantees the grace covers the URL actually issued,
// including when the TTL is configured, empty, or invalid. Defaults give
// max(900, 300) + 300 = 1200s; a TTL of 300 or less floors at 600s, so the grace
// never shrinks below the advertised min_object_timeout plus one sweep. The
// advertised GET /service values (min_object_timeout, min_presigned_url_timeout)
// do not change: this is an internal grace only.
//
// Trade-off: a large S3_PUT_URL_TTL also delays reclaiming genuinely abandoned
// objects by the same amount. That is inherent; reclaiming earlier would recreate
// issue #175 by garbage collecting an object while its PUT URL is still valid.
export const graceSec = (): number =>
  Math.max(resolveS3PutUrlTtlSec(), GC_SWEEP_INTERVAL_SEC) +
  MIN_OBJECT_TIMEOUT_SEC;

// The grace in milliseconds, computed per call so a per-request S3_PUT_URL_TTL
// change is picked up without a restart.
export const graceMs = (): number => graceSec() * 1000;
