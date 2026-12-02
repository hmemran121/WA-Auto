-- Up Migration
-- One frontier row per (crawl process, URL) (Phase B-7). The crawler "upserted" with SQLite's
-- INSERT OR REPLACE, which on PostgreSQL became a plain insert, so a URL could be queued many times.
-- Duplicates are removed first (the newest row of each pair is kept).

DELETE FROM crawler_frontier f
 USING crawler_frontier newer
 WHERE f.process_id IS NOT DISTINCT FROM newer.process_id
   AND f.url_hash IS NOT DISTINCT FROM newer.url_hash
   AND f.id < newer.id;

CREATE UNIQUE INDEX IF NOT EXISTS crawler_frontier_process_url_uniq ON crawler_frontier (process_id, url_hash);

-- Down Migration
DROP INDEX IF EXISTS crawler_frontier_process_url_uniq;
