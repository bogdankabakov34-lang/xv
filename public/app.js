// Глобальные переменные
let currentUser = null;
let currentCommunityId = null;
let currentChatUserId = null;

// DOM элементы
const authPanel = document.getElementById('authPanel');
const mainApp = document.getElementById('mainApp');
const loginForm = document.getElementById('loginForm');
const registerForm = document.getElementById('registerForm');
const loginError = document.getElementById('loginError');
const regError = document.getElementById('regError');
const logoutBtn = document.getElementById('logoutBtn');
const postContent = document.getElementById('postContent');
const publishPostBtn = document.getElementById('publishPostBtn');
const postsList = document.getElementById('postsList');
const profileNameSpan = document.getElementById('profileName');
const profileUsernameSpan = document.getElementById('profileUsername');
const profileAvatar = document.getElementById('profileAvatar');
const userFullname = document.getElementById('userFullname');
const userAvatarSmall = document.getElementById('userAvatarSmall');
const postsCountSpan = document.getElementById('postsCount');
const followersCountSpan = document.getElementById('followersCount');
const followingCountSpan = document.getElementById('followingCount');
const searchUserInput = document.getElementById('searchUser');
const searchResultsDiv = document.getElementById('searchResults');
const communitiesContainer = document.getElementById('communitiesContainer');
const createCommunityBtn = document.getElementById('createCommunityBtn');
const communityName = document.getElementById('communityName');
const communityDesc = document.getElementById('communityDesc');
const dialogsListEl = document.getElementById('dialogsList');
const chatMessagesDiv = document.getElementById('chatMessages');
const chatForm = document.getElementById('chatForm');
const messageInput = document.getElementById('messageInput');
const sendMessageBtn = document.getElementById('sendMessageBtn');
const editProfileBtn = document.getElementById('editProfileBtn');
const editProfileModal = document.getElementById('editProfileModal');
const closeModal = document.querySelector('.close');
const avatarUpload = document.getElementById('avatarUpload');
const previewAvatar = document.getElementById('previewAvatar');
const editFullname = document.getElementById('editFullname');
const editBio = document.getElementById('editBio');
const saveProfileBtn = document.getElementById('saveProfileBtn');
const quickDialogsDiv = document.getElementById('quickDialogs');
const quickCommunitiesDiv = document.getElementById('quickCommunities');
const trendingPostsDiv = document.getElementById('trendingPosts');
const selectedCommunityView = document.getElementById('selectedCommunityView');
const communityPostsList = document.getElementById('communityPostsList');
const communityPostContent = document.getElementById('communityPostContent');
const publishCommunityPostBtn = document.getElementById('publishCommunityPostBtn');
const backToCommunitiesBtn = document.getElementById('backToCommunitiesBtn');
const themeToggle = document.getElementById('themeToggle');
const communitySearchInput = document.getElementById('communitySearch');

// --- Тёмная тема ---
const loadTheme = () => {
    const saved = localStorage.getItem('theme');
    if (saved === 'dark') {
        document.body.classList.add('dark');
        themeToggle.innerHTML = '<i class="fas fa-sun"></i>';
    } else {
        document.body.classList.remove('dark');
        themeToggle.innerHTML = '<i class="fas fa-moon"></i>';
    }
};
themeToggle.addEventListener('click', () => {
    if (document.body.classList.contains('dark')) {
        document.body.classList.remove('dark');
        localStorage.setItem('theme', 'light');
        themeToggle.innerHTML = '<i class="fas fa-moon"></i>';
    } else {
        document.body.classList.add('dark');
        localStorage.setItem('theme', 'dark');
        themeToggle.innerHTML = '<i class="fas fa-sun"></i>';
    }
});
loadTheme();

// --- Вкладки ---
document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        const tab = btn.dataset.tab;
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('feedView').style.display = tab === 'feed' ? 'block' : 'none';
        document.getElementById('communitiesView').style.display = tab === 'communities' ? 'block' : 'none';
        document.getElementById('messagesView').style.display = tab === 'messages' ? 'block' : 'none';
        if (tab === 'communities') { loadCommunities(); selectedCommunityView.style.display = 'none'; }
        if (tab === 'messages') loadDialogs();
    });
});

