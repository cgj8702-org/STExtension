// @ts-nocheck
import { LovenseClient } from './lovense-client.js?v=22';
import {
    clampStrength, clampDuration, clampDelay,
    convertRedactedTags, DelayedCommandQueue, createUnlockSession,
} from './haptic-utils.js?v=22';
import {
    clampToastSeconds, toastOptions, toastrMethod, formatLogLine, toBase64Utf8, LogFileWriter, DEFAULT_TOAST_SECONDS,
} from './log-utils.js?v=22';
import { SlashCommandParser } from '/scripts/slash-commands/SlashCommandParser.js';
import { SlashCommand } from '/scripts/slash-commands/SlashCommand.js';
import { SlashCommandArgument, ARGUMENT_TYPE } from '/scripts/slash-commands/SlashCommandArgument.js';
import { setExtensionPrompt, extension_prompt_types, extension_prompt_roles, getRequestHeaders } from '/script.js';

const MODULE_NAME = 'lovense_integration';
const EXTENSION_PROMPT_TAG = 'lovense_control';
const EXTENSION_VERSION = '1.1.5';
const CACHE_BUSTER = 'v=22';

// Toy capability mappings
const TOY_CAPABILITIES = {
    'ferri': ['vibrate']
};

const LEGACY_NARRATION_RULE = 'NARRATION RULE (no silent buzzing): ALWAYS write in-character prose in the SAME response as the tool call — describe what your character does/says while the sensation hits. NEVER emit a tool call with empty text. After the tool result returns, continue the scene (reaction, dialogue, escalation) instead of ending your turn.';
const CURRENT_NARRATION_RULE = "NARRATION & ONE-CALL RULE: Call 'control_lovense_toy' AT MOST ONCE per user turn to trigger or adjust the device. Once the tool result returns, DO NOT call 'control_lovense_toy' again — immediately write your in-character prose reply describing the sensation and continuing the scene. (If your model cannot output prose and a tool call in the same message, wait for the tool result and write your prose reply then.)";

const defaultSettings = Object.freeze({
    connectionMode: 'local',
    localPort: '30010',
    localDomain: '127-0-0-1.lovense.club',
    developerToken: '',
    userId: '',
    allowDelayedCommands: false, // opt-in: model may schedule commands for later
    enableHapticUnlock: false, // opt-in: <redacted> secrets unlocked by a haptic cycle
    toastTimeoutSec: DEFAULT_TOAST_SECONDS, // 0 = stay until dismissed
    saveLogToFile: false, // opt-in: write notifications + commands to a .log file in SillyTavern's user files
    customGuidelines: `You have access to the tool 'control_lovense_toy' to control the user's physical Lovense Ferri device.

SAFETY LIMIT (HARD CAP): NEVER exceed strength 3. 0 = stop, 1 = gentle tease, 2 = moderate, 3 = MAXIMUM. Even 4 is physically too much. If a scene calls for "intense", use strength 3 with a longer duration instead.

TAME AGENCY — how to behave:
1. You MAY trigger the device on your own during roleplay when it fits the scene — but keep it gentle by default: prefer strength 1, short durations (3-10s), and common patterns (Vibrate, Pulse, Wave).
2. Strength 2-3 is reserved for explicit escalation: the user asked for more, consented to intensity, or the scene clearly peaks. Never open with 3.
3. No surprise max blasts. No chaining long loops without the user's buy-in. One command plays once and stops — if you want it to repeat, pass loop=true explicitly.
4. Stop immediately when the user says stop (any wording: "stop", "too much", "pause", "scene change", safeword) — call action Stop and do not restart until asked.
5. Direct user commands (/lovense or in-chat requests) always win over your own pacing. Execute them as asked (still capped at 3).

Looping: each command fires ONCE by default. Only set loop=true if the user asked for continuous/repeating stimulation or the scene explicitly needs it (e.g. "keep it going", "don't stop"). Looping replays until Stop — use sparingly.

${CURRENT_NARRATION_RULE}

Tool Invocation:
Call 'control_lovense_toy' with: action ('Vibrate', 'Pulse', 'Wave', 'Fireworks', 'Earthquake', or 'Stop'), strength (0-3, default 1), duration (1-60 seconds, default 5), loop (false by default, true only when continuous play was requested).
• Available Actions / Patterns:
  - 'Vibrate': Direct manual vibration strength.
  - 'Pulse': Rhythmic pulsing sensation.
  - 'Wave': Smooth rising and falling waves.
  - 'Fireworks': Explosive, erratic pattern bursts.
  - 'Earthquake': Heavy, intense rumbling.
  - 'Stop': Immediately halt all device activity.
    (Fallback: If tool calls are unsupported, include "lovense": {"action": "Vibrate", "strength": X, "duration": Y} in your JSON tracker, or call <call:control_lovense_toy action="Vibrate" strength="1" duration="5"/>).

`,
});

let settings;
let client;
let cachedToys = {};
let stContext = null;
let isNativeSupported = false;
let isShutDown = false; // set by the disable/delete hooks so late async work can't re-arm anything
let isDeviceOnline = null;
let toyCacheInterval = null;
let generationSeq = 0;
let activeGenId = null;
let commandSeq = 0;
let loopIterationSeq = 0;
let migratedLegacyGuidelines = false;
let lastPromptLogKey = '';
let lastToySnapshot = null;
let pageHideHandler = null;
let visibilityChangeHandler = null;

const genTag = () => activeGenId || 'none';
const nextCmdId = () => `c${++commandSeq}`;

// Command playback state.
// B+C behavior: every command fires ONCE by default. Only commands with
// loop=true are replayed after generation ends, until Stop.
let messageCommands = [];
let loopInterval = null;
let currentLoopIndex = 0;
let isLooping = false;

// Delayed commands + haptic unlocks + generation window
let delayedQueue = null;
const activeUnlocks = new Set(); // abort() functions of running unlock sessions
let generationInFlight = false;
let generationGraceUntil = 0; // ms timestamp; late render events right after a generation still count
let pendingToolFollowup = false;

// ---- Notifications + local log ---------------------------------------------------------------
const LOG_FILE_BASE = 'lovense-integration';
let logFileName = `${LOG_FILE_BASE}.log`;
let logWriter = null;
let loadedExistingLog = false;

function logEvent(level, message, title = 'Lovense') {
    try {
        logWriter?.append(formatLogLine(level, message, title));
    } catch (e) {
        console.warn('[Lovense] Failed to record log line:', e);
    }
}

/** Toast with the user's chosen duration; also recorded in the log unless { log: false }. */
function notify(level, message, title = 'Lovense', { log = true } = {}) {
    if (log) logEvent(level, message, title);
    const show = window.toastr?.[toastrMethod(level)];
    if (typeof show === 'function') {
        show.call(window.toastr, message, title, toastOptions(settings?.toastTimeoutSec));
    }
}

/** Write the whole log through SillyTavern's user-files API (overwrites; lands in <user>/user/files/). */
async function uploadLog(text, { keepalive = false } = {}) {
    // SillyTavern's /api/files/upload returns HTTP 400 if `data` is empty (e.g. after Clear log),
    // which would falsely trip the .txt fallback and leave the old log intact.
    const safeText = text === '' ? '\n' : text;
    const init = {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ name: logFileName, data: toBase64Utf8(safeText) }),
    };
    if (keepalive) init.keepalive = true;
    const res = await fetch('/api/files/upload', init);
    if (!res.ok) {
        // Some SillyTavern builds forbid certain extensions; fall back to .txt once.
        if (res.status === 400 && logFileName.endsWith('.log')) {
            const prevName = logFileName;
            logFileName = `${LOG_FILE_BASE}.txt`;
            console.warn('[Lovense] Server refused the .log name; falling back to', logFileName);
            logEvent('warn', `Server refused ${prevName} (HTTP 400); falling back to ${logFileName}`, 'Log');
            return uploadLog(logWriter?.text ?? text, { keepalive });
        }
        throw new Error(`log upload failed: HTTP ${res.status}`);
    }
}

/**
 * Existing-log load. The writer stays DISABLED until this finishes, so a session can never overwrite saved
 * history with only its own lines. Only "file not found" counts as a fresh start; any other failure to read
 * leaves saving off for this session ('unreadable') instead of risking the old history.
 */
let existingLogState = 'pending'; // 'pending' | 'ready' | 'unreadable'
let existingLogPromise = null;

