'use strict';
/**
 * Twitch Growth — программа для честного увеличения зрителей Twitch.
 *
 * Что умеет:
 *  - GET  /api/channel?login=<ник>   — живой статус канала, зрители, подписчики,
 *                                       игра, заголовок, аптайм (Helix API или decapi.me,
 *                                       офлайн — демо-режим с честной меткой demo:true)
 *  - GET  /api/category?game=<игра>  — аналитика категории и маленькие каналы для
 *                                       рейдов/коллабов (Helix, если задан токен)
 *  - POST /api/announce              — рассылка "🔴 стрим начался" в собственный
 *                                       Discord-webhook / Telegram-канал стримера
 *  - /api/ai/*                       — ИИ-ассистент в чате: конфиг своего API-ключа
 *                                       (OpenAI-совм./Anthropic/Gemini/Ollama), OAuth
 *                                       Twitch-бота, запуск бота, превью, сводка, транскрипт
 *
 * Чего здесь НЕТ и не будет: фейковых зрителей, ботов, прокси и накрутки.
 * Это нарушает ToS Twitch и ведёт к бану канала.
 *
 * Запуск:  node twitch-growth/server.js        (порт задаётся PORT, по умолчанию 3100)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { PROVIDER_PRESETS, aiChat, validateBaseUrl } = require('./ai');
const { AiChatBot } = require('./bot');

const PORT = process.env.PORT || 3100;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- мини-загрузчик .env (без зависимостей) ----------
(function loadEnvFile() {
    const envPath = path.join(__dirname, '.env');
    try {
        for (const lineRaw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
            const line = lineRaw.trim();
            if (!line || line.startsWith('#')) continue;
            const idx = line.indexOf('=');
            if (idx === -1) continue;
            const key = line.slice(0, idx).trim();
            const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
            if (!(key in process.env)) process.env[key] = value;
        }
    } catch { /* .env необязателен */ }
})();

const CLIENT_ID = process.env.TWITCH_CLIENT_ID || '';
const CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET || '';
const ACCESS_TOKEN_ENV = process.env.TWITCH_ACCESS_TOKEN || '';

let cachedAppToken = null;
let cachedAppTokenExp = 0;

async function getHelixToken() {
    if (ACCESS_TOKEN_ENV) return ACCESS_TOKEN_ENV;
    if (!CLIENT_ID || !CLIENT_SECRET) return null;
    if (cachedAppToken && Date.now() < cachedAppTokenExp) return cachedAppToken;
    try {
        const res = await fetch('https://id.twitch.tv/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: CLIENT_ID,
                client_secret: CLIENT_SECRET,
                grant_type: 'client_credentials',
            }),
            signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return null;
        const data = await res.json();
        cachedAppToken = data.access_token;
        cachedAppTokenExp = Date.now() + ((data.expires_in || 3600) - 120) * 1000;
        return cachedAppToken;
    } catch {
        return null;
    }
}