// --- Регистрация / Логин ---
document.getElementById('loginTab').addEventListener('click', () => {
    loginForm.style.display = 'block';
    registerForm.style.display = 'none';
});
document.getElementById('registerTab').addEventListener('click', () => {
    loginForm.style.display = 'none';
    registerForm.style.display = 'block';
});

registerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fullname = document.getElementById('regFullname').value;
    const username = document.getElementById('regUsername').value;
    const email = document.getElementById('regEmail').value;
    const password = document.getElementById('regPassword').value;
    try {
        const res = await fetch('/api/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fullname, username, email, password })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        alert('Регистрация успешна! Войдите.');
        document.getElementById('loginTab').click();
        registerForm.reset();
    } catch (err) { regError.innerText = err.message; }
});

loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const login = document.getElementById('loginUsername').value;
    const password = document.getElementById('loginPassword').value;
    try {
        const res = await fetch('/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ login, password })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        currentUser = data;
        await loadApp();
    } catch (err) { loginError.innerText = err.message; }
});

logoutBtn.addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    authPanel.style.display = 'flex';
    mainApp.style.display = 'none';
    currentUser = null;
});

// --- Загрузка приложения ---
async function loadApp() {
    const meRes = await fetch('/api/me');
    if (!meRes.ok) throw new Error('Сессия истекла');
    currentUser = await meRes.json();
    authPanel.style.display = 'none';
    mainApp.style.display = 'block';
    userFullname.innerText = currentUser.fullname;
    userAvatarSmall.src = currentUser.avatar || '/default-avatar.png';
    await loadProfile(currentUser.id);
    await loadFeed();
    await loadSearchResults('');
    await loadQuickDialogs();
    await loadQuickCommunities();
    await loadTrending();
    document.querySelector('.tab-btn[data-tab="feed"]').click();
}

// --- Профиль и редактирование ---
async function loadProfile(userId) {
    const res = await fetch(`/api/profile/${userId}`);
    const profile = await res.json();
    profileNameSpan.innerText = profile.fullname;
    profileUsernameSpan.innerText = profile.username;
    profileAvatar.src = profile.avatar || '/default-avatar.png';
    postsCountSpan.innerText = profile.posts_count;
    followersCountSpan.innerText = profile.followers;
    followingCountSpan.innerText = profile.following;
}

editProfileBtn.addEventListener('click', () => {
    editFullname.value = currentUser.fullname;
    editBio.value = currentUser.bio || '';
    previewAvatar.src = currentUser.avatar || '/default-avatar.png';
    editProfileModal.style.display = 'flex';
});
closeModal.addEventListener('click', () => editProfileModal.style.display = 'none');
window.addEventListener('click', (e) => { if (e.target === editProfileModal) editProfileModal.style.display = 'none'; });

avatarUpload.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) {
        const reader = new FileReader();
        reader.onload = (ev) => { previewAvatar.src = ev.target.result; };
        reader.readAsDataURL(file);
    }
});
saveProfileBtn.addEventListener('click', async () => {
    let avatar = currentUser.avatar;
    if (avatarUpload.files.length) avatar = previewAvatar.src;
    const fullname = editFullname.value;
    const bio = editBio.value;
    const res = await fetch('/api/profile/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fullname, avatar, bio })
    });
    if (res.ok) {
        alert('Профиль обновлён');
        currentUser.fullname = fullname;
        currentUser.avatar = avatar;
        currentUser.bio = bio;
        userFullname.innerText = fullname;
        userAvatarSmall.src = avatar;
        await loadProfile(currentUser.id);
        editProfileModal.style.display = 'none';
    } else alert('Ошибка');
});

