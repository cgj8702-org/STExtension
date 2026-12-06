import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../..');

const RUNTIME_FILES = [
    'index.js',
    'manifest.json',
    'settings.html',
    'style.css',
    'lovense-client.js',
    'log-utils.js',
    'haptic-utils.js',
];

const LIVE_CLONE_DIRS = [
    'OpenAI Settings',
    'KoboldAI Settings',
    'NovelAI Settings',
    'TextGen Settings',
    'User Avatars',
    'characters',
    'presets',
    'context',
    'instruct',
    'sysprompt',
    'reasoning',
    'extensions',
    'worlds',
];

export function resolveSillyTavernRoot(repoRoot = REPO_ROOT) {
    const candidates = [
        process.env.SILLYTAVERN_ROOT,
        path.resolve(repoRoot, '../../../..'),
        path.join(os.homedir(), 'SillyTavern'),
    ].filter(Boolean);

    for (const candidate of candidates) {
        if (fs.existsSync(path.join(candidate, 'server.js')) && fs.existsSync(path.join(candidate, 'package.json'))) {
            return candidate;
        }
    }
    throw new Error(`Could not locate SillyTavern root (checked: ${candidates.join(', ')}). Set SILLYTAVERN_ROOT.`);
}

export function findChromeExecutable() {
    const candidates = [
        process.env.CHROME_PATH,
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
    ].filter(Boolean);
    const found = candidates.find(p => fs.existsSync(p));
    if (!found) {
        throw new Error(`No Chromium/Chrome executable found (checked: ${candidates.join(', ')}). Set CHROME_PATH.`);
    }
    return found;
}

export function findFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

function stageLocalExtensionIfNeeded(stRoot, repoRoot, defaultUserDir) {
    const installedPath = path.resolve(stRoot, 'public/scripts/extensions/third-party/STExtension');
    if (path.resolve(repoRoot) === installedPath) return;

    const extDest = path.join(defaultUserDir, 'extensions/STExtension');
    fs.mkdirSync(extDest, { recursive: true });
    for (const file of RUNTIME_FILES) {
        const src = path.join(repoRoot, file);
        if (fs.existsSync(src)) {
            fs.copyFileSync(src, path.join(extDest, file));
        }
    }
}

function stageWebpackCache(stRoot, dataRoot) {
    const webpackSrc = path.join(stRoot, 'data/_webpack');
    if (fs.existsSync(webpackSrc)) {
        fs.cpSync(webpackSrc, path.join(dataRoot, '_webpack'), { recursive: true });
    }
}

/**
 * Create an isolated temporary `--dataRoot` preconfigured for deterministic mock-LLM E2E runs.
 */
export function createMockDataRoot({
    stRoot,
    repoRoot = REPO_ROOT,
    customLlmUrl,
    customModel = 'mock-e2e-model',
    mockLovensePort = 30010,
    lovenseSettings = {},
} = {}) {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-e2e-mock-'));
    const userDir = path.join(dataRoot, 'default-user');
    fs.mkdirSync(path.join(userDir, 'characters'), { recursive: true });
    fs.mkdirSync(path.join(userDir, 'User Avatars'), { recursive: true });
    fs.mkdirSync(path.join(userDir, 'user/files'), { recursive: true });
    fs.mkdirSync(path.join(userDir, 'chats'), { recursive: true });

    const baseSettings = JSON.parse(fs.readFileSync(path.join(stRoot, 'default/content/settings.json'), 'utf8'));
    baseSettings.firstRun = false;
    baseSettings.username = 'Grace';
    baseSettings.user_avatar = 'user-default.png';
    baseSettings.main_api = 'openai';
    baseSettings.power_user = {
        ...baseSettings.power_user,
        auto_connect: true,
        auto_load_chat: false,
    };
    baseSettings.oai_settings = {
        ...baseSettings.oai_settings,
        chat_completion_source: 'custom',
        custom_url: customLlmUrl,
        custom_model: customModel,
        stream_openai: false,
        function_calling: true,
        tool_call_recurse_limit: 5,
        custom_prompt_post_processing: '',
        show_thoughts: false,
    };
    const prevDisabled = Array.isArray(baseSettings.extension_settings?.disabledExtensions)
        ? baseSettings.extension_settings.disabledExtensions.filter(name => !String(name).includes('STExtension'))
        : [];
    if (!prevDisabled.includes('third-party/rpg-companion-sillytavern')) {
        prevDisabled.push('third-party/rpg-companion-sillytavern');
    }
    baseSettings.extension_settings = {
        ...baseSettings.extension_settings,
        disabledExtensions: prevDisabled,
        lovense_integration: {
            connectionMode: 'mock',
            localDomain: 'http://127.0.0.1',
            localPort: String(mockLovensePort),
            saveLogToFile: true,
            allowDelayedCommands: true,
            enableHapticUnlock: false,
            toastTimeoutSec: 5,
            ...lovenseSettings,
        },
    };

    fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify(baseSettings, null, 2));
    fs.writeFileSync(path.join(userDir, 'secrets.json'), JSON.stringify({ api_key_custom: 'e2e-mock-key' }, null, 2));

    const avatarSrc = path.join(stRoot, 'default/content/user-default.png');
    if (fs.existsSync(avatarSrc)) {
        fs.copyFileSync(avatarSrc, path.join(userDir, 'User Avatars/user-default.png'));
    }
    const charSrc = path.join(stRoot, 'default/content/default_Seraphina.png');
    if (fs.existsSync(charSrc)) {
        fs.copyFileSync(charSrc, path.join(userDir, 'characters/Seraphina.png'));
    }

    stageLocalExtensionIfNeeded(stRoot, repoRoot, userDir);
    stageWebpackCache(stRoot, dataRoot);
    return dataRoot;
}

