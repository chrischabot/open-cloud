# Vectorize

Vector index with cosine / euclidean / dot-product similarity, metadata filtering, and namespaces.

## What it is

Vectorize stores embeddings and serves k-NN queries. `open-cloud`'s implementation keeps vectors in SQLite for durability and rebuilds an in-memory index on first query. Good for ~100 k vectors per index on a single node; for more, use a real vector DB.

- One SQLite per index at `{dataDir}/vectorize/{indexId}.sqlite`
- Vectors stored as `BLOB` (Float32 little-endian)
- Metadata stored as JSON; filter queries evaluated on JSON extraction
- Distance: `cosine` (default), `euclidean`, `dot-product`

## How to use

```typescript
import { createVectorizeIndex } from "open-cloud";

const index = createVectorizeIndex("./data", "embeddings", {
  dimensions: 768,
  metric: "cosine",
});

await index.insert([
  { id: "1", values: embeddingA, metadata: { source: "doc-A" } },
  { id: "2", values: embeddingB, metadata: { source: "doc-B" } },
]);

const matches = await index.query(queryEmbedding, {
  topK: 5,
  returnValues: false,
  returnMetadata: "all",
  filter: { source: { $eq: "doc-A" } },
});
```

Binding:

```typescript
bindings: {
  VEC: { type: "vectorize", name: "VEC", resourceId: "embeddings" },
}
```

## API

```typescript
interface VectorizeIndex {
  describe(): Promise<VectorizeIndexDetails>;
  query(vector: number[] | Float32Array, options?: VectorizeQueryOptions): Promise<VectorizeMatches>;
  insert(vectors: VectorizeVector[]): Promise<VectorizeVectorMutation>;
  upsert(vectors: VectorizeVector[]): Promise<VectorizeVectorMutation>;
  deleteByIds(ids: string[]): Promise<VectorizeVectorMutation>;
  getByIds(ids: string[]): Promise<VectorizeVector[]>;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare docs** — https://developers.cloudflare.com/vectorize/
- **API reference** — https://developers.cloudflare.com/vectorize/reference/client-api/
- **TypeScript types** — `@cloudflare/workers-types` → `VectorizeIndex`

## Our docs

### Insert vs upsert

- `insert` throws if any id already exists.
- `upsert` replaces by id.

### Query filters

```typescript
filter: {
  source:   { $eq: "doc-A" },
  priority: { $gt: 5 },
  tags:     { $in: ["a", "b"] },
}
```

Supported operators: `$eq`, `$ne`, `$in`, `$nin`, `$lt`, `$lte`, `$gt`, `$gte`. Filters are applied after the ANN scan — the search still visits all vectors; filters just trim the result.

### Namespaces

Each vector can have a `namespace` field; `query({ namespace: "x" })` restricts search to that namespace. Namespaces are a cheap partition with no separate index overhead.

### Differences from Cloudflare Vectorize

- **Exact search, not ANN** — we compute distance to every vector that matches the filter/namespace. Linear in index size.
- **Dimensions** fixed at index creation; mismatched query vectors throw.
- **No metadata index** beyond namespace — filters scan.

### Implementation file map

| File | Role |
|------|------|
| `src/services/vectorize.ts` | `VectorizeIndexImpl`, SQLite persistence, in-memory scan |
| `src/services/vectorize/` | Effect v4 wrapper |
| `tests/vectorize.test.ts` | Coverage |
| `benchmarks/services/vectorize.bench.ts` | Performance suite |

### Performance notes

- `query` topK=10, 768 dims, 10 k vectors: p50 350 µs, ~2 800 queries/sec
- `insert` single vector: p50 35 µs
- `insert` 1 000 vectors (batch): ~25 ms
- Memory: `dimensions * 4 bytes * vectorCount` + ~20 % overhead. 100 k 768-dim vectors ≈ 370 MB resident when hot.