// --- Лента постов (с анимацией лайка) ---
async function loadFeed() {
    const res = await fetch('/api/posts');
    const posts = await res.json();
    postsList.innerHTML = '';
    for (const post of posts) {
        const postDiv = document.createElement('div');
        postDiv.className = 'card post-card';
        const date = new Date(post.created_at).toLocaleString();
        const likeClass = post.liked_by_me ? 'liked' : '';
        const likeIcon = post.liked_by_me ? 'fas fa-heart' : 'far fa-heart';
        postDiv.innerHTML = `
            <div class="post-header">
                <img class="post-avatar" src="${post.avatar || '/default-avatar.png'}">
                <div>
                    <div class="post-author">${escapeHtml(post.fullname)} (@${escapeHtml(post.username)})</div>
                    <div class="post-time">${date}</div>
                </div>
            </div>
            <div class="post-content">${escapeHtml(post.content)}</div>
            <div class="post-actions">
                <button class="action-btn like-btn" data-id="${post.id}">
                    <i class="${likeIcon}"></i> <span class="like-count">${post.likes_count}</span>
                </button>
                <button class="action-btn comment-toggle" data-id="${post.id}">
                    <i class="far fa-comment"></i> <span>${post.comments_count}</span>
                </button>
            </div>
            <div class="comments-section" id="comments-${post.id}">
                ${post.comments.map(c => `
                    <div class="comment-item">
                        <img class="comment-avatar" src="${c.avatar || '/default-avatar.png'}">
                        <div class="comment-text"><b>${escapeHtml(c.username)}</b> ${escapeHtml(c.content)}</div>
                    </div>
                `).join('')}
                <form class="comment-form" data-id="${post.id}">
                    <input type="text" placeholder="Написать комментарий..." class="comment-input" required>
                    <button type="submit" class="comment-submit"><i class="fas fa-paper-plane"></i></button>
                </form>
            </div>
        `;
        postsList.appendChild(postDiv);
    }
    attachPostEvents();
}

function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/[&<>]/g, m => m === '&' ? '&amp;' : (m === '<' ? '&lt;' : '&gt;'));
}

function attachPostEvents() {
    document.querySelectorAll('.like-btn').forEach(btn => {
        btn.removeEventListener('click', likeHandler);
        btn.addEventListener('click', likeHandler);
    });
    document.querySelectorAll('.comment-form').forEach(form => {
        form.removeEventListener('submit', commentHandler);
        form.addEventListener('submit', commentHandler);
    });
}

async function likeHandler(e) {
    const btn = e.currentTarget;
    const icon = btn.querySelector('i');
    icon.classList.add('like-animation');
    setTimeout(() => icon.classList.remove('like-animation'), 300);
    const postId = btn.dataset.id;
    const res = await fetch(`/api/posts/${postId}/like`, { method: 'POST' });
    if (res.ok) await loadFeed();
}