/**
 * Clone the user's real `data/default-user` settings, secrets, and characters into a
 * scratch `--dataRoot` so live LLM probes reuse auto-connect without mutating real chats/logs.
 */
export function createClonedLiveDataRoot({
    stRoot,
    repoRoot = REPO_ROOT,
    keepLovenseMode = false,
} = {}) {
    const sourceUserDir = path.join(stRoot, 'data/default-user');
    if (!fs.existsSync(path.join(sourceUserDir, 'settings.json'))) {
        throw new Error(`Live profile not found at ${sourceUserDir}/settings.json`);
    }

    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-e2e-live-'));
    const userDir = path.join(dataRoot, 'default-user');
    fs.mkdirSync(path.join(userDir, 'user/files'), { recursive: true });
    fs.mkdirSync(path.join(userDir, 'chats'), { recursive: true });

    for (const dir of LIVE_CLONE_DIRS) {
        const src = path.join(sourceUserDir, dir);
        if (fs.existsSync(src)) {
            fs.cpSync(src, path.join(userDir, dir), { recursive: true });
        }
    }

    const secretsSrc = path.join(sourceUserDir, 'secrets.json');
    if (fs.existsSync(secretsSrc)) {
        fs.copyFileSync(secretsSrc, path.join(userDir, 'secrets.json'));
    }

    const settings = JSON.parse(fs.readFileSync(path.join(sourceUserDir, 'settings.json'), 'utf8'));
    settings.firstRun = false;
    settings.power_user = {
        ...settings.power_user,
        auto_connect: true,
        auto_load_chat: false,
    };
    const prevLovense = settings.extension_settings?.lovense_integration || {};
    settings.extension_settings = {
        ...settings.extension_settings,
        lovense_integration: {
            ...prevLovense,
            saveLogToFile: true,
            ...(keepLovenseMode ? {} : { connectionMode: 'mock' }),
        },
    };
    fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify(settings, null, 2));

    stageLocalExtensionIfNeeded(stRoot, repoRoot, userDir);
    stageWebpackCache(stRoot, dataRoot);
    return dataRoot;
}

