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
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { PROVIDER_PRESETS, aiChat, transcribeAudio, validateBaseUrl } = require('./ai');
const { AiChatBot, fetchStreamFrame } = require('./bot');

const PORT = process.env.PORT || 3100;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
// Сборка в один исполняемый файл: pkg (process.pkg) или Node SEA (.exe через postject)
let nodeSea = null;
try { nodeSea = require('node:sea'); } catch { /* старый Node без node:sea */ }
const IS_SEA = Boolean(nodeSea && typeof nodeSea.isSea === 'function' && nodeSea.isSea());
// В собранном .exe (pkg) __dirname — read-only снапшот внутри файла.
// Писать настройки можно только рядом с exe (или в TWITCH_GROWTH_DATA_DIR,
// а если и там нельзя — во временную папку пользователя).
function pickDataDir() {
    const candidates = [
        process.env.TWITCH_GROWTH_DATA_DIR,
        (process.pkg || IS_SEA) ? path.dirname(process.execPath) : __dirname,
    ].filter(Boolean);
    for (const dir of candidates) {
        try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); return dir; } catch { /* следующая */ }
    }
    const fallback = path.join(os.tmpdir(), 'twitch-growth');
    try { fs.mkdirSync(fallback, { recursive: true }); } catch {}
    return fallback;
}
const DATA_DIR = pickDataDir();
const IS_PACKAGED_EXE = Boolean(process.pkg) || IS_SEA;

// ---------- мини-загрузчик .env (без зависимостей) ----------
(function loadEnvFile() {
    // В exe .env лежит рядом с .exe (DATA_DIR), при запуске через node — рядом с server.js
    const candidates = [path.join(DATA_DIR, '.env'), path.join(__dirname, '.env')];
    const envPath = candidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
    if (!envPath) return;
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

function readBody(req, maxBytes = 64 * 1024) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', (chunk) => {
            data += chunk;
            if (data.length > maxBytes) reject(new Error('Тело запроса слишком большое'));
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

function extError(message, status = 502) {
    const e = new Error(message);
    e.status = status;
    return e;
}

/** Отправить готовый текст анонса в Discord/Telegram стримера (используется и кампанией «Разгон до 30»). */
async function sendExternalAnnouncement({ platform, login, title, game, whenText, textOverride, webhookUrl, botToken, chatId }) {
    const { text, link } = textOverride
        ? { text: String(textOverride).slice(0, 1900), link: `https://twitch.tv/${login}` }
        : buildAnnouncement({ login, title, game, whenText });
    const plat = String(platform || '').toLowerCase();
    if (plat === 'discord') {
        const urlStr = String(webhookUrl || process.env.DISCORD_WEBHOOK_URL || '');
        let u;
        try { u = new URL(urlStr); } catch { throw extError('Неверный Discord webhook URL', 400); }
        if (!/(^|\.)discord(app)?\.com$/.test(u.hostname) || !u.pathname.startsWith('/api/webhooks/')) {
            throw extError('Webhook должен быть вида discord.com/api/webhooks/...', 400);
        }
        const r = await fetch(urlStr, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: text }),
            signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) throw extError(`Discord вернул ${r.status}`);
        return { link, sent: 'discord' };
    }
    if (plat === 'telegram') {
        const token = String(botToken || process.env.TELEGRAM_BOT_TOKEN || '');
        const chat = String(chatId || process.env.TELEGRAM_CHAT_ID || '');
        if (!token || !chat || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
            throw extError('Укажите токен бота и chat_id (см. README) или задайте TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID в .env', 400);
        }
        const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: false }),
            signal: AbortSignal.timeout(10000),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.ok) throw extError(`Telegram: ${data.description || r.status}`);
        return { link, sent: 'telegram' };
    }
    throw extError('platform должна быть discord или telegram', 400);
}

async function handleAnnounce(req, res) {
    let body;
    try { body = await readBody(req); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }

    const login = String(body.login || '').trim().replace(/^@/, '');
    if (!LOGIN_RE.test(login)) return sendJson(res, 400, { error: 'Укажите ник канала' });
    try {
        const { link, sent } = await sendExternalAnnouncement({
            platform: body.platform,
            login,
            title: String(body.title || '').slice(0, 200),
            game: String(body.game || '').slice(0, 80),
            whenText: String(body.whenText || '').slice(0, 120),
            webhookUrl: body.webhookUrl,
            botToken: body.botToken,
            chatId: body.chatId,
        });
        return sendJson(res, 200, { ok: true, sent, link });
    } catch (e) {
        return sendJson(res, e.status || 502, { error: e.message.startsWith('fetch') ? `Не удалось отправить: ${e.message}` : e.message });
    }
}

// ---------- ИИ-ассистент: конфиг, маршруты, OAuth бота ----------
const AI_CONFIG_FILE = path.join(DATA_DIR, 'ai-config.json');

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
        aiEnabled: true, // false = бот работает по шаблонам без ИИ и без API-ключа (noai.js)
        emptyMode: false, // true = пустой бот: просто присутствует в чате и ничего не пишет 👻
        anonymous: false, // true = анонимный justinfan-слушатель без токена (невидимо, только читает) 🕵️
        autoComment: true,
        answerMentions: true,
        welcome: false,
        onlyWhenLive: true,
        autoIntervalSec: 300,
        silenceSec: 180,
        // зрение: комментировать кадры стрима (нужна мультимодальная модель)
        visionEnabled: false,
        visionIntervalSec: 120,
        // слух: распознавание речи (Whisper-совместимый STT; значения можно переопределить глобально в блоке 9)
        sttBaseUrl: process.env.AI_STT_BASE_URL || '',
        sttModel: process.env.AI_STT_MODEL || 'whisper-1',
        sttApiKey: process.env.AI_STT_API_KEY || '',
        // поля слота команды (до 10 ИИ-аккаунтов)
        id: 'main',
        label: 'Основной',
        role: 'commentator',
        enabled: true,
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
        saveTeamState(); // ai-bots.json (все слоты команды) — те же права 0600
    } catch (e) {
        throw new Error(`Не удалось сохранить ai-config.json: ${e.message}`);
    }
}

function maskSecret(v) { return v ? '••••' + String(v).slice(-4) : ''; }

function publicAiConfig(cfg = aiConfig) {
    const { apiKey, botToken, sttApiKey, ...rest } = cfg || {};
    return {
        ...rest,
        apiKeySet: Boolean(apiKey), apiKeyMasked: maskSecret(apiKey),
        botTokenSet: Boolean(botToken), botTokenMasked: maskSecret(botToken),
        sttApiKeySet: Boolean(sttApiKey), sttApiKeyMasked: maskSecret(sttApiKey),
    };
}

const clampNum = (v, min, max, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};

const AI_ROLES = ['commentator', 'moderator', 'faq', 'analyst', 'listener', 'hype', 'custom'];

/** Слить входящий конфиг (из интерфейса) в базовый (по умолчанию — главный). Пустые секреты = «оставить как есть». */
/** Из ссылки на стрим (https://www.twitch.tv/ник, m.twitch.tv/ник, twitch.tv/ник) или
 *  просто ника — логин канала. Служебные пути twitch.tv (videos, clips…) — не канал → ''. */