function loadExistingLog() {
    existingLogPromise ??= (async () => {
        let state = 'ready';
        let found = false;
        let loadedName = null;
        let loadedChars = 0;
        for (const name of [`${LOG_FILE_BASE}.log`, `${LOG_FILE_BASE}.txt`]) {
            try {
                const res = await fetch(`/user/files/${name}`, { cache: 'no-store' });
                if (res.ok) {
                    const text = await res.text();
                    if (/^\s*<(!doctype|html)/i.test(text)) continue; // an HTML fallback page, not our log
                    if (text.trim()) logWriter?.prepend(text);
                    logFileName = name;
                    loadedName = name;
                    loadedChars = text.length;
                    found = true;
                    break;
                }
                if (res.status !== 404) state = 'unreadable';
            } catch {
                state = 'unreadable';
            }
        }
        if (found) state = 'ready';
        existingLogState = state;
        if (found) {
            logEvent('info', `Loaded existing log ${loadedName} (${loadedChars} chars)`, 'Log');
        } else if (state === 'ready') {
            logEvent('info', `No existing log file found (404); starting fresh (${logFileName})`, 'Log');
        }
        if (state === 'unreadable') {
            console.warn('[Lovense] Could not read the existing log file; not saving this session so it is not overwritten.');
            logEvent('error', 'Could not read existing log file; file saving disabled for this session', 'Log');
            notify('error', 'Could not read the existing log file, so the log will not be saved this session (to avoid overwriting it). Reload to retry.', 'Lovense', { log: false });
        }
        logWriter?.schedule();
    })();
    return existingLogPromise;
}

function downloadLog() {
    const text = logWriter?.text || '';
    logEvent('info', `Download log requested (${text.length} chars, file=${logFileName})`, 'Log');
    const blob = new Blob([text || '(log is empty)\n'], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${LOG_FILE_BASE}.log`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function getSettings() {
    const { extensionSettings, saveSettingsDebounced } = stContext;
    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    for (const key of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(extensionSettings[MODULE_NAME], key)) {
            extensionSettings[MODULE_NAME][key] = defaultSettings[key];
        }
    }
    // Upgrade the verbatim old narration rule (which caused reasoning models to loop tool calls trying to attach prose).
    if (typeof extensionSettings[MODULE_NAME].customGuidelines === 'string'
        && extensionSettings[MODULE_NAME].customGuidelines.includes(LEGACY_NARRATION_RULE)) {
        extensionSettings[MODULE_NAME].customGuidelines = extensionSettings[MODULE_NAME].customGuidelines
            .replace(LEGACY_NARRATION_RULE, CURRENT_NARRATION_RULE);
        migratedLegacyGuidelines = true;
        saveSettingsDebounced?.();
    }
    return extensionSettings[MODULE_NAME];
}

/**
 * Start looping ONLY commands explicitly flagged loop=true.
 * Fire-once (C): non-loop commands already played immediately at call time,
 * so this replays just the loopable subset, cycling until Stop.
 */
function startLoopingCommands() {
    if (loopInterval) {
        clearTimeout(loopInterval);
        loopInterval = null;
    }

    if (!messageCommands || messageCommands.length === 0) {
        return;
    }

    // Only explicit opt-in loops. Filter out stop commands and clone.
    const loopable = messageCommands
        .filter(cmd => cmd.loop === true && cmd.action?.toLowerCase() !== 'stop')
        .map(cmd => {
            const clone = { ...cmd };
            // Normalize zero-duration to 30s for sequential playback
            if (!clone.duration || clone.duration === 0) clone.duration = 30;
            return clone;
        });

    if (loopable.length === 0) {
        console.log('[Lovense] No loop=true commands — nothing to replay (fire-once done).');
        return;
    }

    console.log('[Lovense] Starting command loop with', loopable.length, 'commands');
    const summary = loopable.map(c => `${c.action}@${c.strength}/${c.duration}s`).join(', ');
    logEvent('info', `[gen=${genTag()}] Starting command loop (${loopable.length} cmd(s): ${summary})`, 'Loop');
    currentLoopIndex = 0;
    loopIterationSeq = 0;
    isLooping = true;

    const playNext = async () => {
        if (!isLooping || loopable.length === 0) return;

        const cmd = loopable[currentLoopIndex];
        const iter = ++loopIterationSeq;
        console.log('[Lovense] Looping command', currentLoopIndex + 1, 'of', loopable.length, ':', cmd);

        try {
            await sendLogged(cmd, `Loop #${iter} (${currentLoopIndex + 1}/${loopable.length})`);
        } catch (e) {
            console.warn('[Lovense] Loop command failed:', e);
        }

        // Re-check after async operation (loop may have been stopped)
        if (!isLooping) return;

        currentLoopIndex = (currentLoopIndex + 1) % loopable.length;
        const durationMs = (cmd.duration || 5) * 1000;
        loopInterval = setTimeout(playNext, durationMs);
    };

    playNext();
}

/**
 * Stop playback and send a stop signal to all devices.
 * Used by Stop / Stop All. (GENERATION_ENDED only clears loop state, see clearLoopState.)
 */
function clearLoopState() {
    isLooping = false;
    if (loopInterval) {
        clearTimeout(loopInterval);
        loopInterval = null;
    }
    currentLoopIndex = 0;
}

/** Cancel delayed commands and abort running haptic unlocks. Does not touch the device. */
function cancelPendingActivity() {
    const cancelled = delayedQueue ? delayedQueue.cancelAll() : 0;
    const unlockCount = activeUnlocks.size;
    for (const abort of [...activeUnlocks]) {
        try { abort(); } catch (e) {
            console.warn('[Lovense] Unlock abort failed:', e);
            logEvent('warn', `Unlock abort failed: ${e?.message || e}`, 'Cancel');
        }
    }
    activeUnlocks.clear();
    if (cancelled > 0 || unlockCount > 0) {
        console.log(`[Lovense] Cancelled ${cancelled} pending delayed command(s), ${unlockCount} unlock(s)`);
        logEvent('info', `Cancelled delayed=${cancelled} unlocks=${unlockCount}`, 'Cancel');
    }
}

/** Full stop: pending delays, running unlocks, loops, and the device itself. */
function stopEverything(reason = 'manual') {
    const queuedCount = messageCommands.length;
    const wasLooping = isLooping;
    logEvent('info', `stopEverything reason=${reason} queuedCommands=${queuedCount} wasLooping=${wasLooping}`, 'Stop');
    cancelPendingActivity();
    messageCommands = [];
    stopLoopingCommands();
}

function stopLoopingCommands() {
    const wasLooping = isLooping;
    clearLoopState();

    if (client) {
        sendLogged({ action: 'Stop', strength: 0, duration: 0 }, wasLooping ? 'Loop Stop' : 'Stop')
            .catch(e => console.warn('[Lovense] Stop on loop-clear failed:', e));
    }
    console.log('[Lovense] Stopped command loop');
}

function startToyCachePolling() {
    stopToyCachePolling();
    // Only poll in local mode where GetToys LAN API is supported
    if (settings?.connectionMode === 'local') {
        toyCacheInterval = setInterval(() => updateToyCache(), 30000);
        logEvent('info', 'Started 30s local toy cache polling', 'ToyCache');
    }
}

function stopToyCachePolling() {
    if (toyCacheInterval) {
        clearInterval(toyCacheInterval);
        toyCacheInterval = null;
    }
}

function summarizeToys(toys) {
    return Object.entries(toys).map(([id, toy]) => {
        const name = toy?.name || id;
        const status = toy?.status ?? '?';
        const battery = toy?.battery ?? '?';
        return `${id}:${name}(status=${status},bat=${battery})`;
    }).join(', ');
}

