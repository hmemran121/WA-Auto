// B-4.3: the daily media cleanup (was inline in the startup block), with a fake fs and repo.
const { cleanupUnprotectedMedia, MAX_AGE_MS } = require('../../core/media/sis-cleanup');

const NOW = Date.parse('2026-12-02T03:00:00Z');

const setup = (assets, files) => {
    const deletedRows = [];
    const unlinked = [];
    const deps = {
        now: NOW,
        repo: {
            getUnprotectedAssets: jest.fn().mockResolvedValue(assets),
            deleteAssetByHash: jest.fn(async (h) => { deletedRows.push(h); return 1; }),
        },
        resolveUploadPath: (url) => (url.startsWith('/uploads/') ? `/srv/uploads/${url.slice(9)}` : null),
        fs: {
            existsSync: (p) => p in files,
            statSync: (p) => ({ mtimeMs: files[p] }),
            unlinkSync: (p) => unlinked.push(p),
        },
    };
    return { deps, deletedRows, unlinked };
};

let log;
beforeEach(() => { log = jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => log.mockRestore());

test('old files are deleted with their row; recent files stay; rows without a file are dropped', async () => {
    const { deps, deletedRows, unlinked } = setup(
        [
            { hash: 'old', url: '/uploads/old.jpg' },
            { hash: 'new', url: '/uploads/new.jpg' },
            { hash: 'gone', url: '/uploads/gone.jpg' },
        ],
        { '/srv/uploads/old.jpg': NOW - MAX_AGE_MS - 1, '/srv/uploads/new.jpg': NOW - 1000 },
    );
    expect(await cleanupUnprotectedMedia(deps)).toEqual({ deletedFiles: 1, droppedRows: 1 });
    expect(unlinked).toEqual(['/srv/uploads/old.jpg']);
    expect(deletedRows).toEqual(['old', 'gone']);
});

test('a URL outside uploads/ is never deleted from disk (only its row is dropped)', async () => {
    const { deps, deletedRows, unlinked } = setup([{ hash: 'evil', url: '../../server.js' }], { '../../server.js': 0 });
    expect(await cleanupUnprotectedMedia(deps)).toEqual({ deletedFiles: 0, droppedRows: 1 });
    expect(unlinked).toEqual([]);
    expect(deletedRows).toEqual(['evil']);
});

test('exactly 30 days old is kept', async () => {
    const { deps, unlinked } = setup([{ hash: 'edge', url: '/uploads/edge.jpg' }], { '/srv/uploads/edge.jpg': NOW - MAX_AGE_MS });
    expect(await cleanupUnprotectedMedia(deps)).toEqual({ deletedFiles: 0, droppedRows: 0 });
    expect(unlinked).toEqual([]);
});

test('defaults: real repo, fs and clock (nothing to clean in an empty list)', async () => {
    const repo = require('../../core/repositories/media-assets');
    const spy = jest.spyOn(repo, 'getUnprotectedAssets').mockResolvedValue([]);
    expect(await cleanupUnprotectedMedia()).toEqual({ deletedFiles: 0, droppedRows: 0 });
    spy.mockRestore();
});
