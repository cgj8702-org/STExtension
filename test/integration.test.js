// Loads the REAL index.js against a fake SillyTavern + jsdom and records the HTTP payloads
// that would be sent to the Lovense daemon. Run with `npm test`.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
const jqueryFactory = createRequire(import.meta.url)('jquery'); // CJS build exports a factory(window)

// The extension polls for toys on a real 30s setInterval; don't let it keep the test process alive.
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const t = realSetInterval(...args);
    t?.unref?.();
    return t;
};

const root = new URL('../', import.meta.url);
const tmpPath = new URL('./test/.tmp-index.mjs', root);

const stubs = {
    parser: `export const SlashCommandParser = { commands: {}, addCommandObject(c) { this.commands[c.name] = c; } };`,
    cmd: `export const SlashCommand = { fromProps: p => p };`,
    arg: `export const SlashCommandArgument = { fromProps: p => p }; export const ARGUMENT_TYPE = { STRING: 's', NUMBER: 'n' };`,
    script: `export const prompts = []; export const setExtensionPrompt = (...a) => prompts.push(a);
             export const extension_prompt_types = { IN_PROMPT: 0, IN_CHAT: 1 }; export const extension_prompt_roles = { SYSTEM: 0 };
             export const getRequestHeaders = () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test' });`,
};
const stubUrl = code => 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');

function buildModuleSource() {
    let src = readFileSync(new URL('./index.js', root), 'utf8');
    const swap = (from, to) => {
        assert.ok(src.includes(from), `import not found: ${from}`);
        src = src.replace(from, to);
    };
    swap("'/scripts/slash-commands/SlashCommandParser.js'", `'${stubUrl(stubs.parser)}'`);
    swap("'/scripts/slash-commands/SlashCommand.js'", `'${stubUrl(stubs.cmd)}'`);
    swap("'/scripts/slash-commands/SlashCommandArgument.js'", `'${stubUrl(stubs.arg)}'`);
    swap("'/script.js'", `'${stubUrl(stubs.script)}'`);
    swap("'./lovense-client.js?v=23'", `'${pathToFileURL(new URL('./lovense-client.js', root).pathname)}'`);
    swap("'./log-utils.js?v=23'", `'${pathToFileURL(new URL('./log-utils.js', root).pathname)}'`);
    swap("'./haptic-utils.js?v=23'", `'${pathToFileURL(new URL('./haptic-utils.js', root).pathname)}'`);
    return src;
}

const settingsTemplateHtml = readFileSync(new URL('./settings.html', root), 'utf8');

