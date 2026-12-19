'use strict';
const $ = (id) => document.getElementById(id);
const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

let channel = store.get('tg_channel', null);      // последние данные канала
let history = [];                                  // [{t, viewers}]
let annPlatform = 'telegram';
let autoTimer = null;

// ---------------- Канал ----------------
function fmtUptime(sec) {
    if (!sec) return '—';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return h > 0 ? `${h} ч ${m} мин` : `${m} мин`;
}
function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Этап канала по подписчикам -> персональный план роста
function growthPlan(ch) {
    const f = ch.followerCount ?? 0;
    const plan = [];
    if (f < 50) {
        plan.push('Этап «0 → первые зрители»: не гонитесь за каталогом большой игры — стримите в маленькой категории, где вы будете в топе списка.');
        plan.push('Фиксированное расписание 3–4 раза в неделю в одно время: регулярность — главный сигнал алгоритму и зрителям.');
        plan.push('Расскажите о стриме друзьям и в своих соцсетях (блок 4 ниже) — первые 3–5 зрителей дают стартовый импульс.');
    } else if (f < 500) {
        plan.push('Этап «50 → 500»: клипы! Нарезайте лучшие моменты эфира в короткие видео (TikTok/YouTube Shorts/VK Клипы) со ссылкой на канал — это №1 источник новых подписчиков.');
        plan.push('Делайте рейды каналам вашего размера в той же категории после эфира и коллабы — зрители перетекают между вами.');
        plan.push('Следите за медианой категории (блок 5): если медиана 200+, а вас 10 — выбирайте часы с меньшей конкуренцией или соседнюю категорию.');
    } else if (f < 5000) {
        plan.push('Этап «500 → 5 000»: серия контента по одной игре/рубрике работает лучше случайных стримов — зрители возвращаются за продолжением.');
        plan.push('Общайтесь с чатом лично (читайте каждый ник вслух) — удержание сейчас важнее охвата: досматриваемость двигает вас в рекомендациях.');
        plan.push('Заведите Discord/Telegram-канал и шлите анонсы за час до эфира, а не после начала.');
    } else {
        plan.push('Этап «5 000+»: масштабируйте то, что уже залетело: серия, рубрика, гостевые стримы и совместные эфиры с соседями по категории.');
        plan.push('Мультиязычные заголовки и категории, расписание в описании профиля, VOD с таймкодами ключевых моментов.');
        plan.push('Смотрите на среднее время просмотра и конверсию в подписку, а не на пиковый онлайн — это метрики партнёрки.');
    }
    if (ch.isLive) plan.push(`Сейчас вы в эфире (${ch.viewerCount} зрителей): закрепите в чате ссылку на Discord/соцсеть и попросите клиповать лучшие моменты.`);
    else plan.push('Сейчас офлайн: запланируйте следующий эфир и отправьте анонс (блок 4) за сутки и за час до начала.');
    return plan;
}

function renderChannel(ch) {
    channel = ch; store.set('tg_channel', ch);
    const plan = growthPlan(ch).map((p) => `<li>${escapeHtml(p)}</li>`).join('');
    $('channelOut').innerHTML = `
      <div class="channelHead">
        ${ch.avatar ? `<img src="${escapeHtml(ch.avatar)}" alt="" onerror="this.remove()">` : ''}
        <div>
          <strong style="font-size:1.25rem">${escapeHtml(ch.displayName || ch.login)}</strong>
          ${ch.demo ? ' <span class="demoTag">ДЕМО-ДАННЫЕ</span>' : ''}
          <div style="margin-top:4px">${ch.isLive ? '<span class="liveBadge">● В ЭФИРЕ</span>' : '<span class="offBadge">ОФЛАЙН</span>'}
          <a href="https://twitch.tv/${encodeURIComponent(ch.login)}" target="_blank" rel="noopener">twitch.tv/${escapeHtml(ch.login)}</a>
          <span class="hint">· источник: ${escapeHtml(ch.source)}</span></div>
        </div>
      </div>
      ${ch.title ? `<div class="channelTitle">«${escapeHtml(ch.title)}»</div>` : ''}
      <div class="stats">
        <div class="stat"><span>Зрителей сейчас</span><b>${ch.viewerCount ?? '—'}</b></div>
        <div class="stat"><span>Подписчиков</span><b>${ch.followerCount ?? '—'}</b></div>
        <div class="stat"><span>Категория</span><b style="font-size:1.05rem">${escapeHtml(ch.game || '—')}</b></div>
        <div class="stat"><span>В эфире уже</span><b>${fmtUptime(ch.uptimeSec)}</b></div>
      </div>
      ${ch.demo && ch.note ? `<div class="hint" style="margin-bottom:8px">ℹ️ ${escapeHtml(ch.note)}</div>` : ''}
      <h3>Ваш план роста</h3>
      <ul class="planList">${plan}</ul>`;
    // подтянуть игру/заголовок в анонсы
    if (ch.game && !$('annGame').value) $('annGame').value = ch.game;
    if (ch.title && !$('titleInput').value) $('titleInput').value = ch.title;
    updateAnnouncement();
}

async function loadChannel() {
    const login = $('loginInput').value.trim().replace(/^@/, '');
    if (!login) return;
    $('channelOut').innerHTML = '<span class="hint">Запрашиваю канал…</span>';
    try {
        const r = await fetch(`/api/channel?login=${encodeURIComponent(login)}`);
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Ошибка сети');
        renderChannel(data);
        history.push({ t: Date.now(), viewers: data.viewerCount || 0 });
        if (history.length > 120) history.shift();
        drawChart();
    } catch (e) {
        $('channelOut').innerHTML = `<span class="err">Не удалось проверить канал: ${escapeHtml(e.message)}</span>`;
    }
}
$('channelForm').addEventListener('submit', (e) => { e.preventDefault(); loadChannel(); });
$('autoRefresh').addEventListener('change', (e) => {
    clearInterval(autoTimer);
    if (e.target.checked) autoTimer = setInterval(loadChannel, 30000);
});

// ---------------- График ----------------
function drawChart() {
    const cv = $('chart'); const ctx = cv.getContext('2d');
    const W = cv.width, H = cv.height, pad = 34;
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = '#2f2f35'; ctx.fillStyle = '#adadb8'; ctx.font = '11px sans-serif';
    if (!history.length) { ctx.fillText('Нет данных', pad, 24); return; }
    const max = Math.max(...history.map((p) => p.viewers), 5);
    for (let i = 0; i <= 4; i++) {
        const y = pad + (H - 2 * pad) * (1 - i / 4);
        ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(W - 10, y); ctx.stroke();
        ctx.fillText(String(Math.round((max * i) / 4)), 4, y + 4);
    }
    ctx.strokeStyle = '#9146ff'; ctx.lineWidth = 2.5; ctx.beginPath();
    history.forEach((p, i) => {
        const x = pad + (W - pad - 14) * (history.length === 1 ? 1 : i / (history.length - 1));
        const y = pad + (H - 2 * pad) * (1 - p.viewers / max);
        i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.stroke();
    $('chartNote').textContent = `Точек: ${history.length}, максимум: ${max}. Обновлено: ${new Date().toLocaleTimeString('ru-RU')}`;
}

// ---------------- Оптимизатор заголовка ----------------
function scoreTitle(title) {
    const t = (title || '').trim();
    const crit = [];
    const len = t.length;
    crit.push({ name: 'Длина (30–70)', v: len === 0 ? 0 : len < 30 ? 40 : len <= 70 ? 100 : Math.max(30, 100 - (len - 70)) });
    const upper = (t.match(/[A-ZА-ЯЁ]/g) || []).length, letters = (t.match(/[A-Za-zА-Яа-яЁё]/g) || []).length || 1;
    crit.push({ name: 'Без КАПСА', v: upper / letters > 0.5 ? 10 : 100 });
    crit.push({ name: 'Хук / вопрос / цифре', v: /[?]|день\s*\d|#?\d|серия|с нуля|челлендж|марафон|без|вместе|по заявкам/i.test(t) ? 100 : 35 });
    const emoji = (t.match(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu) || []).length;
    crit.push({ name: 'Эмодзи в меру (0–2)', v: emoji <= 2 ? 100 : emoji <= 4 ? 60 : 25 });
    crit.push({ name: 'Нет ложного кликбейта', v: /\b(бесплатно|розыгрыш|выиграй|1000\s*баксов|шара)\b/i.test(t) && !/розыгрыш|бесплатно/i.test($('annGame')?.value || '') ? 30 : 100 });
    const total = Math.round(crit.reduce((a, c) => a + c.v, 0) / crit.length);
    return { total, crit };
}
function renderTitle() {
    const t = $('titleInput').value;
    if (!t.trim()) { $('titleScore').innerHTML = ''; $('titleVariants').innerHTML = ''; return; }
    const { total, crit } = scoreTitle(t);
    $('titleScore').innerHTML = `<div style="margin-top:10px"><strong>Оценка: ${total}/100</strong> ${total >= 75 ? '✅ отличный заголовок' : total >= 50 ? '🆗 рабочий, есть куда улучшить' : '⚠️ слабый — посмотрите критерии ниже'}</div>
      <div class="scorebar"><div class="scorefill" style="width:${total}%"></div></div>
      ${crit.map((c) => `<div class="crit"><span>${c.name}</span><span class="bar"><i style="width:${c.v}%"></i></span><span>${c.v}</span></div>`).join('')}`;
    const game = $('annGame').value.trim() || channel?.game || '[игра]';
    const clean = t.replace(/[!]{2,}/g, '!').replace(/\s+/g, ' ').trim();
    const variants = [
        `${clean} | ${game}`,
        `🔥 ${clean} — заходите в чат!`,
        `${game} | ${clean.charAt(0).toUpperCase() + clean.slice(1)}`,
    ].filter((v, i, a) => a.indexOf(v) === i);
    $('titleVariants').innerHTML = '<h3>Варианты (клик — подставить):</h3>' +
        variants.map((v) => `<div class="variant" data-v="${escapeHtml(v)}">${escapeHtml(v)}</div>`).join('');
    document.querySelectorAll('.variant').forEach((el) => el.addEventListener('click', () => {
        $('titleInput').value = el.dataset.v; renderTitle(); updateAnnouncement();
    }));
}
$('titleInput').addEventListener('input', () => { renderTitle(); updateAnnouncement(); });

// ---------------- Анонсы ----------------
const ANN_TEMPLATES = {
    telegram: ({ login, title, game, whenText }) => `🔴 ${login} в эфире!\n\n🎮 ${title || 'Стрим начался'}\n${game ? `Категория: ${game}\n` : ''}${whenText ? `🕗 ${whenText}\n` : ''}\n👉 https://twitch.tv/${login}\n\nЗаглядывайте в чат — будем рады каждому 💜`,
    discord: ({ login, title, game, whenText }) => `🔴 **${login} в эфире!**\n\n🎮 ${title || 'Стрим начался'}${game ? `\nКатегория: ${game}` : ''}${whenText ? `\n🕗 ${whenText}` : ''}\n\n👉 https://twitch.tv/${login}`,
    vk: ({ login, title, game, whenText }) => `Друзья, я в эфире на Twitch! 🎬\n\n${title || 'Стрим начался'}${game ? `\nИграем в: ${game}` : ''}${whenText ? `\nКогда: ${whenText}` : ''}\n\nСмотреть: https://twitch.tv/${login}\nБуду рад вашим сообщениям в чате!`,
    x: ({ login, title, game }) => `🔴 LIVE на Twitch: ${title || 'стрим начался'}${game ? ` | ${game}` : ''} — заходите! https://twitch.tv/${login} #twitch #стрим`,
};
function currentAnnData() {
    return {
        login: (channel?.login || $('loginInput').value.trim().replace(/^@/, '') || 'ваш_канал'),
        title: $('titleInput').value.trim(),
        game: $('annGame').value.trim(),
        whenText: $('annWhen').value.trim(),
    };
}
function updateAnnouncement() {
    $('annText').value = ANN_TEMPLATES[annPlatform](currentAnnData());
}
$('annTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button'); if (!btn) return;
    annPlatform = btn.dataset.platform;
    document.querySelectorAll('#annTabs button').forEach((b) => b.classList.toggle('active', b === btn));
    updateAnnouncement();
});
['annGame', 'annWhen'].forEach((id) => $(id).addEventListener('input', () => { updateAnnouncement(); renderTitle(); }));
$('copyAnn').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('annText').value); $('copyMsg').innerHTML = '<span class="ok">Скопировано ✅</span>'; }
    catch { $('annText').select(); document.execCommand('copy'); $('copyMsg').innerHTML = '<span class="ok">Скопировано ✅</span>'; }
    setTimeout(() => ($('copyMsg').textContent = ''), 2500);
});

