import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createVectorizeIndex, VectorizeIndexImpl } from "../src/services/vectorize.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-vectorize";

let index: VectorizeIndexImpl;

async function seedFilterVectors(target: VectorizeIndexImpl = index): Promise<void> {
  await target.insert([
    {
      id: "vec1",
      values: [1, 0, 0],
      namespace: "ns1",
      metadata: { category: "a", score: 1, active: true },
    },
    {
      id: "vec2",
      values: [0.95, 0.05, 0],
      namespace: "ns1",
      metadata: { category: "b", score: 2, active: false },
    },
    {
      id: "vec3",
      values: [0.9, 0.1, 0],
      namespace: "ns2",
      metadata: { category: "c", score: 3, active: true },
    },
    {
      id: "vec4",
      values: [0.85, 0.15, 0],
      metadata: { category: "a", score: 4, active: false },
    },
  ]);
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  index = createVectorizeIndex(TEST_DIR, "test-index", { dimensions: 3, metric: "cosine" });
});

afterEach(() => {
  index?.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Vectorize Index", () => {
  test("insert and query vectors", async () => {
    await index.insert([
      { id: "vec1", values: [1, 0, 0] },
      { id: "vec2", values: [0, 1, 0] },
      { id: "vec3", values: [0, 0, 1] },
    ]);

    const results = await index.query([1, 0, 0], { topK: 2 });
    expect(results.count).toBe(2);
    expect(results.matches[0]!.id).toBe("vec1");
    expect(results.matches[0]!.score).toBeCloseTo(1.0, 5);
  });

  test("insert accepts Float32Array values", async () => {
    const values = new Float32Array([1, 2, 3]);

    const result = await index.insert([{ id: "float32", values }]);
    expect(result.count).toBe(1);

    const stored = await index.getByIds(["float32"]);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.values).toEqual([1, 2, 3]);
  });

  test("upsert overwrites existing vectors, namespace, and metadata", async () => {
    await index.insert([
      { id: "vec1", values: [1, 0, 0], namespace: "old", metadata: { version: 1 } },
    ]);

    await index.upsert([
      { id: "vec1", values: [0, 1, 0], namespace: "new", metadata: { version: 2 } },
    ]);

    const vectors = await index.getByIds(["vec1"]);
    expect(vectors[0]!.values).toEqual([0, 1, 0]);
    expect(vectors[0]!.namespace).toBe("new");
    expect(vectors[0]!.metadata).toEqual({ version: 2 });

    const results = await index.query([0, 1, 0], { topK: 1 });
    expect(results.matches[0]!.id).toBe("vec1");
    expect(results.matches[0]!.score).toBeCloseTo(1.0, 5);
  });

  test("insert ignores duplicate IDs", async () => {
    const r1 = await index.insert([{ id: "vec1", values: [1, 0, 0] }]);
    expect(r1.count).toBe(1);

    const r2 = await index.insert([{ id: "vec1", values: [0, 1, 0] }]);
    expect(r2.count).toBe(0);

    const results = await index.query([1, 0, 0], { topK: 1 });
    expect(results.matches[0]!.score).toBeCloseTo(1.0, 5);
  });

  test("query respects topK", async () => {
    await seedFilterVectors();

    const results = await index.query([1, 0, 0], { topK: 2 });
    expect(results.count).toBe(2);
    expect(results.matches).toHaveLength(2);
  });

  test("query with returnValues includes vector values", async () => {
    await index.insert([{ id: "vec1", values: [1, 0, 0] }]);

    const results = await index.query([1, 0, 0], { topK: 1, returnValues: true });
    expect(results.matches[0]!.values).toEqual([1, 0, 0]);
  });

  test("query with returnMetadata true includes metadata", async () => {
    await index.insert([
      { id: "vec1", values: [1, 0, 0], metadata: { label: "test" } },
    ]);

    const results = await index.query([1, 0, 0], { topK: 1, returnMetadata: true });
    expect(results.matches[0]!.metadata).toEqual({ label: "test" });
  });

  test("query with returnMetadata string variants includes metadata", async () => {
    await index.insert([
      { id: "vec1", values: [1, 0, 0], metadata: { label: "test" } },
    ]);

    const indexed = await index.query([1, 0, 0], { topK: 1, returnMetadata: "indexed" });
    const all = await index.query([1, 0, 0], { topK: 1, returnMetadata: "all" });

    expect(indexed.matches[0]!.metadata).toEqual({ label: "test" });
    expect(all.matches[0]!.metadata).toEqual({ label: "test" });
  });

  test("query with namespace filtering", async () => {
    await seedFilterVectors();

    const results = await index.query([1, 0, 0], { topK: 10, namespace: "ns1" });
    const ids = results.matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec1", "vec2"]);
  });

  test("query with metadata filter $eq", async () => {
    await seedFilterVectors();

    const ids = (await index.query([1, 0, 0], {
      topK: 10,
      filter: { category: { $eq: "a" } },
    })).matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec1", "vec4"]);
  });

  test("query with metadata filter $ne", async () => {
    await seedFilterVectors();

    const ids = (await index.query([1, 0, 0], {
      topK: 10,
      filter: { category: { $ne: "a" } },
    })).matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec2", "vec3"]);
  });

  test("query with metadata filter $in", async () => {
    await seedFilterVectors();

    const ids = (await index.query([1, 0, 0], {
      topK: 10,
      filter: { category: { $in: ["a", "c"] } },
    })).matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec1", "vec3", "vec4"]);
  });

  test("query with metadata filter $nin", async () => {
    await seedFilterVectors();

    const ids = (await index.query([1, 0, 0], {
      topK: 10,
      filter: { category: { $nin: ["a", "c"] } },
    })).matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec2"]);
  });

  test("query with metadata filter $lt", async () => {
    await seedFilterVectors();

    const ids = (await index.query([1, 0, 0], {
      topK: 10,
      filter: { score: { $lt: 3 } },
    })).matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec1", "vec2"]);
  });

  test("query with metadata filter $lte", async () => {
    await seedFilterVectors();

    const ids = (await index.query([1, 0, 0], {
      topK: 10,
      filter: { score: { $lte: 2 } },
    })).matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec1", "vec2"]);
  });

  test("query with metadata filter $gt", async () => {
    await seedFilterVectors();

    const ids = (await index.query([1, 0, 0], {
      topK: 10,
      filter: { score: { $gt: 2 } },
    })).matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec3", "vec4"]);
  });

  test("query with metadata filter $gte", async () => {
    await seedFilterVectors();

    const ids = (await index.query([1, 0, 0], {
      topK: 10,
      filter: { score: { $gte: 3 } },
    })).matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec3", "vec4"]);
  });

  test("query supports combined filters", async () => {
    await seedFilterVectors();

    const ids = (await index.query([1, 0, 0], {
      topK: 10,
      filter: {
        category: { $in: ["a", "b"] },
        score: { $gte: 2 },
        active: { $eq: false },
      },
    })).matches.map((match) => match.id).sort();

    expect(ids).toEqual(["vec2", "vec4"]);
  });

  test("deleteByIds removes existing IDs and ignores missing IDs", async () => {
    await index.insert([
      { id: "vec1", values: [1, 0, 0] },
      { id: "vec2", values: [0, 1, 0] },
    ]);

    const deleted = await index.deleteByIds(["vec1", "missing"]);
    expect(deleted.ids).toEqual(["vec1"]);
    expect(deleted.count).toBe(1);

    const results = await index.query([1, 0, 0], { topK: 10 });
    expect(results.matches.map((match) => match.id)).toEqual(["vec2"]);
  });

  test("deleteByIds with empty array is a no-op", async () => {
    const deleted = await index.deleteByIds([]);
    expect(deleted).toEqual({ ids: [], count: 0 });
  });

  test("getByIds retrieves existing vectors and ignores missing ones", async () => {
    await index.insert([
      { id: "vec1", values: [1, 0, 0], metadata: { category: "a" } },
      { id: "vec2", values: [0, 1, 0], metadata: { category: "b" } },
    ]);

    const vectors = await index.getByIds(["missing", "vec1", "vec2"]);
    expect(vectors.map((vector) => vector.id)).toEqual(["vec1", "vec2"]);
    expect(vectors[0]!.metadata).toEqual({ category: "a" });
    expect(vectors[1]!.metadata).toEqual({ category: "b" });
  });

  test("getByIds with empty array returns empty array", async () => {
    const vectors = await index.getByIds([]);
    expect(vectors).toEqual([]);
  });

  test("describe returns correct count and config", async () => {
    await index.insert([
      { id: "vec1", values: [1, 0, 0] },
      { id: "vec2", values: [0, 1, 0] },
    ]);

    const info = await index.describe();
    expect(info.id).toBe("test-index");
    expect(info.name).toBe("test-index");
    expect(info.config.dimensions).toBe(3);
    expect(info.config.metric).toBe("cosine");
    expect(info.vectorsCount).toBe(2);
  });

  test("insert validates vector dimensions", async () => {
    await expect(
      index.insert([{ id: "bad", values: [1, 0] }]),
    ).rejects.toThrow("dimension mismatch");
  });

  test("upsert validates vector dimensions", async () => {
    await expect(
      index.upsert([{ id: "bad", values: [1, 0] }]),
    ).rejects.toThrow("dimension mismatch");
  });

  test("large insert batch succeeds", async () => {
    const batch = Array.from({ length: 128 }, (_, i) => ({
      id: `vec-${i}`,
      values: [i, i + 1, i + 2],
      metadata: {
        label: `v${i}`,
        rank: i,
        active: i % 2 === 0,
      },
    }));

    const result = await index.insert(batch);
    expect(result.count).toBe(128);

    const info = await index.describe();
    expect(info.vectorsCount).toBe(128);

    const query = await index.query([1, 2, 3], { topK: 5 });
    expect(query.count).toBe(5);
  });

  test("metadata preserves string, number, and boolean value types", async () => {
    await index.insert([
      {
        id: "typed-meta",
        values: [1, 2, 3],
        metadata: {
          label: "alpha",
          rank: 7,
          active: true,
        },
      },
    ]);

    const vectors = await index.getByIds(["typed-meta"]);
    expect(vectors[0]!.metadata).toEqual({
      label: "alpha",
      rank: 7,
      active: true,
    });
  });
});

