-- Migration 010: Upgrade vector index from IVFFlat to HNSW for enterprise recall & low latency
-- HNSW (Hierarchical Navigable Small World) provides superior search recall (>99%) and sub-millisecond
-- latencies without requiring pre-clustering or periodic list-rebuilding.

DROP INDEX IF EXISTS idx_agent_memory_embedding;

CREATE INDEX IF NOT EXISTS idx_agent_memory_embedding_hnsw
    ON agent_memory USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);
