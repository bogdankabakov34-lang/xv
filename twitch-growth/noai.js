'use strict';
/**
 * Режим бота БЕЗ ИИ: шаблонные сообщения вместо генерации моделью.
 *
 * Работает без API-ключа: приветствия, периодические комментарии,
 * ответы на частые вопросы по контексту канала (правила/расписание/ссылки
 * стример задаёт в поле «Контекст канала») и простая сводка чата по статистике.
 * Зрение в этом режиме недоступно (нужна мультимодальная модель) — задача
 * vision возвращает null, бот честно пропускает кадр.
 */

const { sanitizeChatText } = require('./ai');

const COMMENT_TEMPLATES = [
    'Как настроение, чат? Пишите, что думаете по ходу стрима 👇',
    'Кто смотрит стрим впервые — добро пожаловать! Задавайте вопросы в чате 🙂',
    'Напомню: все ссылки и расписание — в описании канала под стримом.',
    'Кстати, лучшие моменты можно клиповать кнопкой с ножницами под плеером 🎬',
    'Чат, поддержите стримера лайком и комментарием — это правда помогает каналу 💜',
    'Расскажите в чате, как ваши дела сегодня?',
    'Если пропустили начало — не страшно, стрим сохранится в записи на канале.',
    'Голосуйте в чате: продолжаем так же или делаем что-то новое?',
    'Спасибо, что вы здесь! Каждый зритель на счету 🙏',
    'Делитесь стримом с друзьями — чем больше своих в чате, тем веселее 💜',
];

const WELCOME_TEMPLATES = [
    'Привет, {user}! 👋 Добро пожаловать на стрим — задавай вопросы в чате, стример всё видит.',
    '{user}, привет! Рады тебе здесь 💜 Можешь спросить меня про расписание и правила — просто напиши вопрос в чат.',
    'О, {user} заглянул! Привет! 👋 Усаживайся поудобнее.',
    'Привет-привет, {user}! Хорошего стрима тебе 🙂',
];

const HEARING_TEMPLATES = [
    'Согласен со стримером! А вы что думаете, чат?',
    'Хорошая мысль. Чат, поддержите в сообщениях?',
    'Вот это поворот. Пишите реакции в чат 👇',
    'Интересно! Задавайте свои вопросы по ходу стрима.',
];

const FALLBACK_ANSWERS = [
    'Хороший вопрос! Точный ответ знает стример — он читает чат 🙂',
    'Зафиксировал вопрос для стримера 👀 А пока расскажи, как тебе стрим?',
    'Не уверен, но стример точно подскажет чуть позже в эфире.',
];

function pick(arr, seed) {
    return arr[Math.abs(Math.trunc(seed) || 0) % arr.length];
}

function fill(tpl, ctx, task) {
    const ch = ctx?.channel || {};
    return String(tpl)
        .replaceAll('{user}', task.user || '')
        .replaceAll('{game}', ch.game || '')
        .replaceAll('{title}', ch.title || '')
        .replaceAll('{viewers}', String(ch.viewerCount ?? ''))
        .replaceAll('{channel}', ch.login || '');
}

