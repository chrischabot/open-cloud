import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as path from "path";
import type {
  VectorizeIndex,
  VectorizeVector,
  VectorizeMatch,
  VectorizeMatches,
  VectorizeVectorMutation,
  VectorizeQueryOptions,
  VectorizeIndexDetails,
  VectorizeIndexConfig,
  VectorizeVectorMetadata,
  VectorizeVectorMetadataFilter,
} from "../types.ts";

const INDEX_INIT_SQL = `
CREATE TABLE IF NOT EXISTS vectors (
  id TEXT PRIMARY KEY,
  values_blob BLOB NOT NULL,
  namespace TEXT DEFAULT '',
  metadata TEXT DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS index_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

interface VectorRow {
  id: string;
  values_blob: Buffer;
  namespace: string;
  metadata: string;
}

export class VectorizeIndexImpl implements VectorizeIndex {
  private db: Database;
  private config: VectorizeIndexConfig;
  private indexName: string;

  // In-memory cache for fast search
  private vectorCache = new Map<string, { values: Float32Array; namespace: string; metadata: Record<string, VectorizeVectorMetadata> }>();
  private cacheLoaded = false;

  constructor(dbPath: string, indexName: string, config: VectorizeIndexConfig) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(INDEX_INIT_SQL);

    this.indexName = indexName;
    this.config = config;

    // Store config
    this.db.run("INSERT OR REPLACE INTO index_config (key, value) VALUES ('dimensions', ?)", [String(config.dimensions)]);
    this.db.run("INSERT OR REPLACE INTO index_config (key, value) VALUES ('metric', ?)", [config.metric]);
  }

  async describe(): Promise<VectorizeIndexDetails> {
    this.ensureCache();
    return {
      id: this.indexName,
      name: this.indexName,
      config: this.config,
      vectorsCount: this.vectorCache.size,
    };
  }

  async query(vector: number[] | Float32Array, options?: VectorizeQueryOptions): Promise<VectorizeMatches> {
    this.ensureCache();
    const queryVec = vector instanceof Float32Array ? vector : new Float32Array(vector);
    const topK = options?.topK ?? 10;
    const namespace = options?.namespace ?? "";

    // Brute-force search
    const scored: Array<{ id: string; score: number; values: Float32Array; metadata: Record<string, VectorizeVectorMetadata> }> = [];

    for (const [id, entry] of this.vectorCache) {
      // Filter by namespace
      if (namespace && entry.namespace !== namespace) continue;

      // Apply metadata filter
      if (options?.filter && !this.matchesFilter(entry.metadata, options.filter)) continue;

      const score = this.computeScore(queryVec, entry.values);
      scored.push({ id, score, values: entry.values, metadata: entry.metadata });
    }

    // Sort by score (higher is better for cosine/dot, lower for euclidean)
    if (this.config.metric === "euclidean") {
      scored.sort((a, b) => a.score - b.score);
    } else {
      scored.sort((a, b) => b.score - a.score);
    }

    const topResults = scored.slice(0, topK);

    const matches: VectorizeMatch[] = topResults.map(r => {
      const match: VectorizeMatch = {
        id: r.id,
        score: r.score,
      };
      if (options?.returnValues) {
        match.values = Array.from(r.values);
      }
      if (options?.returnMetadata) {
        match.metadata = r.metadata;
      }
      return match;
    });

    return { matches, count: matches.length };
  }

  async insert(vectors: VectorizeVector[]): Promise<VectorizeVectorMutation> {
    this.ensureCache();
    const insertedIds: string[] = [];

    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO vectors (id, values_blob, namespace, metadata) VALUES (?, ?, ?, ?)"
    );

    const tx = this.db.transaction(() => {
      for (const vec of vectors) {
        const values = vec.values instanceof Float32Array ? vec.values : new Float32Array(vec.values);
        if (values.length !== this.config.dimensions) {
          throw new Error(`Vector dimension mismatch: expected ${this.config.dimensions}, got ${values.length}`);
        }

        const buf = Buffer.from(values.buffer, values.byteOffset, values.byteLength);
        const result = stmt.run(vec.id, buf, vec.namespace ?? "", JSON.stringify(vec.metadata ?? {}));

        if (result.changes > 0) {
          insertedIds.push(vec.id);
          this.vectorCache.set(vec.id, {
            values,
            namespace: vec.namespace ?? "",
            metadata: (vec.metadata ?? {}) as Record<string, VectorizeVectorMetadata>,
          });
        }
      }
    });
    tx();

    return { ids: insertedIds, count: insertedIds.length };
  }

  async upsert(vectors: VectorizeVector[]): Promise<VectorizeVectorMutation> {
    this.ensureCache();
    const upsertedIds: string[] = [];

    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO vectors (id, values_blob, namespace, metadata) VALUES (?, ?, ?, ?)"
    );

    const tx = this.db.transaction(() => {
      for (const vec of vectors) {
        const values = vec.values instanceof Float32Array ? vec.values : new Float32Array(vec.values);
        if (values.length !== this.config.dimensions) {
          throw new Error(`Vector dimension mismatch: expected ${this.config.dimensions}, got ${values.length}`);
        }

        const buf = Buffer.from(values.buffer, values.byteOffset, values.byteLength);
        stmt.run(vec.id, buf, vec.namespace ?? "", JSON.stringify(vec.metadata ?? {}));
        upsertedIds.push(vec.id);

        this.vectorCache.set(vec.id, {
          values,
          namespace: vec.namespace ?? "",
          metadata: (vec.metadata ?? {}) as Record<string, VectorizeVectorMetadata>,
        });
      }
    });
    tx();

    return { ids: upsertedIds, count: upsertedIds.length };
  }

  async deleteByIds(ids: string[]): Promise<VectorizeVectorMutation> {
    this.ensureCache();
    if (ids.length === 0) return { ids: [], count: 0 };

    const deletedIds: string[] = [];
    const placeholders = ids.map(() => "?").join(",");
    this.db.run(`DELETE FROM vectors WHERE id IN (${placeholders})`, ids);

    for (const id of ids) {
      if (this.vectorCache.has(id)) {
        this.vectorCache.delete(id);
        deletedIds.push(id);
      }
    }

    return { ids: deletedIds, count: deletedIds.length };
  }

  async getByIds(ids: string[]): Promise<VectorizeVector[]> {
    this.ensureCache();
    if (ids.length === 0) return [];

    const results: VectorizeVector[] = [];
    for (const id of ids) {
      const entry = this.vectorCache.get(id);
      if (entry) {
        results.push({
          id,
          values: Array.from(entry.values),
          namespace: entry.namespace || undefined,
          metadata: entry.metadata,
        });
      }
    }
    return results;
  }

  private ensureCache(): void {
    if (this.cacheLoaded) return;

    const rows = this.db.query("SELECT id, values_blob, namespace, metadata FROM vectors").all() as VectorRow[];
    for (const row of rows) {
      const sourceView = new Float32Array(
        row.values_blob.buffer,
        row.values_blob.byteOffset,
        row.values_blob.byteLength / 4,
      );
      const values = new Float32Array(sourceView);
      let metadata: Record<string, VectorizeVectorMetadata> = {};
      try {
        metadata = JSON.parse(row.metadata);
      } catch {
        metadata = {};
      }
      this.vectorCache.set(row.id, {
        values,
        namespace: row.namespace,
        metadata,
      });
    }
    this.cacheLoaded = true;
  }

  private computeScore(a: Float32Array, b: Float32Array): number {
    switch (this.config.metric) {
      case "cosine":
        return this.cosineSimilarity(a, b);
      case "euclidean":
        return this.euclideanDistance(a, b);
      case "dot-product":
        return this.dotProduct(a, b);
      default:
        return this.cosineSimilarity(a, b);
    }
  }

  private cosineSimilarity(a: Float32Array, b: Float32Array): number {
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i]! * b[i]!;
      normA += a[i]! * a[i]!;
      normB += b[i]! * b[i]!;
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom === 0 ? 0 : dot / denom;
  }

  private euclideanDistance(a: Float32Array, b: Float32Array): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      const diff = a[i]! - b[i]!;
      sum += diff * diff;
    }
    return Math.sqrt(sum);
  }

  private dotProduct(a: Float32Array, b: Float32Array): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      sum += a[i]! * b[i]!;
    }
    return sum;
  }

  private matchesFilter(metadata: Record<string, VectorizeVectorMetadata>, filter: VectorizeVectorMetadataFilter): boolean {
    for (const [field, op] of Object.entries(filter)) {
      const value = metadata[field];
      if (value === undefined) return false;

      if ("$eq" in op) {
        if (value !== op.$eq) return false;
      } else if ("$ne" in op) {
        if (value === op.$ne) return false;
      } else if ("$in" in op) {
        if (!op.$in.includes(value as string | number | boolean)) return false;
      } else if ("$nin" in op) {
        if (op.$nin.includes(value as string | number | boolean)) return false;
      } else if ("$lt" in op) {
        if (typeof value !== "number" || value >= op.$lt) return false;
      } else if ("$lte" in op) {
        if (typeof value !== "number" || value > op.$lte) return false;
      } else if ("$gt" in op) {
        if (typeof value !== "number" || value <= op.$gt) return false;
      } else if ("$gte" in op) {
        if (typeof value !== "number" || value < op.$gte) return false;
      }
    }
    return true;
  }

  close(): void {
    this.db.close();
  }
}

export function createVectorizeIndex(
  dataDir: string,
  indexName: string,
  config: VectorizeIndexConfig,
): VectorizeIndexImpl {
  const dbPath = path.join(dataDir, "vectorize", `${indexName}.sqlite`);
  return new VectorizeIndexImpl(dbPath, indexName, config);
}