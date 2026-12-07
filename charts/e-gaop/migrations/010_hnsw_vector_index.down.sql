-- Rollback Migration 010: Restore IVFFlat index
DROP INDEX IF EXISTS idx_agent_memory_embedding_hnsw;

CREATE INDEX IF NOT EXISTS idx_agent_memory_embedding
    ON agent_memory USING ivfflat (embedding vector_cosine_ops)
    WITH (lists = 100);