// автоотправка анонсов (webhook/токены — только из localStorage этого браузера)
['discordWebhook', 'tgToken', 'tgChat'].forEach((id) => {
    $(id).value = store.get('tg_' + id, '');
    $(id).addEventListener('input', () => store.set('tg_' + id, $(id).value.trim()));
});
async function sendAnnounce(platform) {
    const msg = $('sendMsg');
    msg.innerHTML = '<span class="hint">Отправляю…</span>';
    const d = currentAnnData();
    const body = { platform, ...d };
    if (platform === 'discord') body.webhookUrl = $('discordWebhook').value.trim();
    if (platform === 'telegram') { body.botToken = $('tgToken').value.trim(); body.chatId = $('tgChat').value.trim(); }
    try {
        const r = await fetch('/api/announce', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const data = await r.json();
        msg.innerHTML = r.ok ? `<span class="ok">Анонс ушёл в ${platform} ✅</span>` : `<span class="err">${escapeHtml(data.error)}</span>`;
    } catch (e) { msg.innerHTML = `<span class="err">${escapeHtml(e.message)}</span>`; }
}
$('sendDiscord').addEventListener('click', () => sendAnnounce('discord'));
$('sendTelegram').addEventListener('click', () => sendAnnounce('telegram'));

// ---------------- Категория / рейды ----------------
$('catBtn').addEventListener('click', async () => {
    const game = $('catInput').value.trim() || channel?.game || $('annGame').value.trim();
    if (!game) { $('catOut').innerHTML = '<span class="err">Укажите игру или сначала проверьте канал.</span>'; return; }
    $('catInput').value = game;
    $('catOut').innerHTML = '<span class="hint">Анализирую категорию…</span>';
    try {
        const r = await fetch(`/api/category?game=${encodeURIComponent(game)}`);
        const d = await r.json();
        if (!r.ok) throw new Error(d.error);
        let html = `<div class="idea"><strong>${escapeHtml(d.game)}</strong> · <a href="${escapeHtml(d.directoryUrl)}" target="_blank" rel="noopener">открыть категорию на Twitch ↗</a>`;
        if (d.demo) html += `<div class="hint">${escapeHtml(d.note || '')}</div>`;
        html += '</div>';
        if (d.stats) {
            const small = d.stats.smallChannels || [];
            html += `<p>В топе категории живые каналы: <b>${d.stats.liveChannels}</b>, суммарно зрителей <b>${d.stats.totalViewers}</b>, медиана <b>${d.stats.medianViewers}</b>. `
                + (d.stats.medianViewers > 300
                    ? 'Категория крупная: пробиваться в каталоге тяжело — стримите в спокойные часы (см. тепловую карту) или берите соседнюю, меньшую категорию.'
                    : 'Категория по силам маленькому каналу: в прайм-тайм реально попасть наверх каталога.') + '</p>';
            if (small.length) {
                html += '<h3>Кандидаты на рейд/коллаб (3–60 зрителей — рейд от вас заметят и часто ответят взаимностью):</h3>' +
                    small.map((s) => `<a class="smallCh" href="https://twitch.tv/${encodeURIComponent(s.login)}" target="_blank" rel="noopener">${escapeHtml(s.displayName)} · 👁 ${s.viewerCount}</a>`).join('');
            }
        } else {
            html += '<p class="hint">Совет по рейдам без API: откройте категорию по ссылке выше, отсортируйте по зрителям и найдите каналы на 5–50 зрителей — это ваш круг для взаимных рейдов и совместных стримов.</p>';
        }
        $('catOut').innerHTML = html;
    } catch (e) {
        $('catOut').innerHTML = `<span class="err">${escapeHtml(e.message)}</span>`;
    }
});

// Тепловая карта: эвристика RU-аудитории (часы в локальном времени зрителя)
function heatValue(day, hour) {
    const weekend = day === 0 || day === 6;
    if (hour >= 19 && hour <= 22) return 3;
    if (weekend && hour >= 14 && hour <= 18) return 3;
    if (hour >= 12 && hour <= 17) return weekend ? 2 : 1;
    if (hour >= 23) return hour <= 23 ? 2 : 0;
    if (hour < 9) return 0;
    return 1;
}
(function renderHeat() {
    const days = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
    const hours = [10, 12, 14, 16, 18, 19, 20, 21, 22, 23];
    let html = '<table class="heatTable"><tr><th></th>' + hours.map((h) => `<th>${h}:00</th>`).join('') + '</tr>';
    days.forEach((d, i) => {
        html += `<tr><th>${d}</th>` + hours.map((h) => `<td class="cell${heatValue(i + 1, h)}">${heatValue(i + 1, h) === 3 ? '★' : ''}</td>`).join('') + '</tr>';
    });
    $('heat').innerHTML = html + '</table><div class="hint">★ — лучшее время для RU Twitch. Подбирайте часы, когда вы сможете стримить регулярно, а не разово.</div>';
})();

// ---------------- Чек-лист ----------------
const CHECKS = {
    checkBefore: [
        'Заголовок по оптимизатору (блок 3), категория и теги выставлены',
        'Анонс в Telegram/Discord/VK за 1 час (блок 4)',
        'Сцена, свет, звук и микрофон проверены (тестовый эфир 30 сек)',
        'Расписание стримов заполнено в профиле Twitch',
    ],
    checkDuring: [
        'Поприветствовал каждого, кто зашёл (читайте ники вслух)',
        'Закрепил ссылку на Telegram/Discord в чате',
        'Попросил клиповать лучшие моменты',
        'В конце — рейд каналу вашего размера (блок 5)',
    ],
    checkAfter: [
        'Нарезал 2–3 клипа и выложил в Shorts/Клипы со ссылкой на канал',
        'Поблагодарил рейдеров и новых подписчиков лично',
        'Записал, что сработало: пик онлайна, тема, игра — для следующего плана',
        'Анонсировал следующий эфир в соцсетях',
    ],
};
function renderChecks() {
    const saved = store.get('tg_checks', {});
    let total = 0, done = 0;
    for (const [boxId, items] of Object.entries(CHECKS)) {
        $(boxId).innerHTML = items.map((text, i) => {
            const key = `${boxId}_${i}`; total++;
            const isDone = Boolean(saved[key]); if (isDone) done++;
            return `<label class="checkItem ${isDone ? 'done' : ''}"><input type="checkbox" data-key="${key}" ${isDone ? 'checked' : ''}><span>${escapeHtml(text)}</span></label>`;
        }).join('');
    }
    $('checkProgress').textContent = `${total ? Math.round((done / total) * 100) : 0}%`;
    document.querySelectorAll('.checkItem input').forEach((cb) => cb.addEventListener('change', () => {
        const s = store.get('tg_checks', {}); s[cb.dataset.key] = cb.checked; store.set('tg_checks', s); renderChecks();
    }));
}
renderChecks();

// ---------------- Идеи и план ----------------
const IDEAS = [
    'Стрим по заявкам чата: зрители голосуют за игру/задание каждый час.',
    'Челлендж «проиграл — штраф»: проигрыш = отжимания / смена скина / колесо фортуны из чата.',
    'Прохождение с нуля хардкор-режима: серия по дням, прогресс сохраняйте в заголовке («День 3»).',
    'Совместный стрим с каналом вашего размера из той же категории (коллаб расширяет аудиторию вдвое).',
    '«Разбор с чатом»: зрители присылают свои клипы/ре plays — разберите вместе после игры.',
    'Тематический вечер: только сюжетные миссии / только катсцены с обсуждением / лор-вечер.',
    'Турнир для зрителей в вашей игре: анонс за неделю, приз — роль в Discord и совместный стрим.',
    'Реакции и обсуждение новостей игры с чатом после основного стрима (30 минут).',
];
$('ideaBtn').addEventListener('click', () => {
    const game = $('annGame').value.trim() || channel?.game || '';
    const idea = IDEAS[Math.floor(Math.random() * IDEAS.length)];
    $('ideaOut').innerHTML = `<div class="idea">💡 ${escapeHtml(idea)}${game ? `<br><span class="hint">Под вашу категорию «${escapeHtml(game)}»: адаптируйте идею под её механики и обязательно укажите игру в заголовке.</span>` : ''}</div>`;
});
$('planBtn').addEventListener('click', () => {
    const game = $('annGame').value.trim() || channel?.game || 'вашей игры';
    const days = [
        'День 1–2: обычный стрим в прайм-тайм (точка отсчёта) — замерьте средний онлайн и конверсию в подписку.',
        'День 3–4: клипы с прошлого стрима в Shorts/Клипы (по 2 в день) + анонс следующего эфира.',
        'День 5: коллаб или взаимный рейд с каналом вашего размера из категории.',
        'День 6–7: тематический/челлендж-стрим из генератора идей выше; анонс за сутки.',
        'День 8–10: повторите формат, который дал лучший пик онлайна; остальные идеи отложите.',
        'День 11–12: гостевой сегмент/турнир для зрителей; сбор вопросов чата на следующий эфир.',
        'День 13–14: подведите итоги в соцсетях (цифры, лучшие клипы), спланируйте игры рубрики на месяц по категории «' + game + '».',
    ];
    $('ideaOut').innerHTML = '<div class="idea"><strong>План на 14 дней:</strong><ul class="planList">' +
        days.map((d) => `<li>${escapeHtml(d)}</li>`).join('') + '</ul></div>';
});

// ---------------- ИИ-ассистент ----------------
let aiPresets = {};
let aiClearApiKey = false;
let aiClearBotToken = false;
let aiLogsSeen = 0;

function aiMsg(html, isError = false) {
    $('aiMsg').innerHTML = html ? `<span class="${isError ? 'err' : 'ok'}">${html}</span>` : '';
}
function providerPreset() { return aiPresets[$('aiProvider').value] || {}; }

function collectAiConfig() {
    const cfg = {
        provider: $('aiProvider').value,
        baseUrl: $('aiBaseUrl').value.trim(),
        model: $('aiModel').value.trim(),
        apiKey: $('aiApiKey').value,
        temperature: parseFloat($('aiTemperature').value),
        botUsername: $('aiBotUsername').value.trim(),
        botToken: $('aiBotToken').value,
        channel: $('aiChannel').value.trim() || ($('loginInput').value || '').trim(),
        persona: $('aiPersona').value,
        contextText: $('aiContext').value,
        stopWords: $('aiStopWords').value,
        allowLinks: $('aiAllowLinks').checked,
        aiEnabled: $('aiEnabledMain')?.checked !== false,
        emptyMode: $('aiEmptyMain')?.checked === true,
        anonymous: $('aiAnonymousMain')?.checked === true,
        autoComment: $('aiAutoComment').checked,
        answerMentions: $('aiAnswer').checked,
        welcome: $('aiWelcome').checked,
        onlyWhenLive: $('aiOnlyLive').checked,
        autoIntervalSec: parseInt($('aiInterval').value, 10),
        silenceSec: parseInt($('aiSilence').value, 10),
    };
    if (aiClearApiKey) { cfg.clearApiKey = true; cfg.apiKey = ''; }
    if (aiClearBotToken) { cfg.clearBotToken = true; cfg.botToken = ''; }
    return cfg;
}

async function aiPost(path, body) {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
    return data;
}

function applyAiConfig(cfg) {
    if (!cfg) return;
    if (cfg.provider && $('aiProvider').querySelector(`option[value="${cfg.provider}"]`)) $('aiProvider').value = cfg.provider;
    $('aiBaseUrl').value = cfg.baseUrl || '';
    $('aiModel').value = cfg.model || '';
    $('aiTemperature').value = cfg.temperature ?? 0.7;
    $('aiTempVal').textContent = String(cfg.temperature ?? 0.7);
    $('aiBotUsername').value = cfg.botUsername || '';
    $('aiChannel').value = cfg.channel || ($('loginInput').value || '');
    $('aiPersona').value = cfg.persona || '';
    $('aiContext').value = cfg.contextText || '';
    $('aiStopWords').value = cfg.stopWords || '';
    $('aiAllowLinks').checked = Boolean(cfg.allowLinks);
    $('aiEnabledMain').checked = cfg.aiEnabled !== false;
    $('aiEmptyMain').checked = cfg.emptyMode === true;
    $('aiAnonymousMain').checked = cfg.anonymous === true;
    $('aiAutoComment').checked = cfg.autoComment !== false;
    $('aiAnswer').checked = cfg.answerMentions !== false;
    $('aiWelcome').checked = Boolean(cfg.welcome);
    $('aiOnlyLive').checked = cfg.onlyWhenLive !== false;
    $('aiInterval').value = cfg.autoIntervalSec || 300;
    $('aiSilence').value = cfg.silenceSec || 180;
    const preset = providerPreset();
    $('aiApiKey').placeholder = cfg.apiKeySet ? `Сохранён: ${cfg.apiKeyMasked} (пусто = не менять)` : (preset.keyHint || 'API-ключ провайдера');
    $('aiApiKey').value = '';
    $('aiBotToken').placeholder = cfg.botTokenSet ? `Сохранён: ${cfg.botTokenMasked} (пусто = не менять)` : 'oauth:…';
    $('aiBotToken').value = '';
    aiClearApiKey = false; aiClearBotToken = false;
}

function renderAiStatus(data) {
    const bot = data.bot || {};
    const conf = data.configured || data.config || {};
    const badge = $('aiBotState');
    const stateRu = { running: '● в чате', starting: '● запуск…', error: '● ошибка', stopped: 'выключен' }[bot.state] || bot.state || 'выключен';
    badge.textContent = stateRu;
    badge.className = 'badge st-' + (bot.state || 'stopped');
    $('startAiBtn').disabled = bot.state === 'running' || bot.state === 'starting';
    $('stopAiBtn').disabled = bot.state === 'stopped';
    $('aiStatus').innerHTML =
        `ИИ: <b>${conf.anonymous ? '🕵️ анонимный слушатель — без токена, невидимо' : conf.emptyMode ? '👻 пустой бот — молча в чате' : conf.aiEnabled === false ? '🚫 выключен — шаблоны без ключа' : conf.aiReady ? '✅ настроен' : '⚠️ не настроен'}</b> (${escapeHtml(conf.provider || '—')}, модель ${escapeHtml(conf.model || '—')}) · ` +
        `Twitch-бот: <b>${conf.twitchBotReady ? '✅ готов' : '⚠️ нет токена/ника'}</b> · ` +
        `Helix (для OAuth): <b>${data.configured?.helixConfigured || conf.helixConfigured ? '✅' : '⚠️ нет CLIENT_ID/SECRET в .env'}</b>` +
        (bot.state === 'running' ? `<br>Бот <b>${escapeHtml(bot.botUsername || '')}</b> в чате #${escapeHtml(bot.channel || '')}, сообщений отправлено: ${bot.messagesSent}${bot.isLive === null ? '' : bot.isLive ? ' · канал в эфире 🔴' : ' · канал офлайн'}<br>${(bot.mode === 'anonymous' || conf.anonymous) ? '🕵️ Анонимный слушатель: в списке «Пользователи в чате» НЕ отображается (там только залогиненные аккаунты), только читает чат' : '👥 Виден в списке «Пользователи в чате» на Twitch'} · зрителем 👁 <b>не считается</b> · viewbotting: <b>false</b>${(bot.mode === 'empty' || conf.emptyMode) && bot.mode !== 'anonymous' ? ' · 👻 пустой бот — только присутствует, ничего не пишет' : ''}` : '') +
        (bot.lastError ? `<br><span class="err">Последняя ошибка: ${escapeHtml(bot.lastError)}</span>` : '');
}

async function loadAiStatus() {
    try {
        const r = await fetch('/api/ai/status');
        const data = await r.json();
        if (data.providers) aiPresets = data.providers;
        applyAiConfig(data.config);
        renderAiStatus(data);
    } catch (e) {
        $('aiStatus').innerHTML = `<span class="err">Не удалось загрузить настройки ИИ: ${escapeHtml(e.message)}</span>`;
    }
}

async function pollAiLogs() {
    try {
        const r = await fetch('/api/ai/logs');
        const data = await r.json();
        const logs = data.logs || [];
        if (logs.length !== aiLogsSeen) {
            aiLogsSeen = logs.length;
            $('aiLogs').textContent = logs.length
                ? logs.map((l) => `[${new Date(l.ts).toLocaleTimeString('ru-RU')} ${l.level}] ${l.message}`).join('\n')
                : 'Логов пока нет.';
            $('aiLogs').scrollTop = $('aiLogs').scrollHeight;
        }
        // статус бота мог измениться — подтягиваем свежий /api/ai/status целиком
        const s = await (await fetch('/api/ai/status')).json().catch(() => null);
        if (s) renderAiStatus(s);
    } catch { /* лог — не критично */ }
}

$('aiProvider').addEventListener('change', () => {
    const p = providerPreset();
    if (p.baseUrl) $('aiBaseUrl').value = p.baseUrl;
    if (p.model) $('aiModel').value = p.model;
    $('aiApiKey').placeholder = p.keyHint || '';
});
$('aiTemperature').addEventListener('input', (e) => { $('aiTempVal').textContent = e.target.value; });
$('clearAiKey').addEventListener('click', () => { aiClearApiKey = true; $('aiApiKey').value = ''; aiMsg('Ключ ИИ будет удалён при сохранении.'); });
$('clearBotToken').addEventListener('click', () => { aiClearBotToken = true; $('aiBotToken').value = ''; aiMsg('Токен Twitch будет удалён при сохранении.'); });

$('saveAiBtn').addEventListener('click', async () => {
    aiMsg('Сохраняю…');
    try {
        const data = await aiPost('/api/ai/config', { config: collectAiConfig() });
        aiClearApiKey = false; aiClearBotToken = false;
        applyAiConfig(data.config);
        renderAiStatus({ bot: (await (await fetch('/api/ai/status')).json()).bot, configured: data.configured });
        loadTeam(); // слот №1 в команде — тот же главный конфиг
        aiMsg('Настройки ИИ сохранены ✅ (ключи не показываются обратно)');
    } catch (e) { aiMsg(escapeHtml(e.message), true); }
});
$('testAiBtn').addEventListener('click', async () => {
    aiMsg('Проверяю связь с ИИ (это тратит немного вашего API-бюджета)…');
    try {
        const data = await aiPost('/api/ai/test', { config: collectAiConfig() });
        aiMsg(`ИИ ответил: «${escapeHtml(data.reply)}» ✅`);
    } catch (e) { aiMsg(escapeHtml(e.message), true); }
});
$('previewAiBtn').addEventListener('click', async () => {
    aiMsg('Генерирую превью…');
    try {
        const data = await aiPost('/api/ai/preview', { config: collectAiConfig(), type: 'comment' });
        $('aiPreviewOut').innerHTML = data.text
            ? `<div class="idea">👁 Превью (в чат НЕ отправлено):<br><b>${escapeHtml(data.text)}</b></div>`
            : `<div class="idea">⚠️ ${escapeHtml(data.note || 'Пустой ответ модели')}</div>`;
        aiMsg('Превью готово ✅');
    } catch (e) { aiMsg(escapeHtml(e.message), true); }
});
$('validateTwitchBtn').addEventListener('click', async () => {
    aiMsg('Проверяю токен Twitch…');
    try {
        const data = await aiPost('/api/ai/validate-twitch', { config: collectAiConfig() });
        aiMsg(`Токен валиден ✅ Бот-аккаунт: ${escapeHtml(data.login)}, права: ${escapeHtml((data.scopes || []).join(', ') || '—')}`);
    } catch (e) { aiMsg(escapeHtml(e.message), true); }
});
$('oauthBtn').addEventListener('click', async () => {
    aiMsg('Запрашиваю OAuth-ссылку Twitch…');
    try {
        const data = await (await fetch('/api/ai/oauth/start')).json();
        if (!data.url) throw new Error(data.error || 'Не удалось получить ссылку');
        aiMsg(`Redirect URI для приложения Twitch: ${escapeHtml(data.redirectUri)} — открою авторизацию в новой вкладке, войдите аккаунтом БОТА.`);
        window.open(data.url, '_blank', 'width=640,height=720');
    } catch (e) { aiMsg(escapeHtml(e.message), true); }
});
$('startAiBtn').addEventListener('click', async () => {
    aiMsg('Запускаю бота в чат…');
    try {
        const data = await aiPost('/api/ai/start', { config: collectAiConfig() });
        aiMsg('Бот запускается — следите за логом ниже и своим чатом Twitch 👀');
        renderAiStatus({ bot: data.bot, configured: data.configured });
        pollAiLogs();
    } catch (e) { aiMsg(escapeHtml(e.message), true); }
});
$('stopAiBtn').addEventListener('click', async () => {
    try { const data = await aiPost('/api/ai/stop', {}); renderAiStatus({ bot: data.bot }); aiMsg('Бот остановлен ⏹'); }
    catch (e) { aiMsg(escapeHtml(e.message), true); }
});
$('summarizeAiBtn').addEventListener('click', async () => {
    aiMsg('Собираю сводку чата…');
    try {
        const data = await aiPost('/api/ai/summarize', { config: collectAiConfig(), send: true });
        $('aiPreviewOut').innerHTML = data.text
            ? `<div class="idea">${data.sent ? '📣 Отправлено в чат:' : '👁 Превью (бот не запущен, в чат не отправлено):'}<br><b>${escapeHtml(data.text)}</b></div>` : '';
        aiMsg(data.sent ? 'Сводка отправлена в чат ✅' : 'Сводка готова (превью) — запустите бота, чтобы отправлять в чат.');
    } catch (e) { aiMsg(escapeHtml(e.message), true); }
});

async function addTranscript() {
    const text = $('transcriptInput').value.trim();
    if (!text) return;
    try {
        await aiPost('/api/ai/transcript', { text });
        $('transcriptInput').value = '';
        aiMsg('Реплика добавлена в «глаза» бота ✅');
    } catch (e) { aiMsg(escapeHtml(e.message), true); }
}
$('addTranscriptBtn').addEventListener('click', addTranscript);
$('transcriptInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') addTranscript(); });