async function updateToyCache({ forceLog = false } = {}) {
    if (!client || isShutDown) return;
    try {
        const toys = await client.getToys();
        if (toys && !toys.error) {
            const toyCount = Object.keys(toys).length;
            const snapshot = summarizeToys(toys);
            if (isDeviceOnline !== true || snapshot !== lastToySnapshot || forceLog) {
                console.log(`[Lovense] Connected to toy service (${toyCount} toy${toyCount === 1 ? '' : 's'} cached).`);
                logEvent('info', `mode=${settings.connectionMode} toys=${toyCount}${snapshot ? ` [${snapshot}]` : ''}`, 'ToyCache');
                isDeviceOnline = true;
                lastToySnapshot = snapshot;
            }
            cachedToys = toys;
            updateLovensePrompt();
        } else {
            const errorMsg = toys?.error || 'Unknown error';
            if (isDeviceOnline !== false || lastToySnapshot !== `err:${errorMsg}` || forceLog) {
                console.warn(`[Lovense] Unable to reach Lovense device daemon: ${errorMsg}. Using fallback guidelines.`);
                logEvent('warn', `mode=${settings.connectionMode} unreachable (${errorMsg}); using fallback device profile`, 'ToyCache');
                isDeviceOnline = false;
                lastToySnapshot = `err:${errorMsg}`;
            }
            cachedToys = {};
            updateLovensePrompt();
        }
    } catch (e) {
        const msg = e.message || String(e);
        if (isDeviceOnline !== false || lastToySnapshot !== `ex:${msg}` || forceLog) {
            console.warn('[Lovense] Could not update toy cache:', msg);
            logEvent('error', `mode=${settings.connectionMode} exception: ${msg}`, 'ToyCache');
            isDeviceOnline = false;
            lastToySnapshot = `ex:${msg}`;
        }
        cachedToys = {};
        updateLovensePrompt();
    }
}

/**
 * Generates dynamic instructions based on connected toys and capabilities
 */
const DELAY_GUIDELINES = `DELAYED COMMANDS (the user enabled this): pass 'delay' (seconds, 1-300) to schedule a command that fires later, while the user keeps reading. Because the user opted in, the timing may be left unannounced in-story. Same limits as always: strength 0-3, never open with 3, at most 3 delayed commands pending, and any Stop cancels everything pending. Do not stack delayed commands to build up total intensity.`;

const UNLOCK_GUIDELINES = `HAPTIC UNLOCK (the user enabled this): you may hide a secret inside <redacted haptic_unlock="true" action="Pulse" strength="1" duration="20">secret text</redacted>. The text stays blurred until the USER chooses to start the cycle and the toy finishes it; the user can cancel at any time, which keeps it hidden. The extension fires the toy itself — do NOT also call control_lovense_toy for that cycle. strength 0-3, duration 1-60. Never hide information the story cannot proceed without.`;

function getOptionalGuidelines() {
    const parts = [];
    if (settings?.allowDelayedCommands) parts.push(DELAY_GUIDELINES);
    if (settings?.enableHapticUnlock) parts.push(UNLOCK_GUIDELINES);
    return parts.length ? `\n\n${parts.join('\n\n')}` : '';
}

function generateDynamicPrompt() {
    const toyKeys = Object.keys(cachedToys);
    const guidelines = (settings?.customGuidelines || defaultSettings.customGuidelines) + getOptionalGuidelines();

    if (toyKeys.length === 0) {
        return `[LOVENSE SYSTEM INSTRUCTION: You can control the user's Lovense device during this conversation:
Connected devices: Active Lovense Device (Default)

Capabilities:
• Vibrate (0-3 MAX): ALL devices — never exceed 3
• Patterns: Pulse, Wave, Fireworks, Earthquake (strength 0-3 MAX)
• Stop: Halt device activity

${guidelines}]`;
    }

    const capabilities = new Set(['vibrate']); // All toys can vibrate
    const toyNames = [];
    const toyDetails = [];

    for (const id of toyKeys) {
        const toy = cachedToys[id];
        const toyName = (toy.name || '').toLowerCase();
        const displayName = toy.name || id;
        toyNames.push(displayName);

        // Match device name to capabilities
        const matchedKey = Object.keys(TOY_CAPABILITIES).find(k => toyName.includes(k));
        const toyCaps = matchedKey ? TOY_CAPABILITIES[matchedKey] : ['vibrate'];

        toyDetails.push({ name: displayName, capabilities: toyCaps, id });
        toyCaps.forEach(cap => capabilities.add(cap));
    }

    const capabilityDescriptions = {
        'vibrate': '• Vibrate (0-3 MAX): ALL devices — Ferri-calibrated, never exceed 3',
        'rotate': '• Rotate (0-3 MAX): Nora, Diamo, Ridge',
        'pump': '• Pump (0-3): Max, Max 2',
        'thrusting': '• Thrusting (0-3 MAX): Solace, Sex Machine, Gravity',
        'fingering': '• Fingering (0-3 MAX): Flexer',
        'suction': '• Suction (0-3 MAX): Tenera',
        'oscillate': '• Oscillate (0-3 MAX): Osci series',
    };

    const capabilitiesText = Array.from(capabilities)
        .map(cap => capabilityDescriptions[cap])
        .filter(Boolean)
        .join('\n');

    let deviceSection = '';
    if (toyDetails.length > 1) {
        deviceSection = `\n\nDevice Targeting:\nControl specific devices by adding "toyId": "id" parameter. Devices:\n`;
        for (const toy of toyDetails) {
            deviceSection += `• ${toy.name} (ID: ${toy.id}): ${toy.capabilities.join(', ')}\n`;
        }
    }

    return `[LOVENSE SYSTEM INSTRUCTION: You can control the user's Lovense device during this conversation:
Connected devices: ${toyNames.join(', ')}

Capabilities:
${capabilitiesText}${deviceSection}

${guidelines}]`;
}

/**
 * Update the prompt injection via setExtensionPrompt
 */
function updateLovensePrompt() {
    if (!stContext || !settings || isShutDown) return;

    const prompt = generateDynamicPrompt();
    const promptPosition = extension_prompt_types.IN_PROMPT ?? extension_prompt_types.IN_CHAT;
    setExtensionPrompt(
        EXTENSION_PROMPT_TAG,
        prompt,
        promptPosition,
        0,
        false,
        extension_prompt_roles.SYSTEM
    );
    const toyCount = Object.keys(cachedToys).length;
    const posLabel = promptPosition === extension_prompt_types.IN_PROMPT ? 'IN_PROMPT' : 'IN_CHAT';
    const key = `${posLabel}|${toyCount}|${prompt.length}|${Boolean(settings.allowDelayedCommands)}|${Boolean(settings.enableHapticUnlock)}`;
    if (key !== lastPromptLogKey) {
        lastPromptLogKey = key;
        logEvent('info', `position=${posLabel} toys=${toyCount} chars=${prompt.length} delayed=${Boolean(settings.allowDelayedCommands)} unlock=${Boolean(settings.enableHapticUnlock)}`, 'Prompt');
    }
}


function handleToolResponse(apiResponse, { action, strength, duration } = {}) {
    const doneNote = 'Command already executed for this turn. Do NOT call control_lovense_toy again — write your in-character prose reply to the user now.';
    if (apiResponse.scheduled) {
        return JSON.stringify({
            status: 'scheduled',
            delay_seconds: apiResponse.delay,
            action,
            strength,
            duration,
            instruction: doneNote,
        });
    }
    if (apiResponse.code === 200 || apiResponse.result === true) {
        return JSON.stringify({
            status: 'success',
            action,
            strength,
            duration,
            instruction: doneNote,
        });
    }
    return JSON.stringify({
        status: 'error',
        code: apiResponse.code,
        instruction: 'Device command failed. Do NOT retry control_lovense_toy — write your in-character prose reply to the user now.',
    });
}

function getDelayedQueue() {
    if (!delayedQueue) {
        delayedQueue = new DelayedCommandQueue({
            send: cmd => sendLogged(cmd, 'Delayed fire'),
            onError: e => {
                console.error('[Lovense] Delayed command failed:', e);
                logEvent('error', `Delayed command failed: ${e?.message || e}`, 'Delayed');
            },
            onChange: n => window.$('#lovense_pending_count').text(String(n)),
        });
    }
    return delayedQueue;
}

/**
 * Single choke point for device commands from the tool, parser and slash command.
 * - Stop cancels delayed commands, unlocks and loops, then stops the device.
 * - delay is honoured only when the user enabled "Allow delayed commands".
 * Callers must pass already-clamped strength/duration.
 */
async function sendLogged(cmd, label = 'Command', cmdId = null) {
    const idPart = cmdId ? ` cmd=${cmdId}` : '';
    const genPart = `gen=${genTag()}`;
    const target = cmd.toyId ? ` toy=${cmd.toyId}` : '';
    const startedAt = Date.now();
    try {
        const res = await client.sendCommand(cmd);
        const elapsedMs = Date.now() - startedAt;
        const ok = res?.code === 200 || res?.result === true;
        logEvent(
            ok ? 'info' : 'warn',
            `[${genPart}${idPart}] mode=${settings.connectionMode} ${cmd.action} @ ${cmd.strength} for ${cmd.duration}s${target} -> ${ok ? 'ok' : `code ${res?.code}`} (${elapsedMs}ms, type=${res?.type || 'http'})`,
            label,
        );
        return res;
    } catch (e) {
        const elapsedMs = Date.now() - startedAt;
        logEvent(
            'error',
            `[${genPart}${idPart}] mode=${settings.connectionMode} ${cmd.action} @ ${cmd.strength} for ${cmd.duration}s${target} failed (${elapsedMs}ms): ${e.message || e}`,
            label,
        );
        throw e;
    }
}

