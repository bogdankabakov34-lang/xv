'use strict';
/**
 * ИИ-ассистент в Twitch-чате через IRC (wss://irc-ws.chat.twitch.tv).
 *
 * Прозрачный бот стримера: отдельный аккаунт (например, канал_ai),
 * анонс при старте, жёсткие лимиты частоты, кулдауны на пользователей,
 * авто-комментарии только когда канал в эфире (если включено).
 *
 * Бот НЕ создаёт зрителей и не имитирует людей: он только пишет
 * от своего открытого ИИ-имени в чат, куда его подключил владелец канала.
 */

const { generateComment } = require('./ai');

const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';

/** Парсинг одной IRC-строки (поддерживает теги twitch.tv/tags). */
function parseIrcLine(line) {
    let rest = String(line).trim();
    const tags = {};
    if (rest.startsWith('@')) {
        const sp = rest.indexOf(' ');
        const rawTags = rest.slice(1, sp);
        for (const part of rawTags.split(';')) {
            const eq = part.indexOf('=');
            if (eq === -1) tags[part] = '';
            else tags[part.slice(0, eq)] = part.slice(eq + 1);
        }
        rest = rest.slice(sp + 1);
    }
    let prefix = '';
    if (rest.startsWith(':')) {
        const sp = rest.indexOf(' ');
        prefix = rest.slice(1, sp);
        rest = rest.slice(sp + 1);
    }
    const trailingIdx = rest.indexOf(' :');
    let params = [];
    let trailing = '';
    if (trailingIdx !== -1) { trailing = rest.slice(trailingIdx + 2); params = rest.slice(0, trailingIdx).split(' ').filter(Boolean); }
    else params = rest.split(' ').filter(Boolean);
    const command = params.shift() || '';
    return { tags, prefix, command, params, trailing };
}

class AiChatBot {
    /**
     * @param opts.getConfig  () => актуальный конфиг ИИ (provider/baseUrl/model/apiKey/...)
     * @param opts.getChannel (login) => Promise<channelData|null> (контекст стрима)
     * @param opts.log        (level, message) => void
     */
    constructor({ getConfig, getChannel, log }) {
        this.getConfig = getConfig;
        this.getChannel = getChannel;
        this.log = log || (() => {});
        this.resetState();
    }

    resetState() {
        this.state = 'stopped'; // stopped | starting | running | error
        this.ws = null;
        this.shouldRun = false;
        this.botUsername = '';
        this.channelLogin = '';
        this.startedAt = null;
        this.messagesSent = 0;
        this.lastAiSentAt = 0;
        this.lastChatAt = 0;
        this.chat = [];           // [{user, text, ts}]
        this.transcript = [];     // [{text, ts}]
        this.seenUsers = new Set();
        this.userCooldowns = new Map();
        this.channelInfo = null;
        this.channelInfoAt = 0;
        this.timers = [];
        this.reconnectAttempts = 0;
        this.lastError = '';
    }

    get status() {
        return {
            state: this.state,
            botUsername: this.botUsername,
            channel: this.channelLogin,
            startedAt: this.startedAt,
            messagesSent: this.messagesSent,
            lastAiSentAt: this.lastAiSentAt || null,
            isLive: this.channelInfo ? Boolean(this.channelInfo.isLive) : null,
            channelTitle: this.channelInfo?.title || '',
            game: this.channelInfo?.game || '',
            chatMessagesSeen: this.chat.length,
            lastError: this.lastError || '',
        };
    }

    addTranscript(text) {
        const t = String(text || '').trim().slice(0, 500);
        if (!t) return;
        this.transcript.push({ text: t, ts: Date.now() });
        if (this.transcript.length > 40) this.transcript.shift();
    }

    async refreshChannelInfo(force = false) {
        if (!this.channelLogin) return null;
        if (!force && Date.now() - this.channelInfoAt < 45_000 && this.channelInfo) return this.channelInfo;
        try {
            this.channelInfo = await this.getChannel(this.channelLogin);
            this.channelInfoAt = Date.now();
        } catch { /* оставляем прошлый контекст */ }
        return this.channelInfo;
    }

