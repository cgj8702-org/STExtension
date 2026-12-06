import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startMockLlmServer, startMockLovenseServer } from './e2e/mock-servers.mjs';
import {
    REPO_ROOT,
    resolveSillyTavernRoot,
    createMockDataRoot,
    startSillyTavern,
    openSillyTavernSession,
    waitForDiskLog,
    readLatestSavedChat,
} from './e2e/st-harness.mjs';

test('headless E2E: auto-connect, native tool call, IN_PROMPT order, live local HTTP switch, fallback parser, Stop, and disk logs/jsonl', async () => {
    const stRoot = resolveSillyTavernRoot(REPO_ROOT);
    let mockLlm = null;
    let mockLovense = null;
    let dataRoot = null;
    let stServer = null;
    let session = null;

    try {
        mockLlm = await startMockLlmServer({ model: 'mock-e2e-model' });
        mockLovense = await startMockLovenseServer();
        dataRoot = createMockDataRoot({
            stRoot,
            repoRoot: REPO_ROOT,
            customLlmUrl: mockLlm.baseUrl,
            customModel: 'mock-e2e-model',
            mockLovensePort: mockLovense.port,
        });
        stServer = await startSillyTavern({ stRoot, dataRoot });
        session = await openSillyTavernSession(stServer.baseUrl, {
            characterName: 'Seraphina',
            waitForAutoConnect: true,
        });

        const { page, selectedChar, pageErrors, consoleLogs, sendChatMessage, sendSlashCommand } = session;
        assert.equal(selectedChar.name, 'Seraphina');

        // Verify SillyTavern auto-connected cleanly and tool calling is active.
        const initialState = await page.evaluate(() => {
            const ctx = window.SillyTavern.getContext();
            return {
                onlineStatus: ctx.onlineStatus,
                toolCalling: ctx.isToolCallingSupported?.(),
                lovenseMode: document.getElementById('lovense_connectionMode')?.value,
            };
        });
        assert.notEqual(initialState.onlineStatus, 'no_connection', 'auto_connect should connect without manual click');
        assert.equal(initialState.toolCalling, true, 'Custom OpenAI endpoint with function_calling=true must support tools');
        assert.equal(initialState.lovenseMode, 'mock');

        // ---- Turn 1: Native tool call (clamped strength 9 -> 3) -> follow-up prose reply ----
        mockLlm.enqueueToolCall({
            id: 'call_e2e_1',
            name: 'control_lovense_toy',
            args: { action: 'Pulse', strength: 9, duration: 5 },
        });
        mockLlm.enqueueText('Seraphina tilts her head with a soft smile as the gentle pulse begins.');

        const turn1 = await sendChatMessage('Hello Seraphina, try a pulse!');
        assert.equal(mockLlm.requests.length, 2, `expected 2 LLM calls, got ${mockLlm.requests.length}`);
        assert.ok(
            mockLlm.requests[0].tools?.some(t => t?.function?.name === 'control_lovense_toy'),
            'outbound /v1/chat/completions must include control_lovense_toy tool definition',
        );

        const turn2Msgs = mockLlm.requests[1].messages || [];
        const lovenseSysIdx = turn2Msgs.findIndex(m => String(m.content).includes('[LOVENSE SYSTEM INSTRUCTION'));
        const firstUserIdx = turn2Msgs.findIndex(m => m.role === 'user' && String(m.content).includes('Hello Seraphina'));
        const toolIdx = turn2Msgs.findIndex(m => m.role === 'tool');
        assert.ok(lovenseSysIdx !== -1, `Lovense system instruction must be sent to model. messages=${JSON.stringify(turn2Msgs)}`);
        assert.ok(firstUserIdx !== -1, `User message must be present. messages=${JSON.stringify(turn2Msgs)}`);
        assert.ok(toolIdx !== -1, `Tool result message must be sent on follow-up. messages=${JSON.stringify(turn2Msgs)}`);
        assert.ok(lovenseSysIdx < firstUserIdx, `IN_PROMPT placement must put Lovense system instruction BEFORE user message (${lovenseSysIdx} < ${firstUserIdx}). messages=${JSON.stringify(turn2Msgs)}`);
        assert.ok(lovenseSysIdx < toolIdx, `IN_PROMPT placement must put Lovense system instruction BEFORE tool results (${lovenseSysIdx} < ${toolIdx})`);

        const toolPayload = JSON.parse(turn2Msgs[toolIdx].content);
        assert.equal(toolPayload.status, 'success');
        assert.equal(toolPayload.action, 'Pulse');
        assert.equal(toolPayload.strength, 3, 'strength must be clamped to Ferri cap 3 in tool return');
        assert.match(toolPayload.instruction, /Do NOT call control_lovense_toy again/);

        assert.match(turn1.lastDomText, /gentle pulse begins/, `unexpected DOM/chat state: ${JSON.stringify({ chat: turn1.chat, req1: mockLlm.requests[1]?.messages })}`);

        // Wait for debounced log upload to hit disk inside temp dataRoot.
        const diskLogAfterTurn1 = await waitForDiskLog(dataRoot, {
            mustContain: '[INFO] Generation: [gen=1] Generation ended (commandsSeen=1, loopCommands=0, wasLooping=false)',
        });
        assert.match(diskLogAfterTurn1.text, /\[INFO\] Lovense: Extension activated v=1\.1\.5 \(v=22\) mode=mock/);
        assert.match(diskLogAfterTurn1.text, /\[INFO\] Lovense Integration: Mock mode active/);
        assert.match(diskLogAfterTurn1.text, /\[INFO\] Generation: \[gen=1\] Generation started/);
        assert.match(diskLogAfterTurn1.text, /\[INFO\] ToolCall: \[gen=1 cmd=c1\] control_lovense_toy invoked: action=Pulse strength=3 duration=5s loop=false delay=0s toyId=all \(rawStrength=9\)/);
        assert.match(diskLogAfterTurn1.text, /\[INFO\] Transport: mode=mock action=Pulse strength=3 duration=5s/);
        assert.match(diskLogAfterTurn1.text, /\[INFO\] ToolReturn: \[gen=1 cmd=c1\] control_lovense_toy returning \(\d+ms\): \{"status":"success","action":"Pulse","strength":3/);
        assert.match(diskLogAfterTurn1.text, /\[INFO\] Generation: \[gen=1\] Generation continuing after tool call\(s\)/);
        assert.match(diskLogAfterTurn1.text, /\[INFO\] Generation: \[gen=1\] Generation dryRun skipped/);

        // Verify saved chat .jsonl on disk recorded both user turn and assistant reply.
        const savedChat = readLatestSavedChat(dataRoot, 'Seraphina');
        assert.ok(savedChat, 'chat .jsonl must exist on disk');
        assert.ok(savedChat.rows.some(r => r.is_user && String(r.mes).includes('Hello Seraphina, try a pulse!')));
        assert.ok(savedChat.rows.some(r => !r.is_user && String(r.mes).includes('gentle pulse begins')));

        // ---- Turn 2: Open Extensions drawer in real UI, switch Mock -> Local HTTP mock Lovense ----
        await page.click('#extensions-settings-button .drawer-toggle');
        await page.waitForSelector('.lovense-integration-settings', { state: 'attached' });
        await page.locator('.lovense-integration-settings .inline-drawer-toggle').click();
        await page.waitForSelector('#lovense_connectionMode', { state: 'visible' });

        await page.selectOption('#lovense_connectionMode', 'local');
        await page.fill('#lovense_localDomain', mockLovense.domainUrl);
        await page.locator('#lovense_localDomain').dispatchEvent('change');
        await page.fill('#lovense_localPort', String(mockLovense.port));
        await page.locator('#lovense_localPort').dispatchEvent('change');
        await page.click('#lovense_test_connection');

        await page.waitForFunction(() => {
            const txt = document.getElementById('lovense_connection_status')?.textContent || '';
            return txt.includes('Connected (1 toys)');
        }, { timeout: 10000 });
        assert.ok(mockLovense.requests.some(r => r.body?.command === 'GetToys'), 'browser called GetToys over HTTP');

        // Turn 2: Parser fallback XML tag + real browser HTTP POST to mock Lovense server.
        mockLovense.clear();
        mockLlm.enqueueText('Waves wash through the room. <call:control_lovense_toy action="Wave" strength="10" duration="4"/>', (req) => {
            const sysMsg = (req.messages || []).find(m => m.role === 'system' && String(m.content).includes('[LOVENSE SYSTEM INSTRUCTION'));
            assert.match(sysMsg.content, /Connected devices: Ferri/, 'prompt must update with live GetToys result');
        });

        await sendChatMessage('Try parser fallback in local mode');
        await waitForDiskLog(dataRoot, { mustContain: /Parser\(xml_tag\): \[gen=\d+ cmd=c2\] mode=local Wave @ 3 for 4s -> ok/ });
        assert.equal(mockLovense.commands.length, 1);
        assert.deepEqual(mockLovense.commands[0], { command: 'Preset', name: 'wave', timeSec: 4, apiVer: 1 });

        // ---- Slash command /lovense-stop sends real Stop command over HTTP ----
        mockLovense.clear();
        await sendSlashCommand('/lovense-stop');
        await waitForDiskLog(dataRoot, { mustContain: /\[INFO\] Slash: \[gen=\d+\] \/lovense-stop invoked/ });
        assert.ok(
            mockLovense.commands.some(c => c.command === 'Function' && c.action === 'Stop' && c.timeSec === 0),
            'slash /lovense-stop must dispatch Stop to Lovense server',
        );

        assert.deepEqual(pageErrors, [], `unexpected uncaught browser errors: ${pageErrors.join('; ')}`);
        const lovenseConsoleErrors = consoleLogs.filter(l => l.type === 'error' && /lovense|STExtension/i.test(l.text));
        assert.equal(
            lovenseConsoleErrors.length,
            0,
            `unexpected Lovense console errors: ${JSON.stringify(lovenseConsoleErrors)}`,
        );
    } finally {
        await session?.close().catch(() => {});
        await stServer?.stop().catch(() => {});
        await mockLlm?.close().catch(() => {});
        await mockLovense?.close().catch(() => {});
        if (dataRoot) fs.rmSync(dataRoot, { recursive: true, force: true });
    }
});