async function dispatchCommand({ action, strength, duration, toyId = null, delay = 0, cmdId = nextCmdId(), label = 'Command' }) {
    if (String(action).toLowerCase() === 'stop') {
        cancelPendingActivity();
        clearLoopState();
        messageCommands = []; // a Stop mid-message must not be undone by a loop replay at generation end
        return sendLogged({ action: 'Stop', strength: 0, duration: 0, toyId }, 'Stop', cmdId);
    }

    let wait = clampDelay(delay);
    if (wait > 0 && !settings.allowDelayedCommands) {
        console.warn('[Lovense] delay requested but delayed commands are disabled — firing immediately.');
        logEvent('warn', `[gen=${genTag()} cmd=${cmdId}] delay=${wait}s ignored (allowDelayedCommands=false); firing immediately`, 'Dispatch');
        wait = 0;
    }

    if (wait > 0) {
        const res = getDelayedQueue().schedule({ action, strength, duration, toyId }, wait);
        if (!res.ok) {
            logEvent('warn', `[gen=${genTag()} cmd=${cmdId}] Delayed ${action} refused: ${res.reason}`, 'Delayed');
            return { code: 429, result: false, message: res.reason };
        }
        console.log(`[Lovense] Scheduled ${action} @ ${strength} for ${duration}s in ${wait}s`);
        logEvent('info', `[gen=${genTag()} cmd=${cmdId}] Scheduled ${action} @ ${strength} for ${duration}s in ${wait}s${toyId ? ` toy=${toyId}` : ''}`, 'Delayed');
        if (settings.connectionMode === 'mock') {
            notify('info', `${action} @ Lvl ${strength} in ${wait}s`, 'Lovense Mock (Delayed)');
        }
        return { code: 200, result: true, scheduled: true, delay: wait };
    }

    return sendLogged({ action, strength, duration, toyId }, label, cmdId);
}

function parseAttributes(attrString) {
    const attrs = {};
    if (!attrString) return attrs;

    // Check if attributes look like JSON: {device_id: "...", ...}
    const trimmed = attrString.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
            // Quote unquoted keys, e.g. device_id: -> "device_id":
            const cleaned = trimmed
                .replace(/([{,]\s*)([a-zA-Z0-9_\-]+)\s*:/g, '$1"$2":')
                .replace(/'/g, '"');
            return JSON.parse(cleaned);
        } catch (e) {
            console.error("[Lovense Fallback] Failed to parse curly-brace attributes:", e);
        }
    }

    // Standard attribute pattern: key="value" or key='value' or key=value
    const regex = /([a-zA-Z0-9_\-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>,)]+))/g;
    let match;
    while ((match = regex.exec(attrString)) !== null) {
        const key = match[1];
        let val = match[2] ?? match[3] ?? match[4];
        if (typeof val === 'string') {
            val = val.replace(/[,;]+$/, '').trim();
        }
        attrs[key] = val;
    }
    return attrs;
}

/**
 * Fallback Path: Parser hook to catch, execute, and remove Markdown-JSON blocks or manual XML tags.
 */