// Канал из блока 1 подтягивается в ИИ-настройки, если поле пустое
const _origRenderChannel = renderChannel;
renderChannel = function (ch) {
    _origRenderChannel(ch);
    if (ch?.login && !$('aiChannel').value.trim()) $('aiChannel').value = ch.login;
};

// ---------------- Зрение, слух и команда до 10 ИИ ----------------
const ROLE_PRESETS = {
    commentator: { label: '🎙 Комментатор', persona: 'Ты — комментатор по ходу стрима: коротко реагируешь на происходящее в игре и в чате, поддерживаешь разговор.', autoComment: true, answerMentions: true, welcome: false, visionEnabled: false },
    moderator: { label: '🛡 Модератор-помощник', persona: 'Ты — помощник модератора: вежливо объясняешь правила канала из контекста и отвечаешь на организационные вопросы. Сам никого не наказываешь.', autoComment: false, answerMentions: true, welcome: false, visionEnabled: false },
    faq: { label: '❓ FAQ', persona: 'Ты — справочный ассистент: коротко отвечаешь на частые вопросы строго по контексту канала.', autoComment: false, answerMentions: true, welcome: false, visionEnabled: false },
    analyst: { label: '👁 Аналитик (зрение)', persona: 'Ты — аналитик с глазами: следишь за кадром стрима и коротко комментируешь видимые события, счёт и повороты игры.', autoComment: false, answerMentions: true, welcome: false, visionEnabled: true },
    listener: { label: '🎧 Слушатель', persona: 'Ты — внимательный слушатель: живо реагируешь на реплики стримера и поддерживаешь беседу с чатом.', autoComment: true, answerMentions: true, welcome: false, visionEnabled: false },
    hype: { label: '📣 Хайп и приветствия', persona: 'Ты — дружелюбный хайп-ассистент: тепло приветствуешь новых зрителей и подбадриваешь чат.', autoComment: true, answerMentions: true, welcome: true, visionEnabled: false },
    custom: { label: '⚙ Своя роль', persona: '', autoComment: true, answerMentions: true, welcome: false, visionEnabled: false },
};