async function commentHandler(e) {
    e.preventDefault();
    const form = e.currentTarget;
    const postId = form.dataset.id;
    const input = form.querySelector('.comment-input');
    const content = input.value.trim();
    if (!content) return;
    await fetch(`/api/posts/${postId}/comment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content })
    });
    await loadFeed();
}

publishPostBtn.addEventListener('click', async () => {
    const content = postContent.value.trim();
    if (!content) return alert('Напишите текст');
    await fetch('/api/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content })
    });
    postContent.value = '';
    await loadFeed();
    await loadProfile(currentUser.id);
});

// --- Поиск друзей ---
let searchTimeout;
searchUserInput.addEventListener('input', (e) => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => loadSearchResults(e.target.value), 300);
});
async function loadSearchResults(query) {
    if (!query.trim()) { searchResultsDiv.innerHTML = ''; return; }
    const res = await fetch(`/api/users/search?q=${encodeURIComponent(query)}`);
    const users = await res.json();
    searchResultsDiv.innerHTML = users.map(u => `
        <div class="search-item">
            <span><img src="${u.avatar || '/default-avatar.png'}" style="width:32px;border-radius:50%;"> ${escapeHtml(u.fullname)} (@${escapeHtml(u.username)})</span>
            <button class="follow-btn" data-id="${u.id}" data-following="${u.is_following}">${u.is_following ? 'Отписаться' : 'Подписаться'}</button>
        </div>
    `).join('');
    document.querySelectorAll('.follow-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            const userId = btn.dataset.id;
            await fetch(`/api/users/${userId}/follow`, { method: 'POST' });
            await loadSearchResults(searchUserInput.value);
            if (userId == currentUser.id) await loadProfile(currentUser.id);
        });
    });
}

// --- Сообщества (с поиском) ---
let allCommunities = [];
async function loadCommunities() {
    const res = await fetch('/api/communities');
    allCommunities = await res.json();
    renderCommunitiesList(allCommunities);
}
function renderCommunitiesList(communities) {
    communitiesContainer.innerHTML = communities.map(c => `
        <div class="card community-card">
            <img src="${c.avatar}" class="community-avatar">
            <h3>${escapeHtml(c.name)}</h3>
            <p>${escapeHtml(c.description)}</p>
            <p>👥 ${c.members_count} участников</p>
            ${c.is_member ? 
                `<button class="leave-comm-btn" data-id="${c.id}">Покинуть</button>` :
                `<button class="join-comm-btn" data-id="${c.id}">Вступить</button>`
            }
            <button class="view-comm-btn" data-id="${c.id}">Просмотр</button>
        </div>
    `).join('');
    document.querySelectorAll('.join-comm-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            await fetch(`/api/communities/${btn.dataset.id}/join`, { method: 'POST' });
            await loadCommunities();
        });
    });
    document.querySelectorAll('.leave-comm-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            await fetch(`/api/communities/${btn.dataset.id}/join`, { method: 'DELETE' });
            await loadCommunities();
        });
    });
    document.querySelectorAll('.view-comm-btn').forEach(btn => {
        btn.addEventListener('click', () => viewCommunity(btn.dataset.id));
    });
}
if (communitySearchInput) {
    communitySearchInput.addEventListener('input', (e) => {
        const q = e.target.value.toLowerCase();
        const filtered = allCommunities.filter(c => c.name.toLowerCase().includes(q) || (c.description && c.description.toLowerCase().includes(q)));
        renderCommunitiesList(filtered);
    });
}
createCommunityBtn.addEventListener('click', async () => {
    const name = communityName.value.trim();
    const description = communityDesc.value.trim();
    if (!name) return alert('Введите название');
    const res = await fetch('/api/communities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, description })
    });
    if (res.ok) {
        communityName.value = '';
        communityDesc.value = '';
        await loadCommunities();
    } else alert('Ошибка создания');
});

async function viewCommunity(commId) {
    currentCommunityId = commId;
    const res = await fetch(`/api/communities/${commId}`);
    const { community, posts } = await res.json();
    document.getElementById('communitiesContainer').style.display = 'none';
    selectedCommunityView.style.display = 'block';
    document.getElementById('communityPostsList').innerHTML = `<h3>${escapeHtml(community.name)}</h3><p>${escapeHtml(community.description)}</p>`;
    for (const post of posts) {
        const postDiv = document.createElement('div');
        postDiv.className = 'card community-post-card';
        const likeClass = post.liked_by_me ? 'liked' : '';
        const likeIcon = post.liked_by_me ? 'fas fa-heart' : 'far fa-heart';
        postDiv.innerHTML = `
            <div class="post-header">
                <img class="post-avatar" src="${post.avatar || '/default-avatar.png'}">
                <div><b>${escapeHtml(post.fullname)}</b> <small>${new Date(post.created_at).toLocaleString()}</small></div>
            </div>
            <div class="post-content">${escapeHtml(post.content)}</div>
            <div class="post-actions">
                <button class="action-btn comm-like-btn" data-id="${post.id}">
                    <i class="${likeIcon}"></i> <span>${post.likes_count || 0}</span>
                </button>
                <button class="action-btn comm-comment-toggle" data-id="${post.id}">
                    <i class="far fa-comment"></i> <span>Комментарии</span>
                </button>
            </div>
            <div class="community-comments-section" id="comm-comments-${post.id}" style="display:none;"></div>
        `;
        document.getElementById('communityPostsList').appendChild(postDiv);
    }
    attachCommunityEvents();
}
function attachCommunityEvents() {
    document.querySelectorAll('.comm-like-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            const icon = btn.querySelector('i');
            icon.classList.add('like-animation');
            setTimeout(() => icon.classList.remove('like-animation'), 300);
            const postId = btn.dataset.id;
            await fetch(`/api/community-posts/${postId}/like`, { method: 'POST' });
            await viewCommunity(currentCommunityId);
        });
    });
    document.querySelectorAll('.comm-comment-toggle').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            const postId = btn.dataset.id;
            const commentsDiv = document.getElementById(`comm-comments-${postId}`);
            if (commentsDiv.style.display === 'none') {
                const res = await fetch(`/api/community-posts/${postId}/comments`);
                const comments = await res.json();
                commentsDiv.innerHTML = comments.map(c => `
                    <div class="comment-item">
                        <img class="comment-avatar" src="${c.avatar || '/default-avatar.png'}">
                        <div class="comment-text"><b>${escapeHtml(c.username)}</b> ${escapeHtml(c.content)}</div>
                    </div>
                `).join('') + `
                    <form class="comm-comment-form" data-id="${postId}">
                        <input type="text" placeholder="Написать комментарий..." class="comment-input" required>
                        <button type="submit">Отправить</button>
                    </form>
                `;
                commentsDiv.style.display = 'block';
                commentsDiv.querySelector('form').addEventListener('submit', async (ev) => {
                    ev.preventDefault();
                    const inp = ev.target.querySelector('.comment-input');
                    const content = inp.value.trim();
                    if (!content) return;
                    await fetch(`/api/community-posts/${postId}/comment`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ content })
                    });
                    await viewCommunity(currentCommunityId);
                });
            } else {
                commentsDiv.style.display = 'none';
            }
        });
    });
}
publishCommunityPostBtn.addEventListener('click', async () => {
    if (!currentCommunityId) return alert('Выберите сообщество');
    const content = communityPostContent.value.trim();
    if (!content) return alert('Введите текст');
    await fetch(`/api/communities/${currentCommunityId}/posts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content })
    });
    communityPostContent.value = '';
    await viewCommunity(currentCommunityId);
});
backToCommunitiesBtn.addEventListener('click', () => {
    selectedCommunityView.style.display = 'none';
    document.getElementById('communitiesContainer').style.display = 'block';
    currentCommunityId = null;
});