async function helixGet(apiPath, token) {
    const res = await fetch(`https://api.twitch.tv/helix${apiPath}`, {
        headers: { 'Client-Id': CLIENT_ID, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Helix ${res.status}`);
    return res.json();
}

// ---------- помощники ----------
const LOGIN_RE = /^[a-zA-Z0-9_]{3,25}$/;

function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
    });
    res.end(body);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', (chunk) => {
            data += chunk;
            if (data.length > 64 * 1024) reject(new Error('Тело запроса слишком большое'));
        });
        req.on('end', () => {
            try { resolve(data ? JSON.parse(data) : {}); }
            catch { reject(new Error('Некорректный JSON')); }
        });
        req.on('error', reject);
    });
}

async function fetchText(url, timeoutMs = 5000) {
    const res = await fetch(url, {
        headers: { 'User-Agent': 'twitch-growth/1.0' },
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`${url} -> ${res.status}`);
    return (await res.text()).trim();
}

// Детерминированный псевдо-рандом для демо-режима (чтобы цифры не прыгали при обновлении)
function seededScores(login) {
    let h = 2166136261;
    for (const ch of login.toLowerCase()) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
    const rand = () => { h = Math.imul(h ^ (h >>> 15), 2246822519); h ^= h >>> 13; return ((h >>> 0) % 10000) / 10000; };
    return { rand };
}

function demoChannel(login) {
    const rand = seededScores(login).rand;
    const isLive = rand() > 0.35;
    const followers = Math.floor(20 + rand() * 4800);
    return {
        login: login.toLowerCase(),
        displayName: login,
        avatar: '',
        isLive,
        viewerCount: isLive ? Math.floor(3 + rand() * 180) : 0,
        followerCount: followers,
        title: isLive ? 'Стрим по заявкам | Общаемся и играем' : '',
        game: isLive ? 'Just Chatting' : '',
        uptimeSec: isLive ? Math.floor(600 + rand() * 7200) : 0,
        source: 'demo',
        demo: true,
        note: 'Нет доступа к Twitch API (не задан Client ID и не ответил decapi.me). Показаны демо-данные — задайте TWITCH_CLIENT_ID в окружении/.env, см. README.',
        fetchedAt: new Date().toISOString(),
    };
}

function parseUptimeText(text) {
    // decapi возвращает вида "1 hour, 23 minutes, 45 seconds" или "User X is not live"
    if (!text || /not live/i.test(text)) return 0;
    let sec = 0;
    const re = /(\d+)\s*(hour|minute|second)/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
        const n = parseInt(m[1], 10);
        if (/hour/i.test(m[2])) sec += n * 3600;
        else if (/minute/i.test(m[2])) sec += n * 60;
        else sec += n;
    }
    return sec;
}

async function channelViaHelix(login, token) {
    const [streams, users] = await Promise.all([
        helixGet(`/streams?user_login=${encodeURIComponent(login)}`, token),
        helixGet(`/users?login=${encodeURIComponent(login)}`, token),
    ]);
    const user = (users.data || [])[0];
    if (!user) return null;
    const stream = (streams.data || [])[0] || null;
    let followerCount = null;
    if (stream) {
        try {
            const f = await helixGet(`/channels/followers?broadcaster_id=${user.id}&first=1`, token);
            if (typeof f.total === 'number') followerCount = f.total;
        } catch { /* подписчики — опционально */ }
    }
    return {
        login: user.login,
        displayName: user.display_name,
        avatar: user.profile_image_url || '',
        isLive: Boolean(stream),
        viewerCount: stream ? stream.viewer_count : 0,
        followerCount,
        title: stream ? stream.title : '',
        game: stream ? stream.game_name : '',
        uptimeSec: stream ? Math.floor((Date.now() - new Date(stream.started_at).getTime()) / 1000) : 0,
        source: 'helix',
        demo: false,
        fetchedAt: new Date().toISOString(),
    };
}

async function channelViaDecapi(login) {
    const base = 'https://decapi.me/twitch';
    const [viewers, followers, uptime, title, avatar, game] = await Promise.allSettled([
        fetchText(`${base}/viewercount/${login}`),
        fetchText(`${base}/followercount/${login}`),
        fetchText(`${base}/uptime/${login}`),
        fetchText(`${base}/title/${login}`),
        fetchText(`${base}/avatar/${login}`),
        fetchText(`${base}/game/${login}`),
    ]);
    const ok = (r) => (r.status === 'fulfilled' ? r.value : '');
    const viewerCount = parseInt(ok(viewers), 10);
    const followerCount = parseInt(ok(followers), 10);
    const uptimeSec = parseUptimeText(ok(uptime));
    const isLive = uptimeSec > 0 || (Number.isFinite(viewerCount) && viewerCount > 0);
    if (!isLive && !Number.isFinite(followerCount) && !ok(avatar)) return null; // канал не найден / API молчит
    return {
        login: login.toLowerCase(),
        displayName: login,
        avatar: ok(avatar),
        isLive,
        viewerCount: Number.isFinite(viewerCount) ? viewerCount : 0,
        followerCount: Number.isFinite(followerCount) ? followerCount : null,
        title: ok(title),
        game: ok(game),
        uptimeSec,
        source: 'decapi',
        demo: false,
        fetchedAt: new Date().toISOString(),
    };
}

/** Данные канала одним вызовом — используется и /api/channel, и ИИ-ботом как «контекст стрима». */
async function getChannelData(login) {
    const token = CLIENT_ID ? await getHelixToken() : null;
    if (token) {
        try {
            const data = await channelViaHelix(login, token);
            if (data) return data;
        } catch { /* падаем дальше в decapi/demo */ }
    }
    try {
        const data = await channelViaDecapi(login);
        if (data) return data;
    } catch { /* ниже демо */ }
    return demoChannel(login);
}

async function handleChannel(req, res, url) {
    const login = (url.searchParams.get('login') || '').trim().replace(/^@/, '');
    if (!LOGIN_RE.test(login)) {
        return sendJson(res, 400, { error: 'Укажите корректный ник Twitch (3–25 символов: буквы, цифры, _)' });
    }
    return sendJson(res, 200, await getChannelData(login));
}

async function handleCategory(req, res, url) {
    const game = (url.searchParams.get('game') || '').trim();
    if (!game) return sendJson(res, 400, { error: 'Укажите игру/категорию (game)' });
    const directoryUrl = `https://www.twitch.tv/directory/category/${encodeURIComponent(game)}`;
    const token = CLIENT_ID ? await getHelixToken() : null;
    if (token) {
        try {
            const games = await helixGet(`/games?name=${encodeURIComponent(game)}`, token);
            const g = (games.data || [])[0];
            if (g) {
                const streamsRes = await helixGet(`/streams?game_id=${g.id}&first=30`, token);
                const streams = (streamsRes.data || []).map((s) => ({
                    login: s.user_login,
                    displayName: s.user_name,
                    title: s.title,
                    viewerCount: s.viewer_count,
                    language: s.language,
                }));
                const counts = streams.map((s) => s.viewerCount).sort((a, b) => a - b);
                const median = counts.length ? counts[Math.floor(counts.length / 2)] : 0;
                return sendJson(res, 200, {
                    game: g.name,
                    boxArt: g.box_art_url ? g.box_art_url.replace('{width}x{height}', '285x380') : '',
                    directoryUrl,
                    source: 'helix',
                    demo: false,
                    stats: {
                        liveChannels: streams.length,
                        totalViewers: counts.reduce((a, b) => a + b, 0),
                        medianViewers: median,
                        // Маленькие живые каналы своей категории — лучшие кандидаты на рейд/коллаб:
                        // к ним не страшно рейдить и они часто рейдят в ответ.
                        smallChannels: streams
                            .filter((s) => s.viewerCount >= 3 && s.viewerCount <= 60)
                            .sort((a, b) => b.viewerCount - a.viewerCount)
                            .slice(0, 10),
                        topChannels: streams.slice(0, 5),
                    },
                });
            }
        } catch { /* ниже демо */ }
    }
    return sendJson(res, 200, {
        game,
        directoryUrl,
        source: 'demo',
        demo: true,
        note: 'Задайте TWITCH_CLIENT_ID + TWITCH_CLIENT_SECRET в .env — появятся живая аналитика категории и список каналов для рейдов. А пока откройте каталог категории по ссылке ниже.',
        stats: null,
    });
}

function buildAnnouncement({ login, title, game, whenText }) {
    const link = `https://twitch.tv/${login}`;
    const parts = ['🔴 УСТРИМ В ЭФИРЕ!', ''];
    parts.push(`🎮 ${title || 'Стрим начался'}`);
    if (game) parts.push(`Категория: ${game}`);
    if (whenText) parts.push(`🕗 ${whenText}`);
    parts.push('', `Заходите: ${link}`, 'Чат ждёт именно вас 💜');
    return { text: parts.join('\n'), link };
}

async function handleAnnounce(req, res) {
    let body;
    try { body = await readBody(req); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }

    const login = String(body.login || '').trim().replace(/^@/, '');
    if (!LOGIN_RE.test(login)) return sendJson(res, 400, { error: 'Укажите ник канала' });
    const { text, link } = buildAnnouncement({
        login,
        title: String(body.title || '').slice(0, 200),
        game: String(body.game || '').slice(0, 80),
        whenText: String(body.whenText || '').slice(0, 120),
    });

    const platform = String(body.platform || '').toLowerCase();
    try {
        if (platform === 'discord') {
            const webhookUrl = String(body.webhookUrl || process.env.DISCORD_WEBHOOK_URL || '');
            let u;
            try { u = new URL(webhookUrl); } catch { return sendJson(res, 400, { error: 'Неверный Discord webhook URL' }); }
            if (!/(^|\.)discord(app)?\.com$/.test(u.hostname) || !u.pathname.startsWith('/api/webhooks/')) {
                return sendJson(res, 400, { error: 'Webhook должен быть вида discord.com/api/webhooks/...' });
            }
            const r = await fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: text }),
                signal: AbortSignal.timeout(10000),
            });
            if (!r.ok) return sendJson(res, 502, { error: `Discord вернул ${r.status}` });
            return sendJson(res, 200, { ok: true, sent: 'discord', link });
        }
        if (platform === 'telegram') {
            const botToken = String(body.botToken || process.env.TELEGRAM_BOT_TOKEN || '');
            const chatId = String(body.chatId || process.env.TELEGRAM_CHAT_ID || '');
            if (!botToken || !chatId || !/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) {
                return sendJson(res, 400, { error: 'Укажите токен бота и chat_id (см. README) или задайте TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID в .env' });
            }
            const r = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: false }),
                signal: AbortSignal.timeout(10000),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok || !data.ok) return sendJson(res, 502, { error: `Telegram: ${data.description || r.status}` });
            return sendJson(res, 200, { ok: true, sent: 'telegram', link });
        }
        return sendJson(res, 400, { error: 'platform должна быть discord или telegram' });
    } catch (e) {
        return sendJson(res, 502, { error: `Не удалось отправить: ${e.message}` });
    }
}