let teamData = { slots: [], global: {} };
let frameTsShown = 0;
let transcriptSignature = '';
let clearSttApiKey = false;

function teamMsg(html, isError = false) {
    $('teamMsg').innerHTML = html ? `<span class="${isError ? 'err' : 'ok'}">${html}</span>` : '';
}
function slotStateBadge(state) {
    const ru = { running: '● в чате', starting: '● запуск…', error: '● ошибка', stopped: '○ выключен' }[state] || state || '○ выключен';
    return `<span class="badge st-${state || 'stopped'}" data-status-for="">${ru}</span>`;
}
function slotCardHtml(s) {
    const roleOpts = Object.entries(ROLE_PRESETS).map(([key, r]) =>
        `<option value="${key}" ${s.role === key ? 'selected' : ''}>${r.label}</option>`).join('');
    const provOpts = Object.entries(aiPresets).map(([key, p]) =>
        `<option value="${key}" ${s.provider === key ? 'selected' : ''}>${escapeHtml(p.label || key)}</option>`).join('') ||
        `<option value="openai">OpenAI-совместимый</option>`;
    const chk = (f, v) => `<label class="check"><input type="checkbox" data-f="${f}" ${v ? 'checked' : ''}>`;
    return `<div class="slotCard" data-slot-id="${escapeHtml(s.id)}">
      <div class="slotHead">
        <label class="check" style="flex:none"><input type="checkbox" data-f="enabled" ${s.enabled !== false ? 'checked' : ''}> в команде</label>
        <input type="text" class="slotLabel" data-f="label" value="${escapeHtml(s.label || '')}" placeholder="Имя слота">
        <select data-f="role">${roleOpts}</select>
        <span data-slot-badge>${slotStateBadge('stopped')}</span>
        <span style="flex:1"></span>
        <button type="button" data-action="start">▶️ Этот бот</button>
        <button type="button" data-action="oauth">🔐 Через Twitch-OAuth…</button>
        <button type="button" data-action="stop">⏹ Стоп</button>
        <button type="button" data-action="delete">🗑 Убрать</button>
      </div>
      <div class="grid2">
        <label>Ник Twitch-бота (отдельный аккаунт)
          <input data-f="botUsername" value="${escapeHtml(s.botUsername || '')}" placeholder="канал_ai2"></label>
        <label>Канал
          <input data-f="channel" value="${escapeHtml(s.channel || '')}" placeholder="ваш_ник"></label>
        <label>OAuth-токен бота
          <input data-f="botToken" type="password" autocomplete="off" placeholder="${s.botTokenSet ? 'Сохранён: ' + escapeHtml(s.botTokenMasked || '') : 'oauth:…'}"></label>
        <label>Провайдер ИИ
          <select data-f="provider">${provOpts}</select></label>
        <label>Модель
          <input data-f="model" value="${escapeHtml(s.model || '')}"></label>
        <label>API-ключ ИИ
          <input data-f="apiKey" type="password" autocomplete="off" placeholder="${s.apiKeySet ? 'Сохранён: ' + escapeHtml(s.apiKeyMasked || '') : ''}"></label>
        <label>Base URL
          <input data-f="baseUrl" value="${escapeHtml(s.baseUrl || '')}"></label>
        <label>Интервал автокомментариев, сек
          <input data-f="autoIntervalSec" type="number" min="60" max="1800" step="30" value="${s.autoIntervalSec || 300}"></label>
        <label>Интервал зрения, сек
          <input data-f="visionIntervalSec" type="number" min="30" max="900" step="30" value="${s.visionIntervalSec || 120}"></label>
      </div>
      <label>Личность слота
        <input data-f="persona" value="${escapeHtml(s.persona || '')}" placeholder="Характер именно этого ассистента"></label>
      <div class="toggles" style="margin-top:8px">
        ${chk('autoComment', s.autoComment !== false)} Автокомментарии</label>
        ${chk('answerMentions', s.answerMentions !== false)} Отвечать на обращения к нему</label>
        ${chk('aiEnabled', s.aiEnabled !== false)} 🤖 ИИ включён (выкл — шаблоны без ключа)</label>
        ${chk('emptyMode', s.emptyMode === true)} 👻 Пустой бот — просто есть в чате, ничего не пишет</label>
        ${chk('anonymous', s.anonymous === true)} 🕵️ Анонимный слушатель без токена (невидимо, только читает)</label>
        ${chk('welcome', s.welcome)} Приветствовать новых (от команды — только один раз)</label>
        ${chk('visionEnabled', s.visionEnabled)} 👁 Зрение: комментировать кадры</label>
        ${chk('onlyWhenLive', s.onlyWhenLive !== false)} Только когда канал в эфире</label>
      </div>
    </div>`;
}