function registerParserHook(lovenseClient) {
    const { eventSource, event_types } = stContext;
    if (!eventSource || !event_types) {
        console.error("[Lovense] eventSource or event_types not found in context.");
        return;
    }

    const isMock = () => settings.connectionMode === 'mock';

    function searchForHapticCommand(obj) {
        if (!obj || typeof obj !== 'object') return null;

        // If it has action, and either strength or duration, it's a command
        if (obj.action && (obj.strength !== undefined || obj.duration !== undefined || obj.duration_sec !== undefined)) {
            return obj;
        }

        // Check for 'lovense' key
        if (obj.lovense && typeof obj.lovense === 'object') {
            return obj.lovense;
        }
        // Check for 'haptic_command' key
        if (obj.haptic_command && typeof obj.haptic_command === 'object') {
            return obj.haptic_command;
        }

        // Recurse arrays
        if (Array.isArray(obj)) {
            for (const item of obj) {
                const found = searchForHapticCommand(item);
                if (found) return found;
            }
        } else {
            // Recurse object keys
            for (const key of Object.keys(obj)) {
                const found = searchForHapticCommand(obj[key]);
                if (found) return found;
            }
        }
        return null;
    }

    function executeFallbackCommand(commandData, source = 'parser') {
        const prefix = isMock() ? '[Lovense Mock Parser]' : '[Lovense Parser]';
        const cmdId = nextCmdId();

        const rawAction = commandData.action;
        let action = rawAction || 'Vibrate';
        if (String(action).toLowerCase() === 'random') {
            action = 'Vibrate';
        }

        // Ferri safety: HARD CAP 3 (also rescales legacy 1-20 / hallucinated 1-100 values).
        const rawStrength = commandData.strength;
        const strength = clampStrength(rawStrength, 1);
        const rawDuration = commandData.duration_sec !== undefined ? commandData.duration_sec : commandData.duration;
        const duration = clampDuration(rawDuration, 5);
        const rawDelay = commandData.delay;
        const delay = clampDelay(rawDelay);

        // Only target a specific toy when the model named one. (Never invent a mock ID for a real device.)
        const toyId = commandData.toyId || commandData.device_id || null;
        const loop = (commandData.loop === true || commandData.loop === 'true') && delay === 0;

        console.warn(`${prefix} Executing: action=${action}, strength=${strength}, duration=${duration}s, toyId=${toyId}, loop=${loop}, delay=${delay}s`);
        logEvent(
            'info',
            `[gen=${genTag()} cmd=${cmdId}] Parser(${source}) matched: action=${action}${rawAction !== action ? ` (raw=${JSON.stringify(rawAction)})` : ''}, strength=${strength}${rawStrength !== undefined && Number(rawStrength) !== strength ? ` (raw=${JSON.stringify(rawStrength)})` : ''}, duration=${duration}s${rawDuration !== undefined && Number(rawDuration) !== duration ? ` (raw=${JSON.stringify(rawDuration)})` : ''}, delay=${delay}s, loop=${loop}, toyId=${toyId || 'all'}`,
            'Parser',
        );

        if (isMock()) {
            notify(
                'info',
                `${action} @ Lvl ${strength} for ${duration}s${loop ? ' (loop)' : ''}${delay ? ` in ${delay}s` : ''}`,
                'Lovense Mock (Parser)',
                { log: false },
            );
        }

        // Track for post-generation replay ONLY if loop=true. Fire-once otherwise.
        if (delay === 0) {
            messageCommands.push({ action, strength, duration, toyId, loop });
        }

        dispatchCommand({ action, strength, duration, toyId, delay, cmdId, label: `Parser(${source})` })
            .catch(e => {
                console.error(`${prefix} Command failed:`, e);
                logEvent('error', `[gen=${genTag()} cmd=${cmdId}] Parser(${source}) failed: ${e.message}`, 'Parser');
            });
    }

    let lastProcessedText = "";

    function processMessage(chatIndex, trigger = 'event') {
        const { chat } = stContext;
        const message = chat[chatIndex];
        if (!message || message.is_user) return;

        // Only act on messages produced by a live generation. Re-rendering history (chat load, swipes
        // browsing) must never replay old haptic commands.
        const inGenWindow = generationInFlight || Date.now() <= generationGraceUntil;
        if (!inGenWindow) {
            if (typeof message.mes === 'string' && /(?:control_lovense_toy|"lovense"|```lovense)/i.test(message.mes)) {
                logEvent('info', `[gen=${genTag()}] Parser(${trigger}) skipped msg#${chatIndex} outside_gen_window (len=${message.mes.length})`, 'Parser');
            }
            return;
        }

        if (message.mes === lastProcessedText) {
            return;
        }
        lastProcessedText = message.mes;

        const mes = message.mes;
        if (!mes) return;

        console.log("[Lovense Parser] Processing text for commands:", mes);
        logEvent('info', `[gen=${genTag()}] Parser(${trigger}) scanning msg#${chatIndex} (len=${mes.length})`, 'Parser');

        let hits = 0;
        let jsonBlocks = 0;

        // 1. Parse JSON blocks (handles both ```json and ```lovense blocks)
        const jsonBlockRegex = /```(?:json|lovense)\s*([\s\S]*?)\s*```/g;
        let match;
        while ((match = jsonBlockRegex.exec(mes)) !== null) {
            jsonBlocks++;
            try {
                const parsedData = JSON.parse(match[1]);
                const command = searchForHapticCommand(parsedData);
                if (command) {
                    console.warn("[Lovense Parser] Found haptic command inside JSON block:", command);
                    hits++;
                    executeFallbackCommand(command, 'json_block');
                }
            } catch (e) {
                logEvent('warn', `[gen=${genTag()}] Parser(${trigger}) msg#${chatIndex} JSON block #${jsonBlocks} parse failed: ${e.message}`, 'Parser');
            }
        }

        // 2. Parse XML tags: <call:control_lovense_toy attributes /> or <call:control_lovense_toy{attributes}>
        const tagRegex = /<call:control_lovense_toy\s*([\s\S]*?)\s*(?:\/>|>)/g;
        while ((match = tagRegex.exec(mes)) !== null) {
            try {
                const attrString = match[1];
                const parsedAttrs = parseAttributes(attrString);
                if (parsedAttrs && Object.keys(parsedAttrs).length > 0) {
                    hits++;
                    executeFallbackCommand(parsedAttrs, 'xml_tag');
                } else {
                    logEvent('warn', `[gen=${genTag()}] Parser(${trigger}) msg#${chatIndex} XML tag had no parsed attributes: ${attrString.slice(0, 120)}`, 'Parser');
                }
            } catch (e) {
                console.error("[Lovense Fallback] Failed to parse XML-style tag attributes:", e);
                logEvent('warn', `[gen=${genTag()}] Parser(${trigger}) msg#${chatIndex} XML tag parse failed: ${e.message}`, 'Parser');
            }
        }

        // 3. Parse inline pseudo-function calls: `control_lovense_toy(action="Pulse", strength=4, duration=60)`
        const inlineFuncRegex = /(?:`|\b)control_lovense_toy\s*\(([^)]+?)\)(?:`|\b)/g;
        while ((match = inlineFuncRegex.exec(mes)) !== null) {
            try {
                const argString = match[1];
                const parsedAttrs = parseAttributes(argString);
                if (parsedAttrs && (parsedAttrs.action || parsedAttrs.strength !== undefined)) {
                    console.warn("[Lovense Fallback] Found inline function call:", parsedAttrs);
                    hits++;
                    executeFallbackCommand(parsedAttrs, 'inline_call');
                } else {
                    logEvent('warn', `[gen=${genTag()}] Parser(${trigger}) msg#${chatIndex} inline call missing action/strength: ${argString.slice(0, 120)}`, 'Parser');
                }
            } catch (e) {
                console.error("[Lovense Fallback] Failed to parse inline function call:", e);
                logEvent('warn', `[gen=${genTag()}] Parser(${trigger}) msg#${chatIndex} inline call parse failed: ${e.message}`, 'Parser');
            }
        }

        logEvent('info', `[gen=${genTag()}] Parser(${trigger}) msg#${chatIndex} done: ${hits} command(s) extracted (jsonBlocks=${jsonBlocks})`, 'Parser');
    }

    // Redacted-secret handling must run BEFORE processMessage so lastProcessedText sees the final text.
    function convertRedactedInChat(chatIndex) {
        if (!settings.enableHapticUnlock) return;
        const message = stContext.chat[chatIndex];
        if (!message || message.is_user || typeof message.mes !== 'string') return;
        const { text, count } = convertRedactedTags(message.mes);
        if (count > 0) {
            message.mes = text;
            console.log(`[Lovense] Converted ${count} <redacted> secret(s) in message ${chatIndex}`);
            logEvent('info', `[gen=${genTag()}] Converted ${count} <redacted> secret(s) in msg#${chatIndex}`, 'Unlock');
        }
    }

    eventSource.on(event_types.MESSAGE_RECEIVED, (chatIndex) => {
        convertRedactedInChat(chatIndex);
        processMessage(chatIndex, 'MESSAGE_RECEIVED');
    });

    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, (chatIndex) => {
        processMessage(chatIndex, 'CHARACTER_MESSAGE_RENDERED');
        enhanceRedactedInMessage(chatIndex);
    });

    // Clear command queue when new user generation starts (ignore dryRun token counts and preserve state across tool-call recursion)
    eventSource.on(event_types.GENERATION_STARTED, (genType, _opts, dryRun) => {
        if (dryRun) {
            logEvent('info', `[gen=${genTag()}] Generation dryRun skipped (type=${genType || 'normal'})`, 'Generation');
            return;
        }
        // Guard against SillyTavern's clearChat() wiping extension_prompts between sessions/chats.
        updateLovensePrompt();
        if (pendingToolFollowup && generationInFlight) {
            pendingToolFollowup = false;
            lastProcessedText = "";
            logEvent('info', `[gen=${genTag()}] Generation continuing after tool call(s) (type=${genType || 'normal'}, cmdsSeen=${messageCommands.length})`, 'Generation');
            return;
        }
        pendingToolFollowup = false;
        activeGenId = ++generationSeq;
        generationInFlight = true;
        messageCommands = [];
        lastProcessedText = "";
        console.log('[Lovense] Generation started - cleared command queue');
        logEvent('info', `[gen=${genTag()}] Generation started (type=${genType || 'normal'}) — cleared command queue`, 'Generation');
    });

    const onGenerationFinished = () => {
        generationInFlight = false;
        pendingToolFollowup = false;
        generationGraceUntil = Date.now() + 3000;
    };
    if (event_types.GENERATION_STOPPED) {
        eventSource.on(event_types.GENERATION_STOPPED, () => {
            onGenerationFinished();
            logEvent('info', `[gen=${genTag()}] Generation stopped (grace=3s, commandsSeen=${messageCommands.length})`, 'Generation');
        });
    }

    // Start looping when generation completes — only if loop=true commands exist.
    // NOTE: this must NOT send a device Stop for fire-once commands, or every command would be cut off
    // the moment the reply finishes. A Stop is only sent if a previous loop was running and is now replaced.
    eventSource.on(event_types.GENERATION_ENDED, () => {
        onGenerationFinished();
        const loopCount = messageCommands.filter(c => c.loop === true).length;
        const wasLooping = isLooping;
        console.log('[Lovense] Generation ended -', messageCommands.length, 'commands seen,', loopCount, 'loop=true');
        logEvent('info', `[gen=${genTag()}] Generation ended (commandsSeen=${messageCommands.length}, loopCommands=${loopCount}, wasLooping=${wasLooping})`, 'Generation');
        clearLoopState();
        if (loopCount > 0) {
            startLoopingCommands();
        } else if (wasLooping && client) {
            sendLogged({ action: 'Stop', strength: 0, duration: 0 }, 'Post-loop Stop', nextCmdId())
                .catch(e => console.warn('[Lovense] Stop after loop failed:', e));
        }
    });

    if (event_types.TOOL_CALLS_PERFORMED) {
        eventSource.on(event_types.TOOL_CALLS_PERFORMED, (payload) => {
            if (generationInFlight) {
                pendingToolFollowup = true;
            }
            const calls = Array.isArray(payload) ? payload : (payload?.toolCalls || []);
            const names = Array.isArray(calls)
                ? calls.map(c => c?.name || c?.function?.name || c?.toolName || 'unknown').filter(Boolean)
                : [];
            if (names.length > 0 || messageCommands.length > 0) {
                logEvent('info', `[gen=${genTag()}] TOOL_CALLS_PERFORMED (tools=${names.join(',') || 'none'}, cmdsSeen=${messageCommands.length})`, 'Generation');
            }
        });
    }

    // A delayed command must never leak into a different chat; re-inject after clearChat() wipes extension_prompts.
    eventSource.on(event_types.CHAT_CHANGED, (chatFile) => {
        logEvent('info', `[gen=${genTag()}] Chat changed${chatFile ? ` (${chatFile})` : ''} — cancelling pending activity`, 'Generation');
        cancelPendingActivity();
        pendingToolFollowup = false;
        activeGenId = null;
        lastProcessedText = "";
        updateLovensePrompt();
    });
}

/**
 * Turn converted <span class="lovense-redacted"> placeholders into interactive locked secrets.
 * Clicking starts the haptic cycle; the text is revealed only when the full cycle completes.
 * The user can stop the cycle at any time, which re-locks the text.
 */