    buildContext(cfg) {
        return {
            channel: this.channelInfo,
            contextText: cfg.contextText,
            chat: this.chat.slice(-25),
            transcript: this.transcript.slice(-12),
        };
    }

    async start() {
        const cfg = this.getConfig();
        const botUsername = String(cfg.botUsername || '').trim().toLowerCase();
        const channelLogin = String(cfg.channel || '').trim().toLowerCase().replace(/^#/, '').replace(/^@/, '');
        const tokenRaw = String(cfg.botToken || '').trim();
        if (!/^[a-z0-9_]{3,25}$/.test(botUsername)) throw new Error('Укажите ник бота (отдельный Twitch-аккаунт, например канал_ai)');
        if (!/^[a-z0-9_]{3,25}$/.test(channelLogin)) throw new Error('Укажите канал (ваш ник стримера)');
        if (!tokenRaw) throw new Error('Нужен OAuth-токен бота (scope chat:read, chat:edit) — см. инструкцию ниже или подключите через OAuth-кнопку');
        if (botUsername === channelLogin) throw new Error('Бот не может быть самим каналом: заведите отдельный аккаунт, например канал_ai');
        if (!/bot|ai|_ai|helper|ассист/i.test(botUsername)) {
            this.log('warn', `Ник бота «${botUsername}» не содержит bot/ai — зрители должны понимать, что это ИИ. Рекомендуем ник вида ${channelLogin}_ai`);
        }
        if (this.state === 'running' || this.state === 'starting') throw new Error('Бот уже запущен');
        this.shouldRun = true;
        this.botUsername = botUsername;
        this.channelLogin = channelLogin;
        this.state = 'starting';
        this.messagesSent = 0;
        this.lastAiSentAt = 0;
        this.reconnectAttempts = 0;
        await this.connect(cfg, true);
        this.startTimers(cfg);
    }

    async connect(cfg, isFirst) {
        const token = String(cfg.botToken || '').trim().replace(/^oauth:/i, '');
        this.log('info', `Подключаюсь к чату #${this.channelLogin} как ${this.botUsername}…`);
        const WebSocketImpl = globalThis.WebSocket;
        if (!WebSocketImpl) throw new Error('В этой версии Node нет WebSocket-клиента (нужен Node.js 22+)');
        const ws = new WebSocketImpl(IRC_URL);
        this.ws = ws;
        const fail = (msg) => {
            this.lastError = msg;
            if (this.shouldRun && isFirst) { this.state = 'error'; }
            this.log('error', msg);
        };
        ws.addEventListener('open', () => {
            ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
            ws.send(`PASS oauth:${token}`);
            ws.send(`NICK ${this.botUsername}`);
            ws.send(`JOIN #${this.channelLogin}`);
            this.log('info', `PASS/NICK/JOIN отправлены каналу #${this.channelLogin}`);
        });
        ws.addEventListener('message', (ev) => {
            const data = String(ev.data || '');
            for (const line of data.split(/\r?\n/)) if (line.trim()) this.handleLine(line, cfg);
        });
        ws.addEventListener('error', () => fail('Ошибка WebSocket-подключения к Twitch IRC'));
        ws.addEventListener('close', () => {
            if (this.ws === ws) this.ws = null;
            if (!this.shouldRun) { this.state = 'stopped'; return; }
            this.state = 'error';
            this.lastError = 'Соединение с чатом закрыто';
            this.log('error', 'Соединение с чатом закрыто, переподключаюсь…');
            this.scheduleReconnect(cfg);
        });
        if (isFirst) {
            // Даём соединению установиться; статус running ставим по JOIN/001 в handleLine,
            // но если за 8 секунд не поднялось — помечаем ошибкой через таймер проверки.
            setTimeout(() => {
                if (this.shouldRun && this.state === 'starting') {
                    this.state = 'running'; // JOIN уже мог прийти без явного флага
                    this.startedAt = new Date().toISOString();
                    this.log('warn', 'Статус running выставлен по тайм-ауту: проверьте логи чата/сообщения бота');
                }
            }, 8000);
        }
    }

    scheduleReconnect(cfg) {
        if (!this.shouldRun) return;
        this.reconnectAttempts += 1;
        const delay = Math.min(60_000, 3000 * this.reconnectAttempts);
        this.log('info', `Переподключение через ${Math.round(delay / 1000)} сек (попытка ${this.reconnectAttempts})`);
        const t = setTimeout(() => {
            if (!this.shouldRun) return;
            this.connect(cfg, false).catch((e) => this.log('error', e.message));
        }, delay);
        t.unref?.();
        this.timers.push(t);
    }

    startTimers(cfg) {
        // Периодический контекст канала (название/игра/онлайн) и авто-комментарии
        const tick = setInterval(async () => {
            if (!this.shouldRun) return;
            try {
                const freshCfg = this.getConfig();
                await this.refreshChannelInfo();
                if (!freshCfg.autoComment) return;
                if (freshCfg.onlyWhenLive && this.channelInfo && !this.channelInfo.isLive) return;
                const intervalMs = Math.max(60, +freshCfg.autoIntervalSec || 300) * 1000;
                const silenceMs = Math.max(30, +freshCfg.silenceSec || 180) * 1000;
                const now = Date.now();
                const sinceAi = now - (this.lastAiSentAt || 0);
                const chatSilentLong = this.lastChatAt > 0 && now - this.lastChatAt >= silenceMs;
                const intervalElapsed = sinceAi >= intervalMs;
                if (this.lastAiSentAt === 0 || intervalElapsed || chatSilentLong) {
                    if (this.lastAiSentAt !== 0 && sinceAi < 45_000) return; // минимальный интервал 45 сек
                    await this.aiSay(freshCfg, { type: 'comment' }, chatSilentLong ? 'тишина в чате' : 'по расписанию');
                }
            } catch (e) { this.log('error', `Авто-комментарий: ${e.message}`); }
        }, 15_000);
        tick.unref?.();
        this.timers.push(tick);
    }

    handleLine(line, cfg) {
        cfg = cfg || this.getConfig();
        if (line.startsWith('PING')) { this.ws?.send('PONG :tmi.twitch.tv'); return; }
        const msg = parseIrcLine(line);
        if (msg.command === '001' || msg.command === 'JOIN') {
            if (this.state !== 'running') {
                this.state = 'running';
                this.startedAt = new Date().toISOString();
                this.reconnectAttempts = 0;
                this.log('ok', `Бот ${this.botUsername} в чате #${this.channelLogin} ✅`);
                // Прозрачное представление — обязательный первый шаг
                this.rawSend(`🤖 Привет! Я ИИ-ассистент канала (меня подключил стример). Слежу за чатом и могу отвечать на вопросы — напишите @${this.botUsername} вопрос или !aiinfo. Отключить мои ответы можно командой !aiinfo (подробности у стримера).`);
                this.lastAiSentAt = Date.now(); // не спамим сразу следом авто-комментариями
                this.refreshChannelInfo(true).catch(() => {});
            }
            return;
        }
        if (msg.command === 'NOTICE') {
            const t = msg.trailing || '';
            if (/Login authentication failed|Improperly formatted|No permission/i.test(t)) {
                this.lastError = `Twitch IRC: ${t}`;
                this.log('error', this.lastError + ' — проверьте OAuth-токен бота и его scope (chat:read, chat:edit)');
                this.shouldRun = false; this.state = 'error';
            } else if (t) this.log('info', `NOTICE: ${t}`);
            return;
        }
        if (msg.command !== 'PRIVMSG') return;
        const channel = (msg.params[0] || '').replace(/^#/, '').toLowerCase();
        if (channel !== this.channelLogin) return;
        const user = (msg.tags['display-name'] || msg.prefix.split('!')[0] || 'unknown').toLowerCase();
        const text = (msg.trailing || '').trim();
        if (!text || user === this.botUsername) return;
        this.chat.push({ user, text: text.slice(0, 400), ts: Date.now() });
        if (this.chat.length > 120) this.chat.shift();
        this.lastChatAt = Date.now();

        const isNew = !this.seenUsers.has(user);
        if (isNew) {
            this.seenUsers.add(user);
            const fromBotOrOwner = user === this.channelLogin;
            if (cfg.welcome && !fromBotOrOwner && !(cfg.onlyWhenLive && this.channelInfo && !this.channelInfo.isLive)) {
                const now = Date.now();
                if (now - (this.lastAiSentAt || 0) >= 60_000) {
                    this.aiSay(cfg, { type: 'welcome', user }, `приветствие ${user}`).catch(() => {});
                }
            }
        }

        const lower = text.toLowerCase();
        if (lower === '!aiinfo' || lower === '@' + this.botUsername + ' info') {
            this.rawSend(`🤖 Я ИИ-ассистент этого канала, работаю на API стримера${cfg.model ? ` (модель: ${cfg.model})` : ''}. Отвечаю на вопросы с @${this.botUsername} и иногда комментирую стрим. Мои сообщения можно не читать 🙂`);
            this.lastAiSentAt = Date.now();
            return;
        }
        const mentionRe = new RegExp(`^@?${this.botUsername}\\b[:,]?\\s+(.+)$`, 'i');
        const aiCmdMatch = text.match(/^!(?:ai|ии|бот)\s+(.+)$/i);
        const mentionMatch = text.match(mentionRe);
        const question = aiCmdMatch?.[1] || mentionMatch?.[1];
        if (cfg.answerMentions && question) {
            const now = Date.now();
            const last = this.userCooldowns.get(user) || 0;
            if (now - last < 30_000) { this.log('info', `Вопрос от ${user} пропущен (кулдаун 30 сек)`); return; }
            if (this.lastAiSentAt && now - this.lastAiSentAt < 20_000) { this.log('info', `Вопрос от ${user} пропущен (глобальный интервал 20 сек)`); return; }
            this.userCooldowns.set(user, now);
            this.aiSay(cfg, { type: 'answer', user, question: question.slice(0, 500) }, `ответ ${user}`).catch(() => {});
        }
    }

    rawSend(text) {
        if (!this.ws || this.ws.readyState !== 1) throw new Error('Чат не подключён');
        const clean = String(text).replace(/[\r\n]+/g, ' ').slice(0, 500);
        this.ws.send(`PRIVMSG #${this.channelLogin} :${clean}`);
        this.messagesSent += 1;
        this.lastAiSentAt = Date.now();
    }

    /** Сгенерировать и (если бот в чате) отправить сообщение. Возвращает текст или null. */
    async aiSay(cfg, task, reason = '') {
        await this.refreshChannelInfo();
        const ctx = this.buildContext(cfg);
        const text = await generateComment(cfg, ctx, task);
        if (!text) { this.log('warn', `ИИ сгенерировал пустой/запрещённый по стоп-словам текст (${reason}) — не отправлено`); return null; }
        if (this.state === 'running' && this.ws) {
            this.rawSend(text);
            this.log('ok', `ИИ (${reason}): ${text}`);
        } else {
            this.log('info', `ИИ сгенерировал (не отправлено, бот не в чате): ${text}`);
        }
        return text;
    }

    /** Превью без отправки (для кнопки «проверить ИИ» в интерфейсе). */
    async preview(cfg, task) {
        if (!this.channelLogin && cfg.channel) { this.channelLogin = String(cfg.channel).toLowerCase(); }
        await this.refreshChannelInfo(true);
        const ctx = this.buildContext(cfg);
        return generateComment(cfg, ctx, task || { type: 'comment' });
    }

    stop() {
        this.shouldRun = false;
        for (const t of this.timers) clearTimeout(t);
        this.timers = [];
        try { this.ws?.send(`PART #${this.channelLogin}`); } catch {}
        try { this.ws?.close(); } catch {}
        this.ws = null;
        this.state = 'stopped';
        this.log('info', 'Бот остановлен стримером');
    }
}

module.exports = { AiChatBot, parseIrcLine };