// --- Личные сообщения ---
async function loadDialogs() {
    const res = await fetch('/api/messages/dialogs');
    const dialogs = await res.json();
    dialogsListEl.innerHTML = dialogs.map(d => `
        <div class="dialog-item" data-userid="${d.id}">
            <img src="${d.avatar || '/default-avatar.png'}" style="width:40px;height:40px;border-radius:50%;">
            <div><b>${escapeHtml(d.fullname)}</b> (@${escapeHtml(d.username)})<br>
            <small>${escapeHtml((d.last_message || '').substring(0, 50))}</small>
            ${d.unread > 0 ? `<span class="unread-badge">${d.unread}</span>` : ''}
            </div>
        </div>
    `).join('');
    document.querySelectorAll('.dialog-item').forEach(el => {
        el.addEventListener('click', () => openChat(el.dataset.userid));
    });
}
async function openChat(userId) {
    currentChatUserId = userId;
    const res = await fetch(`/api/messages/${userId}`);
    const messages = await res.json();
    chatMessagesDiv.innerHTML = messages.map(m => `
        <div class="message ${m.from_user_id == currentUser.id ? 'outgoing' : 'incoming'}">
            <strong>${escapeHtml(m.from_fullname)}</strong>: ${escapeHtml(m.content)}<br>
            <small>${new Date(m.created_at).toLocaleString()}</small>
        </div>
    `).join('');
    chatForm.style.display = 'flex';
    chatMessagesDiv.scrollTop = chatMessagesDiv.scrollHeight;
    await loadDialogs();
}
sendMessageBtn.addEventListener('click', async () => {
    if (!currentChatUserId) return;
    const content = messageInput.value.trim();
    if (!content) return;
    const res = await fetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_user_id: currentChatUserId, content })
    });
    if (res.ok) {
        messageInput.value = '';
        await openChat(currentChatUserId);
        await loadDialogs();
        await loadQuickDialogs();
    } else alert('Ошибка отправки');
});

// --- Быстрые панели ---
async function loadQuickDialogs() {
    const res = await fetch('/api/messages/dialogs');
    const dialogs = await res.json();
    quickDialogsDiv.innerHTML = dialogs.slice(0,5).map(d => `
        <div class="quick-dialog-item" data-userid="${d.id}">
            <img src="${d.avatar || '/default-avatar.png'}" style="width:32px;border-radius:50%;">
            <div>${escapeHtml(d.fullname)}</div>
        </div>
    `).join('');
    document.querySelectorAll('.quick-dialog-item').forEach(el => {
        el.addEventListener('click', () => {
            document.querySelector('.tab-btn[data-tab="messages"]').click();
            openChat(el.dataset.userid);
        });
    });
}
async function loadQuickCommunities() {
    const res = await fetch('/api/quick/communities');
    const communities = await res.json();
    quickCommunitiesDiv.innerHTML = communities.map(c => `
        <div class="quick-community-item" data-id="${c.id}">
            <img src="${c.avatar}" style="width:32px;border-radius:50%;">
            <div>${escapeHtml(c.name)}</div>
        </div>
    `).join('');
    document.querySelectorAll('.quick-community-item').forEach(el => {
        el.addEventListener('click', () => {
            document.querySelector('.tab-btn[data-tab="communities"]').click();
            viewCommunity(el.dataset.id);
        });
    });
}
async function loadTrending() {
    const res = await fetch('/api/trending');
    const posts = await res.json();
    trendingPostsDiv.innerHTML = posts.map(p => `
        <div class="trending-post-item">
            <b>${escapeHtml(p.fullname)}</b><br>
            ${escapeHtml(p.content.substring(0, 80))}...<br>
            ❤️ ${p.likes_count} лайков
        </div>
    `).join('');
}

