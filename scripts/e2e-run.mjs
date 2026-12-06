#!/usr/bin/env node
/**
 * Repeatable headless SillyTavern E2E CLI runner.
 *
 * Examples:
 *   # Clone your real SillyTavern settings/secrets/characters into an isolated temp --dataRoot
 *   # on a fresh port (auto-connects to your last-used LLM, safe Mock Lovense mode by default):
 *   node scripts/e2e-run.mjs --live --character "Lovense Operator" --message "Pls"
 *
 *   # Attach headless Chrome directly to an already-running SillyTavern server you started:
 *   node scripts/e2e-run.mjs --url http://127.0.0.1:8000 --character "Lovense Operator" --new-chat --message "Pls"
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import {
    REPO_ROOT,
    resolveSillyTavernRoot,
    createClonedLiveDataRoot,
    startSillyTavern,
    openSillyTavernSession,
    waitForDiskLog,
    readLatestSavedChat,
} from '../test/e2e/st-harness.mjs';

const { values } = parseArgs({
    options: {
        live: { type: 'boolean', default: false },
        url: { type: 'string' },
        port: { type: 'string' },
        character: { type: 'string' },
        message: { type: 'string', multiple: true },
        'new-chat': { type: 'boolean', default: false },
        'keep-lovense-mode': { type: 'boolean', default: false },
        'keep-data': { type: 'boolean', default: false },
        timeout: { type: 'string', default: '90000' },
        headed: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
    },
});

if (values.help || (!values.live && !values.url)) {
    console.log(`Usage:
  node scripts/e2e-run.mjs --live [--character NAME] [--message TEXT]... [--port PORT] [--keep-lovense-mode] [--keep-data]
  node scripts/e2e-run.mjs --url http://127.0.0.1:8000 [--character NAME] [--new-chat] [--message TEXT]...

Options:
  --live                 Boot an isolated SillyTavern server cloning your settings, secrets & characters into /tmp
  --url <url>            Attach headless Chrome to an already-running SillyTavern URL instead of spawning a server
  --port <n>             Port to bind when spawning SillyTavern (--live mode; default random free port)
  --character <name>     Character name (or avatar substring) to open (default: first character)
  --message <text>       User message (or slash command starting with /); repeat for multi-turn runs
  --new-chat             Start a fresh chat (/newchat) before sending messages
  --keep-lovense-mode    In --live mode, keep your configured connectionMode instead of forcing mock
  --keep-data            In --live mode, keep the temporary dataRoot on disk after exit and print its path
  --timeout <ms>         Per-turn response timeout in ms (default: 90000)
  --headed               Run with visible Chrome window instead of headless
`);
    process.exit(values.help ? 0 : 1);
}

const messages = values.message?.length ? values.message : ['Hello'];
const timeoutMs = Math.max(5000, Number(values.timeout) || 90000);

const stRoot = resolveSillyTavernRoot(REPO_ROOT);
let dataRoot = null;
let stServer = null;
let session = null;

try {
    let targetUrl = values.url;
    if (!targetUrl) {
        dataRoot = createClonedLiveDataRoot({
            stRoot,
            repoRoot: REPO_ROOT,
            keepLovenseMode: values['keep-lovense-mode'],
        });
        const requestedPort = values.port ? Number(values.port) : undefined;
        stServer = await startSillyTavern({ stRoot, port: requestedPort, dataRoot });
        targetUrl = stServer.baseUrl;
        console.log(`[e2e-run] Spawned isolated SillyTavern at ${targetUrl} (dataRoot=${dataRoot})`);
    } else {
        console.log(`[e2e-run] Attaching to SillyTavern at ${targetUrl}`);
    }

    session = await openSillyTavernSession(targetUrl, {
        characterName: values.character || null,
        waitForAutoConnect: true,
        startNewChat: values['new-chat'] || Boolean(dataRoot),
        timeoutMs: 30000,
        headless: !values.headed,
    });
    console.log(`[e2e-run] Connected (character=${session.selectedChar.name})`);

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        console.log(`\n--- Turn ${i + 1}: ${msg} ---`);
        if (msg.startsWith('/')) {
            await session.sendSlashCommand(msg);
            console.log('[slash command executed]');
        } else {
            const res = await session.sendChatMessage(msg, { turnTimeoutMs: timeoutMs });
            console.log('Assistant reply:\n' + (res.lastAssistant?.mes || res.lastDomText || '(empty)'));
        }
    }

    // Give debounced LogFileWriter a moment to flush to /api/files/upload.
    await session.page.waitForTimeout(2600);
    const logRes = dataRoot
        ? await waitForDiskLog(dataRoot, { timeoutMs: 6000 }).catch(async () => session.fetchExtensionLog())
        : await session.fetchExtensionLog();

    console.log(`\n=== Lovense Console Entries ===`);
    for (const entry of session.consoleLogs.filter(l => l.text.includes('Lovense'))) {
        console.log(`[${entry.type}] ${entry.text}`);
    }
    if (session.pageErrors.length > 0) {
        console.log(`\n=== Page Errors ===\n${session.pageErrors.join('\n')}`);
    }
    console.log(`\n=== Extension Log ===\n${logRes?.text || '(empty)'}`);

    if (dataRoot) {
        const savedChat = readLatestSavedChat(dataRoot, session.selectedChar.name);
        if (savedChat) {
            console.log(`=== Saved Chat JSONL (${savedChat.path}) ===`);
            console.log(`${savedChat.rows.length} rows saved.`);
        }
    }
} finally {
    await session?.close().catch(() => {});
    await stServer?.stop().catch(() => {});
    if (dataRoot) {
        if (values['keep-data']) {
            console.log(`\n[e2e-run] Preserved temp dataRoot: ${dataRoot}`);
        } else {
            fs.rmSync(dataRoot, { recursive: true, force: true });
        }
    }
}