function enhanceRedactedInMessage(chatIndex) {
    if (!settings.enableHapticUnlock) return;
    const root = document.querySelector(`#chat .mes[mesid="${chatIndex}"] .mes_text`);
    if (!root) return;

    root.querySelectorAll('.lovense-redacted[data-lovense-unlock]:not([data-lovense-ready])').forEach(wrapper => {
        wrapper.setAttribute('data-lovense-ready', '1');
        const textEl = wrapper.querySelector('.lovense-redacted-text');
        if (!textEl) return;

        const action = wrapper.getAttribute('data-lovense-action') || 'Vibrate';
        const strength = clampStrength(wrapper.getAttribute('data-lovense-strength'), 1);
        const duration = clampDuration(wrapper.getAttribute('data-lovense-duration'), 30);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lovense-unlock-btn menu_button';
        btn.textContent = '🔒 Begin Haptic Unlock Test';
        wrapper.appendChild(document.createTextNode(' '));
        wrapper.appendChild(btn);

        const resetButton = () => {
            btn.textContent = '🔒 Begin Haptic Unlock Test';
            btn.classList.remove('lovense-unlock-running');
        };

        let session = null;
        const newSession = () => createUnlockSession({
            duration,
            start: async () => {
                const cmdId = nextCmdId();
                logEvent('info', `[gen=${genTag()} cmd=${cmdId}] Haptic unlock started (${action} @ ${strength} for ${duration}s)`, 'Unlock');
                const res = await dispatchCommand({ action, strength, duration, cmdId, label: 'Unlock' });
                if (!(res?.code === 200 || res?.result === true)) {
                    throw new Error(res?.message || `device returned code ${res?.code}`);
                }
            },
            stop: () => {
                sendLogged({ action: 'Stop', strength: 0, duration: 0 }, 'Unlock Stop', nextCmdId())
                    .catch(e => console.warn('[Lovense] Stop on unlock abort failed:', e));
            },
            onTick: n => {
                btn.textContent = `⏳ ${n}s — tap to stop`;
            },
            onDone: () => {
                logEvent('info', `Haptic unlock completed (${action} @ ${strength} for ${duration}s) - secret revealed`, 'Unlock');
                activeUnlocks.delete(abortFn);
                textEl.classList.remove('lovense-redacted-blur');
                textEl.classList.add('lovense-unlocked-text');
                btn.remove();
            },
            onAbort: () => {
                logEvent('info', 'Haptic unlock aborted by user - secret stays locked', 'Unlock');
                activeUnlocks.delete(abortFn);
                resetButton();
                session = null;
            },
            onError: e => {
                activeUnlocks.delete(abortFn);
                resetButton();
                session = null;
                notify('error', `Haptic unlock failed to start: ${e.message || e}`, 'Lovense');
            },
        });
        const abortFn = () => session?.abort();

        btn.addEventListener('click', () => {
            if (session && (session.state === 'running' || session.state === 'starting')) {
                session.abort(); // second tap = stop and re-lock
                return;
            }
            session = newSession();
            activeUnlocks.add(abortFn);
            btn.classList.add('lovense-unlock-running');
            btn.textContent = '⏳ Starting… tap to stop';
            session.begin();
        });
    });
}

async function updateUI() {
    const { renderExtensionTemplateAsync, saveSettingsDebounced } = stContext;
    let settingsHtml;
    try {
        settingsHtml = await renderExtensionTemplateAsync('third-party/STExtension', 'settings', settings);
    } catch (e) {
        settingsHtml = await renderExtensionTemplateAsync('third-party/lovense-integration', 'settings', settings);
    }

    const container = window.$('#extensions_settings2');
    if (container.length === 0) {
        console.error("[Lovense] settings container #extensions_settings2 not found.");
        return;
    }

    // Clean up any existing panel to prevent duplicate IDs and event listeners
    container.find('.lovense-integration-settings').remove();

    console.log('[Lovense UI] Appending settings panel to container');
    container.append(settingsHtml);

    const validModes = ['local', 'server', 'mock'];
    if (!validModes.includes(settings.connectionMode)) {
        settings.connectionMode = defaultSettings.connectionMode;
    }
    window.$('#lovense_connectionMode').val(settings.connectionMode);

    window.$('#lovense_connectionMode').on('change', async (e) => {
        const newMode = e.target.value;
        console.warn('[Lovense UI] Connection Mode dropdown changed to:', newMode);
        settings.connectionMode = newMode;
        logEvent('info', `Connection mode changed to ${newMode}`, 'Settings');
        toggleSettingsVisibility();
        saveSettingsDebounced();

        isDeviceOnline = null;
        startToyCachePolling();
        await updateToyCache({ forceLog: true });
    });

    window.$('#lovense_localPort').on('change', async (e) => {
        settings.localPort = e.target.value;
        logEvent('info', `localPort changed to ${settings.localPort}`, 'Settings');
        saveSettingsDebounced();
        isDeviceOnline = null;
        await updateToyCache({ forceLog: true });
    });

    window.$('#lovense_localDomain').on('change', async (e) => {
        settings.localDomain = e.target.value;
        logEvent('info', `localDomain changed to ${settings.localDomain}`, 'Settings');
        saveSettingsDebounced();
        isDeviceOnline = null;
        await updateToyCache({ forceLog: true });
    });

    window.$('#lovense_developerToken').on('change', (e) => {
        settings.developerToken = e.target.value;
        logEvent('info', `developerToken updated (len=${settings.developerToken.length})`, 'Settings');
        saveSettingsDebounced();
    });

    window.$('#lovense_userId').on('change', (e) => {
        settings.userId = e.target.value;
        logEvent('info', `userId updated (len=${settings.userId.length})`, 'Settings');
        saveSettingsDebounced();
    });

    window.$('#lovense_allowDelayedCommands').on('change', (e) => {
        settings.allowDelayedCommands = e.target.checked;
        logEvent('info', `allowDelayedCommands=${settings.allowDelayedCommands}`, 'Settings');
        if (!settings.allowDelayedCommands) cancelPendingActivity();
        updateLovensePrompt();
        saveSettingsDebounced();
    });

    window.$('#lovense_enableHapticUnlock').on('change', (e) => {
        settings.enableHapticUnlock = e.target.checked;
        logEvent('info', `enableHapticUnlock=${settings.enableHapticUnlock}`, 'Settings');
        updateLovensePrompt();
        saveSettingsDebounced();
    });

    window.$('#lovense_toastTimeoutSec').on('change', (e) => {
        settings.toastTimeoutSec = clampToastSeconds(e.target.value);
        e.target.value = settings.toastTimeoutSec;
        logEvent('info', `toastTimeoutSec=${settings.toastTimeoutSec}`, 'Settings');
        saveSettingsDebounced();
    });

    window.$('#lovense_saveLogToFile').on('change', async (e) => {
        settings.saveLogToFile = e.target.checked;
        saveSettingsDebounced();
        if (settings.saveLogToFile) {
            await loadExistingLog();
            if (existingLogState !== 'ready') return; // error toast already shown
            logEvent('info', 'Log file saving enabled', 'Log');
            await logWriter?.flush();
            if (logWriter?.lastError) {
                notify('error', `Could not write the log file: ${logWriter.lastError.message}`, 'Lovense');
            }
        } else {
            logEvent('info', 'Log file saving disabled', 'Log');
        }
    });

    window.$('#lovense_download_log').on('click', downloadLog);

    window.$('#lovense_clear_log').on('click', async () => {
        logWriter?.clear();
        await logWriter?.flush();
        window.toastr?.success?.('Lovense log cleared.', 'Lovense', toastOptions(settings.toastTimeoutSec));
    });

    window.$('#lovense_customGuidelines').on('input', (e) => {
        settings.customGuidelines = e.target.value;
        updateLovensePrompt();
        saveSettingsDebounced();
    });

    window.$('#lovense_customGuidelines').on('change', () => {
        logEvent('info', `customGuidelines updated (chars=${settings.customGuidelines.length})`, 'Settings');
    });

    window.$('#lovense_reset_guidelines').on('click', () => {
        settings.customGuidelines = defaultSettings.customGuidelines;
        window.$('#lovense_customGuidelines').val(settings.customGuidelines);
        logEvent('info', `customGuidelines reset to default (chars=${settings.customGuidelines.length})`, 'Settings');
        updateLovensePrompt();
        saveSettingsDebounced();
    });

    window.$('#lovense_test_connection').on('click', async () => {
        console.warn('[Lovense UI] Test Connection clicked. Current mode:', settings.connectionMode);
        logEvent('info', `Test Connection clicked (mode=${settings.connectionMode}, domain=${settings.localDomain}, port=${settings.localPort})`, 'UI');
        const statusEl = window.$('#lovense_connection_status');
        statusEl.text('Testing...');
        const result = await client.testConnection();
        console.warn('[Lovense UI] Test Connection result:', result);
        if (result.ok) {
            if (result.mode === 'mock') {
                statusEl.text(`Status: Mock (${result.count} simulated toys)`);
                notify('success', `Mock mode active! ${result.count} simulated toys loaded.`);
            } else if (result.mode === 'server') {
                statusEl.text('Status: Connected (Server API)');
                notify('success', 'Lovense Server API connection successful!');
            } else {
                statusEl.text(`Status: Connected (${result.count} toys)`);
                notify('success', `Lovense connected! Found ${result.count} toy(s).`);
            }
            await updateToyCache({ forceLog: true });
        } else {
            statusEl.text('Status: Disconnected');
            notify('error', `Connection failed: ${result.error}`);
        }
    });

    window.$('#lovense_stop_all').on('click', () => {
        stopEverything('ui_stop_all');
        notify('success', 'All toys stopped; loops, delayed commands and unlocks cleared.', 'Lovense');
    });

    toggleSettingsVisibility();
}

