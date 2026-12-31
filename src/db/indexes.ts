// Mango index descriptors that query code needs by name. They live apart from
// the database client so that code (and tests) that only need a name do not have
// to import, or mock, the client.

// Mango index backing the start of a timerange window: it finds the first
// segment of a flow that ends after the window start by [flow_id, ts_end]. See
// findWindowStart for why that lookup is needed.
export const SEGMENTS_TS_END_INDEX = {
  ddoc: 'segments-ts-end-index',
  name: 'flow-ts-end'
};

// Mango index on object_id, one row per segment. It backs object-reclaim
// lookups: when a Flow or its segments are deleted, reclaimObjects looks up the
// surviving segments that reference each candidate object_id. postSegments uses
// it to check that an object is already registered. Both query it as a view, so
// changing its fields changes the keys they must send.
export const SEGMENTS_OBJECT_INDEX = {
  ddoc: 'segments-object-index',
  name: 'object-id'
};
