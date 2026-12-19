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
 *
 * Чего здесь НЕТ и не будет: фейковых зрителей, ботов, прокси и накрутки.
 * Это нарушает ToS Twitch и ведёт к бану канала.
 *
 * Запуск:  node twitch-growth/server.js        (порт задаётся PORT, по умолчанию 3100)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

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

async function handleChannel(req, res, url) {
    const login = (url.searchParams.get('login') || '').trim().replace(/^@/, '');
    if (!LOGIN_RE.test(login)) {
        return sendJson(res, 400, { error: 'Укажите корректный ник Twitch (3–25 символов: буквы, цифры, _)' });
    }
    const token = CLIENT_ID ? await getHelixToken() : null;
    if (token) {
        try {
            const data = await channelViaHelix(login, token);
            if (data) return sendJson(res, 200, data);
        } catch { /* падаем дальше в decapi/demo */ }
    }
    try {
        const data = await channelViaDecapi(login);
        if (data) return sendJson(res, 200, data);
    } catch { /* ниже демо */ }
    return sendJson(res, 200, demoChannel(login));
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
            return sendJson(res, 200, { ok: true, helixConfigured: Boolean(CLIENT_ID), time: new Date().toISOString() });
        }
        if (req.method === 'GET' && url.pathname === '/api/channel') return handleChannel(req, res, url);
        if (req.method === 'GET' && url.pathname === '/api/category') return handleCategory(req, res, url);
        if (req.method === 'POST' && url.pathname === '/api/announce') return handleAnnounce(req, res);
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

module.exports = { server, demoChannel, buildAnnouncement };