function renderSettingsLikeSillyTavern(data) {
    // Emulates SillyTavern's Handlebars + helperMissing (no built-in `eq` helper; unknown helpers return truthy `{{name}}`).
    return settingsTemplateHtml
        .replace(/\{\{#(if|unless)\s+\(([^\s)]+)[^}]*\)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, kind, helper, body) => {
            const val = `{{${helper}}}`; // truthy, just like ST's helperMissing
            return (kind === 'if' ? Boolean(val) : !val) ? body : '';
        })
        .replace(/\{\{#if\s+([a-zA-Z0-9_]+)\}\}([\s\S]*?)\{\{\/if\}\}/g, (_, key, body) => (data[key] ? body : ''))
        .replace(/\{\{#unless\s+([a-zA-Z0-9_]+)\}\}([\s\S]*?)\{\{\/unless\}\}/g, (_, key, body) => (!data[key] ? body : ''))
        .replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key) => String(data[key] ?? ''));
}

let counter = 0;
async function boot({ settings = {}, nativeTools = true, existingLog = null, existingLogStatus = null, existingLogGate = null, hangGetToys = false, uploadStatuses = [] } = {}) {
    const dom = new JSDOM('<!doctype html><body><div id="extensions_settings2"></div><div id="chat"></div></body>');
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    dom.window.$ = jqueryFactory(dom.window);
    const toasts = [];
    const toast = level => (message, title, options) => toasts.push({ level, message, title, options });
    dom.window.toastr = { info: toast('info'), success: toast('success'), error: toast('error'), warning: toast('warning') };

    const stats = { getToysCalls: 0, registers: 0, unregistered: [] };
    const sent = [];
    const uploads = []; // { name, text } for each /api/files/upload
    globalThis.fetch = async (url, init = {}) => {
        if (String(url).startsWith('/user/files/')) {
            if (existingLogGate) await existingLogGate;
            if (existingLogStatus) return { ok: false, status: existingLogStatus, text: async () => '' };
            return existingLog !== null
                ? { ok: true, status: 200, text: async () => existingLog }
                : { ok: false, status: 404, text: async () => '' };
        }
        if (url === '/api/files/upload') {
            const body = JSON.parse(init.body);
            const status = uploadStatuses.length ? uploadStatuses.shift() : 200;
            uploads.push({ name: body.name, status, text: Buffer.from(body.data, 'base64').toString('utf8') });
            return { ok: status === 200, status, json: async () => ({ path: `user/files/${body.name}` }) };
        }
        const body = JSON.parse(init.body);
        if (body.command === 'GetToys') {
            stats.getToysCalls++;
            if (hangGetToys) return new Promise(() => {}); // Lovense Connect not answering
        } else {
            sent.push(body);
        }
        return { ok: true, json: async () => ({ code: 200, data: { toys: '{}' } }) };
    };

    const handlers = {};
    const tools = {};
    const ctx = {
        extensionSettings: { lovense_integration: { connectionMode: 'local', ...settings } },
        chat: [],
        // Real ST auto-fires APP_READY for listeners attached after the app is ready.
        eventSource: { on: (e, fn) => { (handlers[e] ??= []).push(fn); if (e === 'app_ready') fn(); } },
        event_types: {
            MESSAGE_RECEIVED: 'msg_recv', CHARACTER_MESSAGE_RENDERED: 'char_render',
            GENERATION_STARTED: 'gen_start', GENERATION_ENDED: 'gen_end',
            GENERATION_STOPPED: 'gen_stop', CHAT_CHANGED: 'chat_changed', APP_READY: 'app_ready',
            TOOL_CALLS_PERFORMED: 'tool_calls_performed',
        },
        isToolCallingSupported: () => nativeTools,
        registerFunctionTool: t => { tools[t.name] = t; stats.registers++; },
        unregisterFunctionTool: n => { stats.unregistered.push(n); delete tools[n]; },
        saveSettingsDebounced() {},
        renderExtensionTemplateAsync: async (_ext, _tpl, data) => renderSettingsLikeSillyTavern(data),
    };
    dom.window.SillyTavern = { getContext: () => ctx };

    writeFileSync(tmpPath, buildModuleSource());
    const mod = await import(`${tmpPath.href}?n=${++counter}`);
    await mod.onActivate();

    const emit = async (name, ...args) => {
        for (const fn of handlers[name] ?? []) await fn(...args);
        await new Promise(r => setImmediate(r));
    };
    const flush = () => new Promise(r => setImmediate(r));
    return { ctx, sent, tools, emit, flush, dom, toasts, uploads, stats, mod };
}

test.after(() => rmSync(tmpPath, { force: true }));
// Deferred startup tasks from a previous test (real setTimeout(0)) must settle before the next test boots,
// or they would call the next test's fetch stub.
test.afterEach(async () => { await new Promise(r => setTimeout(r, 10)); });

test('tool call: strength and duration are hard-clamped in the HTTP payload', async () => {
    const { tools, sent } = await boot();
    const res = await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 9, duration: 999 });
    assert.equal(JSON.parse(res).status, 'success');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].action, 'Vibrate:3');
    assert.equal(sent[0].timeSec, 60);
});

test('tool schema exposes delay and no longer hardcodes a mock toy id', async () => {
    const { tools } = await boot();
    const props = tools.control_lovense_toy.parameters.properties;
    assert.ok(props.delay);
    assert.ok(!JSON.stringify(props.toyId).includes('mock-ferri'));
});

test('delay is ignored (fires now) while delayed commands are disabled', async () => {
    const { tools, sent } = await boot();
    await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5, delay: 30 });
    assert.equal(sent.length, 1);
});

test('delay enabled: nothing fires early, fires once on time, strength still capped', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, sent, flush } = await boot({ settings: { allowDelayedCommands: true } });
        const res = JSON.parse(await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 7, duration: 5, delay: 30 }));
        assert.equal(res.status, 'scheduled');
        assert.equal(sent.length, 0);
        mock.timers.tick(29000); await flush();
        assert.equal(sent.length, 0);
        mock.timers.tick(1000); await flush();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].action, 'Vibrate:3');
    } finally { mock.timers.reset(); }
});

test('Stop cancels pending delayed commands', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, sent, flush } = await boot({ settings: { allowDelayedCommands: true } });
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 2, duration: 5, delay: 20 });
        await tools.control_lovense_toy.action({ action: 'Stop', strength: 0, duration: 1 });
        mock.timers.tick(60000); await flush();
        assert.deepEqual(sent.map(p => p.action), ['Stop']);
    } finally { mock.timers.reset(); }
});

test('changing chats cancels pending delayed commands', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, sent, flush, emit } = await boot({ settings: { allowDelayedCommands: true } });
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5, delay: 10 });
        await emit('chat_changed');
        mock.timers.tick(60000); await flush();
        assert.equal(sent.length, 0);
    } finally { mock.timers.reset(); }
});

test('GENERATION_ENDED does not send a Stop that cuts off fire-once commands', async () => {
    const { tools, sent, emit } = await boot();
    await emit('gen_start');
    await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 10 });
    await emit('gen_end');
    assert.deepEqual(sent.map(p => p.action), ['Vibrate:1']);
});

test('parser: clamps legacy strength and never invents a toy id', async () => {
    const { ctx, sent, emit } = await boot();
    await emit('gen_start');
    ctx.chat[0] = { is_user: false, mes: 'ok <call:control_lovense_toy action="Vibrate" strength="10" duration="5"/>' };
    await emit('msg_recv', 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].action, 'Vibrate:3');
    assert.ok(!('toy' in sent[0]));
});

test('parser: Pulse is no longer silently downgraded to Vibrate', async () => {
    const { ctx, sent, emit } = await boot();
    await emit('gen_start');
    ctx.chat[0] = { is_user: false, mes: '<call:control_lovense_toy action="Pulse" strength="1" duration="5"/>' };
    await emit('msg_recv', 0);
    assert.equal(sent[0].command, 'Preset');
    assert.equal(sent[0].name, 'pulse');
});