function collectSlot(card) {
    const f = (name) => card.querySelector(`[data-f="${name}"]`);
    const num = (name, dflt) => { const v = parseInt(f(name)?.value, 10); return Number.isFinite(v) ? v : dflt; };
    return {
        id: card.dataset.slotId,
        enabled: f('enabled')?.checked !== false,
        label: f('label')?.value || '',
        role: f('role')?.value || 'commentator',
        botUsername: f('botUsername')?.value || '',
        channel: f('channel')?.value || '',
        botToken: f('botToken')?.value || '',
        provider: f('provider')?.value || 'openai',
        model: f('model')?.value || '',
        apiKey: f('apiKey')?.value || '',
        baseUrl: f('baseUrl')?.value || '',
        persona: f('persona')?.value || '',
        autoIntervalSec: num('autoIntervalSec', 300),
        visionIntervalSec: num('visionIntervalSec', 120),
        autoComment: f('autoComment')?.checked || false,
        answerMentions: f('answerMentions')?.checked || false,
        welcome: f('welcome')?.checked || false,
        aiEnabled: f('aiEnabled')?.checked !== false,
        emptyMode: f('emptyMode')?.checked === true,
        anonymous: f('anonymous')?.checked === true,
        visionEnabled: f('visionEnabled')?.checked || false,
        onlyWhenLive: f('onlyWhenLive')?.checked !== false,
    };
}

function collectTeamPayload() {
    return {
        slots: [...document.querySelectorAll('.slotCard')].map(collectSlot),
        global: {
            intervalSec: parseInt($('gIntervalSec').value, 10) || 45,
            visionEnabled: $('gVisionEnabled').checked,
            hearAutoReact: $('gHearReact').checked,
            sttBaseUrl: $('sttBaseUrl').value.trim(),
            sttModel: $('sttModel').value.trim(),
            sttApiKey: $('sttApiKey').value,
            ...(clearSttApiKey ? { clearSttApiKey: true } : {}),
        },
    };
}

function renderSlots() {
    $('slotsContainer').innerHTML = teamData.slots.length
        ? teamData.slots.map(slotCardHtml).join('')
        : '<div class="empty">Слотов нет — нажмите «Добавить ИИ-аккаунт».</div>';
}
function applyTeamGlobal(g) {
    if (!g) return;
    $('gVisionEnabled').checked = Boolean(g.visionEnabled);
    $('gHearReact').checked = Boolean(g.hearAutoReact);
    $('gIntervalSec').value = g.intervalSec || 45;
    $('sttBaseUrl').value = g.sttBaseUrl || '';
    $('sttModel').value = g.sttModel || 'whisper-1';
    $('sttApiKey').placeholder = g.sttApiKeySet ? `Сохранён: ${g.sttApiKeyMasked} (пусто = не менять)` : 'пусто = ключ главного слота';
    $('sttApiKey').value = '';
    clearSttApiKey = false;
}
function botModeLabel(st) {
    if (st.anonymous || st.mode === 'anonymous') return '🕵️ анонимный слушатель — без токена, невидимо';
    if (st.emptyMode || st.mode === 'empty') return '👻 пустой — просто виден в чате, молчит';
    if (st.mode === 'templates') return '🚫 без ИИ — шаблоны';
    return '🤖 с ИИ';
}
/** Панель «под трансляцией» (блок 1): наши боты, видимые в чате Twitch, с флагами false.
 *  Они в списке «Пользователи в чате», но countsAsViewer/viewbotting — всегда false. */
function renderStreamPresence(list) {
    const el = $('streamPresence');
    if (!el) return;
    const rows = (list || []).filter((p) => p.botUsername || p.state === 'running' || p.state === 'starting');
    if (!rows.length) {
        el.innerHTML = '👥 Наших ботов в чате сейчас нет <span class="hint">(countsAsViewer: false · viewbotting: false)</span>';
        return;
    }
    el.innerHTML = rows.map((p) => {
        const name = escapeHtml(p.botUsername || p.label || p.id);
        const mode = p.mode === 'anonymous' ? '🕵️ анонимный (невидимо)' : p.mode === 'empty' ? '👻 пустой' : p.mode === 'templates' ? '🚫 без ИИ' : '🤖 с ИИ';
        const st = p.state === 'running'
            ? `в чате с ${p.startedAt ? new Date(p.startedAt).toLocaleTimeString('ru-RU') : '…'}`
            : p.state === 'starting' ? 'подключается…' : `не в чате (${escapeHtml(p.state || 'stopped')})`;
        return `<div>👥 <b>${name}</b> — ${st} · ${mode} · сообщений: ${p.messagesSent || 0} · <code>countsAsViewer: false</code> · <code>viewbotting: false</code></div>`;
    }).join('');
}
function updateSlotStatuses(statuses) {
    const byId = Object.fromEntries((statuses || []).map((s) => [s.id, s]));
    let running = 0;
    document.querySelectorAll('.slotCard').forEach((card) => {
        const st = byId[card.dataset.slotId];
        const badge = card.querySelector('[data-slot-badge]');
        if (badge && st) {
            badge.innerHTML = slotStateBadge(st.state) + (st.emptyMode ? ' 👻' : '');
            if (st.state === 'running') running++;
        }
    });
    const b = $('teamRunningBadge');
    b.textContent = `${running} в чате`;
    b.className = 'badge ' + (running ? 'st-running' : 'st-stopped');
    // Панель «Кто виден в чате»: боты отображаются в списке пользователей чата Twitch,
    // но зрителями не считаются (счётчик 👁 — только смотрящие видео) и сами могут молчать.
    const pl = $('presenceList');
    if (pl) {
        const rows = (statuses || []).filter((st) => st.botUsername || st.state === 'running' || st.state === 'starting');
        pl.innerHTML = rows.length ? rows.map((st) => {
            const name = escapeHtml(st.botUsername || st.label || st.id);
            const since = st.startedAt ? ` с ${new Date(st.startedAt).toLocaleTimeString('ru-RU')}` : '';
            if (st.state === 'running') return (st.mode === 'anonymous' || st.anonymous) ? `<div>🕵️ <b>${name}</b> — анонимно слушает чат${since} (в списке пользователей Twitch не отображается) · зритель: <b>нет</b> · viewbotting: <b>false</b> · сообщений: 0</div>` : `<div>👥 <b>${name}</b> — виден в списке чата Twitch${since} · зритель: <b>нет</b> · viewbotting: <b>false</b> · ${botModeLabel(st)} · сообщений отправлено: ${st.messagesSent || 0}</div>`;
            if (st.state === 'starting') return `<div>… <b>${name}</b> — подключается к чату…</div>`;
            return `<div>· <b>${name}</b> — не в чате (${escapeHtml(st.state || 'stopped')})</div>`;
        }).join('') : 'Боты появятся здесь, когда подключатся к чату.';
    }
    renderStreamPresence(statuses);
    return running;
}
function renderTranscript(lines) {
    const sig = JSON.stringify(lines || []);
    if (sig === transcriptSignature) return;
    transcriptSignature = sig;
    $('transcriptList').innerHTML = (!lines || !lines.length)
        ? 'Реплик стримера пока нет.'
        : lines.slice(-8).map((l) => `<div class="transcriptLine">🎤 <span class="hint">${new Date(l.ts).toLocaleTimeString('ru-RU')}</span> — ${escapeHtml(l.text)}</div>`).join('');
}
function showFrame(dataUrl, info) {
    if (dataUrl) {
        $('framePreview').src = dataUrl;
        $('framePreview').style.display = 'block';
    }
    if (info) $('frameInfo').textContent = `Кадр: ${info.source || 'кадр'} · ${info.ts ? new Date(info.ts).toLocaleTimeString('ru-RU') : ''}`;
    frameTsShown = info?.ts || frameTsShown;
}

async function loadTeam() {
    try {
        const data = await (await fetch('/api/ai/team')).json();
        teamData = data;
        applyTeamGlobal(data.global);
        renderSlots();
        updateSlotStatuses(data.statuses);
        renderTranscript(data.transcript);
        if (data.frame && data.frame.ts !== frameTsShown) {
            const fr = await (await fetch('/api/ai/frame')).json().catch(() => ({}));
            if (fr.dataUrl) showFrame(fr.dataUrl, fr.frame);
        }
    } catch (e) { teamMsg(escapeHtml(e.message), true); }
}

async function saveTeam(showOk = true) {
    const data = await aiPost('/api/ai/team/config', collectTeamPayload());
    teamData = data;
    clearSttApiKey = false;
    renderSlots();
    updateSlotStatuses(data.statuses);
    if (showOk) teamMsg(`Команда сохранена: ${data.slots.length} слот(ов) ✅`);
    return data;
}

async function pollTeam() {
    try {
        const data = await (await fetch('/api/ai/team/status')).json();
        updateSlotStatuses(data.statuses);
        renderTranscript(data.transcript);
        if (data.frame && data.frame.ts !== frameTsShown) {
            const fr = await (await fetch('/api/ai/frame')).json().catch(() => ({}));
            if (fr.dataUrl) showFrame(fr.dataUrl, fr.frame);
        }
    } catch { /* не критично */ }
}

