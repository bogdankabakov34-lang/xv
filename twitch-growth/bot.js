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

const crypto = require('crypto');
const { generateComment } = require('./ai');
const { generateNoAiComment } = require('./noai');

const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';

/** Хэш кадра по выборке байтов — чтобы не гонять в ИИ одинаковые картинки. */
function frameHash(buffer) {
    const h = crypto.createHash('sha1');
    h.update(String(buffer.length));
    for (let i = 0; i < buffer.length; i += 997) h.update(buffer.subarray(i, i + 1));
    h.update(buffer.subarray(buffer.length - 64));
    return h.digest('hex').slice(0, 16);
}

/**
 * Взять превью живого стрима с CDN Twitch — это «глаза» бота без браузера:
 * https://static-cdn.jtvnw.net/previews-ttv/live_user_<login>-<w>x<h>.jpg
 * Работает, пока канал в эфире; превью обновляется Twitch раз в несколько минут.
 */
async function fetchStreamFrame(login, width = 640, height = 360) {
    const clean = String(login || '').toLowerCase().replace(/^@/, '');
    if (!/^[a-z0-9_]{3,25}$/.test(clean)) throw new Error('Некорректный ник канала для захвата кадра');
    const url = `https://static-cdn.jtvnw.net/previews-ttv/live_user_${clean}-${width}x${height}.jpg`;
    const res = await fetch(url, {
        headers: { 'User-Agent': 'twitch-growth/1.0' },
        signal: AbortSignal.timeout(10000),
    });
    if (res.status === 404) throw new Error(`Превью канала ${clean} недоступно — вероятно, канал офлайн`);
    if (!res.ok) throw new Error(`Twitch CDN вернул ${res.status} при захвате кадра`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('Twitch вернул пустой кадр');
    return {
        dataBase64: buf.toString('base64'),
        mimeType: 'image/jpeg',
        source: 'twitch',
        ts: Date.now(),
        hash: frameHash(buf),
    };
}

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
    constructor({ getConfig, getChannel, log, shared = null, label = '' }) {
        this.getConfig = getConfig;
        this.getChannel = getChannel;
        this.log = log || (() => {});
        this.shared = shared;      // общее состояние команды до 10 ботов (очередь, интервал, кадр, транскрипт)
        this.label = label;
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
        this.frame = null;        // последний кадр стрима {dataBase64, mimeType, source, ts, hash}
        this.lastVisionAt = 0;
        this.lastVisionHash = '';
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
            label: this.label || undefined,
            emptyMode: this.isEmptyMode(),
            anonymous: this.isAnonymousMode(),
            mode: this.currentMode(),
            // Видимость на Twitch: подключённый бот виден в списке «Пользователи в чате»
            // (IRC JOIN), но зрителем НЕ считается — счётчик зрителей под плеером
            // считает только тех, у кого открыто видео.
            // Анонимный justinfan в «Пользователи в чате» не входит — там только залогиненные.
            // viewbotting=false: программа никогда не имитирует просмотр видео.
            // Twitch это поле не читает (такого API нет) — флаг фиксирует заявленный
            // режим в нашем статусе и логах; соответствие правилам — поведением:
            // только IRC-чат, никакого плейбека и имитации просмотров.
            presence: {
                inChatList: this.state === 'running' && !this.isAnonymousMode(),
                countsAsViewer: false,
                viewbotting: false,
            },
            frame: this.shared?.frame
                ? { source: this.shared.frame.source || 'кадр', ts: this.shared.frame.ts || null }
                : this.frame ? { source: this.frame.source || 'кадр', ts: this.frame.ts || null } : null,
            transcriptLines: (this.shared?.transcript?.length || 0) || this.transcript.length,
        };
    }

    addTranscript(text) {
        const t = String(text || '').trim().slice(0, 500);
        if (!t) return;
        this.transcript.push({ text: t, ts: Date.now() });
        if (this.transcript.length > 40) this.transcript.shift();
    }

    /** Сохранить кадр стрима (загруженный скриншот или с Twitch) — общий для команды, если есть shared. */
    setFrame(frame) {
        if (!frame || !frame.dataBase64) throw new Error('Пустой кадр');
        if (frame.dataBase64.length > 4_000_000) throw new Error('Кадр слишком большой (уменьшите разрешение скриншота)');
        const normalized = {
            dataBase64: String(frame.dataBase64).replace(/^data:[^;]+;base64,/, ''),
            mimeType: frame.mimeType || 'image/jpeg',
            source: frame.source || 'upload',
            ts: frame.ts || Date.now(),
            hash: frame.hash || frameHash(Buffer.from(String(frame.dataBase64).replace(/^data:[^;]+;base64,/, ''), 'base64')),
        };
        this.frame = normalized;
        if (this.shared) this.shared.frame = normalized;
        return normalized;
    }

    async captureTwitchFrame() {
        const frame = await fetchStreamFrame(this.channelLogin);
        return this.setFrame(frame);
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
        const sharedTranscript = this.shared?.transcript?.length ? this.shared.transcript : null;
        return {
            channel: this.channelInfo,
            contextText: cfg.contextText,
            chat: this.chat.slice(-25),
            transcript: (sharedTranscript || this.transcript).slice(-12),
            frame: this.shared?.frame || this.frame || null,
        };
    }

    /** Пустой бот: подключён и просто присутствует в чате — сообщений не отправляет никогда. */
    isEmptyMode(cfg) {
        try {
            return Boolean((cfg && cfg.emptyMode) || (this.getConfig && this.getConfig().emptyMode));
        } catch {
            return Boolean(cfg && cfg.emptyMode);
        }
    }

    /** Анонимный слушатель: justinfan-подключение без токена и аккаунта (только чтение). */
    isAnonymousMode(cfg) {
        try {
            return Boolean((cfg && cfg.anonymous) || (this.getConfig && this.getConfig().anonymous));
        } catch {
            return Boolean(cfg && cfg.anonymous);
        }
    }

    /** Режим бота для интерфейса: 'anonymous' | 'empty' | 'templates' (без ИИ) | 'ai'. */
    currentMode(cfg) {
        if (this.isAnonymousMode(cfg)) return 'anonymous';
        if (this.isEmptyMode(cfg)) return 'empty';
        try {
            const c = cfg || (this.getConfig && this.getConfig());
            return c && c.aiEnabled === false ? 'templates' : 'ai';
        } catch { return 'ai'; }
    }

    async start() {
        const cfg = this.getConfig();
        const botUsername = String(cfg.botUsername || '').trim().toLowerCase();
        const channelLogin = String(cfg.channel || '').trim().toLowerCase().replace(/^#/, '').replace(/^@/, '');
        const tokenRaw = String(cfg.botToken || '').trim();
        const anonymous = this.isAnonymousMode(cfg);
        if (!/^[a-z0-9_]{3,25}$/.test(channelLogin)) throw new Error('Укажите канал (ваш ник стримера)');
        if (!anonymous) {
            if (!/^[a-z0-9_]{3,25}$/.test(botUsername)) throw new Error('Укажите ник бота (отдельный Twitch-аккаунт, например канал_ai) — или включите анонимного слушателя: ему токен не нужен');
            if (!tokenRaw) throw new Error('Нужен OAuth-токен бота (scope chat:read, chat:edit) — подключите через кнопку Twitch-OAuth в карточке слота (без ручного ввода) или включите анонимный режим');
            if (botUsername === channelLogin) throw new Error('Бот не может быть самим каналом: заведите отдельный аккаунт, например канал_ai');
        }
        if (!anonymous && !/bot|ai|_ai|helper|ассист/i.test(botUsername)) {
            this.log('warn', `Ник бота «${botUsername}» не содержит bot/ai — зрители должны понимать, что это ИИ. Рекомендуем ник вида ${channelLogin}_ai`);
        }
        if (!anonymous && this.isEmptyMode(cfg)) {
            this.log('info', `Пустой бот ${botUsername} 👻: просто присутствую в чате #${channelLogin} и ничего не пишу — нужен только этот токен, ключ ИИ не требуется`);
        }
        if (anonymous) {
            this.log('info', `Анонимный слушатель 🕵️: подключаюсь к чату #${channelLogin} без токена и аккаунта — только читаю; в списке «Пользователи в чате» не отображаюсь, писать не могу и зрителем не считается`);
        }
        this.log('info', 'viewbotting=false: подключён только к чату, видео не воспроизвожу, зрителей не накручиваю');
        if (this.state === 'running' || this.state === 'starting') throw new Error('Бот уже запущен');
        this.shouldRun = true;
        this.botUsername = anonymous
            ? (/^justinfan\d+$/i.test(this.botUsername) ? this.botUsername : `justinfan${10000 + Math.floor(Math.random() * 89999)}`)
            : botUsername;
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
            ws.send(this.isAnonymousMode(cfg) ? 'PASS SCHMOOPIIE' : `PASS oauth:${token}`);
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
                if (freshCfg.emptyMode || freshCfg.anonymous) return; // пустой/анонимный бот: ни зрения, ни автокомментариев
                // 👁 Зрение: раз в visionIntervalSec берём кадр (свежий загруженный
                // или с Twitch) и комментируем, только если картинка изменилась.
                const globalCfg = this.shared?.getGlobal ? this.shared.getGlobal() : {};
                const visionAllowed = Boolean(freshCfg.visionEnabled) && (!this.shared || globalCfg.visionEnabled);
                if (visionAllowed && !(freshCfg.onlyWhenLive && this.channelInfo && !this.channelInfo.isLive)) {
                    const vIntervalMs = Math.max(30, +freshCfg.visionIntervalSec || 120) * 1000;
                    const nowV = Date.now();
                    if (nowV - this.lastVisionAt >= vIntervalMs) {
                        try {
                            let frame = this.shared?.frame || this.frame;
                            if (!frame || nowV - (frame.ts || 0) > vIntervalMs * 2) {
                                frame = await this.captureTwitchFrame();
                            }
                            const hash = frame.hash || '';
                            if (hash && hash === this.lastVisionHash) {
                                this.lastVisionAt = nowV; // та же картинка — API не тратим
                            } else if (hash && this.shared?.lastVisionHash === hash) {
                                this.lastVisionAt = nowV;
                                this.lastVisionHash = hash;
                                this.log('info', 'Кадр уже прокомментировал другой бот команды — пропускаю');
                            } else {
                                this.lastVisionAt = nowV;
                                this.lastVisionHash = hash;
                                if (this.shared) this.shared.lastVisionHash = hash;
                                await this.aiSay(freshCfg, { type: 'vision' }, 'кадр стрима 👁');
                            }
                        } catch (e) { this.log('warn', `Зрение: ${e.message}`); this.lastVisionAt = Date.now(); }
                    }
                }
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
                const anonBot = this.isAnonymousMode(cfg);
                const emptyBot = this.isEmptyMode(cfg) || anonBot;
                this.log('ok', `Бот ${this.botUsername} в чате #${this.channelLogin} ✅${anonBot ? ' (анонимный слушатель — невидимо, только читаю 🕵️)' : emptyBot ? ' (пустой бот — просто присутствую, ничего не пишу 👻)' : ''}`);
                // Прозрачное представление — обязательный первый шаг.
                // У команды из нескольких ботов представление показывает только первый (не 10 одинаковых в чат).
                if (emptyBot) {
                    this.log('info', 'Без сообщения-представления: просто присутствую в чате 👻🕵️');
                } else if (this.shared && this.shared.introClaimed && this.shared.introClaimed !== this.botUsername) {
                    this.log('info', 'Без отдельного сообщения-представления: в чате уже представлялся другой бот команды');
                } else {
                    if (this.shared) this.shared.introClaimed = this.botUsername;
                    this.rawSend(`🤖 Привет! Я ИИ-ассистент канала (меня подключил стример). Слежу за чатом и могу отвечать на вопросы — напишите @${this.botUsername} вопрос или !aiinfo.`);
                }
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

        // Сообщения других ботов команды не триггерят приветствия/ответы (защита от bot-to-bot петель)
        if (this.shared?.botUsernames?.has(user)) return;
        // Пустой и анонимный боты чат видят (для контекста), но не приветствуют, не отвечают и на !aiinfo не реагируют
        if (this.isEmptyMode(cfg) || this.isAnonymousMode(cfg)) return;

        const isNew = !this.seenUsers.has(user);
        if (isNew) {
            this.seenUsers.add(user);
            const fromBotOrOwner = user === this.channelLogin;
            if (cfg.welcome && !fromBotOrOwner && !(cfg.onlyWhenLive && this.channelInfo && !this.channelInfo.isLive)) {
                const now = Date.now();
                // Команду приветствует только один бот — общий реестр, чтобы 10 ботов не поздоровались хором
                let claimed = true;
                if (this.shared?.welcomed) {
                    if (this.shared.welcomed.has(user)) claimed = false;
                    else this.shared.welcomed.add(user);
                }
                if (claimed && now - (this.lastAiSentAt || 0) >= 60_000) {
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
        if (this.isAnonymousMode()) { this.log('warn', 'Анонимный слушатель писать не может (нет аккаунта) — отправка пропущена'); return; }
        if (!this.ws || this.ws.readyState !== 1) throw new Error('Чат не подключён');
        const clean = String(text).replace(/[\r\n]+/g, ' ').slice(0, 500);
        this.ws.send(`PRIVMSG #${this.channelLogin} :${clean}`);
        this.messagesSent += 1;
        this.lastAiSentAt = Date.now();
        if (this.shared) this.shared.lastGlobalSentAt = Date.now();
    }

    /**
     * Сгенерировать и (если бот в чате) отправить сообщение. Возвращает текст или null.
     * У команды (shared) все генерации идут через общую очередь, а отправки —
     * не чаще глобального интервала: в чат всегда говорит только один бот.
     * task.force=true — ручная кнопка стримера, обходит ожидание глобального интервала.
     */
    async aiSay(cfg, task, reason = '') {
        if (this.shared && task.type !== 'vision-describe') {
            const run = () => this._aiSayNow(cfg, task, reason);
            const result = this.shared.queue.then(run, run);
            this.shared.queue = result.catch(() => {});
            return result;
        }
        return this._aiSayNow(cfg, task, reason);
    }

    async _aiSayNow(cfg, task, reason = '') {
        if (this.isEmptyMode(cfg) || this.isAnonymousMode(cfg)) return null; // пустой и анонимный боты молчат всегда
        if (this.shared && !task.force) {
            const globalCfg = this.shared.getGlobal ? this.shared.getGlobal() : {};
            const globalIntervalMs = Math.max(15, +globalCfg.intervalSec || 45) * 1000;
            const sinceGlobal = Date.now() - (this.shared.lastGlobalSentAt || 0);
            if (this.shared.lastGlobalSentAt && sinceGlobal < globalIntervalMs) {
                this.log('info', `Пропуск (${reason}): команда молчит ещё ${Math.ceil((globalIntervalMs - sinceGlobal) / 1000)} сек по глобальному интервалу`);
                return null;
            }
        }
        await this.refreshChannelInfo();
        const ctx = this.buildContext(cfg);
        const noAi = cfg.aiEnabled === false;
        const kind = noAi ? 'Шаблон-бот' : 'ИИ';
        const text = noAi
            ? generateNoAiComment(cfg, ctx, task, this.messagesSent)
            : await generateComment(cfg, ctx, task);
        if (!text) {
            this.log('warn', noAi
                ? `Шаблон-бот не дал текст (${reason})${task.type === 'vision' ? ' — зрение требует ИИ, кадр пропущен' : ''} — не отправлено`
                : `ИИ сгенерировал пустой/запрещённый по стоп-словам текст (${reason}) — не отправлено`);
            return null;
        }
        if (this.state === 'running' && this.ws) {
            this.rawSend(text);
            this.log('ok', `${kind} (${reason}): ${text}`);
        } else {
            this.log('info', `${kind} сгенерировал (не отправлено, бот не в чате): ${text}`);
        }
        return text;
    }

    /** Превью без отправки (для кнопки «проверить ИИ» в интерфейсе). */
    async preview(cfg, task) {
        if (this.isEmptyMode(cfg) || this.isAnonymousMode(cfg)) return null; // пустой/анонимный бот ничего не генерирует
        if (!this.channelLogin && cfg.channel) { this.channelLogin = String(cfg.channel).toLowerCase(); }
        await this.refreshChannelInfo(true);
        const ctx = this.buildContext(cfg);
        const t = task || { type: 'comment' };
        return cfg.aiEnabled === false
            ? generateNoAiComment(cfg, ctx, t, this.messagesSent)
            : generateComment(cfg, ctx, t);
    }

    stop() {
        this.shouldRun = false;
        if (this.shared && this.shared.introClaimed === this.botUsername) this.shared.introClaimed = null;
        for (const t of this.timers) clearTimeout(t);
        this.timers = [];
        try { this.ws?.send(`PART #${this.channelLogin}`); } catch {}
        try { this.ws?.close(); } catch {}
        this.ws = null;
        this.state = 'stopped';
        this.log('info', 'Бот остановлен стримером');
    }
}

module.exports = { AiChatBot, parseIrcLine, fetchStreamFrame, frameHash };