test('parser: rendering old history (no live generation) never replays commands', async () => {
    const { ctx, sent, emit } = await boot();
    ctx.chat[0] = { is_user: false, mes: '<call:control_lovense_toy action="Vibrate" strength="3" duration="30"/>' };
    await emit('char_render', 0);
    assert.equal(sent.length, 0);
});

test('parser: the same message seen by RECEIVED and RENDERED fires once', async () => {
    const { ctx, sent, emit } = await boot();
    await emit('gen_start');
    ctx.chat[0] = { is_user: false, mes: '<call:control_lovense_toy action="Vibrate" strength="1" duration="5"/>' };
    await emit('msg_recv', 0);
    await emit('gen_end');
    await emit('char_render', 0); // within the grace window
    assert.equal(sent.length, 1);
});

const latestPrompt = async () => (await import(stubUrl(stubs.script))).prompts.at(-1)[1];
const slashCommand = async name => (await import(stubUrl(stubs.parser))).SlashCommandParser.commands[name];

test('prompt: never advertises the old 1-20 scale; optional sections only when enabled', async () => {
    await boot();
    const off = await latestPrompt();
    assert.ok(!/\(1-20\)/.test(off), 'prompt must not advertise (1-20)');
    assert.ok(!off.includes('strength="10"'));
    assert.ok(!off.includes('DELAYED COMMANDS'));
    assert.ok(!off.includes('HAPTIC UNLOCK'));

    await boot({ settings: { allowDelayedCommands: true, enableHapticUnlock: true } });
    const on = await latestPrompt();
    assert.ok(on.includes('DELAYED COMMANDS'));
    assert.ok(on.includes('HAPTIC UNLOCK'));
    assert.ok(on.includes('<redacted haptic_unlock="true"'));
});

test('/lovense accepts a single string or an array and clamps', async () => {
    const { sent } = await boot();
    const cmd = await slashCommand('lovense');
    await cmd.callback({}, 'Vibrate 15 5');
    await cmd.callback({}, ['Vibrate', '2', '7']);
    assert.equal(sent[0].action, 'Vibrate:3');
    assert.equal(sent[0].timeSec, 5);
    assert.equal(sent[1].action, 'Vibrate:2');
    assert.equal(sent[1].timeSec, 7);
    assert.match(await cmd.callback({}, ''), /Usage/);
});

test('/lovense-stop sends Stop and cancels delayed commands', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, sent, flush } = await boot({ settings: { allowDelayedCommands: true } });
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5, delay: 15 });
        await (await slashCommand('lovense-stop')).callback({});
        mock.timers.tick(60000); await flush();
        assert.deepEqual(sent.map(p => p.action), ['Stop']);
    } finally { mock.timers.reset(); }
});

function renderSecret(ctx, dom, mes) {
    dom.window.document.querySelector('#chat').innerHTML =
        `<div class="mes" mesid="0"><div class="mes_text">${mes}</div></div>`;
}

test('haptic unlock: tag is converted, locked, fires the toy on click, reveals after the cycle', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { ctx, sent, emit, flush, dom } = await boot({ settings: { enableHapticUnlock: true } });
        await emit('gen_start');
        ctx.chat[0] = { is_user: false, mes: 'Hear this: <redacted haptic_unlock="true" duration="30" strength="15" action="Earthquake">the secret</redacted>' };
        await emit('msg_recv', 0);
        assert.ok(!ctx.chat[0].mes.includes('<redacted'));
        assert.equal(sent.length, 0, 'conversion alone must not fire the toy');

        renderSecret(ctx, dom, ctx.chat[0].mes);
        await emit('char_render', 0);
        const doc = dom.window.document;
        const btn = doc.querySelector('.lovense-unlock-btn');
        const text = doc.querySelector('.lovense-redacted-text');
        assert.ok(btn && text.classList.contains('lovense-redacted-blur'));
        assert.equal(sent.length, 0, 'rendering alone must not fire the toy');

        btn.click(); await flush();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].command, 'Preset');
        assert.equal(sent[0].name, 'earthquake');
        assert.equal(sent[0].timeSec, 30);

        mock.timers.tick(29000); await flush();
        assert.ok(text.classList.contains('lovense-redacted-blur'), 'still locked before the cycle ends');
        mock.timers.tick(1000); await flush();
        assert.ok(!text.classList.contains('lovense-redacted-blur'));
        assert.ok(text.classList.contains('lovense-unlocked-text'));
        assert.equal(doc.querySelector('.lovense-unlock-btn'), null);
    } finally { mock.timers.reset(); }
});