// ---------- ИИ-ассистент: конфиг, маршруты, OAuth бота ----------
const AI_CONFIG_FILE = path.join(__dirname, 'ai-config.json');

function defaultAiConfig() {
    const provider = PROVIDER_PRESETS[process.env.AI_PROVIDER] ? process.env.AI_PROVIDER : 'openai';
    const preset = PROVIDER_PRESETS[provider];
    return {
        provider,
        baseUrl: process.env.AI_BASE_URL || preset.baseUrl,
        model: process.env.AI_MODEL || preset.model,
        apiKey: process.env.AI_API_KEY || process.env.OPENAI_API_KEY || '',
        temperature: 0.7,
        botUsername: process.env.TWITCH_BOT_USERNAME || '',
        botToken: process.env.TWITCH_BOT_TOKEN || '',
        channel: process.env.TWITCH_BOT_CHANNEL || '',
        persona: '',
        contextText: '',
        stopWords: '',
        allowLinks: false,
        autoComment: true,
        answerMentions: true,
        welcome: false,
        onlyWhenLive: true,
        autoIntervalSec: 300,
        silenceSec: 180,
    };
}

let aiConfig = defaultAiConfig();
(function loadAiConfigFile() {
    try {
        const saved = JSON.parse(fs.readFileSync(AI_CONFIG_FILE, 'utf8'));
        // Файл (сохранённый через интерфейс) имеет приоритет над env, кроме пустых секретов
        aiConfig = {
            ...aiConfig, ...saved,
            apiKey: saved.apiKey || aiConfig.apiKey,
            botToken: saved.botToken || aiConfig.botToken,
        };
    } catch { /* файла пока нет — нормально */ }
})();

