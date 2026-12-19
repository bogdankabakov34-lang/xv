'use strict';
/**
 * Консольная версия Twitch Growth (без веб-интерфейса).
 *
 *   node twitch-growth/cli.js <ник> [--game "Counter-Strike 2"] [--title "Заголовок"] [--when "сегодня в 19:00"]
 *
 * Печатает: статус канала, оценку заголовка, готовый анонс и план роста.
 * Пример:  node twitch-growth/cli.js shroud --game "Counter-Strike 2" --title "Играем с подписчиками!"
 */

const { demoChannel } = require('./server');

function parseArgs(argv) {
    const args = { login: '', game: '', title: '', when: '' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--game') args.game = argv[++i] || '';
        else if (a === '--title') args.title = argv[++i] || '';
        else if (a === '--when') args.when = argv[++i] || '';
        else if (!a.startsWith('--') && !args.login) args.login = a;
    }
    return args;
}

async function fetchChannel(login) {
    // Переиспользуем тот же путь данных, что и веб-сервер: decapi.me -> демо
    try {
        const base = 'https://decapi.me/twitch';
        const get = async (what) => {
            const r = await fetch(`${base}/${what}/${login}`, { signal: AbortSignal.timeout(5000) });
            return r.ok ? (await r.text()).trim() : '';
        };
        const [viewers, followers, title, game] = await Promise.all([
            get('viewercount'), get('followercount'), get('title'), get('game'),
        ]);
        const viewerCount = parseInt(viewers, 10);
        const followerCount = parseInt(followers, 10);
        if (Number.isFinite(followerCount) || Number.isFinite(viewerCount)) {
            return {
                login: login.toLowerCase(), isLive: viewerCount > 0,
                viewerCount: Number.isFinite(viewerCount) ? viewerCount : 0,
                followerCount: Number.isFinite(followerCount) ? followerCount : null,
                title, game, source: 'decapi', demo: false,
            };
        }
    } catch { /* ниже демо */ }
    return demoChannel(login);
}

function scoreTitle(title) {
    const t = (title || '').trim();
    if (!t) return null;
    const upper = (t.match(/[A-ZА-ЯЁ]/g) || []).length;
    const letters = (t.match(/[A-Za-zА-Яа-яЁё]/g) || []).length || 1;
    const parts = [
        ['Длина 30–70', t.length >= 30 && t.length <= 70 ? 100 : t.length < 30 ? 40 : 60],
        ['Без КАПСА', upper / letters > 0.5 ? 10 : 100],
        ['Хук/вопрос/цифра', /[?]|день\s*\d|#?\d|серия|с нуля|челлендж|марафон|по заявкам/i.test(t) ? 100 : 35],
    ];
    return { total: Math.round(parts.reduce((a, [, v]) => a + v, 0) / parts.length), parts };
}

(async () => {
    const args = parseArgs(process.argv.slice(2));
    if (!/^[a-zA-Z0-9_]{3,25}$/.test(args.login)) {
        console.log('Использование: node twitch-growth/cli.js <ник> [--game "Игра"] [--title "Заголовок"] [--when "сегодня в 19:00"]');
        process.exit(1);
    }
    const ch = await fetchChannel(args.login);
    const title = args.title || ch.title || 'Стрим начался';
    const game = args.game || ch.game || '';

    console.log('\n🎬 Twitch Growth — ' + args.login);
    console.log('─'.repeat(56));
    if (ch.demo) console.log('⚠️  ДЕМО-ДАННЫЕ (нет сети/Twitch API). Задайте TWITCH_CLIENT_ID — см. twitch-growth/README.md');
    console.log(`Статус:      ${ch.isLive ? '🔴 В ЭФИРЕ' : 'офлайн'}   Источник: ${ch.source}`);
    console.log(`Зрители:     ${ch.viewerCount}`);
    console.log(`Подписчики:  ${ch.followerCount ?? '—'}`);
    if (game) console.log(`Категория:   ${game}`);
    console.log(`Заголовок:   ${title}`);

    const score = scoreTitle(title);
    if (score) {
        console.log(`\nОценка заголовка: ${score.total}/100`);
        for (const [name, v] of score.parts) console.log(`  ${v >= 75 ? '✅' : '⚠️ '} ${name}: ${v}`);
    }

    console.log('\n📣 Анонс для Telegram:');
    console.log('─'.repeat(56));
    console.log(`🔴 ${args.login} в эфире!`);
    console.log(`\n🎮 ${title}`);
    if (game) console.log(`Категория: ${game}`);
    if (args.when) console.log(`🕗 ${args.when}`);
    console.log(`\n👉 https://twitch.tv/${args.login.toLowerCase()}`);

    const f = ch.followerCount ?? 0;
    console.log('\n🌱 План роста:');
    if (f < 50) console.log('  • Стримите в маленькой категории, где будете в топе каталога; расписание 3–4 раза в неделю в одно время.');
    else if (f < 500) console.log('  • Главный источник роста — клипы в Shorts/Клипы + взаимные рейды каналам вашего размера.');
    else if (f < 5000) console.log('  • Серийный контент по одной рубрике, личные приветствия в чате, анонсы в Discord/Telegram за час до эфира.');
    else console.log('  • Масштабируйте лучший формат, коллабы, следите за удержанием и конверсией в подписку.');
    console.log('  • Фейковые зрители запрещены ToS Twitch и ведут к бану — растите только реальных людей.\n');
})();
