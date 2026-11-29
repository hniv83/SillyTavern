import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRenderPersistence } from './persistence.js';

const port = Number(process.env.PORT);
const hostname = process.env.RENDER_EXTERNAL_HOSTNAME;
const username = process.env.SILLYTAVERN_BASICAUTHUSER_USERNAME;
const password = process.env.SILLYTAVERN_BASICAUTHUSER_PASSWORD;

if (!Number.isInteger(port) || port < 1 || port > 65535 || !hostname || !/^[a-z0-9.-]+$/i.test(hostname)
    || !username || username.includes(':') || !password || password.length < 24) {
    throw new Error('Set PORT, RENDER_EXTERNAL_HOSTNAME, and dedicated Basic Auth credentials (password: 24+ characters).');
}

process.umask(0o077);
const dataRoot = mkdtempSync(join(tmpdir(), 'sillytavern-render-'));
process.once('exit', () => rmSync(dataRoot, { recursive: true, force: true }));

Object.assign(process.env, {
    SILLYTAVERN_BASICAUTHMODE: 'true',
    SILLYTAVERN_PERUSERBASICAUTH: 'false',
    SILLYTAVERN_HOSTWHITELIST_ENABLED: 'true',
    SILLYTAVERN_HOSTWHITELIST_HOSTS: JSON.stringify([hostname]),
    SILLYTAVERN_ALLOWKEYSEXPOSURE: 'false',
    SILLYTAVERN_PRIVATEADDRESSWHITELIST_ENABLED: 'true',
    SILLYTAVERN_REQUESTPROXY_ENABLED: 'false',
    SILLYTAVERN_DEFAULTUILANGUAGE: 'ar-sa',
    SILLYTAVERN_LOGGING_MINLOGLEVEL: '1',
    SILLYTAVERN_LOGGING_ENABLEACCESSLOG: 'false',
});

// Applied before importing SillyTavern so user storage sees only a verified restore.
globalThis.RENDER_PERSISTENCE = createRenderPersistence(dataRoot);
await globalThis.RENDER_PERSISTENCE.restore();

process.argv = [
    ...process.argv.slice(0, 2), '--dataRoot', dataRoot, '--port', String(port),
    '--listen=true', '--listenAddressIPv4=0.0.0.0', '--enableIPv4=true', '--enableIPv6=false',
    '--whitelist=false', '--disableCsrf=false', '--corsProxy=false', '--browserLaunchEnabled=false', '--ssl=false',
];

await import('../server.js');