describe("Vectorize Distance Metrics", () => {
  test("cosine metric ranks identical vectors first", async () => {
    await index.insert([
      { id: "exact", values: [1, 0, 0] },
      { id: "near", values: [0.8, 0.2, 0] },
    ]);

    const results = await index.query([1, 0, 0], { topK: 2 });
    expect(results.matches[0]!.id).toBe("exact");
    expect(results.matches[0]!.score).toBeGreaterThan(results.matches[1]!.score);
  });

  test("euclidean distance ranks lower distances first", async () => {
    const eucIndex = createVectorizeIndex(TEST_DIR, "euc-index", {
      dimensions: 3,
      metric: "euclidean",
    });

    try {
      await eucIndex.insert([
        { id: "near", values: [1, 0, 0] },
        { id: "far", values: [0, 1, 1] },
      ]);

      const results = await eucIndex.query([1, 0, 0], { topK: 2 });
      expect(results.matches[0]!.id).toBe("near");
      expect(results.matches[0]!.score).toBeCloseTo(0, 5);
      expect(results.matches[0]!.score).toBeLessThan(results.matches[1]!.score);
    } finally {
      eucIndex.close();
    }
  });

  test("dot-product metric ranks higher dot products first", async () => {
    const dotIndex = createVectorizeIndex(TEST_DIR, "dot-index", {
      dimensions: 3,
      metric: "dot-product",
    });

    try {
      await dotIndex.insert([
        { id: "aligned", values: [1, 1, 1] },
        { id: "orthogonal", values: [0, 0, 0] },
      ]);

      const results = await dotIndex.query([1, 1, 1], { topK: 2 });
      expect(results.matches[0]!.id).toBe("aligned");
      expect(results.matches[0]!.score).toBeGreaterThan(results.matches[1]!.score);
    } finally {
      dotIndex.close();
    }
  });
});