// --- Старт ---
(async () => {
    const meRes = await fetch('/api/me');
    if (meRes.ok) {
        currentUser = await meRes.json();
        await loadApp();
    } else {
        authPanel.style.display = 'flex';
        mainApp.style.display = 'none';
    }
})();
// При создании сообщества
createCommunityBtn.addEventListener('click', async () => {
    const name = communityName.value.trim();
    const description = communityDesc.value.trim();
    const is_private = document.getElementById('communityPrivate').checked;
    let password = null;
    if (is_private) {
        password = document.getElementById('communityPassword').value;
        if (!password) return alert('Для закрытого сообщества нужен пароль');
    }
    if (!name) return alert('Введите название');
    const res = await fetch('/api/communities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, description, is_private, password })
    });
    if (res.ok) {
        communityName.value = '';
        communityDesc.value = '';
        document.getElementById('communityPrivate').checked = false;
        document.getElementById('communityPassword').style.display = 'none';
        await loadCommunities();
    } else alert('Ошибка создания');
});

// Показать/скрыть поле пароля при чекбоксе
const privateCheckbox = document.getElementById('communityPrivate');
const passwordField = document.getElementById('communityPassword');
if (privateCheckbox) {
    privateCheckbox.addEventListener('change', () => {
        passwordField.style.display = privateCheckbox.checked ? 'block' : 'none';
    });
}

// Функция просмотра сообщества (обновлённая)
async function viewCommunity(commId) {
    currentCommunityId = commId;
    const res = await fetch(`/api/communities/${commId}`);
    const data = await res.json();
    const { community, posts, needPassword } = data;
    
    if (needPassword && !community.is_member) {
        // Показать форму ввода пароля
        const password = prompt(`Сообщество "${community.name}" закрытое. Введите пароль:`);
        if (password) {
            const joinRes = await fetch(`/api/communities/${commId}/join-with-password`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password })
            });
            if (joinRes.ok) {
                alert('Вы вступили в сообщество!');
                await viewCommunity(commId);
            } else {
                const err = await joinRes.json();
                alert(err.error || 'Неверный пароль');
            }
        }
        return;
    }
    
    // Отображаем сообщество (как раньше)
    document.getElementById('communitiesContainer').style.display = 'none';
    selectedCommunityView.style.display = 'block';
    let avatarHtml = `<img src="${community.avatar}" class="community-avatar" id="communityAvatarImg">`;
    if (community.creator_id === currentUser.id) {
        avatarHtml += `<button id="changeCommunityAvatarBtn" class="btn-secondary">Сменить аватар</button>`;
    }
    document.getElementById('communityPostsList').innerHTML = `
        <div class="card">
            ${avatarHtml}
            <h3>${escapeHtml(community.name)}</h3>
            <p>${escapeHtml(community.description)}</p>
            ${community.is_private ? '<p><i class="fas fa-lock"></i> Закрытое сообщество</p>' : ''}
        </div>
    `;
    // ... отображение постов (как раньше)
    
    if (community.creator_id === currentUser.id) {
        document.getElementById('changeCommunityAvatarBtn')?.addEventListener('click', async () => {
            const fileInput = document.createElement('input');
            fileInput.type = 'file';
            fileInput.accept = 'image/*';
            fileInput.onchange = async (e) => {
                const file = e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = async (ev) => {
                    const base64 = ev.target.result;
                    const res = await fetch(`/api/communities/${commId}/avatar`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ avatar: base64 })
                    });
                    if (res.ok) {
                        alert('Аватар обновлён');
                        await viewCommunity(commId);
                    } else alert('Ошибка');
                };
                reader.readAsDataURL(file);
            };
            fileInput.click();
        });
    }
}