function contextLines(ctx) {
    return String(ctx?.contextText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function extractLine(ctx, re) {
    return contextLines(ctx).find((l) => re.test(l)) || null;
}

function extractLinks(ctx) {
    const found = String(ctx?.contextText || '').match(/https?:\/\/[^\s)]+/gi) || [];
    return [...new Set(found)].slice(0, 3).join(' · ');
}

function faqAnswer(cfg, ctx, task, seed) {
    const q = String(task.question || '').toLowerCase();
    const ch = ctx?.channel || {};

    if (/кто ты|ты бот|ты ии|ты настоящий|автор/.test(q)) {
        return `Я — бот-ассистент этого канала (работаю по шаблонам, без ИИ). Помогаю стримеру приветствовать зрителей и отвечать на частые вопросы 🤖`;
    }
    if (/когда.*стрим|расписани|следующ|во сколько|когда начал|когда следующий/.test(q)) {
        const line = extractLine(ctx, /расписани|стримы|эфир|будн|выходн|по .*дням|в \d\d:\d\d/i);
        return line || 'Расписание стримов — в описании канала под плеером и в закреплённых сообщениях 📅';
    }
    if (/дискорд|discord|телеграм|telegram|соцсет|ссылки|где.*найти|ютуб|youtube|vk|вк/.test(q)) {
        const links = extractLinks(ctx);
        return links ? `Наши ссылки: ${links}` : 'Все ссылки (Discord, Telegram, соцсети) — в описании канала под стримом 🔗';
    }
    if (/правил|модерац|можно ли|запрещ|бан/.test(q)) {
        const line = extractLine(ctx, /правил|модерац|запрещ|нельзя|можно/i);
        return line || 'Главное правило простое: уважайте друг друга и стримера в чате 💜';
    }
    if (/во что|какая игра|что за игра|играет/.test(q)) {
        return ch.game ? `Сейчас играем в: ${ch.game}${ch.title ? ` — «${ch.title}»` : ''}` : 'Категория стрима указана прямо под плеером 🎮';
    }
    if (/клип|нарезк|момент/.test(q)) {
        return 'Лучшие моменты можно нарезать клипом кнопкой «Клип» под плеером — стример потом посмотрит 🎬';
    }
    if (/подпис|фоллов|сабскрайб|лайк/.test(q)) {
        return 'Подписка — кнопка под плеером, это бесплатно и сильно помогает каналу 💜';
    }
    if (/рейд|raid/.test(q)) {
        return 'После стрима мы рейдим коллег по категории — заходите поддержать и их тоже!';
    }
    if (/привет|здравств|хай|салют|добрый/.test(q) && q.length < 60) {
        return fill(pick(WELCOME_TEMPLATES, seed), ctx, task);
    }
    if (/спасибо|благодар/.test(q)) {
        return `Всегда пожалуйста, ${task.user || ''}! Рады, что ты с нами 💜`.replace(/\s+/g, ' ').trim();
    }
    return fill(pick(FALLBACK_ANSWERS, seed), ctx, task);
}

function summaryNoAi(ctx) {
    const chat = ctx?.chat || [];
    if (!chat.length) return 'В чате пока тихо — задавайте вопросы и рассказывайте, как проходит ваш день 🙂';
    const counts = {};
    for (const m of chat) counts[m.user] = (counts[m.user] || 0) + 1;
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([u]) => u);
    const unique = Object.keys(counts).length;
    return `💬 Активность чата: ${chat.length} сообщений от ${unique} человек${top.length ? ` · самые активные: ${top.join(', ')}` : ''}. Продолжаем общаться!`;
}

function generateNoAiComment(cfg, ctx, task, seed = 0) {
    const t = task?.type || 'comment';
    let text = null;
    if (t === 'vision' || t === 'vision-describe') {
        return null; // видеть без ИИ нельзя — бот честно пропускает кадр
    } else if (t === 'answer') {
        text = faqAnswer(cfg, ctx, task, seed);
    } else if (t === 'welcome') {
        text = fill(pick(WELCOME_TEMPLATES, seed), ctx, task);
    } else if (t === 'summary') {
        text = summaryNoAi(ctx);
    } else if (t === 'hearing') {
        text = fill(pick(HEARING_TEMPLATES, seed), ctx, task);
    } else {
        text = fill(pick(COMMENT_TEMPLATES, seed), ctx, task);
    }
    return sanitizeChatText(text, {
        stopWords: String(cfg.stopWords || '').split(',').map((s) => s.trim()).filter(Boolean),
        // В ответах без ИИ ссылки берутся только из контекста самого стримера — это его собственные ссылки
        allowLinks: Boolean(cfg.allowLinks) || t === 'answer',
    });
}

module.exports = { generateNoAiComment };