function saveAiConfig() {
    try {
        fs.writeFileSync(AI_CONFIG_FILE, JSON.stringify(aiConfig, null, 2), { mode: 0o600 });
        try { fs.chmodSync(AI_CONFIG_FILE, 0o600); } catch {}
    } catch (e) {
        throw new Error(`Не удалось сохранить ai-config.json: ${e.message}`);
    }
}

function maskSecret(v) { return v ? '••••' + String(v).slice(-4) : ''; }

function publicAiConfig() {
    const { apiKey, botToken, ...rest } = aiConfig;
    return {
        ...rest,
        apiKeySet: Boolean(apiKey), apiKeyMasked: maskSecret(apiKey),
        botTokenSet: Boolean(botToken), botTokenMasked: maskSecret(botToken),
    };
}

const clampNum = (v, min, max, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};

/** Слить входящий конфиг (из интерфейса) в текущий. Пустые секреты = «оставить как есть». */
function mergeAiConfig(incoming = {}) {
    const src = incoming || {};
    const next = { ...aiConfig };
    const str = (key, max) => {
        if (typeof src[key] === 'string') next[key] = src[key].trim().slice(0, max);
    };
    if (typeof src.provider === 'string' && PROVIDER_PRESETS[src.provider]) next.provider = src.provider;
    str('baseUrl', 300); str('model', 120); str('persona', 2000); str('contextText', 6000); str('stopWords', 500);
    if (typeof src.temperature !== 'undefined') next.temperature = clampNum(src.temperature, 0, 2, 0.7);
    if (typeof src.autoIntervalSec !== 'undefined') next.autoIntervalSec = Math.round(clampNum(src.autoIntervalSec, 60, 1800, 300));
    if (typeof src.silenceSec !== 'undefined') next.silenceSec = Math.round(clampNum(src.silenceSec, 30, 1800, 180));
    for (const k of ['allowLinks', 'autoComment', 'answerMentions', 'welcome', 'onlyWhenLive']) {
        if (typeof src[k] === 'boolean') next[k] = src[k];
    }
    // Бот и канал — логины Twitch
    if (typeof src.botUsername === 'string') {
        const v = src.botUsername.trim().toLowerCase().replace(/^@/, '');
        if (v && !/^[a-z0-9_]{3,25}$/.test(v)) throw new Error('Ник бота: 3–25 символов, только латиница/цифры/_');
        next.botUsername = v;
    }
    if (typeof src.channel === 'string') {
        const v = src.channel.trim().toLowerCase().replace(/^[@#]/, '');
        if (v && !/^[a-z0-9_]{3,25}$/.test(v)) throw new Error('Канал: 3–25 символов, только латиница/цифры/_');
        next.channel = v;
    }
    // Секреты: пустая строка не затирает сохранённые; явный clear* — затирает
    if (src.clearApiKey === true) next.apiKey = '';
    else if (typeof src.apiKey === 'string' && src.apiKey.trim()) next.apiKey = src.apiKey.trim();
    if (src.clearBotToken === true) next.botToken = '';
    else if (typeof src.botToken === 'string' && src.botToken.trim()) next.botToken = src.botToken.trim().replace(/^oauth:/i, 'oauth:');
    if (next.baseUrl) validateBaseUrl(next.baseUrl); // https, http — только localhost
    return next;
}

const aiLogs = [];
function aiLog(level, message) {
    const entry = { ts: new Date().toISOString(), level, message: String(message).slice(0, 600) };
    aiLogs.push(entry);
    if (aiLogs.length > 200) aiLogs.shift();
    console.log(`[AI:${level}] ${message}`);
}

const aiBot = new AiChatBot({
    getConfig: () => aiConfig,
    getChannel: (login) => getChannelData(login),
    log: aiLog,
});

function aiConfiguredInfo() {
    const preset = PROVIDER_PRESETS[aiConfig.provider] || PROVIDER_PRESETS.openai;
    const aiReady = Boolean(aiConfig.model) && (!preset.keyRequired || Boolean(aiConfig.apiKey) || /localhost|127\.0\.0\.1/.test(aiConfig.baseUrl || ''));
    return {
        aiReady,
        provider: aiConfig.provider,
        model: aiConfig.model,
        twitchBotReady: Boolean(aiConfig.botUsername && aiConfig.botToken),
        helixConfigured: Boolean(CLIENT_ID && CLIENT_SECRET),
    };
}

async function readAiBody(req, res) {
    try { return await readBody(req); }
    catch (e) { sendJson(res, 400, { error: e.message }); return null; }
}

async function handleAiConfigPost(req, res) {
    const body = await readAiBody(req, res); if (!body) return;
    try {
        aiConfig = mergeAiConfig(body.config || body);
        saveAiConfig();
        aiLog('info', `Настройки ИИ сохранены (провайдер ${aiConfig.provider}, модель ${aiConfig.model})`);
        return sendJson(res, 200, { ok: true, config: publicAiConfig(), configured: aiConfiguredInfo() });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
}

async function handleAiTest(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    let cfg;
    try { cfg = mergeAiConfig(body.config || {}); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
    try {
        const reply = await aiChat(cfg, [
            { role: 'system', content: 'Ты ИИ-ассистент Twitch-канала. Отвечай одной короткой фразой на русском.' },
            { role: 'user', content: 'Связь работает? Ответь: да, я на связи, и укажи свою модель, если знаешь.' },
        ]);
        return sendJson(res, 200, { ok: true, reply: String(reply).slice(0, 600), provider: cfg.provider, model: cfg.model });
    } catch (e) {
        return sendJson(res, 502, { error: `ИИ не ответил: ${e.message}` });
    }
}

async function handleAiPreview(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        const cfg = mergeAiConfig(body.config || {});
        const text = await aiBot.preview(cfg, {
            type: ['answer', 'summary', 'welcome'].includes(body.type) ? body.type : 'comment',
            user: String(body.user || 'зритель').slice(0, 40),
            question: String(body.question || 'Когда следующий стрим?').slice(0, 500),
        });
        if (!text) return sendJson(res, 200, { ok: true, text: null, note: 'Модель вернула пустой текст или он попал под стоп-слова — в чат такое не уйдёт.' });
        return sendJson(res, 200, { ok: true, text, sent: false });
    } catch (e) { return sendJson(res, 502, { error: `ИИ не ответил: ${e.message}` }); }
}

async function handleAiStart(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        if (body.config) { aiConfig = mergeAiConfig(body.config); saveAiConfig(); }
        if (!aiConfig.channel && aiBot.channelLogin) aiConfig.channel = aiBot.channelLogin;
        await aiBot.start();
        return sendJson(res, 200, { ok: true, bot: aiBot.status, configured: aiConfiguredInfo() });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
}

function handleAiStop(req, res) {
    aiBot.stop();
    return sendJson(res, 200, { ok: true, bot: aiBot.status });
}

async function handleAiSummarize(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        const cfg = mergeAiConfig(body.config || {});
        const send = body.send === true && aiBot.status.state === 'running';
        let text;
        if (send) text = await aiBot.aiSay(cfg, { type: 'summary' }, 'сводка чата по кнопке');
        else text = await aiBot.preview(cfg, { type: 'summary' });
        return sendJson(res, 200, { ok: true, text, sent: send });
    } catch (e) { return sendJson(res, 502, { error: `ИИ не ответил: ${e.message}` }); }
}

async function handleAiValidateTwitch(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    let cfg;
    try { cfg = mergeAiConfig(body.config || {}); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
    const token = String(cfg.botToken || '').trim().replace(/^oauth:/i, '');
    if (!token) return sendJson(res, 400, { error: 'Сначала укажите OAuth-токен бота или подключите бота через OAuth-кнопку' });
    try {
        const r = await fetch('https://id.twitch.tv/oauth2/validate', {
            headers: { Authorization: `OAuth ${token}` },
            signal: AbortSignal.timeout(10000),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) return sendJson(res, 400, { error: `Токен недействителен (${r.status}): ${data.message || 'проверьте токен и scope chat:read/chat:edit'}` });
        return sendJson(res, 200, { ok: true, login: data.login, scopes: data.scopes || [], expiresInSec: data.expires_in ?? null });
    } catch (e) { return sendJson(res, 502, { error: `Не удалось проверить токен: ${e.message}` }); }
}

// --- OAuth-подключение Twitch-бота (нужен TWITCH_CLIENT_ID/SECRET в .env) ---
const oauthStates = new Map();
function handleAiOAuthStart(req, res, url) {
    if (!CLIENT_ID || !CLIENT_SECRET) {
        return sendJson(res, 400, { error: 'OAuth требует TWITCH_CLIENT_ID и TWITCH_CLIENT_SECRET в twitch-growth/.env (см. README, раздел про ИИ). Либо вставьте токен бота вручную.' });
    }
    const host = req.headers.host || `localhost:${PORT}`;
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const redirectUri = `${proto}://${host}/api/ai/oauth/callback`;
    const state = crypto.randomBytes(18).toString('hex');
    oauthStates.set(state, { redirectUri, expires: Date.now() + 10 * 60 * 1000 });
    for (const [k, v] of oauthStates) if (v.expires < Date.now()) oauthStates.delete(k);
    const u = new URL('https://id.twitch.tv/oauth2/authorize');
    u.searchParams.set('client_id', CLIENT_ID);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', 'chat:read chat:edit');
    u.searchParams.set('state', state);
    u.searchParams.set('force_verify', 'true');
    return sendJson(res, 200, { url: u.toString(), redirectUri });
}

async function handleAiOAuthCallback(req, res, url) {
    const fail = (msg) => {
        aiLog('error', `OAuth бота: ${msg}`);
        res.writeHead(302, { Location: `/?ai_oauth=error#ai` });
        res.end();
    };
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (url.searchParams.get('error')) return fail(String(url.searchParams.get('error')));
    const saved = state && oauthStates.get(state);
    if (!code || !saved || saved.expires < Date.now()) return fail('state/code недействителен или истёк — начните подключение заново');
    oauthStates.delete(state);
    try {
        const r = await fetch('https://id.twitch.tv/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
                code, grant_type: 'authorization_code', redirect_uri: saved.redirectUri,
            }),
            signal: AbortSignal.timeout(15000),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.access_token) return fail(`обмен кода на токен не удался (${r.status})`);
        aiConfig = mergeAiConfig({ botToken: data.access_token });
        // Узнаём логин бота, чтобы подставить botUsername автоматически
        try {
            const v = await fetch('https://id.twitch.tv/oauth2/validate', {
                headers: { Authorization: `OAuth ${data.access_token}` },
                signal: AbortSignal.timeout(10000),
            });
            const vd = await v.json().catch(() => ({}));
            if (vd.login) aiConfig = mergeAiConfig({ botUsername: vd.login });
        } catch {}
        saveAiConfig();
        aiLog('ok', `Twitch-бот подключён через OAuth (аккаунт: ${aiConfig.botUsername || 'неизвестен'})`);
        res.writeHead(302, { Location: '/?ai_oauth=ok#ai' });
        res.end();
    } catch (e) { return fail(e.message); }
}

// ---------- статика ----------
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!filePath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403); return res.end('Forbidden');
    }
    fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
        res.end(data);
    });
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    try {
        if (req.method === 'GET' && url.pathname === '/api/health') {
            return sendJson(res, 200, { ok: true, helixConfigured: Boolean(CLIENT_ID), ai: aiConfiguredInfo(), bot: aiBot.status.state, time: new Date().toISOString() });
        }
        if (req.method === 'GET' && url.pathname === '/api/channel') return handleChannel(req, res, url);
        if (req.method === 'GET' && url.pathname === '/api/category') return handleCategory(req, res, url);
        if (req.method === 'POST' && url.pathname === '/api/announce') return handleAnnounce(req, res);
        // ИИ-ассистент
        if (req.method === 'GET' && url.pathname === '/api/ai/status') {
            return sendJson(res, 200, { bot: aiBot.status, config: publicAiConfig(), configured: aiConfiguredInfo(), providers: Object.fromEntries(Object.entries(PROVIDER_PRESETS).map(([k, v]) => [k, { label: v.label, baseUrl: v.baseUrl, model: v.model, keyRequired: v.keyRequired, keyHint: v.keyHint }])) });
        }
        if (req.method === 'GET' && url.pathname === '/api/ai/config') return sendJson(res, 200, { config: publicAiConfig(), configured: aiConfiguredInfo() });
        if (req.method === 'POST' && url.pathname === '/api/ai/config') return handleAiConfigPost(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/test') return handleAiTest(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/preview') return handleAiPreview(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/start') return handleAiStart(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/stop') return handleAiStop(req, res);
        if (req.method === 'GET' && url.pathname === '/api/ai/logs') return sendJson(res, 200, { logs: aiLogs.slice(-100), bot: aiBot.status });
        if (req.method === 'POST' && url.pathname === '/api/ai/transcript') {
            const body = (await readBody(req).catch(() => ({}))) || {};
            aiBot.addTranscript(String(body.text || ''));
            return sendJson(res, 200, { ok: true, transcriptLines: aiBot.transcript.length });
        }
        if (req.method === 'POST' && url.pathname === '/api/ai/summarize') return handleAiSummarize(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/validate-twitch') return handleAiValidateTwitch(req, res);
        if (req.method === 'GET' && url.pathname === '/api/ai/oauth/start') return handleAiOAuthStart(req, res, url);
        if (req.method === 'GET' && url.pathname === '/api/ai/oauth/callback') return handleAiOAuthCallback(req, res, url);
        if (req.method === 'GET') return serveStatic(req, res, url.pathname);
        res.writeHead(405); res.end('Method Not Allowed');
    } catch (e) {
        sendJson(res, 500, { error: e.message });
    }
});

if (require.main === module) {
    server.listen(PORT, HOST, () => {
        console.log(`🎬 Twitch Growth запущен: http://localhost:${PORT}`);
        console.log(CLIENT_ID
            ? '   Helix API подключён ✅'
            : '   Helix не настроен — данные канала через decapi.me, офлайн — демо. Как подключить API: см. twitch-growth/README.md');
    });
}

module.exports = { server, demoChannel, buildAnnouncement, getChannelData, aiBot };