test('haptic unlock: tapping again stops the toy and keeps the text locked', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { ctx, sent, emit, flush, dom } = await boot({ settings: { enableHapticUnlock: true } });
        await emit('gen_start');
        ctx.chat[0] = { is_user: false, mes: '<redacted duration="20" strength="2" action="Wave">hidden</redacted>' };
        await emit('msg_recv', 0);
        renderSecret(ctx, dom, ctx.chat[0].mes);
        await emit('char_render', 0);
        const doc = dom.window.document;
        const btn = doc.querySelector('.lovense-unlock-btn');
        btn.click(); await flush();
        mock.timers.tick(5000); await flush();
        btn.click(); await flush();
        assert.equal(sent.at(-1).action, 'Stop');
        mock.timers.tick(60000); await flush();
        assert.ok(doc.querySelector('.lovense-redacted-text').classList.contains('lovense-redacted-blur'));
        assert.ok(doc.querySelector('.lovense-unlock-btn'), 'button is available again to retry');
    } finally { mock.timers.reset(); }
});

test('haptic unlock: Stop All aborts a running unlock and keeps it locked', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { ctx, sent, emit, flush, dom } = await boot({ settings: { enableHapticUnlock: true } });
        await emit('gen_start');
        ctx.chat[0] = { is_user: false, mes: '<redacted duration="20" action="Pulse">hidden</redacted>' };
        await emit('msg_recv', 0);
        renderSecret(ctx, dom, ctx.chat[0].mes);
        await emit('char_render', 0);
        const doc = dom.window.document;
        doc.querySelector('.lovense-unlock-btn').click(); await flush();
        await (await slashCommand('lovense-stop')).callback({}); await flush();
        mock.timers.tick(60000); await flush();
        assert.ok(sent.some(p => p.action === 'Stop'));
        assert.ok(doc.querySelector('.lovense-redacted-text').classList.contains('lovense-redacted-blur'));
    } finally { mock.timers.reset(); }
});

test('haptic unlock disabled: <redacted> tags are left alone', async () => {
    const { ctx, emit } = await boot();
    await emit('gen_start');
    const mes = '<redacted duration="20">hidden</redacted>';
    ctx.chat[0] = { is_user: false, mes };
    await emit('msg_recv', 0);
    assert.equal(ctx.chat[0].mes, mes);
});

const bootLog = async opts => { const b = await boot(opts); await tickAsync(0); return b; };

// ---- toast duration + log file ---------------------------------------------------------------

const tickAsync = async (ms) => { mock.timers.tick(ms); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };

test('toasts use the configured duration and a close button', async () => {
    const { toasts } = await boot({ settings: { connectionMode: 'mock', toastTimeoutSec: 25 } });
    const t = toasts.find(x => x.message.includes('Mock mode active'));
    assert.ok(t, 'activation toast shown');
    assert.equal(t.options.timeOut, 25000);
    assert.equal(t.options.closeButton, true);
});

test('toast duration 0 = sticky; absurd values are clamped', async () => {
    const sticky = await boot({ settings: { connectionMode: 'mock', toastTimeoutSec: 0 } });
    assert.equal(sticky.toasts[0].options.timeOut, 0);
    const huge = await boot({ settings: { connectionMode: 'mock', toastTimeoutSec: 99999 } });
    assert.equal(huge.toasts[0].options.timeOut, 120000);
});

test('log file: commands are written (debounced) with timestamps and levels', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, uploads } = await bootLog({ settings: { saveLogToFile: true } });
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 9, duration: 5 });
        await tools.control_lovense_toy.action({ action: 'Stop', strength: 0, duration: 1 });
        assert.equal(uploads.length, 0, 'debounced, not written per line');
        await tickAsync(2100);
        assert.equal(uploads.length, 1);
        assert.equal(uploads[0].name, 'lovense-integration.log');
        assert.match(uploads[0].text, /\d{4}-\d\d-\d\dT[\d:.]+Z \[INFO\] ToolCall: \[gen=none cmd=c1\] mode=local Vibrate @ 3 for 5s -> ok/);
        assert.match(uploads[0].text, /\[INFO\] Stop: \[gen=none cmd=c2\] mode=local Stop @ 0 for 0s -> ok/);
        assert.match(uploads[0].text, /Extension activated/);
    } finally { mock.timers.reset(); }
});

test('log file: toast messages are logged too', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { uploads } = await bootLog({ settings: { saveLogToFile: true, connectionMode: 'mock' } });
        await tickAsync(2100);
        assert.match(uploads.at(-1).text, /Lovense Integration: Mock mode active/);
    } finally { mock.timers.reset(); }
});

test('log file: nothing is written while the option is off', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, uploads } = await boot();
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5 });
        await tickAsync(10000);
        assert.equal(uploads.length, 0);
    } finally { mock.timers.reset(); }
});

test('log file: existing history is preserved and written first', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, uploads } = await bootLog({ settings: { saveLogToFile: true }, existingLog: 'OLD HISTORY LINE\n' });
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5 });
        await tickAsync(2100);
        assert.ok(uploads.at(-1).text.startsWith('OLD HISTORY LINE\n'));
        assert.match(uploads.at(-1).text, /ToolCall: \[gen=none cmd=c1\] mode=local Vibrate @ 1 for 5s -> ok/);
    } finally { mock.timers.reset(); }
});

test('log file: falls back to .txt if the server refuses the .log name', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { uploads } = await bootLog({ settings: { saveLogToFile: true }, uploadStatuses: [400] });
        await tickAsync(2100);
        assert.deepEqual(uploads.map(u => [u.name, u.status]), [['lovense-integration.log', 400], ['lovense-integration.txt', 200]]);
    } finally { mock.timers.reset(); }
});