const TWITCH_RESERVED_PATHS = new Set(['videos', 'clips', 'directory', 'p', 'login', 'signup', 'settings', 'dashboard', 'downloads', 'jobs', 'music', 'following', 'inventory', 'wallet', 'prime', 'subs', 'bits']);
function parseChannelLogin(input) {
    let v = String(input || '').trim().toLowerCase();
    if (!v) return '';
    v = v.replace(/^https?:\/\//, '').replace(/^(?:www\.|m\.)/, '');
    if (v.startsWith('twitch.tv/')) v = v.slice('twitch.tv/'.length);
    v = v.split(/[/?#\s]/)[0].replace(/^[@#]/, '');
    if (!v || TWITCH_RESERVED_PATHS.has(v)) return '';
    return v;
}

function mergeAiConfig(incoming = {}, base = aiConfig) {
    const src = incoming || {};
    const next = { ...(base || aiConfig) };
    const str = (key, max) => {
        if (typeof src[key] === 'string') next[key] = src[key].trim().slice(0, max);
    };
    if (typeof src.provider === 'string' && PROVIDER_PRESETS[src.provider]) next.provider = src.provider;
    str('baseUrl', 300); str('model', 120); str('persona', 2000); str('contextText', 6000); str('stopWords', 500);
    str('sttBaseUrl', 300); str('sttModel', 120); str('label', 60);
    if (typeof src.role === 'string' && AI_ROLES.includes(src.role)) next.role = src.role;
    if (typeof src.enabled === 'boolean') next.enabled = src.enabled;
    if (typeof src.temperature !== 'undefined') next.temperature = clampNum(src.temperature, 0, 2, 0.7);
    if (typeof src.autoIntervalSec !== 'undefined') next.autoIntervalSec = Math.round(clampNum(src.autoIntervalSec, 60, 1800, 300));
    if (typeof src.silenceSec !== 'undefined') next.silenceSec = Math.round(clampNum(src.silenceSec, 30, 1800, 180));
    if (typeof src.visionIntervalSec !== 'undefined') next.visionIntervalSec = Math.round(clampNum(src.visionIntervalSec, 30, 900, 120));
    for (const k of ['allowLinks', 'autoComment', 'answerMentions', 'welcome', 'onlyWhenLive', 'visionEnabled', 'aiEnabled', 'emptyMode', 'anonymous']) {
        if (typeof src[k] === 'boolean') next[k] = src[k];
    }
    // Бот и канал — логины Twitch
    if (typeof src.botUsername === 'string') {
        const v = src.botUsername.trim().toLowerCase().replace(/^@/, '');
        if (v && !/^[a-z0-9_]{3,25}$/.test(v)) throw new Error('Ник бота: 3–25 символов, только латиница/цифры/_');
        next.botUsername = v;
    }
    if (typeof src.channel === 'string') {
        const v = parseChannelLogin(src.channel);
        if (v && !/^[a-z0-9_]{3,25}$/.test(v)) throw new Error('Канал: ссылка на стрим (twitch.tv/ник) или ник 3–25 символов, только латиница/цифры/_');
        next.channel = v || next.channel;
    }
    // Секреты: пустая строка не затирает сохранённые; явный clear* — затирает
    if (src.clearApiKey === true) next.apiKey = '';
    else if (typeof src.apiKey === 'string' && src.apiKey.trim()) next.apiKey = src.apiKey.trim();
    if (src.clearBotToken === true) next.botToken = '';
    else if (typeof src.botToken === 'string' && src.botToken.trim()) next.botToken = src.botToken.trim().replace(/^oauth:/i, 'oauth:');
    if (src.clearSttApiKey === true) next.sttApiKey = '';
    else if (typeof src.sttApiKey === 'string' && src.sttApiKey.trim()) next.sttApiKey = src.sttApiKey.trim();
    if (next.baseUrl) validateBaseUrl(next.baseUrl); // https, http — только localhost
    if (next.sttBaseUrl) validateBaseUrl(next.sttBaseUrl);
    return next;
}

const aiLogs = [];
function aiLog(level, message) {
    const entry = { ts: new Date().toISOString(), level, message: String(message).slice(0, 600) };
    aiLogs.push(entry);
    if (aiLogs.length > 200) aiLogs.shift();
    console.log(`[AI:${level}] ${message}`);
}

// ---------- Команда до 10 ИИ-аккаунтов ----------
// Слоты хранятся в ai-bots.json (0600, в git не попадает). Слот №1 — он же
// «главный» конфиг выше (ai-config.json) для совместимости со старым блоком 8.
// Все боты делят teamShared: очередь отправки, глобальный интервал между
// сообщениями ЛЮБОГО бота, последний кадр стрима, общий транскрипт слуха.
const AI_BOTS_FILE = path.join(DATA_DIR, 'ai-bots.json');
const MAX_AI_SLOTS = 10;

function defaultTeamGlobal() {
    return {
        intervalSec: 45,          // минимум между сообщениями любых ботов команды
        visionEnabled: false,     // мастер-выключатель зрения (у слота ещё нужен visionEnabled)
        hearAutoReact: false,     // реагировать комментарием на новые реплики стримера
        sttBaseUrl: process.env.AI_STT_BASE_URL || '',
        sttModel: process.env.AI_STT_MODEL || 'whisper-1',
        sttApiKey: process.env.AI_STT_API_KEY || '',
    };
}

function loadTeamState() {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(AI_BOTS_FILE, 'utf8')); } catch { /* ещё не создавался */ }
    if (saved && Array.isArray(saved.slots) && saved.slots.length) {
        const slots = saved.slots.slice(0, MAX_AI_SLOTS).map((s, i) => ({
            ...defaultAiConfig(), ...(s || {}),
            id: String((s && s.id) || ('slot' + (i + 1))).slice(0, 30),
            label: String((s && s.label) || ('ИИ-' + (i + 1))).slice(0, 60),
            role: AI_ROLES.includes(s && s.role) ? s.role : 'commentator',
            enabled: !s || s.enabled !== false,
            apiKey: (s && s.apiKey) || '',
            botToken: (s && s.botToken) || '',
        }));
        return { slots, global: { ...defaultTeamGlobal(), ...(saved.global || {}) } };
    }
    if (!aiConfig.id) aiConfig.id = 'main';
    if (!aiConfig.label) aiConfig.label = 'Основной';
    return { slots: [aiConfig], global: defaultTeamGlobal() };
}

let teamState = loadTeamState();
aiConfig = teamState.slots[0];

function saveTeamState() {
    try {
        fs.writeFileSync(AI_BOTS_FILE, JSON.stringify(teamState, null, 2), { mode: 0o600 });
        try { fs.chmodSync(AI_BOTS_FILE, 0o600); } catch {}
    } catch { /* saveAiConfig выше уже покажет ошибку записи основного файла */ }
}

function syncMainSlot() {
    const idx = teamState.slots.findIndex((s) => s.id === aiConfig.id);
    if (idx >= 0) teamState.slots[idx] = aiConfig;
    else teamState.slots[0] = aiConfig;
}

const teamShared = {
    frame: null,
    transcript: [],
    welcomed: new Set(),
    botUsernames: new Set(),
    introClaimed: null,
    lastGlobalSentAt: 0,
    lastVisionHash: '',
    queue: Promise.resolve(),
    getGlobal: () => teamState.global,
};

function syncSharedBotUsernames() {
    teamShared.botUsernames = new Set(teamState.slots.map((s) => (s.botUsername || '').toLowerCase()).filter(Boolean));
}
syncSharedBotUsernames();

function slotById(id) { return teamState.slots.find((s) => s.id === id) || null; }

const botInstances = new Map();
function ensureBot(slotOrId) {
    const slot = typeof slotOrId === 'string' ? slotById(slotOrId) : slotOrId;
    const target = slot || teamState.slots[0];
    let bot = botInstances.get(target.id);
    if (!bot) {
        bot = new AiChatBot({
            getConfig: () => slotById(target.id) || target,
            getChannel: (login) => getChannelData(login),
            log: (level, message) => aiLog(level, `[${(slotById(target.id) || target).label || target.id}] ${message}`),
            shared: teamShared,
            label: target.label,
        });
        botInstances.set(target.id, bot);
    }
    bot.label = target.label || bot.label;
    if (teamShared.frame) bot.frame = teamShared.frame;
    return bot;
}
function mainBot() { return ensureBot(teamState.slots[0]); }
// Совместимость со старыми маршрутами блока 8
const aiBot = mainBot();

function addTranscriptGlobal(text) {
    const t = String(text || '').trim().slice(0, 500);
    if (!t) return null;
    const entry = { text: t, ts: Date.now() };
    teamShared.transcript.push(entry);
    if (teamShared.transcript.length > 40) teamShared.transcript.shift();
    for (const bot of botInstances.values()) bot.addTranscript(t);
    return entry;
}

function frameInfo() {
    const f = teamShared.frame;
    if (!f) return null;
    return { source: f.source || 'кадр', ts: f.ts || null, hash: f.hash || '', mimeType: f.mimeType || 'image/jpeg' };
}

function publicTeamGlobal() {
    const { sttApiKey, ...rest } = teamState.global;
    return { ...rest, sttApiKeySet: Boolean(sttApiKey), sttApiKeyMasked: maskSecret(sttApiKey) };
}

function runningBots() {
    return teamState.slots
        .map((s) => ({ slot: s, bot: ensureBot(s) }))
        .filter(({ bot }) => bot.status.state === 'running');
}
let hearRoundRobin = 0;
function pickRunningBot(preferredId) {
    // Пустые боты ничего не пишут — реакции на слух и сводки отдают говорящим ботам
    const running = runningBots().filter(({ slot }) => slot.emptyMode !== true);
    if (!running.length) return null;
    if (preferredId) {
        const found = running.find(({ slot }) => slot.id === preferredId);
        if (found) return found;
    }
    if (running.length === 1) return running[0];
    hearRoundRobin = (hearRoundRobin + 1) % running.length;
    return running[hearRoundRobin];
}

/** Сохранить слоты+глобал из тела запроса (используется config/start-all). */
function saveTeamFromBody(body = {}) {
    const incomingSlots = Array.isArray(body.slots) ? body.slots : null;
    if (incomingSlots) {
        if (incomingSlots.length > MAX_AI_SLOTS) throw new Error(`Максимум ${MAX_AI_SLOTS} ИИ-аккаунтов`);
        if (!incomingSlots.length) throw new Error('Нужен хотя бы один слот');
        const seenUsernames = new Set();
        const newSlots = incomingSlots.map((inc, i) => {
            const id = String((inc && inc.id) || ('slot' + (i + 1))).slice(0, 30);
            const base = slotById(id) || defaultAiConfig();
            const merged = mergeAiConfig(inc || {}, base);
            merged.id = id;
            merged.label = String((inc && inc.label) || base.label || ('ИИ-' + (i + 1))).trim().slice(0, 60) || ('ИИ-' + (i + 1));
            if (typeof (inc && inc.enabled) === 'boolean') merged.enabled = inc.enabled;
            const uname = (merged.botUsername || '').toLowerCase();
            if (uname) {
                if (seenUsernames.has(uname)) throw new Error(`Дублирующийся ник бота «${uname}»: у каждого из 10 аккаунтов должен быть свой Twitch-аккаунт`);
                seenUsernames.add(uname);
            }
            return merged;
        });
        // Останавливаем ботов удалённых слотов
        for (const old of teamState.slots) {
            if (!newSlots.some((s) => s.id === old.id)) { try { ensureBot(old).stop(); } catch {} botInstances.delete(old.id); }
        }
        teamState = { ...teamState, slots: newSlots };
        aiConfig = teamState.slots[0];
    }
    if (body.global && typeof body.global === 'object') {
        const g = { ...teamState.global };
        const src = body.global;
        if (typeof src.intervalSec !== 'undefined') g.intervalSec = Math.round(clampNum(src.intervalSec, 15, 600, 45));
        if (typeof src.visionEnabled === 'boolean') g.visionEnabled = src.visionEnabled;
        if (typeof src.hearAutoReact === 'boolean') g.hearAutoReact = src.hearAutoReact;
        if (typeof src.sttBaseUrl === 'string') g.sttBaseUrl = src.sttBaseUrl.trim().slice(0, 300);
        if (typeof src.sttModel === 'string') g.sttModel = src.sttModel.trim().slice(0, 120);
        if (src.clearSttApiKey === true) g.sttApiKey = '';
        else if (typeof src.sttApiKey === 'string' && src.sttApiKey.trim()) g.sttApiKey = src.sttApiKey.trim();
        if (g.sttBaseUrl) validateBaseUrl(g.sttBaseUrl);
        teamState = { ...teamState, global: g };
    }
    syncSharedBotUsernames();
    saveAiConfig();
}

function upsertSlot(incoming) {
    const id = String((incoming && incoming.id) || '').slice(0, 30) || ('slot' + (teamState.slots.length + 1));
    const base = slotById(id) || defaultAiConfig();
    const merged = mergeAiConfig(incoming || {}, base);
    merged.id = id;
    if (incoming && typeof incoming.label === 'string' && incoming.label.trim()) merged.label = incoming.label.trim().slice(0, 60);
    if (incoming && typeof incoming.enabled === 'boolean') merged.enabled = incoming.enabled;
    const idx = teamState.slots.findIndex((s) => s.id === id);
    if (idx >= 0) teamState.slots[idx] = merged; else teamState.slots.push(merged);
    if (merged.id === teamState.slots[0].id) aiConfig = merged;
    syncSharedBotUsernames();
    saveAiConfig();
    return merged;
}

function aiConfiguredInfo() {
    const preset = PROVIDER_PRESETS[aiConfig.provider] || PROVIDER_PRESETS.openai;
    const aiReady = Boolean(aiConfig.model) && (!preset.keyRequired || Boolean(aiConfig.apiKey) || /localhost|127\.0\.0\.1/.test(aiConfig.baseUrl || ''));
    return {
        aiReady,
        aiEnabled: aiConfig.aiEnabled !== false,
        emptyMode: aiConfig.emptyMode === true,
        anonymous: aiConfig.anonymous === true,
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
        syncMainSlot();
        syncSharedBotUsernames();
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
        const text = await mainBot().preview(cfg, {
            type: ['answer', 'summary', 'welcome'].includes(body.type) ? body.type : 'comment',
            user: String(body.user || 'зритель').slice(0, 40),
            question: String(body.question || 'Когда следующий стрим?').slice(0, 500),
        });
        if (!text) return sendJson(res, 200, { ok: true, text: null, note: cfg.emptyMode === true ? 'Пустой бот 👻: подключён и молчит — генерировать нечего, в чат ничего не уйдёт.' : 'Модель вернула пустой текст или он попал под стоп-слова — в чат такое не уйдёт.' });
        return sendJson(res, 200, { ok: true, text, sent: false });
    } catch (e) { return sendJson(res, 502, { error: `ИИ не ответил: ${e.message}` }); }
}

async function handleAiStart(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        if (body.config) { aiConfig = mergeAiConfig(body.config); saveAiConfig(); }
        if (!aiConfig.channel && mainBot().channelLogin) aiConfig.channel = mainBot().channelLogin;
        await mainBot().start();
        return sendJson(res, 200, { ok: true, bot: mainBot().status, configured: aiConfiguredInfo() });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
}

function handleAiStop(req, res) {
    mainBot().stop();
    return sendJson(res, 200, { ok: true, bot: mainBot().status });
}

async function handleAiSummarize(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        const cfg = mergeAiConfig(body.config || {});
        const picked = pickRunningBot();
        const send = body.send === true && Boolean(picked);
        let text;
        if (send) text = await picked.bot.aiSay(picked.slot, { type: 'summary', force: true }, 'сводка чата по кнопке');
        else text = await mainBot().preview(cfg, { type: 'summary' });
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

// ---------- Команда / зрение / слух: маршруты ----------
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Список наших ботов, видимых в чате Twitch (для панели «под трансляцией»).
 *  Видимость в списке «Пользователи в чате» — да, но зрители это не наши зрители:
 *  countsAsViewer и viewbotting всегда false — боты подключены только к IRC-чату,
 *  видео не смотрят и просмотры не имитируют. */
function presenceList() {
    return teamState.slots.map((slot) => {
        const st = ensureBot(slot).status;
        return {
            id: slot.id,
            label: slot.label || '',
            botUsername: st.botUsername || slot.botUsername || '',
            state: st.state,
            mode: st.mode || 'ai',
            inChatList: Boolean(st.presence && st.presence.inChatList),
            anonymous: Boolean(st.anonymous),
            countsAsViewer: false,
            viewbotting: false,
            messagesSent: st.messagesSent || 0,
            startedAt: st.startedAt || null,
        };
    }).filter((p) => p.botUsername || p.state === 'running' || p.state === 'starting');
}

function teamPayload() {
    return {
        slots: teamState.slots.map((s) => publicAiConfig(s)),
        global: publicTeamGlobal(),
        maxSlots: MAX_AI_SLOTS,
        statuses: teamState.slots.map((s) => ({ id: s.id, ...ensureBot(s).status })),
        presence: presenceList(),
        frame: frameInfo(),
        transcript: teamShared.transcript.slice(-10),
    };
}

function handleTeamGet(req, res) { return sendJson(res, 200, teamPayload()); }

function handleTeamStatus(req, res) {
    return sendJson(res, 200, {
        statuses: teamState.slots.map((s) => ({ id: s.id, label: s.label, ...ensureBot(s).status })),
        presence: presenceList(),
        frame: frameInfo(),
        transcript: teamShared.transcript.slice(-10),
        global: publicTeamGlobal(),
        runningCount: runningBots().length,
    });
}

async function handleTeamConfigPost(req, res) {
    const body = await readAiBody(req, res); if (!body) return;
    try {
        saveTeamFromBody(body);
        aiLog('info', `Команда ИИ сохранена: ${teamState.slots.length} слот(ов), глобальный интервал ${teamState.global.intervalSec} сек`);
        return sendJson(res, 200, { ok: true, ...teamPayload() });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
}

function assertTransparentBotName(slot) {
    if (slot.anonymous) return; // justinfan-слушатель: аккаунта нет, ник случайный, в чате невидим
    const u = slot.botUsername || '';
    if (u && !/bot|ai|helper|ассист/i.test(u)) {
        throw new Error(`Ник бота «${u}» не содержит bot/ai: зрители должны понимать, что это ИИ. Назовите аккаунт, например, ${slot.channel || 'канал'}_ai`);
    }
}

async function handleTeamStart(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        let slot;
        if (body.slot) slot = upsertSlot(body.slot);
        else {
            slot = slotById(String(body.id || '')) || teamState.slots[0];
            if (!slot) throw new Error('Слот не найден');
        }
        if (teamState.slots.length > 1) assertTransparentBotName(slot);
        await ensureBot(slot).start();
        return sendJson(res, 200, { ok: true, id: slot.id, bot: ensureBot(slot).status });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
}

async function handleTeamStartAll(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try { if (body.slots || body.global) saveTeamFromBody(body); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
    const results = [];
    const enabled = teamState.slots.filter((s) => s.enabled !== false);
    for (const slot of enabled) {
        try {
            if (teamState.slots.length > 1) assertTransparentBotName(slot);
            await ensureBot(slot).start();
            results.push({ id: slot.id, label: slot.label, ok: true });
            aiLog('ok', `Запущен слот «${slot.label}» (${results.length} из ${enabled.length})`);
        } catch (e) {
            results.push({ id: slot.id, label: slot.label, ok: false, error: e.message });
            aiLog('error', `Слот «${slot.label}» не запущен: ${e.message}`);
        }
        await waitMs(1500); // не подключаем все WebSocket-сокеты в одну миллисекунду
    }
    return sendJson(res, 200, { ok: results.some((r) => r.ok), results, statuses: teamPayload().statuses });
}

function handleTeamStop(req, res, id) {
    const slot = slotById(String(id || '')) || teamState.slots[0];
    if (slot) ensureBot(slot).stop();
    return sendJson(res, 200, { ok: true, id: slot && slot.id, bot: slot ? ensureBot(slot).status : null });
}

function handleTeamStopAll(req, res) {
    for (const bot of botInstances.values()) { try { bot.stop(); } catch {} }
    teamShared.introClaimed = null;
    return sendJson(res, 200, { ok: true, statuses: teamPayload().statuses });
}

function frameDataUrl(frame) {
    return frame ? `data:${frame.mimeType || 'image/jpeg'};base64,${frame.dataBase64}` : null;
}

async function handleAiFramePost(req, res) {
    let body;
    try { body = await readBody(req, 6_000_000); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
    try {
        const raw = String(body.imageBase64 || body.dataUrl || '');
        const mimeType = String(body.mimeType || (raw.match(/^data:([^;]+);/) || [])[1] || 'image/jpeg');
        if (!/^image\/(jpeg|png|webp|gif)$/.test(mimeType)) throw new Error('Нужна картинка JPEG/PNG/WebP/GIF');
        const frame = mainBot().setFrame({ dataBase64: raw, mimeType, source: String(body.source || 'upload').slice(0, 30) });
        teamShared.lastVisionHash = '';
        aiLog('info', `Кадр стрима получен (${frame.source}, ${Math.round(frame.dataBase64.length * 0.75 / 1024)} КБ) — ИИ может его «видеть»`);
        return sendJson(res, 200, { ok: true, frame: frameInfo(), dataUrl: frameDataUrl(frame) });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
}

function handleAiFrameGet(req, res) {
    if (!teamShared.frame) return sendJson(res, 404, { error: 'Кадра пока нет: загрузите скриншот или нажмите «Взять кадр с Twitch»' });
    return sendJson(res, 200, { frame: frameInfo(), dataUrl: frameDataUrl(teamShared.frame) });
}

async function handleCaptureFrame(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        const login = String(body.login || teamState.slots[0].channel || mainBot().channelLogin || '').toLowerCase();
        if (!login) throw new Error('Укажите ник канала');
        const frame = await fetchStreamFrame(login);
        mainBot().setFrame(frame);
        teamShared.lastVisionHash = '';
        aiLog('ok', `Кадр с Twitch получен (${login}, в эфире)`);
        return sendJson(res, 200, { ok: true, frame: frameInfo(), dataUrl: frameDataUrl(frame) });
    } catch (e) { return sendJson(res, 502, { error: e.message }); }
}

async function handleVisionPreview(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        const slot = (body.slotId && slotById(String(body.slotId))) || teamState.slots[0];
        const bot = ensureBot(slot);
        if (!teamShared.frame && !bot.frame) {
            // Пробуем сами взять живой кадр с Twitch
            const login = slot.channel || bot.channelLogin;
            if (login) { try { bot.setFrame(await fetchStreamFrame(login)); } catch {} }
        }
        if (!teamShared.frame && !bot.frame) throw new Error('Нет кадра: нажмите «Взять кадр с Twitch» (канал должен быть в эфире) или загрузите скриншот');
        const type = body.type === 'vision' ? 'vision' : 'vision-describe';
        const text = await bot.preview(slot, { type });
        return sendJson(res, 200, { ok: true, text, sent: false, frame: frameInfo(), slotId: slot.id });
    } catch (e) { return sendJson(res, 502, { error: `ИИ не увидел кадр: ${e.message}` }); }
}

async function handleVisionComment(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        const picked = pickRunningBot(body.slotId ? String(body.slotId) : undefined);
        if (body.send === true && !picked) {
            return sendJson(res, 400, { error: 'Ни один бот не запущен в чате — сначала запустите бота или снимите отправку (превью)' });
        }
        const slot = picked ? picked.slot : (teamState.slots[0]);
        const bot = picked ? picked.bot : ensureBot(slot);
        if (!teamShared.frame && !bot.frame) {
            const login = slot.channel || bot.channelLogin;
            if (login) { try { bot.setFrame(await fetchStreamFrame(login)); } catch {} }
        }
        if (!teamShared.frame && !bot.frame) throw new Error('Нет кадра стрима для комментария');
        let text;
        if (picked) text = await bot.aiSay(slot, { type: 'vision', force: true }, 'комментарий по кадру по кнопке');
        else text = await bot.preview(slot, { type: 'vision' });
        return sendJson(res, 200, { ok: true, text, sent: Boolean(picked), frame: frameInfo(), slotId: slot.id });
    } catch (e) { return sendJson(res, 502, { error: `ИИ не ответил: ${e.message}` }); }
}

async function handleAudioChunk(req, res) {
    let body;
    try { body = await readBody(req, 24_000_000); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
    try {
        const raw = String(body.audioBase64 || body.dataUrl || '').replace(/^data:[^;]+;base64,/, '');
        if (!raw) throw new Error('Пустое аудио');
        const mimeType = String(body.mimeType || 'audio/webm').split(';')[0].trim();
        const buffer = Buffer.from(raw, 'base64');
        if (buffer.length > 25 * 1024 * 1024) throw new Error('Аудио больше 25 МБ — разбейте на куски поменьше');
        const main = teamState.slots[0];
        const effectiveCfg = {
            ...main,
            sttBaseUrl: teamState.global.sttBaseUrl || main.sttBaseUrl || '',
            sttModel: teamState.global.sttModel || main.sttModel || 'whisper-1',
            sttApiKey: teamState.global.sttApiKey || main.sttApiKey || '',
        };
        const text = await transcribeAudio(effectiveCfg, buffer, mimeType);
        addTranscriptGlobal(text);
        aiLog('ok', `🎧 Услышал стримера: ${text.slice(0, 200)}`);
        if (teamState.global.hearAutoReact) {
            const picked = pickRunningBot();
            if (picked) {
                picked.bot.aiSay(picked.slot, { type: 'hearing' }, 'услышал стримера 🎧').catch(() => {});
            }
        }
        return sendJson(res, 200, { ok: true, text, transcriptLines: teamShared.transcript.length });
    } catch (e) { return sendJson(res, 502, { error: `Слух не сработал: ${e.message}` }); }
}

function handleTranscriptGet(req, res) {
    return sendJson(res, 200, { transcript: teamShared.transcript.slice(-20), frame: frameInfo() });
}

// --- OAuth-подключение Twitch-бота (нужен TWITCH_CLIENT_ID/SECRET в .env) ---
const oauthStates = new Map();
function handleAiOAuthStart(req, res, url) {
    if (!CLIENT_ID || !CLIENT_SECRET) {
        return sendJson(res, 400, { error: 'OAuth требует TWITCH_CLIENT_ID и TWITCH_CLIENT_SECRET в twitch-growth/.env (см. README, раздел про ИИ). Либо вставьте токен бота вручную.' });
    }
    const slotId = url.searchParams.get('slot') || '';
    if (slotId && !slotById(slotId)) return sendJson(res, 400, { error: 'Слот не найден — обновите страницу и начните подключение заново.' });
    const host = req.headers.host || `localhost:${PORT}`;
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const redirectUri = `${proto}://${host}/api/ai/oauth/callback`;
    const state = crypto.randomBytes(18).toString('hex');
    oauthStates.set(state, { redirectUri, slotId: slotId || null, expires: Date.now() + 10 * 60 * 1000 });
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
        // Узнаём логин бота, чтобы подставить botUsername автоматически
        let login = '';
        try {
            const v = await fetch('https://id.twitch.tv/oauth2/validate', {
                headers: { Authorization: `OAuth ${data.access_token}` },
                signal: AbortSignal.timeout(10000),
            });
            const vd = await v.json().catch(() => ({}));
            if (vd.login) login = vd.login;
        } catch {}
        const targetSlot = saved.slotId ? slotById(saved.slotId) : null;
        if (targetSlot) {
            // Подключение конкретного слота без ручного ввода токена
            targetSlot.botToken = data.access_token;
            if (login) targetSlot.botUsername = login;
            targetSlot.anonymous = false; // авторизованный аккаунт — больше не аноним
            if (teamState.slots[0] && targetSlot.id === teamState.slots[0].id) aiConfig = targetSlot;
            saveAiConfig();
            aiLog('ok', `Слот «${targetSlot.label}» подключён через Twitch-OAuth — токен подставлен автоматически (аккаунт: ${targetSlot.botUsername || login || 'неизвестен'})`);
            res.writeHead(302, { Location: '/?ai_oauth=ok#team' });
        } else {
            aiConfig = mergeAiConfig({ botToken: data.access_token });
            if (login) aiConfig = mergeAiConfig({ botUsername: login });
            saveAiConfig();
            aiLog('ok', `Twitch-бот подключён через OAuth (аккаунт: ${aiConfig.botUsername || 'неизвестен'})`);
            res.writeHead(302, { Location: '/?ai_oauth=ok#ai' });
        }
        res.end();
    } catch (e) { return fail(e.message); }
}

// ---------- Автодобавление ботов и запуск в один клик ----------
const AUTO_ROLE_TEMPLATES = [
    // слот №2 (первый добавленный) — аналитик с зрением, дальше по кругу
    { role: 'analyst', short: '👁 Аналитик', persona: 'Ты — аналитик с глазами: следишь за кадром стрима и коротко комментируешь видимые события, счёт и повороты игры.', autoComment: false, welcome: false, visionEnabled: true },
    { role: 'listener', short: '🎧 Слушатель', persona: 'Ты — внимательный слушатель: живо реагируешь на реплики стримера из транскрипта и поддерживаешь беседу с чатом.', autoComment: true, welcome: false, visionEnabled: false },
    { role: 'commentator', short: '🎙 Комментатор', persona: 'Ты — комментатор по ходу стрима: коротко реагируешь на происходящее в игре и в чате, поддерживаешь разговор.', autoComment: true, welcome: false, visionEnabled: false },
    { role: 'faq', short: '❓ FAQ', persona: 'Ты — справочный ассистент: коротко отвечаешь на частые вопросы строго по контексту канала.', autoComment: false, welcome: false, visionEnabled: false },
    { role: 'hype', short: '📣 Хайп', persona: 'Ты — дружелюбный хайп-ассистент: тепло приветствуешь новых зрителей и подбадриваешь чат.', autoComment: true, welcome: true, visionEnabled: false },
    { role: 'moderator', short: '🛡 Модератор-помощник', persona: 'Ты — помощник модератора: вежливо объясняешь правила канала из контекста. Сам никого не наказываешь.', autoComment: false, welcome: false, visionEnabled: false },
];

function captureFrameInBackground(login) {
    if (!login) return;
    fetchStreamFrame(login).then((f) => {
        teamShared.frame = f;
        const b = botInstances.get(teamState.slots[0].id);
        if (b) b.frame = f;
        teamShared.lastVisionHash = '';
        aiLog('ok', `👁 Кадр стрима получен (${login}) — боты видят эфир`);
    }).catch((e) => aiLog('warn', `👁 Кадр с Twitch пока не взят (${login}): ${e.message} — в эфире бот возьмёт его сам (автозрение) или загрузите скриншот в блоке 9`));
}

function uniqueSlotId() {
    let id;
    do { id = 'auto' + Date.now().toString(36) + Math.floor(Math.random() * 96); } while (slotById(id));
    return id;
}

/**
 * Довести команду до total слотов: новые боты автоматически получают настройки ИИ
 * главного слота (провайдер/модель/ключ/контекст), роль по кругу, общий канал —
 * и сразу смотрят/слушают стрим через общие кадр+транскрипт и автозрение.
 * OAuth-токен Twitch у каждого аккаунта свой — его нельзя клонировать.
 */
function ensureAutoSlots(total) {
    const target = Math.min(MAX_AI_SLOTS, Math.max(teamState.slots.length, Math.round(+total) || teamState.slots.length));
    const main = teamState.slots[0];
    const created = [];
    while (teamState.slots.length < target) {
        const idx = teamState.slots.length; // 1 = второй слот
        const tpl = AUTO_ROLE_TEMPLATES[(idx - 1) % AUTO_ROLE_TEMPLATES.length];
        const channel = main.channel || '';
        const slot = {
            ...defaultAiConfig(),
            id: uniqueSlotId(),
            label: `${tpl.short} ${idx + 1}`,
            role: tpl.role,
            persona: tpl.persona,
            enabled: true,
            provider: main.provider, baseUrl: main.baseUrl, model: main.model, apiKey: main.apiKey,
            temperature: main.temperature, aiEnabled: main.aiEnabled !== false, emptyMode: main.emptyMode === true, anonymous: main.anonymous === true, sttBaseUrl: main.sttBaseUrl, sttModel: main.sttModel, sttApiKey: main.sttApiKey,
            contextText: main.contextText, stopWords: main.stopWords,
            channel,
            botUsername: channel ? `${channel}_ai${idx + 1}`.slice(0, 25) : '',
            botToken: '',
            autoComment: (main.emptyMode === true || main.anonymous === true) ? false : tpl.autoComment,
            answerMentions: main.emptyMode !== true && main.anonymous !== true, welcome: (main.emptyMode === true || main.anonymous === true) ? false : tpl.welcome,
            visionEnabled: tpl.visionEnabled && main.aiEnabled !== false && main.emptyMode !== true && main.anonymous !== true, visionIntervalSec: 120, onlyWhenLive: true,
        };
        teamState.slots.push(slot);
        created.push(slot);
        aiLog('info', `Автосоздан слот «${slot.label}» (${slot.role}): настройки ИИ скопированы с главного, смотрит общий стрим. Осталось вписать его OAuth-токен в карточке блока 9.`);
    }
    if (created.length) {
        teamState.global.visionEnabled = main.aiEnabled !== false && main.emptyMode !== true && main.anonymous !== true;
        teamState.global.hearAutoReact = main.emptyMode !== true && main.anonymous !== true;
        syncSharedBotUsernames();
        saveAiConfig();
        if (main.aiEnabled !== false && main.emptyMode !== true && main.anonymous !== true) captureFrameInBackground(main.channel);
    }
    return created;
}

async function handleTeamAutoAdd(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    const add = Math.min(MAX_AI_SLOTS, Math.max(1, Math.round(+body.count) || 1));
    const created = ensureAutoSlots(teamState.slots.length + add);
    return sendJson(res, 200, { ok: true, created: created.map((s) => publicAiConfig(s)), ...teamPayload() });
}

/** Один клик: включить главному боту комментирование+зрение, поднять автозрение/слух-реакции, добавить слоты и запустить всех с токенами. */
async function handleAiOneClick(req, res) {
    const body = (await readBody(req).catch(() => ({}))) || {};
    try {
        if (body.config) {
            aiConfig = mergeAiConfig(body.config, aiConfig);
            syncMainSlot();
        }
        const channel = parseChannelLogin(body.channel || body.login) || aiConfig.channel || '';
        if (channel) {
            if (!/^[a-z0-9_]{3,25}$/.test(channel)) throw new Error('Канал: ссылка на стрим (twitch.tv/ник) или ник 3–25 символов, только латиница/цифры/_');
            aiConfig = mergeAiConfig({ channel }, aiConfig);
            syncMainSlot();
        }
        if (body.global) saveTeamFromBody({ global: body.global });
        aiConfig = teamState.slots[0];
        const anonymous = aiConfig.anonymous === true;
        const empty = aiConfig.emptyMode === true || anonymous;
        const noAi = empty || aiConfig.aiEnabled === false;
        // Главный бот: комментирует и видит (если не пустой и включён ИИ); пустой — просто присутствует
        aiConfig.autoComment = !empty;
        aiConfig.answerMentions = !empty;
        aiConfig.visionEnabled = !noAi;
        aiConfig.onlyWhenLive = true;
        if (!aiConfig.visionIntervalSec) aiConfig.visionIntervalSec = 120;
        teamState.global.visionEnabled = !noAi;
        teamState.global.hearAutoReact = !empty;
        // Команда до запрошенного числа (автонастройка слотов)
        const requestedCount = Math.round(+body.count) || 1;
        const count = Math.min(MAX_AI_SLOTS, Math.max(1, requestedCount));
        const clamped = requestedCount > MAX_AI_SLOTS;
        ensureAutoSlots(count);
        aiConfig = teamState.slots[0];
        aiConfig.autoComment = !empty; aiConfig.answerMentions = !empty; aiConfig.visionEnabled = !noAi;
        syncSharedBotUsernames();
        saveAiConfig();
        // Кадр — сразу, не дожидаясь тика автозрения
        if (!noAi) captureFrameInBackground(aiConfig.channel);
        // Запуск всех включённых слотов с токенами (по очереди)
        const results = [];
        for (const slot of teamState.slots) {
            if (slot.enabled === false) { results.push({ id: slot.id, label: slot.label, ok: false, skipped: true, error: 'Слот выключен в команде' }); continue; }
            if (!slot.anonymous && (!slot.botUsername || !slot.botToken)) {
                results.push({ id: slot.id, label: slot.label, ok: false, error: 'Нужен OAuth-токен этого бота — подключите кнопкой Twitch-OAuth в карточке блока 9 (токен впишется сам) или включите анонимный режим' });
                continue;
            }
            try {
                if (teamState.slots.length > 1) assertTransparentBotName(slot);
                await ensureBot(slot).start();
                results.push({ id: slot.id, label: slot.label, ok: true });
                await waitMs(1200);
            } catch (e) {
                results.push({ id: slot.id, label: slot.label, ok: false, error: e.message });
            }
        }
        const launched = results.filter((r) => r.ok).length;
        aiLog(launched ? 'ok' : 'warn', `⚡ One-click запуск: стартовало слотов ${launched} из ${results.length}; ${empty ? 'пустые боты 👻 молча присутствуют в чате, зрение ВЫКЛ' : noAi ? 'режим без ИИ (шаблоны), зрение ВЫКЛ' : 'автозрение ВКЛ'}, ${empty ? 'слух-реакции ВЫКЛ' : 'реакции на слух ВКЛ'}`);
        if (clamped) aiLog('warn', `Запрошено ботов: ${requestedCount}, но максимум ${MAX_AI_SLOTS} (по числу Twitch-аккаунтов с токенами) — поднято ${count}; боты в чате — не зрители, счётчик 👁 не меняется`);
        return sendJson(res, 200, { ok: launched > 0, clamped, requested: requestedCount, results, statuses: teamPayload().statuses, slots: teamPayload().slots, global: publicTeamGlobal(), frame: frameInfo() });
    } catch (e) {
        return sendJson(res, e.status || 400, { error: e.message });
    }
}

// ---------- Кампания «Разгон до N реальных зрителей» ----------
// Сервер сам следит за РЕАЛЬНЫМ онлайном канала (Helix/decapi) и на отметках
// 25/50/75/100% цели шлёт поздравления в Discord/Telegram стримера.
// Зрителей это не создаёт и не имитирует — только честно измеряет прогресс
// и помогает приглашать настоящих людей (см. блок 10 в интерфейсе).
function campaignLevels(goal) {
    const levels = [0.25, 0.5, 0.75, 1].map((f) => Math.max(1, Math.ceil(goal * f)));
    return [...new Set(levels)].sort((a, b) => a - b);
}

let campaignWatch = null; // {login, goal, levels, reached:[], lastViewers, startedAt, timer, notify:{discord:{on,webhookUrl}, telegram:{on,botToken,chatId}}, title, game}

function campaignPublicStatus() {
    if (!campaignWatch) return { active: false };
    const { timer, notify, ...rest } = campaignWatch;
    return {
        active: true,
        ...rest,
        notify: {
            discord: Boolean(notify?.discord?.on),
            telegram: Boolean(notify?.telegram?.on),
        },
        progressPct: campaignWatch.goal ? Math.min(100, Math.round(((campaignWatch.lastViewers || 0) / campaignWatch.goal) * 100)) : 0,
    };
}

async function campaignNotify(level, data) {
    const w = campaignWatch;
    if (!w) return;
    const text = `🎉 Нас уже ${level} зрителей на стриме! Спасибо каждому, кто зашёл 💜\n${data.title ? `Сейчас: ${data.title}\n` : ''}👉 https://twitch.tv/${w.login}`;
    const jobs = [];
    if (w.notify?.discord?.on) jobs.push(sendExternalAnnouncement({ platform: 'discord', login: w.login, textOverride: text, webhookUrl: w.notify.discord.webhookUrl }));
    if (w.notify?.telegram?.on) jobs.push(sendExternalAnnouncement({ platform: 'telegram', login: w.login, textOverride: text, botToken: w.notify.telegram.botToken, chatId: w.notify.telegram.chatId }));
    for (const job of jobs) {
        try { await job; aiLog('ok', `Кампания: отметка ${level} зрителей — анонс отправлен ✅`); }
        catch (e) { aiLog('error', `Кампания: не удалось отправить анонс отметки ${level}: ${e.message}`); }
    }
    if (!jobs.length) aiLog('ok', `Кампания: достигнута отметка ${level} зрителей (уведомления наружу выключены)`);
}

async function campaignTick() {
    const w = campaignWatch;
    if (!w) return;
    try {
        const data = await getChannelData(w.login);
        const current = typeof data.viewerCount === 'number' ? data.viewerCount : 0;
        const prev = w.lastViewers;
        w.lastViewers = current;
        w.isLive = Boolean(data.isLive);
        w.title = data.title || w.title || '';
        w.game = data.game || w.game || '';
        w.updatedAt = new Date().toISOString();
        for (const level of w.levels) {
            if (w.reached.includes(level)) continue;
            if (current >= level) {
                w.reached.push(level);
                // Первый замер — базовая линия: уже достигнутые отметки не анонсируем задним числом
                if (prev !== null && prev !== undefined && prev < level) {
                    await campaignNotify(level, data);
                } else if (prev === null || prev === undefined) {
                    aiLog('info', `Кампания: стартовая точка ${current} зрителей (отметка ${level} уже пройдена)`);
                }
            }
        }
    } catch (e) {
        aiLog('error', `Кампания: не удалось проверить онлайн: ${e.message}`);
    }
}

function stopCampaignWatch() {
    if (campaignWatch?.timer) clearInterval(campaignWatch.timer);
    campaignWatch = null;
}

async function handleCampaignStart(req, res) {
    const body = await readAiBody(req, res); if (!body) return;
    const login = String(body.login || '').trim().replace(/^@/, '').toLowerCase();
    if (!LOGIN_RE.test(login)) return sendJson(res, 400, { error: 'Укажите корректный ник канала' });
    const goal = Math.round(clampNum(body.goal, 5, 1000, 30));
    stopCampaignWatch();
    const notifySrc = body.notify || {};
    campaignWatch = {
        login,
        goal,
        levels: campaignLevels(goal),
        reached: [],
        lastViewers: null,
        isLive: null,
        title: '',
        game: '',
        startedAt: new Date().toISOString(),
        updatedAt: null,
        timer: null,
        notify: {
            discord: { on: Boolean(notifySrc.discord), webhookUrl: String(body.discordWebhookUrl || process.env.DISCORD_WEBHOOK_URL || '') },
            telegram: { on: Boolean(notifySrc.telegram), botToken: String(body.telegramBotToken || ''), chatId: String(body.telegramChatId || '') },
        },
    };
    if (notifySrc.discord && !campaignWatch.notify.discord.webhookUrl) {
        aiLog('warn', 'Кампания: Discord включён, но webhook не задан — отметка уйдёт только в лог');
    }
    campaignTick().catch(() => {});
    campaignWatch.timer = setInterval(() => { campaignTick().catch(() => {}); }, 30_000);
    campaignWatch.timer.unref?.();
    aiLog('info', `Кампания «Разгон до ${goal}» запущена для ${login} (отметки: ${campaignWatch.levels.join(', ')})`);
    return sendJson(res, 200, { ok: true, campaign: campaignPublicStatus() });
}

function handleCampaignStop(req, res) {
    stopCampaignWatch();
    aiLog('info', 'Кампания остановлена');
    return sendJson(res, 200, { ok: true, campaign: { active: false } });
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
    // В SEA-сборке (.exe) файлы интерфейса зашиты в бинарник как ассеты node:sea
    if (IS_SEA && nodeSea && typeof nodeSea.getAsset === 'function') {
        try {
            const data = Buffer.from(nodeSea.getAsset(rel));
            res.writeHead(200, { 'Content-Type': MIME[path.extname(rel)] || 'application/octet-stream' });
            return res.end(data);
        } catch { /* ассета нет — обычный 404 ниже */ }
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
            return sendJson(res, 200, { ok: true, helixConfigured: Boolean(CLIENT_ID), ai: aiConfiguredInfo(), bot: mainBot().status.state, time: new Date().toISOString() });
        }
        if (req.method === 'GET' && url.pathname === '/api/channel') return handleChannel(req, res, url);
        if (req.method === 'GET' && url.pathname === '/api/category') return handleCategory(req, res, url);
        if (req.method === 'POST' && url.pathname === '/api/announce') return handleAnnounce(req, res);
        // ИИ-ассистент
        if (req.method === 'GET' && url.pathname === '/api/ai/status') {
            return sendJson(res, 200, { bot: mainBot().status, presence: presenceList(), config: publicAiConfig(), configured: aiConfiguredInfo(), providers: Object.fromEntries(Object.entries(PROVIDER_PRESETS).map(([k, v]) => [k, { label: v.label, baseUrl: v.baseUrl, model: v.model, keyRequired: v.keyRequired, keyHint: v.keyHint }])) });
        }
        if (req.method === 'GET' && url.pathname === '/api/ai/config') return sendJson(res, 200, { config: publicAiConfig(), configured: aiConfiguredInfo() });
        if (req.method === 'POST' && url.pathname === '/api/ai/config') return handleAiConfigPost(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/test') return handleAiTest(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/preview') return handleAiPreview(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/start') return handleAiStart(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/stop') return handleAiStop(req, res);
        if (req.method === 'GET' && url.pathname === '/api/ai/logs') return sendJson(res, 200, { logs: aiLogs.slice(-100), bot: mainBot().status });
        if (req.method === 'POST' && url.pathname === '/api/ai/transcript') {
            const body = (await readBody(req).catch(() => ({}))) || {};
            addTranscriptGlobal(String(body.text || ''));
            return sendJson(res, 200, { ok: true, transcriptLines: teamShared.transcript.length });
        }
        if (req.method === 'POST' && url.pathname === '/api/ai/summarize') return handleAiSummarize(req, res);
        // Команда до 10 ИИ + зрение + слух
        if (req.method === 'GET' && url.pathname === '/api/ai/team') return handleTeamGet(req, res);
        if (req.method === 'GET' && url.pathname === '/api/ai/team/status') return handleTeamStatus(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/team/config') return handleTeamConfigPost(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/team/start') return handleTeamStart(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/team/stop') {
            const b = (await readBody(req).catch(() => ({}))) || {};
            return handleTeamStop(req, res, b.id);
        }
        if (req.method === 'POST' && url.pathname === '/api/ai/team/start-all') return handleTeamStartAll(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/team/auto-add') return handleTeamAutoAdd(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/oneclick') return handleAiOneClick(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/team/stop-all') return handleTeamStopAll(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/frame') return handleAiFramePost(req, res);
        if (req.method === 'GET' && url.pathname === '/api/ai/frame') return handleAiFrameGet(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/capture-frame') return handleCaptureFrame(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/vision-preview') return handleVisionPreview(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/vision-comment') return handleVisionComment(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/audio-chunk') return handleAudioChunk(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/transcribe') return handleAudioChunk(req, res);
        if (req.method === 'GET' && url.pathname === '/api/ai/transcript') return handleTranscriptGet(req, res);
        // Кампания «Разгон до N реальных зрителей»
        if (req.method === 'GET' && url.pathname === '/api/campaign/status') return sendJson(res, 200, { campaign: campaignPublicStatus() });
        if (req.method === 'POST' && url.pathname === '/api/campaign/start') return handleCampaignStart(req, res);
        if (req.method === 'POST' && url.pathname === '/api/campaign/stop') return handleCampaignStop(req, res);
        if (req.method === 'POST' && url.pathname === '/api/ai/validate-twitch') return handleAiValidateTwitch(req, res);
        if (req.method === 'GET' && url.pathname === '/api/ai/oauth/start') return handleAiOAuthStart(req, res, url);
        if (req.method === 'GET' && url.pathname === '/api/ai/oauth/callback') return handleAiOAuthCallback(req, res, url);
        if (req.method === 'GET') return serveStatic(req, res, url.pathname);
        res.writeHead(405); res.end('Method Not Allowed');
    } catch (e) {
        sendJson(res, 500, { error: e.message });
    }
});

function openBrowser(url) {
    if (process.env.TWITCH_GROWTH_NO_OPEN === '1') return;
    try {
        const { exec } = require('child_process');
        const cmd = process.platform === 'win32'
            ? `start "" "${url}"`
            : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
        exec(cmd, () => {});
    } catch { /* браузер откроют вручную по адресу выше */ }
}

if (require.main === module) {
    server.on('error', (err) => {
        console.error(`❌ Не удалось запустить сервер: ${err.message}`);
        if (err.code === 'EADDRINUSE') console.error(`   Порт ${PORT} уже занят — закройте предыдущее окно программы или запустите с PORT=другой_порт`);
        if (IS_PACKAGED_EXE) {
            console.log('   (окно не закроется — нажмите Enter или Ctrl+C)');
            setInterval(() => {}, 1000);
            process.stdin.once('data', () => process.exit(1));
        } else {
            process.exit(1);
        }
    });
    server.listen(PORT, HOST, () => {
        console.log(`🎬 Twitch Growth запущен: http://localhost:${PORT}`);
        console.log(CLIENT_ID
            ? '   Helix API подключён ✅'
            : '   Helix не настроен — данные канала через decapi.me, офлайн — демо. Как подключить API: см. twitch-growth/README.md');
        if (IS_PACKAGED_EXE) console.log(`   Файлы настроек: ${DATA_DIR} (ai-config.json, ai-bots.json, .env рядом с .exe)`);
        console.log('   Остановка: закройте это окно или нажмите Ctrl+C');
        if (IS_PACKAGED_EXE || process.argv.includes('--open')) openBrowser(`http://localhost:${PORT}`);
    });
}

module.exports = { server, demoChannel, buildAnnouncement, getChannelData, aiBot, campaignLevels, sendExternalAnnouncement };