function toggleSettingsVisibility() {
    const mode = settings.connectionMode;
    window.$('#lovense_local_settings').toggleClass('hidden', mode !== 'local');
    window.$('#lovense_server_settings').toggleClass('hidden', mode !== 'server');
    window.$('#lovense_mock_settings').toggleClass('hidden', mode !== 'mock');
}

function registerLovenseSlashCommands() {

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lovense',
        helpString: 'Control Lovense toy (fire-once; add loop=true to repeat until stopped)',
        callback: async (namedArgs, unnamedArgs) => {
            // SillyTavern may hand us one string ("Vibrate 2 5") or an array depending on version.
            const parts = Array.isArray(unnamedArgs)
                ? unnamedArgs.map(String)
                : String(unnamedArgs ?? '').trim().split(/\s+/).filter(Boolean);
            const action = String(parts[0] || '');
            if (!action) {
                logEvent('warn', '[Slash] /lovense called without action', 'Slash');
                return 'Usage: /lovense [action] [strength 0-3] [duration] [loop=true]';
            }
            const cmdId = nextCmdId();
            const rawStrength = parts[1];
            const rawDuration = parts[2];
            // Ferri safety: default 1 (tame), HARD CAP 3.
            const strength = clampStrength(rawStrength, 1);
            const duration = clampDuration(rawDuration, 5);
            const loop = String(parts[3] || '').toLowerCase() === 'true';
            logEvent(
                'info',
                `[gen=${genTag()} cmd=${cmdId}] /lovense invoked: action=${action} strength=${strength}${rawStrength !== undefined && Number(rawStrength) !== strength ? ` (raw=${rawStrength})` : ''} duration=${duration}s${rawDuration !== undefined && Number(rawDuration) !== duration ? ` (raw=${rawDuration})` : ''} loop=${loop}`,
                'Slash',
            );
            try {
                await dispatchCommand({ action, strength, duration, cmdId, label: 'Slash' });
                if (loop && action.toLowerCase() !== 'stop') {
                    messageCommands.push({ action, strength, duration, toyId: null, loop: true });
                    startLoopingCommands();
                    return `Lovense: ${action} @ ${strength} looping until /lovense-stop.`;
                }
                return `Lovense: ${action} @ ${strength} triggered (once).`;
            } catch (e) {
                logEvent('error', `[gen=${genTag()} cmd=${cmdId}] /lovense failed: ${e.message}`, 'Slash');
                return `Lovense Error: ${e.message}`;
            }
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({ description: 'Action', typeList: ARGUMENT_TYPE.STRING, isRequired: true }),
            SlashCommandArgument.fromProps({ description: 'Strength 0-3', typeList: ARGUMENT_TYPE.NUMBER }),
            SlashCommandArgument.fromProps({ description: 'Duration seconds', typeList: ARGUMENT_TYPE.NUMBER }),
            SlashCommandArgument.fromProps({ description: 'loop=true to repeat', typeList: ARGUMENT_TYPE.STRING }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lovense-stop',
        helpString: 'Stop all Lovense toys and clear command loop',
        callback: async () => {
            logEvent('info', `[gen=${genTag()}] /lovense-stop invoked`, 'Slash');
            try {
                stopEverything('slash_stop');
                return 'Lovense: All toys stopped; loops, delayed commands and unlocks cleared.';
            } catch (e) {
                logEvent('error', `[gen=${genTag()}] /lovense-stop failed: ${e.message}`, 'Slash');
                return `Lovense Error: ${e.message}`;
            }
        },
    }));
}

/**
 * Register the native tool. This is deliberately NOT gated on isToolCallingSupported(): that value depends on the
 * current API and the "Enable function calling" toggle, both of which can change after page load. SillyTavern only
 * sends registered tools when function calling is actually available for the request.
 */
function registerLovenseTools() {
    const { registerFunctionTool } = stContext;
    if (typeof registerFunctionTool !== 'function') {
        console.warn('[Lovense] registerFunctionTool is not available in this SillyTavern version.');
        logEvent('warn', 'registerFunctionTool is not available in this SillyTavern version', 'Tool');
        return;
    }
    const isMock = () => settings.connectionMode === 'mock';

    registerFunctionTool({
        name: 'control_lovense_toy',
        displayName: 'Control Lovense Toy',
        description: 'Trigger, adjust, or stop gentle haptic feedback on the user\'s Ferri. Call AT MOST ONCE per user turn; once the tool result returns, do not call it again — immediately write your in-character prose reply continuing the scene. Fires ONCE by default — only set loop=true if the user explicitly asked for continuous play. Keep strength 0-3 (default 1), stop immediately on any stop cue. Optional delay (seconds) schedules the command for later, but is only honoured if the user enabled delayed commands.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['Vibrate', 'Pulse', 'Wave', 'Fireworks', 'Earthquake', 'Stop'],
                    description: 'The movement command or preset pattern to execute. Choose "Vibrate" for direct vibration control, built-in preset patterns ("Pulse", "Wave", "Fireworks", "Earthquake"), or "Stop" to halt all activity.'
                },
                strength: {
                    type: 'integer',
                    description: 'Ferri intensity 0-3 ONLY (0=stop, 1=gentle default, 2=moderate, 3=MAXIMUM — even 4 is too much). NEVER exceed 3.'
                },
                duration: {
                    type: 'integer',
                    description: 'Duration in seconds, 1-60 (0 = hold for 60s).'
                },
                loop: {
                    type: 'boolean',
                    description: 'Set true ONLY if the user asked for continuous/repeating stimulation (e.g. "keep it going"). Default false = fire once and stop.'
                },
                delay: {
                    type: 'integer',
                    description: 'Optional delay in seconds (0-300) before the command fires. Ignored unless the user enabled delayed commands. Any Stop cancels pending delayed commands.'
                },
                toyId: {
                    type: 'string',
                    description: 'Optional. ID of a specific connected toy (omit to target all toys).'
                }
            },
            required: ['action', 'strength', 'duration']
        },
        action: async ({ action, strength, duration, loop, delay, toyId }) => {
            const cmdId = nextCmdId();
            const startedAt = Date.now();
            // Ferri safety: HARD CAP 3 for ALL actions.
            const sanitizedStrength = clampStrength(strength, 1);
            const finalDuration = clampDuration(duration, 5);
            const finalDelay = clampDelay(delay);
            const wantLoop = loop === true && finalDelay === 0;

            const clampedNotes = [];
            if (strength !== undefined && Number(strength) !== sanitizedStrength) clampedNotes.push(`rawStrength=${JSON.stringify(strength)}`);
            if (duration !== undefined && Number(duration) !== finalDuration) clampedNotes.push(`rawDuration=${JSON.stringify(duration)}`);
            if (delay !== undefined && Number(delay) !== finalDelay) clampedNotes.push(`rawDelay=${JSON.stringify(delay)}`);
            if (loop === true && finalDelay > 0) clampedNotes.push('loopIgnoredDueToDelay');
            logEvent(
                'info',
                `[gen=${genTag()} cmd=${cmdId}] control_lovense_toy invoked: action=${action} strength=${sanitizedStrength} duration=${finalDuration}s loop=${wantLoop} delay=${finalDelay}s toyId=${toyId || 'all'}${clampedNotes.length ? ` (${clampedNotes.join(', ')})` : ''}`,
                'ToolCall',
            );

            // Track for post-generation replay ONLY if loop=true. Delayed commands never loop.
            if (finalDelay === 0) {
                messageCommands.push({ action, strength: sanitizedStrength, duration: finalDuration, toyId, loop: wantLoop });
            }

            if (isMock()) {
                console.log(`[Lovense Mock Tool] action=${action}, strength=${sanitizedStrength}, duration=${finalDuration}s, loop=${wantLoop}, delay=${finalDelay}s, toyId=${toyId || 'all'}`);
            }
            // Shown through notify() so it honours the notification-duration setting. (ST's own formatMessage
            // toast has a short fixed timeout, so formatMessage below returns '' to suppress it.) Not logged
            // here: ToolCall + dispatchCommand log the invocation and result.
            const isStop = String(action).toLowerCase() === 'stop';
            notify(
                'info',
                isStop
                    ? 'Stop'
                    : `${action} @ Lvl ${sanitizedStrength} for ${finalDuration}s${wantLoop ? ' (loop)' : ''}${finalDelay ? ` in ${finalDelay}s` : ''}`,
                isMock() ? 'Lovense Mock (Tool Call)' : 'Lovense',
                { log: false },
            );

            try {
                const response = await dispatchCommand({
                    action,
                    strength: sanitizedStrength,
                    duration: finalDuration,
                    toyId,
                    delay: finalDelay,
                    cmdId,
                    label: 'ToolCall',
                });
                const toolResultJson = handleToolResponse(response, { action, strength: sanitizedStrength, duration: finalDuration });
                logEvent(
                    'info',
                    `[gen=${genTag()} cmd=${cmdId}] control_lovense_toy returning (${Date.now() - startedAt}ms): ${toolResultJson}`,
                    'ToolReturn',
                );
                return toolResultJson;
            } catch (error) {
                const errJson = JSON.stringify({
                    status: 'error',
                    message: error.message,
                    instruction: 'Device command failed. Do NOT retry control_lovense_toy — write your in-character prose reply to the user now.',
                });
                logEvent(
                    'error',
                    `[gen=${genTag()} cmd=${cmdId}] control_lovense_toy threw (${Date.now() - startedAt}ms): ${errJson}`,
                    'ToolReturn',
                );
                return errJson;
            }
        },
        formatMessage: () => '', // suppress ST's short-lived toast; the action shows its own (see above)
        stealth: false
    });
    logEvent('info', `Registered tool control_lovense_toy (isNativeSupported=${isNativeSupported})`, 'Tool');
}