$('addSlotBtn').addEventListener('click', async () => {
    if (document.querySelectorAll('.slotCard').length >= 10) { teamMsg('Максимум 10 ИИ-аккаунтов.', true); return; }
    teamMsg('Добавляю бота с автонастройкой…');
    try {
        const data = await aiPost('/api/ai/team/auto-add', { count: 1 });
        teamData = data;
        applyTeamGlobal(data.global);
        renderSlots();
        updateSlotStatuses(data.statuses);
        renderTranscript(data.transcript);
        const created = data.created || [];
        teamMsg(`Добавлено ботов: ${created.length} — автоматически смотрят общий стрим (зрение + слух включены).${created[0] ? ` Осталось вписать OAuth-токен в карточку «${escapeHtml(created[0].label)}».` : ''}`);
    } catch (err) { teamMsg(escapeHtml(err.message), true); }
});
$('slotsContainer').addEventListener('change', (e) => {
    const card = e.target.closest('.slotCard');
    if (!card) return;
    if (e.target.dataset.f === 'role') {
        const preset = ROLE_PRESETS[e.target.value];
        if (preset) {
            card.querySelector('[data-f="persona"]').value = preset.persona;
            card.querySelector('[data-f="autoComment"]').checked = preset.autoComment;
            card.querySelector('[data-f="answerMentions"]').checked = preset.answerMentions;
            const emptyChk = card.querySelector('[data-f="emptyMode"]'); if (emptyChk) emptyChk.checked = false; // пресет — говорящий бот
            card.querySelector('[data-f="welcome"]').checked = preset.welcome;
            card.querySelector('[data-f="visionEnabled"]').checked = preset.visionEnabled;
        }
    }
    if (e.target.dataset.f === 'provider') {
        const p = aiPresets[e.target.value];
        if (p) {
            card.querySelector('[data-f="baseUrl"]').value = p.baseUrl || '';
            card.querySelector('[data-f="model"]').value = p.model || '';
        }
    }
});

$('slotsContainer').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const card = btn.closest('.slotCard');
    const id = card.dataset.slotId;
    try {
        if (btn.dataset.action === 'start') {
            teamMsg('Сохраняю команду и запускаю слота…');
            await saveTeam(false);
            const freshCard = document.querySelector(`.slotCard[data-slot-id="${id}"]`);
            const data = await aiPost('/api/ai/team/start', { slot: collectSlot(freshCard) });
            teamMsg('Слот запускается — смотрите лог блока 8 👀');
            pollTeam(); pollAiLogs();
        } else if (btn.dataset.action === 'oauth') {
            teamMsg('Сохраняю слот и запрашиваю ссылку авторизации Twitch…');
            await saveTeam(false);
            const data = await (await fetch(`/api/ai/oauth/start?slot=${encodeURIComponent(id)}`)).json();
            if (!data.url) throw new Error(data.error || 'Не удалось получить OAuth-ссылку');
            teamMsg('В новом окне войдите аккаунтом этого бота — токен и ник подставятся в слот сами, вводить руками ничего не нужно.');
            window.open(data.url, '_blank', 'width=640,height=720');
        } else if (btn.dataset.action === 'stop') {
            await aiPost('/api/ai/team/stop', { id });
            teamMsg('Слот остановлен.');
            pollTeam();
        } else if (btn.dataset.action === 'delete') {
            if (document.querySelectorAll('.slotCard').length <= 1) { teamMsg('Нельзя удалить последний слот.', true); return; }
            if (!confirm('Убрать этого ИИ из команды?')) return;
            await aiPost('/api/ai/team/stop', { id }).catch(() => {});
            card.remove();
            await saveTeam();
        }
    } catch (err) { teamMsg(escapeHtml(err.message), true); }
});

$('saveTeamBtn').addEventListener('click', async () => {
    try { await saveTeam(); } catch (err) { teamMsg(escapeHtml(err.message), true); }
});
$('startAllBtn').addEventListener('click', async () => {
    teamMsg('Запускаю включённых ботов по очереди…');
    try {
        const data = await aiPost('/api/ai/team/start-all', collectTeamPayload());
        const ok = (data.results || []).filter((r) => r.ok).length;
        const errs = (data.results || []).filter((r) => !r.ok).map((r) => `${r.label}: ${r.error}`).join(' | ');
        teamMsg(`Запущено ${ok} из ${(data.results || []).length}${errs ? ' · Ошибки: ' + escapeHtml(errs) : ''}`, Boolean(errs));
        loadTeam(); pollAiLogs();
    } catch (err) { teamMsg(escapeHtml(err.message), true); }
});
$('stopAllBtn').addEventListener('click', async () => {
    try { await aiPost('/api/ai/team/stop-all', {}); teamMsg('Все боты остановлены.'); pollTeam(); }
    catch (err) { teamMsg(escapeHtml(err.message), true); }
});

// --- Зрение в интерфейсе ---
function downscaleImageFile(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            const max = 1280;
            const scale = Math.min(1, max / Math.max(img.width, img.height));
            const cv = document.createElement('canvas');
            cv.width = Math.max(1, Math.round(img.width * scale));
            cv.height = Math.max(1, Math.round(img.height * scale));
            cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
            URL.revokeObjectURL(url);
            resolve(cv.toDataURL('image/jpeg', 0.82));
        };
        img.onerror = reject;
        img.src = url;
    });
}
async function uploadFrameDataUrl(dataUrl) {
    const data = await aiPost('/api/ai/frame', { imageBase64: dataUrl, mimeType: 'image/jpeg', source: 'upload' });
    showFrame(data.dataUrl || dataUrl, data.frame);
    teamMsg('Кадр получен — теперь ИИ может на него смотреть 👀');
}
$('frameFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try { await uploadFrameDataUrl(await downscaleImageFile(file)); }
    catch (err) { teamMsg(escapeHtml(err.message), true); }
});
const frameDrop = $('frameDrop');
frameDrop.addEventListener('dragover', (e) => { e.preventDefault(); frameDrop.classList.add('drag'); });
frameDrop.addEventListener('dragleave', () => frameDrop.classList.remove('drag'));
frameDrop.addEventListener('drop', async (e) => {
    e.preventDefault(); frameDrop.classList.remove('drag');
    const file = e.dataTransfer.files?.[0];
    if (file) { try { await uploadFrameDataUrl(await downscaleImageFile(file)); } catch (err) { teamMsg(escapeHtml(err.message), true); } }
});
document.addEventListener('paste', async (e) => {
    if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName || '')) return;
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (!item) return;
    try { await uploadFrameDataUrl(await downscaleImageFile(item.getAsFile())); }
    catch (err) { teamMsg(escapeHtml(err.message), true); }
});
$('captureBtn').addEventListener('click', async () => {
    teamMsg('Беру кадр живого стрима с Twitch…');
    try {
        const data = await aiPost('/api/ai/capture-frame', { login: $('aiChannel').value.trim() || $('loginInput').value.trim() });
        showFrame(data.dataUrl, data.frame);
        teamMsg('Кадр с Twitch получен 📸');
    } catch (err) { teamMsg(escapeHtml(err.message), true); }
});
$('visionPreviewBtn').addEventListener('click', async () => {
    $('visionOut').innerHTML = '<span class="hint">ИИ смотрит на кадр… (это запрос к вашему провайдеру)</span>';
    try {
        await saveTeam(false);
        const data = await aiPost('/api/ai/vision-preview', { type: 'vision-describe' });
        $('visionOut').innerHTML = `<div class="idea">👁 Что видит ИИ:<br><b>${escapeHtml(data.text || '—')}</b></div>`;
        if (data.dataUrl) showFrame(data.dataUrl, data.frame);
    } catch (err) { $('visionOut').innerHTML = `<span class="err">${escapeHtml(err.message)}</span>`; }
});
$('visionCommentBtn').addEventListener('click', async () => {
    $('visionOut').innerHTML = '<span class="hint">Генерирую комментарий по кадру…</span>';
    try {
        await saveTeam(false);
        const data = await aiPost('/api/ai/vision-comment', { send: true });
        $('visionOut').innerHTML = data.text
            ? `<div class="idea">${data.sent ? '💬 В чате от ИИ:' : '👁 Превью (бот не запущен):'}<br><b>${escapeHtml(data.text)}</b></div>` : '';
    } catch (err) { $('visionOut').innerHTML = `<span class="err">${escapeHtml(err.message)}</span>`; }
});

