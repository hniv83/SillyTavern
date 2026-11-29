import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import pg from 'pg';

const CHUNK_BYTES = 512 * 1024;
const BATCH_SIZE = 8;
const TEMPORARY_ROOTS = new Set(['_uploads', '_cache', 'access.log', 'heartbeat.json']);
const REVISION_CONFLICT = 'ST_RENDER_REVISION_CONFLICT';
const FILE_CHANGED = 'ST_RENDER_FILE_CHANGED';

function fingerprint(stat) {
    return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function scan(directory, relative = '', files = new Map()) {
    for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
        if (!relative && TEMPORARY_ROOTS.has(entry.name)) continue;
        const name = path.posix.join(relative, entry.name);
        if (entry.isDirectory()) {
            await scan(directory, name, files);
        } else if (entry.isFile()) {
            const stat = await lstat(path.join(directory, name), { bigint: true });
            if (stat.isFile()) files.set(name, fingerprint(stat));
        }
    }
    return files;
}

export function createRenderPersistence(directory) {
    const key = Buffer.from(process.env.SILLYTAVERN_RENDER_DATA_KEY ?? '', 'base64');
    if (key.length !== 32) throw new Error('SILLYTAVERN_RENDER_DATA_KEY must be a base64-encoded 32-byte key.');

    const connectionUrl = URL.parse(process.env.SILLYTAVERN_RENDER_DB_URL ?? '');
    if (!connectionUrl || !['postgres:', 'postgresql:'].includes(connectionUrl.protocol)
        || !connectionUrl.hostname || !connectionUrl.username || !connectionUrl.password) {
        throw new Error('Set SILLYTAVERN_RENDER_DB_URL to the PostgreSQL connection URL for the sync role.');
    }
    // node-postgres URL query parameters can override the explicit TLS configuration.
    connectionUrl.search = '';
    const pool = new pg.Pool({
        connectionString: connectionUrl.href,
        ssl: { rejectUnauthorized: true },
        max: 1,
        connectionTimeoutMillis: 10_000,
    });
    pool.on('error', () => console.error('Render persistence: idle database connection closed.'));

    let revision = null;
    let currentFiles = new Map();
    let pending = Promise.resolve();
    let conflict = false;

    function fileId(name) {
        return createHmac('sha256', key).update(name).digest('hex');
    }

    function encrypt(id, part, bytes) {
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, nonce);
        cipher.setAAD(Buffer.from(`${id}:${part}`));
        const ciphertext = Buffer.concat([cipher.update(gzipSync(bytes)), cipher.final()]);
        return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
    }

    function decrypt(id, part, bytes) {
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from(`${id}:${part}`));
        decipher.setAuthTag(bytes.subarray(12, 28));
        const compressed = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
        return gunzipSync(compressed, { maxOutputLength: CHUNK_BYTES });
    }

    async function transaction(begin, operation) {
        const client = await pool.connect();
        try {
            await client.query(begin);
            await client.query('SET LOCAL statement_timeout = 15000');
            const result = await operation(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    }

    async function restore() {
        revision = await transaction('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', async client => {
            const state = await client.query('SELECT revision FROM sillytavern.state WHERE singleton');
            if (state.rowCount !== 1) throw new Error('Render persistence schema is missing its revision.');
            let handle;
            let remaining = 0;
            let cursorId = '';
            let cursorPart = -1;
            try {
                while (true) {
                    const { rows } = await client.query(
                        'SELECT file_id, part, payload FROM sillytavern.files WHERE (file_id, part) > ($1, $2) ORDER BY file_id, part LIMIT $3',
                        [cursorId, cursorPart, BATCH_SIZE],
                    );
                    if (!rows.length) break;
                    for (const row of rows) {
                        const bytes = decrypt(row.file_id, row.part, row.payload);
                        if (row.part === -1) {
                            if (remaining !== 0) throw new Error('Incomplete stored file.');
                            await handle?.close();
                            handle = undefined;
                            const { name, size } = JSON.parse(bytes.toString('utf8'));
                            if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid restored file size.');
                            remaining = size;
                            if (name.split('/').some(segment => !segment || segment === '.' || segment === '..')
                                || name.includes('\\') || fileId(name) !== row.file_id) {
                                throw new Error('Invalid restored file path.');
                            }
                            const destination = path.join(directory, name);
                            await mkdir(path.dirname(destination), { recursive: true });
                            handle = await open(destination, 'wx', 0o600);
                        } else {
                            if (!handle || row.file_id !== cursorId || row.part !== cursorPart + 1 || bytes.length > remaining) {
                                throw new Error('Incomplete stored file.');
                            }
                            await handle.writeFile(bytes);
                            remaining -= bytes.length;
                        }
                        cursorId = row.file_id;
                        cursorPart = row.part;
                    }
                }
                if (remaining !== 0) throw new Error('Incomplete stored file.');
            } finally {
                await handle?.close();
            }
            return state.rows[0].revision;
        });
        currentFiles = await scan(directory);
    }

    async function commit(force) {
        if (conflict) throw Object.assign(new Error('A newer SillyTavern instance owns the persisted data.'), { code: REVISION_CONFLICT });
        const files = await scan(directory);
        const changed = [...files].filter(([name, signature]) => currentFiles.get(name) !== signature);
        const removed = [...currentFiles.keys()].filter(name => !files.has(name));
        if (!force && !changed.length && !removed.length) return;

        revision = await transaction('BEGIN', async client => {
            const state = await client.query(
                'UPDATE sillytavern.state SET revision = revision + 1 WHERE singleton AND revision = $1 RETURNING revision',
                [revision],
            );
            if (state.rowCount !== 1) {
                conflict = true;
                throw Object.assign(new Error('Concurrent Render instance or ambiguous database commit.'), { code: REVISION_CONFLICT });
            }

            const deletedIds = removed.concat(changed.map(([name]) => name)).map(fileId);
            if (deletedIds.length) {
                await client.query('DELETE FROM sillytavern.files WHERE file_id = ANY($1::text[])', [deletedIds]);
            }

            let batch = [];
            async function insertBatch() {
                await client.query(
                    'INSERT INTO sillytavern.files (file_id, part, payload) SELECT * FROM unnest($1::text[], $2::integer[], $3::bytea[])',
                    [batch.map(row => row.id), batch.map(row => row.part), batch.map(row => row.payload)],
                );
                batch = [];
            }

            for (const [name, signature] of changed) {
                const id = fileId(name);
                const handle = await open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
                try {
                    const stat = await handle.stat({ bigint: true });
                    if (fingerprint(stat) !== signature) throw Object.assign(new Error('A file changed during synchronization.'), { code: FILE_CHANGED });
                    const metadata = Buffer.from(JSON.stringify({ name, size: Number(stat.size) }));
                    batch.push({ id, part: -1, payload: encrypt(id, -1, metadata) });
                    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
                    for (let offset = 0, part = 0; offset < Number(stat.size); part++) {
                        const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, offset);
                        if (!bytesRead) throw Object.assign(new Error('A file changed during synchronization.'), { code: FILE_CHANGED });
                        batch.push({ id, part, payload: encrypt(id, part, buffer.subarray(0, bytesRead)) });
                        offset += bytesRead;
                        if (batch.length >= BATCH_SIZE) await insertBatch();
                    }
                    if (fingerprint(await handle.stat({ bigint: true })) !== signature) throw Object.assign(new Error('A file changed during synchronization.'), { code: FILE_CHANGED });
                    if (batch.length >= BATCH_SIZE) await insertBatch();
                } finally {
                    await handle.close();
                }
            }
            if (batch.length) await insertBatch();
            return state.rows[0].revision;
        });
        currentFiles = files;
    }

    function flush(force = false) {
        const next = pending.then(async () => {
            for (let attempt = 0; ; attempt++) {
                try {
                    return await commit(force);
                } catch (error) {
                    if (attempt >= 2 || !['ENOENT', FILE_CHANGED].includes(error.code)) throw error;
                }
            }
        });
        pending = next.catch(() => {});
        return next;
    }

    return { directory, restore, flush, close: () => pool.end(), isConflict: error => error.code === REVISION_CONFLICT };
}