test('log file: upload failures never break commands', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, sent, uploads } = await bootLog({ settings: { saveLogToFile: true }, uploadStatuses: [500, 500, 500] });
        const res = await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5 });
        assert.equal(JSON.parse(res).status, 'success');
        await tickAsync(2100);
        assert.equal(sent.length, 1);
        assert.ok(uploads.length >= 1);
    } finally { mock.timers.reset(); }
});

test('settings: enabling the checkbox starts saving; changing duration is clamped and applied', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { dom, uploads, flush, toasts } = await boot({ settings: { connectionMode: 'mock' } });
        const $ = dom.window.$;
        assert.equal(uploads.length, 0);
        $('#lovense_saveLogToFile').prop('checked', true).trigger('change');
        await tickAsync(100); await flush();
        assert.ok(uploads.length >= 1, 'enabling flushes the buffered log immediately');
        assert.match(uploads.at(-1).text, /Log file saving enabled/);

        $('#lovense_toastTimeoutSec').val('500').trigger('change');
        assert.equal($('#lovense_toastTimeoutSec').val(), '120');
        $('#lovense_stop_all').trigger('click');
        assert.equal(toasts.at(-1).options.timeOut, 120000);
    } finally { mock.timers.reset(); }
});

// ---- fixes from the SillyTavern contributor docs review ---------------------------------------

test('tool registers even if function calling is OFF at page load (and is not gated on it)', async () => {
    const { tools, stats } = await boot({ nativeTools: false });
    assert.ok(tools.control_lovense_toy, 'tool must be registered regardless of isToolCallingSupported()');
    assert.equal(stats.registers, 1);
});

test("tool formatMessage is empty (suppresses ST's short toast); the action toast honours the duration", async () => {
    const { tools, toasts } = await boot({ settings: { toastTimeoutSec: 33 } });
    assert.equal(tools.control_lovense_toy.formatMessage({ action: 'Vibrate', strength: 2 }), '');
    await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 2, duration: 5 });
    const t = toasts.find(x => x.message.startsWith('Vibrate @ Lvl 2 for 5s'));
    assert.ok(t, 'action shows its own toast');
    assert.equal(t.options.timeOut, 33000);
    assert.equal(t.options.closeButton, true);
});

test('startup: activation does not wait on Lovense Connect (hung toy query)', async () => {
    const started = Date.now();
    const result = await Promise.race([
        boot({ hangGetToys: true }).then(() => 'booted'),
        new Promise(r => setTimeout(() => r('timeout'), 1500)),
    ]);
    assert.equal(result, 'booted');
    assert.ok(Date.now() - started < 1500);
});

test('startup: the toy query is deferred until after activation (APP_READY), not made inside it', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { stats } = await boot();
        assert.equal(stats.getToysCalls, 0, 'nothing network-bound during the activate hook');
        await tickAsync(0);
        assert.equal(stats.getToysCalls, 1);
    } finally { mock.timers.reset(); }
});

test('log safety: nothing is uploaded until the existing log has been read (history is never overwritten)', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        let release;
        const gate = new Promise(r => { release = r; });
        const { tools, uploads } = await boot({ settings: { saveLogToFile: true }, existingLog: 'PRECIOUS HISTORY\n', existingLogGate: gate });
        await tickAsync(0);
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5 });
        await tickAsync(10000);
        assert.equal(uploads.length, 0, 'must not write while the old log is still loading');
        release();
        await tickAsync(0);
        await tickAsync(2100);
        assert.equal(uploads.length, 1);
        assert.ok(uploads[0].text.startsWith('PRECIOUS HISTORY\n'));
    } finally { mock.timers.reset(); }
});

test('log safety: if the existing log cannot be read (not a 404), saving is off for the session and an error is shown', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, uploads, toasts } = await boot({ settings: { saveLogToFile: true }, existingLogStatus: 500 });
        await tickAsync(0);
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5 });
        await tickAsync(20000);
        assert.equal(uploads.length, 0);
        assert.ok(toasts.some(t => t.level === 'error' && /existing log/.test(t.message)));
    } finally { mock.timers.reset(); }
});

test('log safety: a missing file (404) is a normal fresh start', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { uploads } = await boot({ settings: { saveLogToFile: true } });
        await tickAsync(0);
        await tickAsync(2100);
        assert.equal(uploads.length, 1);
    } finally { mock.timers.reset(); }
});

test('log safety: an HTML fallback page is not mistaken for the log', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { uploads } = await boot({ settings: { saveLogToFile: true }, existingLog: '<!DOCTYPE html><html>oops</html>' });
        await tickAsync(0);
        await tickAsync(2100);
        assert.ok(!uploads.at(-1).text.includes('DOCTYPE'));
    } finally { mock.timers.reset(); }
});

test('onDisable: stops the toy, cancels delayed commands, clears the prompt, unregisters the tool', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, sent, mod, stats, flush } = await boot({ settings: { allowDelayedCommands: true } });
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5, delay: 30 });
        mod.onDisable();
        await flush();
        mock.timers.tick(60000); await flush();
        assert.deepEqual(sent.map(p => p.action), ['Stop'], 'only the Stop; the delayed command never fires');
        assert.equal(await latestPrompt(), '', 'model is no longer told it can control a toy');
        assert.deepEqual(stats.unregistered, ['control_lovense_toy']);
    } finally { mock.timers.reset(); }
});