// --- Слух в интерфейсе ---
let hearRecorder = null, hearStream = null, hearChunks = 0;
function bufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) binary += String.fromCharCode(...bytes.subarray(i, i + step));
    return btoa(binary);
}
async function sendAudioBlob(blob) {
    const base64 = bufferToBase64(await blob.arrayBuffer());
    const data = await aiPost('/api/ai/audio-chunk', { audioBase64: base64, mimeType: blob.type || 'audio/webm' });
    $('hearStatus').textContent = `🎧 Слышу стримера: «${data.text.slice(0, 120)}»`;
    pollTeam();
    return data;
}
function stopHearing() {
    try { hearRecorder?.stop(); } catch {}
    hearStream?.getTracks().forEach((t) => t.stop());
    hearRecorder = null; hearStream = null;
    $('hearBtn').textContent = '🎧 Начать слушать';
    $('hearBtn').classList.remove('primary');
    $('hearBtn').classList.add('primary');
    const st = $('hearStatus'); st.classList.remove('recording'); st.textContent = `Не слушаю (отправлено кусков: ${hearChunks})`;
}
async function beginHearing(source) {
    if (hearRecorder) return true;
    if (source === 'screen') {
        const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        const audioTracks = display.getAudioTracks();
        if (!audioTracks.length) { display.getTracks().forEach((t) => t.stop()); throw new Error('Нет звуковой дорожки: выберите вкладку и включите «Поделиться звуком вкладки»'); }
        display.getVideoTracks().forEach((t) => t.stop());
        hearStream = new MediaStream(audioTracks);
    } else {
        hearStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((m) => window.MediaRecorder?.isTypeSupported(m)) || '';
    hearRecorder = new MediaRecorder(hearStream, mimeType ? { mimeType } : undefined);
    hearChunks = 0;
    hearRecorder.ondataavailable = async (e) => {
        if (!e.data || !e.data.size) return;
        hearChunks++;
        const st = $('hearStatus');
        st.textContent = `🔴 Слушаю… распознаю кусок №${hearChunks}`;
        try { await sendAudioBlob(e.data); } catch (err) { st.textContent = '⚠️ ' + err.message; }
    };
    hearRecorder.start(20000);
    $('hearBtn').textContent = '⏹ Перестать слушать';
    const st = $('hearStatus'); st.classList.add('recording'); st.textContent = '🔴 Слушаю… первый кусок уйдёт на распознавание через ~20 сек';
    teamMsg('Слух включён: звук пишется кусками по 20 сек и распознаётся вашим STT.');
    return true;
}
$('hearBtn').addEventListener('click', async () => {
    if (hearRecorder) { stopHearing(); return; }
    try {
        await saveTeam(false); // STT-настройки и слоты должны быть сохранены на сервере
        await beginHearing($('hearSource').value);
    } catch (err) { teamMsg(escapeHtml(err.message), true); }
});
$('transcribeFileBtn').addEventListener('click', async () => {
    const file = $('audioFile').files[0];
    if (!file) { teamMsg('Сначала выберите аудиофайл.', true); return; }
    try {
        await saveTeam(false);
        $('hearStatus').textContent = '🎧 Распознаю файл…';
        const reader = new FileReader();
        reader.onload = async () => {
            try {
                const dataUrl = String(reader.result || '');
                const data = await aiPost('/api/ai/audio-chunk', { audioBase64: dataUrl, mimeType: file.type || 'audio/webm' });
                $('hearStatus').textContent = `🎧 Распознано: «${data.text.slice(0, 200)}»`;
                pollTeam();
            } catch (err) { $('hearStatus').textContent = '⚠️ ' + err.message; }
        };
        reader.readAsDataURL(file);
    } catch (err) { teamMsg(escapeHtml(err.message), true); }
});

// ---------------- Запуск в один клик ----------------
if (channel?.login) $('ocChannel').value = channel.login;
const _renderChannelForOneClick = renderChannel;
renderChannel = function (ch) {
    _renderChannelForOneClick(ch);
    if (ch?.login && !$('ocChannel').value.trim()) $('ocChannel').value = ch.login;
};

function ocMsg(html, isError = false) {
    $('ocMsg').innerHTML = html ? `<span class="${isError ? 'err' : 'ok'}">${html}</span>` : '';
}

/** Ник канала из ссылки на стрим (twitch.tv/ник, m.twitch.tv/ник…) или голого ника. */
function parseStreamLogin(v) {
    let s2 = String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^(?:www\.|m\.)/, '');
    if (s2.startsWith('twitch.tv/')) s2 = s2.slice('twitch.tv/'.length);
    s2 = s2.split(/[/?#\s]/)[0].replace(/^[@#]/, '');
    if (['videos', 'clips', 'directory', 'p', 'login', 'signup', 'settings', 'dashboard'].includes(s2)) return '';
    return s2;
}
function qjMsg(text, isErr) { const el = $('qjMsg'); if (el) el.innerHTML = isErr ? `<span class="err">${text}</span>` : text; }
$('qjStartBtn')?.addEventListener('click', async () => {
    const login = parseStreamLogin($('qjLink').value);
    if (!/^[a-z0-9_]{3,25}$/.test(login)) { qjMsg('Вставьте ссылку вида https://www.twitch.tv/ваш_ник (или просто ник канала).', true); return; }
    const mode = $('qjMode').value;
    let count = Math.round(+$('qjCount').value) || 1;
    const clampedNote = count > 10 ? ` Запрошено ${count} — больше 10 нельзя (по числу аккаунтов), поднимем 10.` : '';
    count = Math.min(10, Math.max(1, count));
    $('ocChannel').value = login; // синхронизируем с карточкой oneclick ниже
    qjMsg(`Запускаю ${count} бот(ов) в чат #${escapeHtml(login)}…`);
    try {
        const mainCfg = collectAiConfig();
        const data = await aiPost('/api/ai/oneclick', {
            channel: login,
            count,
            config: {
                ...mainCfg,
                channel: login,
                autoComment: mode !== 'empty' && mode !== 'anonymous',
                answerMentions: mode !== 'empty' && mode !== 'anonymous',
                aiEnabled: mode === 'ai',
                emptyMode: mode === 'empty',
                anonymous: mode === 'anonymous',
                visionEnabled: mode === 'ai',
                visionIntervalSec: 120,
                onlyWhenLive: true,
            },
            global: { ...collectTeamPayload().global, visionEnabled: mode === 'ai', hearAutoReact: mode !== 'empty' && mode !== 'anonymous' },
        });
        const launched = (data.results || []).filter((r) => r.ok);
        const failed = (data.results || []).filter((r) => !r.ok && !r.skipped);
        qjMsg(`В чате #${escapeHtml(login)} стартовало ботов: ${launched.length}` +
            (failed.length ? ` · не стартовали: ${failed.map((r) => `${escapeHtml(r.label)} — ${escapeHtml(r.error || 'нет токена')}`).join('; ')}` : '') +
            `${clampedNote} · ${mode === 'anonymous' ? 'подключены анонимно и невидимо — только читают чат, зрителями не считаются' : 'видны в списке чата Twitch, зрителями не считаются'} (countsAsViewer: false · viewbotting: false). Кто сейчас в чате — в блоке 1 под трансляцией и в блоке 9.`,
            launched.length === 0);
        loadAiStatus(); loadTeam(); pollTeam();
    } catch (err) {
        qjMsg(escapeHtml(err.message), true);
    }
});
$('ocStartBtn').addEventListener('click', async () => {
    // 1) Слух стартуем СИНХРОННО в жесте клика — браузер покажет запрос звука сразу
    let hearingError = null;
    const hearingPromise = beginHearing($('ocHearSource').value)
        .then(() => {})
        .catch((e) => { hearingError = e; });
    ocMsg('Запускаю ботов, зрение и слух… если браузер спросил звук — выберите вкладку со стримом.');
    try {
        // 2) Боты + автозрение + реакции на слух — одним запросом на сервер
        const login = $('ocChannel').value.trim() || $('loginInput').value.trim() || $('campLogin').value.trim();
        const mainCfg = collectAiConfig();
        const payload = {
            channel: login,
            count: parseInt($('ocBotCount').value, 10) || 1,
            config: {
                ...mainCfg,
                channel: login,
                autoComment: $('ocMode').value !== 'empty',
                answerMentions: $('ocMode').value !== 'empty',
                aiEnabled: $('ocMode').value === 'ai',
                emptyMode: $('ocMode').value === 'empty',
                visionEnabled: $('ocMode').value === 'ai',
                visionIntervalSec: 120,
                onlyWhenLive: true,
            },
            global: { ...collectTeamPayload().global, visionEnabled: $('ocMode').value === 'ai', hearAutoReact: $('ocMode').value !== 'empty' },
        };
        const data = await aiPost('/api/ai/oneclick', payload);
        loadAiStatus();
        loadTeam();
        const launched = (data.results || []).filter((r) => r.ok);
        const failed = (data.results || []).filter((r) => !r.ok && !r.skipped);
        await hearingPromise;
        const hearText = hearRecorder ? '🎧 слух включён' : `слух не включился (${hearingError ? escapeHtml(hearingError.message) : 'нет разрешения'}) — включите его кнопкой в блоке 9`;
        ocMsg(`Ботов запущено: ${launched.length}${failed.length ? ` · не стартовали: ${failed.map((r) => `${escapeHtml(r.label)} — ${escapeHtml(r.error)}`).join('; ')}` : ''} · ${$('ocMode').value === 'empty' ? '👻 пустые боты видны в списке чата и молчат (зрителями не считаются)' : $('ocMode').value === 'noai' ? '👁 зрение выкл. (нужен ИИ)' : '👁 зрение включено'} · ${hearText}`,
            launched.length === 0);
        $('ocStatus').innerHTML = `⚡ Работают боты: <b>${launched.map((r) => escapeHtml(r.label)).join(', ') || '—'}</b> · ` +
            `кадр: ${data.frame ? `${escapeHtml(data.frame.source || 'кадр')} — боты видят стрим 👁` : 'возьмётся сам с Twitch, когда канал в эфире'} · ${hearText}.` +
            `<br>Лог — в блоке 8, статусы слотов — в блоке 9.`;
        pollAiLogs(); pollTeam();
    } catch (err) {
        await hearingPromise;
        ocMsg(escapeHtml(err.message), true);
        if (hearingError) teamMsg('Слух: ' + escapeHtml(hearingError.message), true);
    }
});

$('ocStopBtn').addEventListener('click', async () => {
    try { await aiPost('/api/ai/team/stop-all', {}); } catch {}
    if (hearRecorder) stopHearing();
    ocMsg('Боты и слух остановлены.');
    $('ocStatus').textContent = 'Остановлено. Запуск — кнопкой выше.';
    loadTeam();
});

// ---------------- Кампания «Разгон до N зрителей» ----------------
const CAMP_CHECKS = [
    'Стрим в категории, где вы реально вверху каталога (проверьте медиану в блоке 5)',
    'Заголовок оценён оптимизатором минимум на 75/100 (блок 3)',
    'Анонс за час до эфира во все свои соцсети (блок 4)',
    'Старт в прайм-тайм по тепловой карте (блок 5)',
    'Каждый зашедший поприветствован лично — это удерживает людей',
    'Лучший момент эфира нарезан в клип и выложен в Shorts/Клипы со ссылкой на канал',
    'После стрима — рейд каналу вашего размера (список ниже)',
    'Пост «нас уже N зрителей» или приглашение другу — шаблоном ниже',
];
let campLastViewers = null;
let campPollTimer = null;
let campRaidTarget = '';

function campMsg(html, isError = false) {
    $('campMsg').innerHTML = html ? `<span class="${isError ? 'err' : 'ok'}">${html}</span>` : '';
}
function campGoalVal() {
    const v = parseInt($('campGoal').value, 10);
    return Number.isFinite(v) ? Math.min(1000, Math.max(5, v)) : 30;
}
function campLevels(goal) {
    return [...new Set([0.25, 0.5, 0.75, 1].map((f) => Math.max(1, Math.ceil(goal * f))))].sort((a, b) => a - b);
}
function updateCampaignDisplay(viewers, reachedFromServer) {
    if (typeof viewers === 'number') campLastViewers = viewers;
    const goal = campGoalVal();
    $('campGoalLabel').textContent = String(goal);
    $('campGoalStat').textContent = String(goal);
    if (campLastViewers !== null && campLastViewers !== undefined) {
        $('campViewers').textContent = String(campLastViewers);
        $('campProgress').textContent = `${Math.min(100, Math.round((campLastViewers / goal) * 100))}%`;
        $('campBar').style.width = `${Math.min(100, (campLastViewers / goal) * 100)}%`;
        const reached = reachedFromServer || campLevels(goal).filter((l) => campLastViewers >= l);
        $('campReached').textContent = reached.length ? reached.join(', ') : '—';
    }
}
function renderCampChecks() {
    const saved = store.get('tg_camp_checks', {});
    $('campChecks').innerHTML = CAMP_CHECKS.map((text, i) => {
        const key = 'camp_' + i;
        const done = Boolean(saved[key]);
        return `<label class="checkItem ${done ? 'done' : ''}"><input type="checkbox" data-key="${key}" ${done ? 'checked' : ''}><span>${escapeHtml(text)}</span></label>`;
    }).join('');
    document.querySelectorAll('#campChecks input').forEach((cb) => cb.addEventListener('change', () => {
        const s = store.get('tg_camp_checks', {}); s[cb.dataset.key] = cb.checked; store.set('tg_camp_checks', s); renderCampChecks();
    }));
}
function renderCampaignStatus(campaign) {
    if (!campaign || !campaign.active) {
        $('campStatus').innerHTML = 'Мониторинг выключен. Запустите его — сервер будет сам проверять ваш реальный онлайн каждые 30 секунд и поздравлять аудиторию на отметках цели.';
        return;
    }
    updateCampaignDisplay(campaign.lastViewers, campaign.reached);
    $('campStatus').innerHTML = `🟢 Мониторинг идёт: <b>${escapeHtml(campaign.login)}</b> · цель ${campaign.goal} · сейчас ${campaign.lastViewers ?? '…'} зрителей`
        + `${campaign.isLive === false ? ' · канал офлайн' : campaign.isLive ? ' · в эфире 🔴' : ''}`
        + `${campaign.updatedAt ? ` · проверено ${new Date(campaign.updatedAt).toLocaleTimeString('ru-RU')}` : ''}`
        + `<br>Отметки: ${campaign.levels.map((l) => campaign.reached.includes(l) ? `<b>${l} ✅</b>` : String(l)).join(' · ')}`;
}
async function pollCampaign() {
    try {
        const data = await (await fetch('/api/campaign/status')).json();
        renderCampaignStatus(data.campaign);
    } catch { /* не критично */ }
}
function startCampPolling() {
    clearInterval(campPollTimer);
    campPollTimer = setInterval(pollCampaign, 5000);
    pollCampaign();
}
$('campGoal').addEventListener('input', () => updateCampaignDisplay(campLastViewers));
$('campRefreshBtn').addEventListener('click', async () => {
    const login = $('campLogin').value.trim() || $('loginInput').value.trim();
    if (!login) { campMsg('Сначала укажите ник канала.', true); return; }
    try {
        const data = await (await fetch(`/api/channel?login=${encodeURIComponent(login)}`)).json();
        updateCampaignDisplay(data.viewerCount);
        campMsg(data.isLive ? `Канал в эфире: ${data.viewerCount} зрителей сейчас.` : 'Канал офлайн: зрителей 0. Запустите стрим в прайм-тайм — и вперёд.');
    } catch (e) { campMsg(escapeHtml(e.message), true); }
});
$('campStartBtn').addEventListener('click', async () => {
    const login = $('campLogin').value.trim() || $('loginInput').value.trim();
    if (!login) { campMsg('Укажите ник канала.', true); return; }
    campMsg('Запускаю мониторинг…');
    try {
        const data = await aiPost('/api/campaign/start', {
            login,
            goal: campGoalVal(),
            notify: { discord: $('campNotifyDiscord').checked, telegram: $('campNotifyTelegram').checked },
            discordWebhookUrl: $('discordWebhook').value.trim(),
            telegramBotToken: $('tgToken').value.trim(),
            telegramChatId: $('tgChat').value.trim(),
        });
        campMsg(`Мониторинг цели ${data.campaign.goal} запущен ✅ Отметки: ${data.campaign.levels.join(', ')}`);
        startCampPolling();
    } catch (e) { campMsg(escapeHtml(e.message), true); }
});
$('campStopBtn').addEventListener('click', async () => {
    try {
        await aiPost('/api/campaign/stop', {});
        clearInterval(campPollTimer);
        campMsg('Мониторинг остановлен.');
        renderCampaignStatus({ active: false });
    } catch (e) { campMsg(escapeHtml(e.message), true); }
});

function campTemplate(kind) {
    const d = currentAnnData();
    const link = `https://twitch.tv/${d.login}`;
    const viewers = campLastViewers ?? 0;
    if (kind === 'invite') return `Друзья, зову на стрим! 🎬\n${d.title || 'Стрим начался'}${d.game ? ` — ${d.game}` : ''}${d.whenText ? `, ${d.whenText}` : ''}\nСейчас нас уже ${viewers} — приводите друга, в чате всегда рады новым людям 💜\n${link}`;
    if (kind === 'milestone') return `🎉 Нас уже ${viewers} зрителей на стриме! Спасибо каждому, кто зашёл 💜\nКто ещё не с нами — загляните: ${link}${d.title ? `\nСейчас: ${d.title}` : ''}`;
    return `Спасибо за сегодняшний стрим всем, кто был в чате! 💜\nОтправляем рейд дальше к коллегам${campRaidTarget ? ` — /raid ${campRaidTarget}` : ''} — загляните и к ним тоже!`;
}
$('campTplInvite').addEventListener('click', () => { $('campTplText').value = campTemplate('invite'); });
$('campTplMilestone').addEventListener('click', () => { $('campTplText').value = campTemplate('milestone'); });
$('campTplRaid').addEventListener('click', () => { $('campTplText').value = campTemplate('raid'); });
$('campCopyTpl').addEventListener('click', async () => {
    if (!$('campTplText').value) { $('campTplText').value = campTemplate('invite'); }
    try { await navigator.clipboard.writeText($('campTplText').value); }
    catch { $('campTplText').select(); document.execCommand('copy'); }
    $('campCopyMsg').textContent = 'Скопировано ✅';
    setTimeout(() => ($('campCopyMsg').textContent = ''), 2500);
});

$('campRaidBtn').addEventListener('click', async () => {
    const game = $('annGame').value.trim() || channel?.game || '';
    if (game) $('campDirectoryLink').href = `https://www.twitch.tv/directory/category/${encodeURIComponent(game)}`;
    $('campRaidOut').innerHTML = '<span class="hint">Ищу каналы вашего размера…</span>';
    if (!game) {
        $('campRaidOut').innerHTML = '<span class="hint">Сначала укажите игру (блок 4) или проверьте канал (блок 1) — тогда подберём рейд-цели по вашей категории. Каталог выше можно открыть вручную.</span>';
        return;
    }
    try {
        const data = await (await fetch(`/api/category?game=${encodeURIComponent(game)}`)).json();
        const small = data.stats?.smallChannels || [];
        if (!small.length) {
            $('campRaidOut').innerHTML = `${data.demo ? '<span class="hint">Демо-режим аналитики: ' + escapeHtml(data.note || '') + '</span><br>' : ''}<span class="hint">В топе категории не нашлось живых каналов на 3–60 зрителей (или API не настроен). Откройте каталог по ссылке выше и найдите такой канал вручную, затем нажмите на него в этом списке ещё раз после загрузки.</span>`;
            return;
        }
        $('campRaidOut').innerHTML = '<span class="hint">Нажмите на канал — ниже появится готовая команда рейда:</span><br>' +
            small.map((s) => `<button type="button" class="smallCh" data-raid-user="${escapeHtml(s.login)}">${escapeHtml(s.displayName)} · 👁 ${s.viewerCount}</button>`).join('') +
            `<div id="campRaidCmd" class="idea" style="margin-top:8px">Команда появится здесь.</div>`;
    } catch (e) {
        $('campRaidOut').innerHTML = `<span class="err">${escapeHtml(e.message)}</span>`;
    }
});
$('campRaidOut').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-raid-user]');
    if (!btn) return;
    campRaidTarget = btn.dataset.raidUser;
    const el = $('campRaidCmd');
    if (el) el.innerHTML = `Готово: в своём чате канала напишите <b>/raid ${escapeHtml(campRaidTarget)}</b> в последние минуты стрима (или сделайте рейд кнопкой на дашборде Twitch после эфира).`;
    $('campTplText').value = campTemplate('raid');
});