function detachLifecycleFlush() {
    if (pageHideHandler) {
        window.removeEventListener?.('pagehide', pageHideHandler);
        pageHideHandler = null;
    }
    if (visibilityChangeHandler) {
        document?.removeEventListener?.('visibilitychange', visibilityChangeHandler);
        visibilityChangeHandler = null;
    }
}

function attachLifecycleFlush() {
    detachLifecycleFlush();
    pageHideHandler = () => {
        if (isShutDown || !settings?.saveLogToFile || existingLogState !== 'ready') return;
        logEvent('info', 'Page hiding — flushing log (keepalive)', 'Lovense');
        logWriter?.flush({ keepalive: true });
    };
    visibilityChangeHandler = () => {
        if (isShutDown || document?.visibilityState !== 'hidden') return;
        if (!settings?.saveLogToFile || existingLogState !== 'ready') return;
        logWriter?.flush({ keepalive: true });
    };
    window.addEventListener?.('pagehide', pageHideHandler);
    document?.addEventListener?.('visibilitychange', visibilityChangeHandler);
}

/** Run async startup work after the app is ready, so the activate hook (5s timeout, blocking loader) stays fast. */
function runWhenAppReady(task) {
    const { eventSource, event_types } = stContext;
    let started = false;
    const run = () => {
        if (started) return;
        started = true;
        setTimeout(() => {
            task().catch(e => console.warn('[Lovense] Deferred startup task failed:', e));
        }, 0);
    };
    if (eventSource && event_types?.APP_READY) eventSource.on(event_types.APP_READY, run);
    else run();
}

export async function onActivate() {
    try {
        stContext = window.SillyTavern.getContext();
        if (!stContext) throw new Error("SillyTavern context not found.");

        settings = getSettings();
        client = new LovenseClient(settings, {
            onLog: (level, message, title) => logEvent(level, message, title),
        });
        logWriter = new LogFileWriter({
            upload: uploadLog,
            isEnabled: () => settings.saveLogToFile && existingLogState === 'ready',
            onError: e => console.warn('[Lovense] Could not save log file:', e.message || e),
        });

        // Informational only: this can change later (API switch / toggling function calling), so it never gates registration.
        isNativeSupported = stContext.isToolCallingSupported?.() ?? false;
        console.log(`[Lovense] Native Tool Calling currently supported: ${isNativeSupported}`);

        const promptPositionName = extension_prompt_types.IN_PROMPT !== undefined ? 'IN_PROMPT' : 'IN_CHAT';
        logEvent(
            'info',
            `Extension activated v=${EXTENSION_VERSION} (${CACHE_BUSTER}) mode=${settings.connectionMode} domain=${settings.localDomain} port=${settings.localPort} delayed=${Boolean(settings.allowDelayedCommands)} unlock=${Boolean(settings.enableHapticUnlock)} saveLog=${Boolean(settings.saveLogToFile)} nativeTools=${isNativeSupported} promptPos=${promptPositionName} hasDevToken=${Boolean(settings.developerToken)} hasUserId=${Boolean(settings.userId)}`,
            'Lovense',
        );
        if (migratedLegacyGuidelines) {
            logEvent('info', 'Auto-migrated legacy narration rule to CURRENT_NARRATION_RULE', 'Settings');
        }

        const isMock = () => settings.connectionMode === 'mock';
        if (isMock()) {
            console.log('%c[Lovense] MOCK MODE ACTIVE - No real API calls will be made', 'color: #00e5ff; font-weight: bold; font-size: 14px;');
            notify('info', 'Mock mode active. Simulated toys loaded, no real API calls.', 'Lovense Integration');
        }

        await updateUI();
        registerLovenseSlashCommands();
        registerLovenseTools();

        // Always register the parser hook to clean up and execute any manual XML/JSON blocks outputted in text
        console.log("[Lovense] Enabling parser hook pipeline...");
        registerParserHook(client);

        updateLovensePrompt(); // Initial prompt injection (fallback text until the toy list arrives)
        startToyCachePolling();
        attachLifecycleFlush();

        // Network work (toy list: up to 4s if Lovense Connect is down; saved log) must not hold up the loader.
        runWhenAppReady(async () => {
            logEvent('info', 'APP_READY deferred startup running', 'Lovense');
            if (settings.saveLogToFile) await loadExistingLog();
            await updateToyCache({ forceLog: true });
        });

        console.log('Lovense Toy Integration activated successfully');
    } catch (e) {
        console.error('Lovense Toy Integration failed to activate:', e);
    }
}

/** Disable/delete: stop the toy, cancel anything pending, and stop telling the model it can control a device. */
function shutdown(reason) {
    if (!stContext || !settings) return;
    isShutDown = true;
    try {
        logEvent('info', `Extension ${reason}: stopping device and clearing pending activity`, 'Lovense');
        detachLifecycleFlush();
        stopToyCachePolling();
        stopEverything(reason);
        const promptPosition = extension_prompt_types.IN_PROMPT ?? extension_prompt_types.IN_CHAT;
        setExtensionPrompt(EXTENSION_PROMPT_TAG, '', promptPosition, 0, false, extension_prompt_roles.SYSTEM);
        lastPromptLogKey = '';
        stContext.unregisterFunctionTool?.('control_lovense_toy');
        logWriter?.flush({ keepalive: true });
    } catch (e) {
        console.warn(`[Lovense] Cleanup on ${reason} failed:`, e);
    }
}

export function onDisable() {
    shutdown('disabled');
}

export function onDelete() {
    shutdown('deleted');
}

export function onEnable() {
    if (!stContext || !settings) return; // not loaded yet; onActivate does the setup on the next page load
    isShutDown = false;
    logEvent('info', 'Extension re-enabled', 'Lovense');
    registerLovenseTools();
    updateLovensePrompt();
    startToyCachePolling();
    attachLifecycleFlush();
}