test('onDelete behaves like onDisable; onEnable restores the tool and prompt', async () => {
    const { mod, stats, tools } = await boot();
    mod.onDelete();
    assert.equal(tools.control_lovense_toy, undefined);
    mod.onEnable();
    assert.ok(tools.control_lovense_toy);
    assert.equal(stats.registers, 2);
    assert.match(await latestPrompt(), /LOVENSE SYSTEM INSTRUCTION/);
});

test('hooks before activation are harmless no-ops', async () => {
    const dom = new JSDOM('<body></body>');
    globalThis.window = dom.window;
    writeFileSync(tmpPath, buildModuleSource());
    const fresh = await import(`${tmpPath.href}?n=${++counter}`);
    assert.doesNotThrow(() => { fresh.onDisable(); fresh.onDelete(); fresh.onEnable(); });
});

test('settings UI: dropdown and visibility reflect saved connectionMode accurately for local, server, and mock', async () => {
    assert.ok(!/\{\{[^}]*\(eq\b/.test(settingsTemplateHtml), 'settings.html must not rely on missing Handlebars eq helper');
    assert.ok(!/<option[^>]*\bselected\b/i.test(settingsTemplateHtml), 'settings.html options must not hardcode selected');

    for (const mode of ['local', 'server', 'mock']) {
        const { dom } = await boot({ settings: { connectionMode: mode } });
        const $ = dom.window.$;
        assert.equal($('#lovense_connectionMode').val(), mode, `dropdown must match ${mode}`);
        assert.equal($('#lovense_local_settings').hasClass('hidden'), mode !== 'local');
        assert.equal($('#lovense_server_settings').hasClass('hidden'), mode !== 'server');
        assert.equal($('#lovense_mock_settings').hasClass('hidden'), mode !== 'mock');
    }
});

test('settings UI: switching connectionMode to mock updates parser hook without reload', async () => {
    const { ctx, dom, sent, emit, toasts } = await boot({ settings: { connectionMode: 'local' } });
    const $ = dom.window.$;
    assert.equal($('#lovense_connectionMode').val(), 'local');

    $('#lovense_connectionMode').val('mock').trigger('change');
    await new Promise(r => setImmediate(r));
    assert.equal(ctx.extensionSettings.lovense_integration.connectionMode, 'mock');
    assert.equal($('#lovense_mock_settings').hasClass('hidden'), false);

    await emit('gen_start');
    ctx.chat[0] = { is_user: false, mes: '<call:control_lovense_toy action="Pulse" strength="1" duration="5"/>' };
    await emit('msg_recv', 0);

    assert.equal(sent.length, 0, 'mock mode after switching must not make real HTTP calls');
    assert.ok(toasts.some(t => t.title === 'Lovense Mock (Parser)'), 'parser hook must reflect live mode switch');
});

test('log file: clearing the log uploads non-empty content so ST does not 400 and switch to .txt', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { dom, uploads, flush } = await bootLog({ settings: { saveLogToFile: true } });
        await tickAsync(2100);
        const $ = dom.window.$;
        $('#lovense_clear_log').trigger('click');
        await flush();
        const last = uploads.at(-1);
        assert.equal(last.name, 'lovense-integration.log');
        assert.ok(Buffer.from(last.text, 'utf8').toString('base64').length > 0);
        assert.equal(last.text.trim(), '');
    } finally { mock.timers.reset(); }
});

test('prompt placement: uses IN_PROMPT (0) so instructions never appear after tool results', async () => {
    await boot();
    const calls = (await import(stubUrl(stubs.script))).prompts;
    const latest = calls.at(-1);
    assert.equal(latest[0], 'lovense_control');
    assert.equal(latest[2], 0, 'must inject at IN_PROMPT (0), not IN_CHAT depth 0 after tool results');
});

test('tool response: returns clean factual status fields without injecting an instruction prompt', async () => {
    const { tools } = await boot({ settings: { connectionMode: 'mock' } });
    const parsed = JSON.parse(await tools.control_lovense_toy.action({ action: 'Pulse', strength: 2, duration: 8 }));
    assert.deepEqual(parsed, {
        status: 'success',
        action: 'Pulse',
        strength: 2,
        duration: 8,
    });
    assert.equal('instruction' in parsed, false);

    // Thrown transport errors also return factual error JSON without an instruction field
    const { tools: localTools } = await boot({ settings: { connectionMode: 'local' } });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        if (String(url).includes('/command')) throw new Error('ECONNREFUSED');
        return origFetch(url, init);
    };
    const errParsed = JSON.parse(await localTools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5 }));
    assert.deepEqual(errParsed, { status: 'error', message: 'ECONNREFUSED' });
    assert.equal('instruction' in errParsed, false);
});