// Канал из блока 1 подтягивается в кампанию и обновляет прогресс
const _renderChannelForCampaign = renderChannel;
renderChannel = function (ch) {
    _renderChannelForCampaign(ch);
    if (ch?.login && !$('campLogin').value.trim()) $('campLogin').value = ch.login;
    updateCampaignDisplay(ch.viewerCount);
};

// ---------------- Инициализация ----------------
if (channel?.login) {
    $('loginInput').value = channel.login;
    renderChannel(channel);
}
if (channel?.title && !$('titleInput').value) $('titleInput').value = channel.title;
renderTitle();
updateAnnouncement();
drawChart();
loadAiStatus();
loadTeam();
renderCampChecks();
fetch('/api/campaign/status').then((r) => r.json()).then((d) => {
    if (d.campaign?.active) { $('campLogin').value = d.campaign.login || ''; $('campGoal').value = d.campaign.goal || 30; startCampPolling(); }
    else renderCampaignStatus(d.campaign);
}).catch(() => {});
setInterval(() => { pollAiLogs(); pollTeam(); }, 3000);
pollAiLogs();
if (new URLSearchParams(location.search).get('ai_oauth') === 'ok') {
    aiMsg('✅ Twitch-бот подключён через OAuth! Проверьте ник бота и нажмите «Запустить ИИ в чат».');
    history.replaceState({}, '', location.pathname + '#ai');
} else if (new URLSearchParams(location.search).get('ai_oauth') === 'error') {
    aiMsg('OAuth-подключение не удалось — попробуйте ещё раз или вставьте токен вручную.', true);
    history.replaceState({}, '', location.pathname + '#ai');
}