export async function startSillyTavern({ stRoot, port, dataRoot, timeoutMs = 90000 } = {}) {
    const resolvedPort = port ?? await findFreePort();
    const logs = [];
    const child = spawn(process.execPath, [
        'server.js',
        '--port', String(resolvedPort),
        '--dataRoot', dataRoot,
    ], {
        cwd: stRoot,
        env: { ...process.env, FORCE_COLOR: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout.on('data', d => logs.push(d.toString('utf8')));
    child.stderr.on('data', d => logs.push(d.toString('utf8')));

    let exitedEarly = null;
    child.once('exit', (code, signal) => {
        exitedEarly = `code=${code} signal=${signal}`;
    });

    const baseUrl = `http://127.0.0.1:${resolvedPort}`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (exitedEarly) {
            throw new Error(`SillyTavern exited during startup (${exitedEarly}):\n${logs.join('')}`);
        }
        try {
            const res = await fetch(`${baseUrl}/`);
            if (res.ok) {
                return {
                    port: resolvedPort,
                    baseUrl,
                    logs,
                    async stop() {
                        if (child.exitCode === null && child.signalCode === null && !child.killed) {
                            child.kill('SIGTERM');
                            await new Promise(resolve => {
                                const timer = setTimeout(() => {
                                    child.kill('SIGKILL');
                                    resolve();
                                }, 3000);
                                child.once('exit', () => {
                                    clearTimeout(timer);
                                    resolve();
                                });
                            });
                        }
                        child.stdout?.destroy();
                        child.stderr?.destroy();
                    },
                };
            }
        } catch {
            // server still listening up
        }
        await new Promise(r => setTimeout(r, 150));
    }

    child.kill('SIGKILL');
    child.stdout?.destroy();
    child.stderr?.destroy();
    throw new Error(`Timed out waiting for SillyTavern at ${baseUrl}:\n${logs.join('')}`);
}

export async function openSillyTavernSession(baseUrl, {
    characterName = null,
    waitForAutoConnect = true,
    startNewChat = false,
    timeoutMs = 45000,
    headless = true,
} = {}) {
    const executablePath = findChromeExecutable();
    const browser = await chromium.launch({
        executablePath,
        headless,
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });

    try {
        const context = await browser.newContext();
        const page = await context.newPage();

        const consoleLogs = [];
        const pageErrors = [];
        const apiResponses = [];

        page.on('console', msg => {
            consoleLogs.push({ type: msg.type(), text: msg.text() });
        });
        page.on('pageerror', err => {
            pageErrors.push(err?.message || String(err));
        });
        page.on('response', async res => {
            const url = res.url();
            if (url.includes('/api/backends/chat-completions/generate') || url.includes('/api/files/upload')) {
                apiResponses.push({ url, status: res.status() });
            }
        });

        await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        try {
            await page.waitForFunction(() => {
                const preloader = document.getElementById('preloader');
                const ctx = window.SillyTavern?.getContext?.();
                const modeEl = document.getElementById('lovense_connectionMode');
                return !preloader && Array.isArray(ctx?.characters) && ctx.characters.length > 0 && Boolean(modeEl);
            }, { timeout: Math.max(timeoutMs, 45000) });
        } catch (waitErr) {
            const diag = await page.evaluate(() => ({
                preloader: Boolean(document.getElementById('preloader')),
                charsLen: window.SillyTavern?.getContext?.()?.characters?.length ?? null,
                hasModeEl: Boolean(document.getElementById('lovense_connectionMode')),
                dialogs: document.querySelectorAll('[role="dialog"], .popup').length,
            })).catch(() => null);
            throw new Error(`${waitErr.message}\nStartup diag=${JSON.stringify(diag)}\npageErrors=${JSON.stringify(pageErrors)}\nconsoleLogs=${JSON.stringify(consoleLogs.slice(-30))}`);
        }

        const dismissDialogs = async () => {
            for (const selector of ['#rpg-deprecation-close:visible', '.popup .popup-button-ok:visible']) {
                const loc = page.locator(selector);
                const count = await loc.count();
                for (let i = 0; i < count; i++) {
                    await loc.nth(i).click().catch(() => {});
                }
            }
        };

        await dismissDialogs();

        if (waitForAutoConnect) {
            await page.waitForFunction(() => {
                const ctx = window.SillyTavern?.getContext?.();
                return Boolean(ctx?.onlineStatus && ctx.onlineStatus !== 'no_connection');
            }, { timeout: timeoutMs });
        }

        // Select requested character (or first character) using SillyTavern's real selection helper.
        const selectedChar = await page.evaluate(async (wantedName) => {
            const ctx = window.SillyTavern.getContext();
            let idx = 0;
            if (wantedName) {
                const q = wantedName.toLowerCase();
                const found = ctx.characters.findIndex(c =>
                    (c.name && c.name.toLowerCase() === q)
                    || (c.avatar && c.avatar.toLowerCase() === q)
                    || (c.avatar && c.avatar.toLowerCase().includes(q)));
                if (found === -1) {
                    const avail = ctx.characters.map(c => c.name).join(', ');
                    throw new Error(`Character "${wantedName}" not found. Available: ${avail}`);
                }
                idx = found;
            }
            await ctx.selectCharacterById(idx, { switchMenu: false });
            return { index: idx, name: ctx.characters[idx].name, avatar: ctx.characters[idx].avatar };
        }, characterName);

        if (startNewChat) {
            await page.evaluate(async () => {
                const ctx = window.SillyTavern.getContext();
                await ctx.executeSlashCommandsWithOptions('/newchat');
            });
            await page.waitForTimeout(300);
        }

        // Track generation end/stop counts cleanly across turns without racing DOM text polling.
        await page.evaluate(() => {
            const ctx = window.SillyTavern.getContext();
            window.__e2e = { genDone: 0, genStarted: 0 };
            ctx.eventSource.on(ctx.eventTypes.GENERATION_STARTED, () => {
                window.__e2e.genStarted++;
            });
            ctx.eventSource.on(ctx.eventTypes.GENERATION_ENDED, () => {
                window.__e2e.genDone++;
            });
            if (ctx.eventTypes.GENERATION_STOPPED) {
                ctx.eventSource.on(ctx.eventTypes.GENERATION_STOPPED, () => {
                    window.__e2e.genDone++;
                });
            }
        });

        async function sendChatMessage(text, { turnTimeoutMs = 60000 } = {}) {
            await dismissDialogs();
            const beforeDone = await page.evaluate(() => window.__e2e.genDone);
            await page.fill('#send_textarea', text);
            await page.click('#send_but');
            await page.waitForFunction(
                (targetDone) => {
                    const done = window.__e2e?.genDone ?? 0;
                    const generating = Boolean(document.body.dataset.generating);
                    const stopBtn = document.getElementById('mes_stop');
                    const stopVisible = stopBtn ? window.getComputedStyle(stopBtn).display !== 'none' : false;
                    return done > targetDone && !generating && !stopVisible;
                },
                beforeDone,
                { timeout: turnTimeoutMs },
            );
            // Allow post-generation UI updates / queued events to settle.
            await page.waitForTimeout(200);
            return page.evaluate(() => {
                const ctx = window.SillyTavern.getContext();
                const chat = ctx.chat.map(m => ({
                    name: m.name,
                    is_user: Boolean(m.is_user),
                    is_system: Boolean(m.is_system),
                    mes: m.mes,
                }));
                const domMessages = Array.from(document.querySelectorAll('#chat .mes .mes_text')).map(el => el.textContent || '');
                const assistantDomMessages = Array.from(
                    document.querySelectorAll('#chat .mes[is_user="false"][is_system="false"] .mes_text'),
                ).map(el => el.textContent || '');
                return {
                    chat,
                    lastAssistant: [...chat].reverse().find(m => !m.is_user && !m.is_system) || null,
                    lastDomText: assistantDomMessages.at(-1) || '',
                    allDomMessages: domMessages,
                };
            });
        }

        async function sendSlashCommand(commandText) {
            await dismissDialogs();
            await page.fill('#send_textarea', commandText);
            await page.click('#send_but');
            await page.waitForFunction(() => {
                const ta = document.getElementById('send_textarea');
                return !ta || ta.value === '';
            }, { timeout: 10000 });
            await page.waitForTimeout(250);
        }

        async function fetchExtensionLog() {
            return page.evaluate(async () => {
                for (const name of ['lovense-integration.log', 'lovense-integration.txt']) {
                    const res = await fetch(`/user/files/${name}`, { cache: 'no-store' });
                    if (res.ok) return { name, text: await res.text() };
                }
                return { name: null, text: '' };
            });
        }

        return {
            browser,
            context,
            page,
            selectedChar,
            consoleLogs,
            pageErrors,
            apiResponses,
            sendChatMessage,
            sendSlashCommand,
            fetchExtensionLog,
            async close() {
                await browser.close();
            },
        };
    } catch (err) {
        await browser.close().catch(() => {});
        throw err;
    }
}

export async function waitForDiskLog(dataRoot, { mustContain = null, timeoutMs = 8000 } = {}) {
    const filesDir = path.join(dataRoot, 'default-user/user/files');
    const deadline = Date.now() + timeoutMs;
    let lastText = '';
    let lastPath = null;

    while (Date.now() < deadline) {
        for (const name of ['lovense-integration.log', 'lovense-integration.txt']) {
            const p = path.join(filesDir, name);
            if (fs.existsSync(p)) {
                lastPath = p;
                lastText = fs.readFileSync(p, 'utf8');
                if (!mustContain) return { path: p, text: lastText };
                const matched = typeof mustContain === 'string'
                    ? lastText.includes(mustContain)
                    : mustContain.test(lastText);
                if (matched) return { path: p, text: lastText };
            }
        }
        await new Promise(r => setTimeout(r, 200));
    }

    throw new Error(`Timed out waiting for log in ${filesDir}${mustContain ? ` containing ${mustContain}` : ''}. Last seen (${lastPath}):\n${lastText}`);
}

export function readLatestSavedChat(dataRoot, characterName) {
    const chatsRoot = path.join(dataRoot, 'default-user/chats');
    const dirs = fs.existsSync(chatsRoot) ? fs.readdirSync(chatsRoot) : [];
    const targetDir = characterName
        ? dirs.find(d => d.toLowerCase() === characterName.toLowerCase()) || dirs.find(d => d.toLowerCase().includes(characterName.toLowerCase()))
        : dirs[0];
    if (!targetDir) return null;

    const fullDir = path.join(chatsRoot, targetDir);
    const jsonlFiles = fs.readdirSync(fullDir)
        .filter(f => f.endsWith('.jsonl'))
        .map(f => ({ name: f, full: path.join(fullDir, f), mtimeMs: fs.statSync(path.join(fullDir, f)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (jsonlFiles.length === 0) return null;

    const raw = fs.readFileSync(jsonlFiles[0].full, 'utf8');
    const rows = raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { path: jsonlFiles[0].full, raw, rows };
}