test('guidelines migration: upgrades saved legacy NARRATION RULE while leaving custom guidelines untouched', async () => {
    const legacy = 'Custom header\n\nNARRATION RULE (no silent buzzing): ALWAYS write in-character prose in the SAME response as the tool call — describe what your character does/says while the sensation hits. NEVER emit a tool call with empty text. After the tool result returns, continue the scene (reaction, dialogue, escalation) instead of ending your turn.\n\nCustom footer';
    const { ctx } = await boot({ settings: { customGuidelines: legacy } });
    const migrated = ctx.extensionSettings.lovense_integration.customGuidelines;
    assert.ok(migrated.startsWith('Custom header\n\n'));
    assert.ok(migrated.endsWith('\n\nCustom footer'));
    assert.ok(!migrated.includes('NEVER emit a tool call with empty text'));
    assert.match(migrated, /AT MOST ONCE per user turn/);

    const bespoke = 'My completely custom rules';
    const { ctx: ctx2 } = await boot({ settings: { customGuidelines: bespoke } });
    assert.equal(ctx2.extensionSettings.lovense_integration.customGuidelines, bespoke);
});

test('onActivate: local and server modes never log or toast Mock mode active', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        for (const mode of ['local', 'server']) {
            const { toasts, uploads } = await bootLog({ settings: { connectionMode: mode, saveLogToFile: true } });
            await tickAsync(2100);
            assert.equal(
                toasts.some(t => t.message.includes('Mock mode active')),
                false,
                `${mode} mode must not show Mock mode toast`,
            );
            const logText = uploads.at(-1).text;
            assert.match(logText, new RegExp(`Extension activated v=1\\.1\\.6 \\(v=23\\) mode=${mode}`));
            assert.ok(!logText.includes('Mock mode active'), `${mode} mode must not log Mock mode active`);
        }
    } finally { mock.timers.reset(); }
});

test('verbose log: correlates genId/cmdId across tool call, parser, generation, transport, and never logs secrets', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    try {
        const secretToken = 'dev-secret-xyz-987';
        const secretUser = 'user-secret-456';
        const { tools, ctx, dom, emit, uploads } = await bootLog({
            settings: {
                connectionMode: 'local',
                saveLogToFile: true,
                developerToken: secretToken,
                userId: secretUser,
            },
        });

        await emit('gen_start');
        await tools.control_lovense_toy.action({ action: 'Pulse', strength: 9, duration: 5 });

        ctx.chat[0] = {
            is_user: false,
            mes: '```json\n{invalid json\n```\n<call:control_lovense_toy action="Wave" strength="2" duration="4"/>',
        };
        await emit('msg_recv', 0);
        await emit('gen_end');

        // Advance past the 3s post-generation grace window and verify command-bearing history render is logged as skipped
        mock.timers.tick(4000);
        ctx.chat[1] = {
            is_user: false,
            mes: '<call:control_lovense_toy action="Vibrate" strength="1" duration="5"/>',
        };
        await emit('char_render', 1);

        // Secret setting edits log only lengths, never values
        dom.window.$('#lovense_developerToken').val('new-secret-abc-123').trigger('change');
        dom.window.$('#lovense_userId').val('new-user-789').trigger('change');

        await tickAsync(2100);
        const logText = uploads.at(-1).text;

        assert.match(logText, /\[INFO\] Generation: \[gen=1\] Generation started/);
        assert.match(logText, /\[INFO\] ToolCall: \[gen=1 cmd=c1\] control_lovense_toy invoked: action=Pulse strength=3 duration=5s loop=false delay=0s toyId=all \(rawStrength=9\)/);
        assert.match(logText, /\[INFO\] Transport: mode=local POST https:\/\/127-0-0-1\.lovense\.club:30010\/command payload=/);
        assert.match(logText, /\[INFO\] Transport: mode=local status=ok response=/);
        assert.match(logText, /\[INFO\] ToolCall: \[gen=1 cmd=c1\] mode=local Pulse @ 3 for 5s -> ok/);
        assert.match(logText, /\[INFO\] ToolReturn: \[gen=1 cmd=c1\] control_lovense_toy returning \(\d+ms\): \{"status":"success","action":"Pulse"/);
        assert.match(logText, /\[WARN\] Parser: \[gen=1\] Parser\(MESSAGE_RECEIVED\) msg#0 JSON block #1 parse failed:/);
        assert.match(logText, /\[INFO\] Parser: \[gen=1 cmd=c2\] Parser\(xml_tag\) matched: action=Wave, strength=2, duration=4s/);
        assert.match(logText, /\[INFO\] Parser\(xml_tag\): \[gen=1 cmd=c2\] mode=local Wave @ 2 for 4s -> ok/);
        assert.match(logText, /\[INFO\] Generation: \[gen=1\] Generation ended \(commandsSeen=2, loopCommands=0, wasLooping=false\)/);
        assert.match(logText, /\[INFO\] Parser: \[gen=1\] Parser\(CHARACTER_MESSAGE_RENDERED\) skipped msg#1 outside_gen_window/);
        assert.match(logText, /\[INFO\] Settings: developerToken updated \(len=18\)/);
        assert.match(logText, /\[INFO\] Settings: userId updated \(len=12\)/);
        assert.ok(!logText.includes(secretToken) && !logText.includes('new-secret-abc-123'), 'developerToken secret must never be logged');
        assert.ok(!logText.includes(secretUser) && !logText.includes('new-user-789'), 'userId secret must never be logged');
    } finally { mock.timers.reset(); }
});

test('verbose log: server transport redacts token and uid while logging payload details', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const secretToken = 'srv-token-do-not-log';
        const secretUser = 'srv-uid-do-not-log';
        const { tools, uploads } = await bootLog({
            settings: {
                connectionMode: 'server',
                developerToken: secretToken,
                userId: secretUser,
                saveLogToFile: true,
            },
        });
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 2, duration: 6 });
        await tickAsync(2100);
        const logText = uploads.at(-1).text;
        assert.match(logText, /Transport: mode=server POST https:\/\/api\.lovense-api\.com\/api\/lan\/v2\/command payload=/);
        assert.match(logText, /"uid":"\*\*\*"/);
        assert.ok(!logText.includes(secretToken), 'server developerToken must never be logged');
        assert.ok(!logText.includes(secretUser), 'server userId must never be logged');
    } finally { mock.timers.reset(); }
});

