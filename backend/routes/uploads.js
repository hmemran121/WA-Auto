/**
 * Uploads with Single Instance Storage (multer limits and MIME allowlist) and the IP geolocation proxy.
 * Moved out of server.js unchanged (Phase B-5.4: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const crypto = require('crypto'); // node:crypto: the global `crypto` is WebCrypto, which has no createHash

module.exports = function register(app, ctx) {
    const { db, ensureUploadsDir, fs, isAllowedUploadMime, multer, resolveUploadPath, storedFilename } = ctx;

    const UPLOAD_MAX_BYTES = Math.max(1, parseInt(process.env.UPLOAD_MAX_MB || '25', 10)) * 1024 * 1024;
    const storage = multer.diskStorage({
        destination: (req, file, cb) => cb(null, ensureUploadsDir()),
        filename: (req, file, cb) => cb(null, storedFilename(file.mimetype))
    });
    const upload = multer({
        storage,
        limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 20 },
        fileFilter: (req, file, cb) => {
            if (isAllowedUploadMime(file.mimetype)) return cb(null, true);
            const err = new Error(`File type "${file.mimetype}" is not allowed.`);
            err.code = 'UNSUPPORTED_TYPE';
            return cb(err);
        },
    });

    /** True when a media_assets row points at a file that still exists inside uploads/. */
    const assetFileExists = (asset) => {
        if (!asset || !asset.url) return false;
        const p = resolveUploadPath(asset.url);
        return !!p && fs.existsSync(p);
    };

    /** upload.single() with JSON errors instead of Express's HTML error page. */
    const singleUpload = (field) => (req, res, next) => upload.single(field)(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ error: `File is too large (max ${Math.round(UPLOAD_MAX_BYTES / 1024 / 1024)} MB).`, code: 'FILE_TOO_LARGE' });
        }
        if (err.code === 'UNSUPPORTED_TYPE') return res.status(415).json({ error: err.message, code: 'UNSUPPORTED_TYPE' });
        return res.status(400).json({ error: 'Upload rejected.', code: err.code || 'UPLOAD_ERROR' });
    });

    /**
     * Calculate SHA-256 hash of a file
     */
    const getFileHash = (filePath) => {
        return new Promise((resolve, reject) => {
            const hash = crypto.createHash('sha256');
            const stream = fs.createReadStream(filePath);
            stream.on('data', (data) => hash.update(data));
            stream.on('end', () => resolve(hash.digest('hex')));
            stream.on('error', (err) => reject(err));
        });
    };

    // Upload Endpoint with Single Instance Storage (SIS)
    // Legacy non-/api paths ('/upload', '/customers', '/messages', '/send-message') are kept as temporary
    // aliases; the frontend now uses the /api/* forms so they work behind the nginx /api proxy.
    app.post(['/api/upload', '/upload'], singleUpload('file'), async (req, res) => {
        if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

        try {
            const filePath = req.file.path;
            const fileHash = await getFileHash(filePath);

            // Check if file already exists in SIS
            // Reuse only if the stored file still exists (a stale row used to return a broken URL)
            const existingAsset = await db.getAssetByHash(fileHash);
            if (assetFileExists(existingAsset)) {
                console.log(`[SIS] Duplicate file detected (${fileHash}). Reusing existing asset: ${existingAsset.url}`);
                // Delete the duplicate file just uploaded
                fs.unlinkSync(filePath);
                return res.json({
                    url: existingAsset.url,
                    filename: existingAsset.filename,
                    originalName: req.file.originalname,
                    mimetype: existingAsset.type,
                    isDuplicate: true
                });
            }

            // Save new asset to DB
            const fileUrl = `/uploads/${req.file.filename}`;
            await db.saveAsset({
                hash: fileHash,
                url: fileUrl,
                type: req.file.mimetype,
                filename: req.file.filename,
                is_protected: 0
            });

            res.json({
                url: fileUrl,
                filename: req.file.filename,
                originalName: req.file.originalname,
                mimetype: req.file.mimetype,
                isDuplicate: false
            });
        } catch (err) {
            console.error('[Upload] SIS Error:', err);
            // Fallback to normal upload response if SIS fails
            res.json({
                url: `/uploads/${req.file.filename}`,
                filename: req.file.filename,
                originalName: req.file.originalname,
                mimetype: req.file.mimetype
            });
        }
    });

    // Backend Proxy for IP Geolocation to bypass Browser cors/adblock
    app.get('/api/location', async (req, res) => {
        try {
            let lat, lng;
            // Try Primary
            try {
                const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
                const r1 = await fetch('https://ipwho.is/');
                const d1 = await r1.json();
                if (d1.success && d1.latitude && d1.longitude) {
                    lat = d1.latitude;
                    lng = d1.longitude;
                }
            } catch (e) { }

            // Try Secondary
            if (!lat || !lng) {
                try {
                    const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
                    const r2 = await fetch('https://get.geojs.io/v1/ip/geo.json');
                    const d2 = await r2.json();
                    if (d2.latitude && d2.longitude) {
                        lat = d2.latitude;
                        lng = d2.longitude;
                    }
                } catch (e) { }
            }

            if (lat && lng) {
                return res.json({ success: true, latitude: lat, longitude: lng });
            } else {
                return res.status(500).json({ success: false, error: 'All location providers failed' });
            }
        } catch (err) {
            return res.status(500).json({ success: false, error: err.message });
        }
    });

    return { getFileHash, assetFileExists };
};
