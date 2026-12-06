import http from 'node:http';

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw.trim()) return resolve({});
            try {
                resolve(JSON.parse(raw));
            } catch (e) {
                reject(e);
            }
        });
        req.on('error', reject);
    });
}

function listenEphemeral(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve(addr.port);
        });
    });
}

function closeServer(server) {
    return new Promise(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
    });
}

/**
 * Local OpenAI-compatible mock LLM server supporting `/v1/models` and
 * non-streaming `/v1/chat/completions` (including OpenAI `tool_calls`).
 */
export async function startMockLlmServer({ model = 'mock-e2e-model' } = {}) {
    const requests = [];
    const handlerErrors = [];
    const queue = [];
    let callCount = 0;
    let fallbackHandler = (body) => {
        const lastUser = [...(body.messages || [])].reverse().find(m => m.role === 'user');
        return {
            id: `chatcmpl-mock-${callCount}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: body.model || model,
            choices: [{
                index: 0,
                finish_reason: 'stop',
                message: {
                    role: 'assistant',
                    content: `Mock reply to: ${lastUser?.content ?? '(empty)'}`,
                },
            }],
        };
    };

    const server = http.createServer(async (req, res) => {
        const pathOnly = (req.url || '').split('?')[0];
        if (req.method === 'GET' && (pathOnly === '/v1/models' || pathOnly === '/models')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                object: 'list',
                data: [{ id: model, object: 'model', created: 0, owned_by: 'e2e-mock' }],
            }));
            return;
        }

        if (req.method === 'POST' && (pathOnly === '/v1/chat/completions' || pathOnly === '/chat/completions')) {
            try {
                const body = await readJsonBody(req);
                const idx = callCount++;
                requests.push(body);
                const next = queue.length > 0 ? queue.shift() : fallbackHandler;
                const payload = typeof next === 'function' ? await next(body, idx) : next;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: `chatcmpl-mock-${idx}`,
                    object: 'chat.completion',
                    created: Math.floor(Date.now() / 1000),
                    model: body.model || model,
                    ...payload,
                }));
            } catch (err) {
                handlerErrors.push(err);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: err.message } }));
            }
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unhandled ${req.method} ${req.url}` } }));
    });

    const port = await listenEphemeral(server);
    return {
        port,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
        handlerErrors,
        enqueue(item) { queue.push(item); },
        enqueueToolCall({ id = 'call_lovense_1', name = 'control_lovense_toy', args = {}, content = null } = {}) {
            queue.push({
                choices: [{
                    index: 0,
                    finish_reason: 'tool_calls',
                    message: {
                        role: 'assistant',
                        content,
                        tool_calls: [{
                            id,
                            type: 'function',
                            function: {
                                name,
                                arguments: typeof args === 'string' ? args : JSON.stringify(args),
                            },
                        }],
                    },
                }],
            });
        },
        enqueueText(content, assertRequest = null) {
            queue.push((body, idx) => {
                assertRequest?.(body, idx);
                return {
                    choices: [{
                        index: 0,
                        finish_reason: 'stop',
                        message: { role: 'assistant', content },
                    }],
                };
            });
        },
        setFallback(fn) { fallbackHandler = fn; },
        clearRequests() { requests.length = 0; queue.length = 0; callCount = 0; },
        close: () => closeServer(server),
    };
}

/**
 * Local HTTP mock simulating Lovense Connect (`GetToys` + `/command`) with CORS headers
 * so Chrome running on SillyTavern's origin can call it directly in `local` mode.
 */
export async function startMockLovenseServer() {
    const requests = [];
    const commands = [];

    const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
    };

    const server = http.createServer(async (req, res) => {
        if (req.method === 'OPTIONS') {
            res.writeHead(204, corsHeaders);
            res.end();
            return;
        }

        if (req.method === 'POST') {
            try {
                const body = await readJsonBody(req);
                requests.push({ url: req.url, body });
                if (body?.command === 'GetToys') {
                    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        code: 200,
                        type: 'OK',
                        data: {
                            toys: JSON.stringify({
                                ferri_e2e_1: {
                                    id: 'ferri_e2e_1',
                                    name: 'Ferri',
                                    status: '1',
                                    battery: 88,
                                    nickName: '',
                                },
                            }),
                        },
                    }));
                    return;
                }
                commands.push(body);
                res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ code: 200, type: 'OK', result: true }));
                return;
            } catch (err) {
                res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ code: 400, error: err.message }));
                return;
            }
        }

        res.writeHead(404, corsHeaders);
        res.end();
    });

    const port = await listenEphemeral(server);
    return {
        port,
        domainUrl: 'http://127.0.0.1',
        requests,
        commands,
        clear() { requests.length = 0; commands.length = 0; },
        close: () => closeServer(server),
    };
}
