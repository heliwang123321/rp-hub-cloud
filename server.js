import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const port = Number(process.env.PORT) || 3000;
const parseVersionId = value => /^\d{5}$/.test(String(value ?? '').trim())
    ? Number(value)
    : null;
const versionSourceUrl = 'https://sta1n156.github.io/RP-Hub/assets/js/built-in-content.js';
const versionRefreshMs = 60_000;
let latestVersionId = 10189;
let nextVersionRefreshAt = 0;
let versionRefreshPromise = null;
const allowedOrigins = String(process.env.ALLOWED_ORIGINS || '*')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

const refreshLatestVersionId = () => {
    if (versionRefreshPromise) return versionRefreshPromise;
    if (Date.now() < nextVersionRefreshAt) return Promise.resolve();
    nextVersionRefreshAt = Date.now() + versionRefreshMs;
    versionRefreshPromise = fetch(`${versionSourceUrl}?t=${Date.now()}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(5_000)
    })
        .then(response => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.text();
        })
        .then(source => {
            const versionId = parseVersionId(
                source.match(/window\.RPHubLatestUpdate\s*=\s*Object\.freeze\(\s*\{\s*id\s*:\s*(\d{5})\b/)?.[1]
            );
            if (versionId === null) throw new Error('Version ID not found');
            latestVersionId = Math.max(latestVersionId, versionId);
        })
        .catch(error => console.warn('Latest version check failed:', error.message))
        .finally(() => {
            versionRefreshPromise = null;
        });
    return versionRefreshPromise;
};

const getCorsOrigin = (origin) => {
    if (allowedOrigins.includes('*')) return '*';
    return origin && allowedOrigins.includes(origin) ? origin : '';
};

const sendJson = (response, status, body, corsOrigin = '') => {
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin, Vary: 'Origin' } : {})
    });
    response.end(JSON.stringify(body));
};

const readJson = async (request, maxBytes = 2048) => {
    let body = '';
    for await (const chunk of request) {
        body += chunk;
        if (body.length > maxBytes) throw new Error('Request too large');
    }
    return JSON.parse(body || '{}');
};

const server = http.createServer(async (request, response) => {
    const origin = request.headers.origin || '';
    const corsOrigin = getCorsOrigin(origin);
    const url = new URL(request.url || '/', 'http://localhost');

    if (request.method === 'OPTIONS') {
        response.writeHead(204, {
            'Access-Control-Allow-Origin': corsOrigin || '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Max-Age': '86400',
            Vary: 'Origin'
        });
        return response.end();
    }

    if (origin && !corsOrigin) return sendJson(response, 403, { error: 'Origin not allowed' });

    // 静态文件托管（RP-Hub 前端）
    const isApiRoute = url.pathname.startsWith('/v1/') || url.pathname === '/health';
    if (!isApiRoute && request.method === 'GET') {
        const mimeTypes = {
            '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
            '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon',
            '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf'
        };
        const staticRoot = path.resolve(process.env.STATIC_ROOT || '..');
        let filePath = path.join(staticRoot, url.pathname === '/' ? 'index.html' : url.pathname);
        filePath = path.normalize(filePath);
        if (!filePath.startsWith(staticRoot)) {
            response.writeHead(403); return response.end('Forbidden');
        }
        try {
            const stat = fs.statSync(filePath);
            if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
            const ext = path.extname(filePath).toLowerCase();
            const contentType = mimeTypes[ext] || 'application/octet-stream';
            const content = fs.readFileSync(filePath);
            response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
            return response.end(content);
        } catch {}
    }

    if (request.method === 'GET' && url.pathname === '/health') {
        return sendJson(response, 200, { ok: true }, corsOrigin);
    }

    if (request.method === 'GET' && url.pathname === '/v1/version') {
        const currentVersionId = parseVersionId(url.searchParams.get('current'));
        await refreshLatestVersionId();
        return sendJson(response, 200, {
            latestVersionId,
            updateAvailable: currentVersionId !== null && latestVersionId > currentVersionId
        }, corsOrigin);
    }

    // Keep old pages update-capable without storing client IDs or counting users.
    if (request.method === 'POST' && url.pathname === '/v1/presence') {
        try {
            const currentVersionId = parseVersionId((await readJson(request)).versionId);
            await refreshLatestVersionId();
            return sendJson(response, 200, {
                latestVersionId,
                updateAvailable: currentVersionId !== null && latestVersionId > currentVersionId
            }, corsOrigin);
        } catch {
            return sendJson(response, 400, { error: 'Invalid request' }, corsOrigin);
        }
    }

    // 代理：生图请求
    if (request.method === 'POST' && url.pathname === '/v1/proxy/image-generate') {
        try {
            const { apiUrl, apiKey, body } = await readJson(request, 16384);
            if (!apiUrl) return sendJson(response, 400, { error: 'Missing apiUrl' }, corsOrigin);
            const upstream = await fetch(apiUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {})
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(120_000)
            });
            const data = await upstream.json();
            return sendJson(response, upstream.status, data, corsOrigin);
        } catch (error) {
            return sendJson(response, 502, { error: error.message || 'Proxy error' }, corsOrigin);
        }
    }

    // 代理：模型列表检测
    if (request.method === 'POST' && url.pathname === '/v1/proxy/models') {
        try {
            const { apiUrl, apiKey } = await readJson(request, 4096);
            if (!apiUrl) return sendJson(response, 400, { error: 'Missing apiUrl' }, corsOrigin);
            const upstream = await fetch(apiUrl, {
                headers: { ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}) },
                signal: AbortSignal.timeout(15_000)
            });
            const data = await upstream.json();
            return sendJson(response, upstream.status, data, corsOrigin);
        } catch (error) {
            return sendJson(response, 502, { error: error.message || 'Proxy error' }, corsOrigin);
        }
    }

    // 代理：聊天补全（支持流式 SSE 和非流式）
    if (request.method === 'POST' && url.pathname === '/v1/proxy/chat/completions') {
        try {
            const { apiUrl, apiKey, body } = await readJson(request, 131072);
            if (!apiUrl) return sendJson(response, 400, { error: 'Missing apiUrl' }, corsOrigin);
            const upstream = await fetch(apiUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {})
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(300_000)
            });
            const contentType = upstream.headers.get('content-type') || '';
            if (contentType.includes('text/event-stream')) {
                response.writeHead(upstream.status, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive',
                    'Access-Control-Allow-Origin': corsOrigin || '*',
                    Vary: 'Origin'
                });
                const reader = upstream.body.getReader();
                const decoder = new TextDecoder();
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        response.write(decoder.decode(value, { stream: true }));
                    }
                } catch {}
                response.end();
                return;
            }
            const data = await upstream.text();
            response.writeHead(upstream.status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin, Vary: 'Origin' } : {})
            });
            response.end(data);
        } catch (error) {
            return sendJson(response, 502, { error: error.message || 'Proxy error' }, corsOrigin);
        }
    }

    // 代理：通用 API 请求（embeddings 等）
    if (request.method === 'POST' && url.pathname === '/v1/proxy/api') {
        try {
            const { apiUrl, apiKey, body } = await readJson(request, 131072);
            if (!apiUrl) return sendJson(response, 400, { error: 'Missing apiUrl' }, corsOrigin);
            const upstream = await fetch(apiUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {})
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(60_000)
            });
            const data = await upstream.text();
            response.writeHead(upstream.status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin, Vary: 'Origin' } : {})
            });
            response.end(data);
        } catch (error) {
            return sendJson(response, 502, { error: error.message || 'Proxy error' }, corsOrigin);
        }
    }

    return sendJson(response, 404, { error: 'Not found' }, corsOrigin);
});

refreshLatestVersionId();

server.listen(port, '0.0.0.0', () => {
    console.log(`RP-Hub update check service listening on ${port}`);
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

export { server };