test('onDisable: clears IN_PROMPT (position 0) and detaches pagehide flush listener', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { dom, mod, tools, uploads, flush } = await bootLog({ settings: { saveLogToFile: true } });
        await tickAsync(2100);

        const uploadInits = [];
        const origFetch = globalThis.fetch;
        globalThis.fetch = async (url, init = {}) => {
            if (url === '/api/files/upload') uploadInits.push(Boolean(init.keepalive));
            return origFetch(url, init);
        };

        // Mark log dirty before debounce fires, then verify pagehide flushes immediately with keepalive=true
        await tools.control_lovense_toy.action({ action: 'Vibrate', strength: 1, duration: 5 });
        const beforePageHide = uploads.length;
        dom.window.dispatchEvent(new dom.window.Event('pagehide'));
        await flush();
        assert.equal(uploads.length, beforePageHide + 1, 'pagehide flushes dirty log immediately');
        assert.equal(uploadInits.at(-1), true, 'pagehide flush uses keepalive: true');
        assert.match(uploads.at(-1).text, /Page hiding — flushing log \(keepalive\)/);

        // Disable extension and verify IN_PROMPT (position 0) was cleared
        mod.onDisable();
        await flush();
        const { prompts } = await import(stubUrl(stubs.script));
        const lastPromptCall = prompts.at(-1);
        assert.equal(lastPromptCall[0], 'lovense_control');
        assert.equal(lastPromptCall[1], '');
        assert.equal(lastPromptCall[2], 0, 'shutdown must clear IN_PROMPT (position 0), matching updateLovensePrompt');

        // Dispatching pagehide after onDisable must not trigger any further flush or log entry
        const uploadsAfterDisable = uploads.length;
        dom.window.dispatchEvent(new dom.window.Event('pagehide'));
        await flush();
        assert.equal(uploads.length, uploadsAfterDisable, 'pagehide listener is detached on shutdown');
        assert.ok(!uploads.at(-1).text.endsWith('Page hiding — flushing log (keepalive)\n'));
    } finally { mock.timers.reset(); }
});

test('CHAT_CHANGED and GENERATION_STARTED re-inject IN_PROMPT after SillyTavern clearChat resets extension_prompts', async () => {
    const { emit } = await boot({ settings: { connectionMode: 'mock' } });
    const { prompts } = await import(stubUrl(stubs.script));

    const beforeChatChange = prompts.length;
    await emit('chat_changed', 'Seraphina - 2026-12-06.jsonl');
    assert.ok(prompts.length > beforeChatChange, 'CHAT_CHANGED must re-call setExtensionPrompt');
    assert.equal(prompts.at(-1)[0], 'lovense_control');
    assert.equal(prompts.at(-1)[2], 0);
    assert.match(prompts.at(-1)[1], /\[LOVENSE SYSTEM INSTRUCTION/);

    const beforeGenStart = prompts.length;
    await emit('gen_start');
    assert.ok(prompts.length > beforeGenStart, 'GENERATION_STARTED must ensure setExtensionPrompt is set');
    assert.equal(prompts.at(-1)[0], 'lovense_control');
    assert.match(prompts.at(-1)[1], /\[LOVENSE SYSTEM INSTRUCTION/);
});

test('dryRun GENERATION_STARTED does not clobber queue and TOOL_CALLS_PERFORMED preserves loop across follow-up', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const { tools, sent, emit } = await boot();
        await emit('gen_start', 'normal', {}, false);
        await tools.control_lovense_toy.action({ action: 'Pulse', strength: 2, duration: 5, loop: true });
        await emit('tool_calls_performed', [{ name: 'control_lovense_toy' }]);
        // SillyTavern calls Generate() recursively for the post-tool prose reply and also fires dryRun token counts.
        await emit('gen_start', 'normal', {}, false);
        await emit('gen_start', 'normal', {}, true);
        await emit('gen_end');
        mock.timers.tick(5200);
        await new Promise(r => setImmediate(r));
        assert.ok(sent.length >= 2, `loop=true command must survive tool-call follow-up + dryRun, got ${sent.length}`);
        await tools.control_lovense_toy.action({ action: 'Stop', strength: 0, duration: 0 });
    } finally { mock.timers.reset(); }
});
