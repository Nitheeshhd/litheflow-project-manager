const state = {
  token: localStorage.getItem('litheflow_token') || '',
  user: null,
  theme: localStorage.getItem('litheflow_theme') || 'obsidian',
  view: 'dashboard',
  dashFilter: 'all',
  chartMode: 'spline',
  projects: [],
  users: [],
  dashboard: null,
  recentMessages: [],
  notifications: [],
  unreadCount: 0,
  activeProjectId: null,
  activeBoard: null,
  boardFilters: { priority: 'all', assigneeId: 'all', q: '' },
  openTaskId: null,
  openTaskData: null,
  typingUsers: {},
  ws: null,
  wsReconnectDelay: 1000,
};

// ─── DOM & Formatting Helpers ─────────────────────────────────────────────────
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTimeAgo(dateStr) {
  if (!dateStr) return '';
  const iso = dateStr.includes('T') ? dateStr : dateStr.replace(' ', 'T') + 'Z';
  const diff = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function formatDatePill(dateStr) {
  if (!dateStr) return { mon: 'TBD', day: '--' };
  const d = new Date(dateStr + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return { mon: 'TBD', day: '--' };
  const mon = d.toLocaleString('en-US', { month: 'short' });
  const day = String(d.getDate()).padStart(2, '0');
  return { mon, day };
}

function renderAvatar(user, size = '') {
  const cls = size ? `avatar ${size}` : 'avatar';
  const bg = user?.avatarColor || '#B388FF';
  const initials = user?.avatarInitials || 'U';
  return `<span class="${cls}" style="background:${esc(bg)}" title="${esc(user?.name || '')}">${esc(initials)}</span>`;
}

function highlightMentions(text) {
  return esc(text).replace(/(@[A-Za-z0-9_.-]+(?:\s[A-Za-z]+)?)/g, '<span class="mention-highlight">$1</span>');
}

function showToast(title, message) {
  const stack = $('#toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<strong>${esc(title)}</strong><span>${esc(message)}</span>`;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

// ─── API Client ───────────────────────────────────────────────────────────────
async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, {
    ...options,
    headers,
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/auth/login' && path !== '/api/auth/register') {
      logout();
    }
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ─── Theme ────────────────────────────────────────────────────────────────────
function applyTheme(theme) {
  state.theme = theme === 'lithe' ? 'lithe' : 'obsidian';
  document.documentElement.setAttribute('data-theme', state.theme);
  localStorage.setItem('litheflow_theme', state.theme);
}

// ─── WebSocket Real-Time Client ───────────────────────────────────────────────
function setWsStatus(connected) {
  const dot = $('#ws-status-dot');
  const txt = $('#ws-status-text');
  if (!dot || !txt) return;
  dot.classList.toggle('offline', !connected);
  txt.textContent = connected ? 'Live Sync Active' : 'Reconnecting...';
}

function connectWebSocket() {
  if (!state.token) return;
  if (state.ws) {
    try {
      state.ws.close();
    } catch {}
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(state.token)}`);
  state.ws = ws;

  ws.onopen = () => {
    state.wsReconnectDelay = 1000;
    setWsStatus(true);
  };

  ws.onclose = () => {
    setWsStatus(false);
    if (!state.token) return;
    setTimeout(() => {
      state.wsReconnectDelay = Math.min(10000, state.wsReconnectDelay * 1.5);
      connectWebSocket();
    }, state.wsReconnectDelay);
  };

  ws.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    const { event, payload } = msg;

    if (event === 'notification') {
      state.notifications.unshift(payload);
      state.unreadCount += 1;
      renderNotificationsUI();
      showToast(payload.title, payload.message);
      return;
    }

    if (event === 'presence_update') {
      const u = state.users.find((x) => x.id === payload.userId);
      if (u) {
        u.status = payload.status;
        u.isOnline = payload.isOnline;
      }
      if (state.dashboard?.teamMembers) {
        const tm = state.dashboard.teamMembers.find((x) => x.id === payload.userId);
        if (tm) {
          tm.status = payload.status;
          tm.isOnline = payload.isOnline;
        }
      }
      if (state.view === 'dashboard' || state.view === 'team') renderCurrentView();
      return;
    }

    if (event === 'task_typing') {
      if (state.openTaskId === payload.taskId) {
        state.typingUsers[payload.userId] = payload.userName;
        updateTypingIndicator();
        setTimeout(() => {
          delete state.typingUsers[payload.userId];
          updateTypingIndicator();
        }, 2500);
      }
      return;
    }

    if (['task_created', 'task_updated', 'task_deleted', 'comment_created', 'comment_deleted', 'column_updated', 'project_created', 'project_updated', 'project_deleted'].includes(event)) {
      await refreshWorkspaceData({ reloadActiveBoard: true });
      if (state.openTaskId && (payload?.id === state.openTaskId || payload?.taskId === state.openTaskId)) {
        if (event === 'task_deleted') {
          closeTaskDrawer();
        } else {
          await loadAndRenderTaskDrawer(state.openTaskId);
        }
      }
    }
  };
}

// ─── Data Loading ─────────────────────────────────────────────────────────────
async function refreshWorkspaceData({ reloadActiveBoard = false } = {}) {
  const [dashRes, projRes, usersRes, msgRes, notifRes] = await Promise.all([
    api('/api/dashboard'),
    api('/api/projects'),
    api('/api/users'),
    api('/api/messages/recent'),
    api('/api/notifications'),
  ]);

  state.dashboard = dashRes;
  state.projects = projRes.projects;
  state.users = usersRes.users;
  state.recentMessages = msgRes.messages;
  state.notifications = notifRes.notifications;
  state.unreadCount = notifRes.unreadCount;

  if (!state.activeProjectId && state.projects.length > 0) {
    state.activeProjectId = state.projects[0].id;
  } else if (state.activeProjectId && !state.projects.some((p) => p.id === state.activeProjectId)) {
    state.activeProjectId = state.projects[0]?.id || null;
  }

  if (reloadActiveBoard && state.activeProjectId && state.view === 'boards') {
    state.activeBoard = await api(`/api/projects/${state.activeProjectId}`);
  }

  renderNotificationsUI();
  renderCurrentView();
}

// ─── Auth Boot & Forms ────────────────────────────────────────────────────────
async function loadDemoUsers() {
  try {
    const { users } = await api('/api/auth/demo-users');
    const container = $('#demo-users-list');
    container.innerHTML = users
      .slice(0, 4)
      .map(
        (u) => `
      <button type="button" class="demo-user-btn" data-demo-email="${esc(u.email)}">
        ${renderAvatar(u, 'avatar-sm')}
        <div class="demo-meta">
          <strong>${esc(u.name)}</strong>
          <span>${esc(u.role)}</span>
        </div>
      </button>
    `
      )
      .join('');

    $$('.demo-user-btn', container).forEach((btn) => {
      btn.addEventListener('click', async () => {
        $('#login-email').value = btn.dataset.demoEmail;
        $('#login-password').value = 'demo1234';
        await handleLogin(btn.dataset.demoEmail, 'demo1234');
      });
    });
  } catch {
    // ignore if offline
  }
}

async function handleLogin(email, password) {
  const errBox = $('#login-error');
  errBox.classList.add('hidden');
  try {
    const { token, user } = await api('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    state.token = token;
    state.user = user;
    localStorage.setItem('litheflow_token', token);
    await enterWorkspace();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
}

function logout() {
  state.token = '';
  state.user = null;
  state.activeBoard = null;
  state.openTaskId = null;
  localStorage.removeItem('litheflow_token');
  if (state.ws) {
    try {
      state.ws.close();
    } catch {}
    state.ws = null;
  }
  $('#app-shell').classList.add('hidden');
  $('#auth-screen').classList.remove('hidden');
  loadDemoUsers();
}

async function enterWorkspace() {
  $('#auth-screen').classList.add('hidden');
  $('#app-shell').classList.remove('hidden');
  updateTopbarUser();
  connectWebSocket();
  await refreshWorkspaceData({ reloadActiveBoard: true });
}

function updateTopbarUser() {
  if (!state.user) return;
  $('#topbar-username').textContent = state.user.name;
  $('#topbar-tier').textContent = state.user.tier || state.user.role;
  const av = $('#topbar-avatar');
  av.textContent = state.user.avatarInitials;
  av.style.background = state.user.avatarColor;
}

// ─── Notifications UI ─────────────────────────────────────────────────────────
function renderNotificationsUI() {
  const badge = $('#notif-badge');
  if (state.unreadCount > 0) {
    badge.textContent = state.unreadCount > 99 ? '99+' : String(state.unreadCount);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  const list = $('#notif-list');
  if (state.notifications.length === 0) {
    list.innerHTML = `<div style="padding:20px;text-align:center;color:var(--text-muted);font-size:0.84rem">You're all caught up!</div>`;
    return;
  }

  list.innerHTML = state.notifications
    .map(
      (n) => `
    <div class="notif-item ${n.isRead ? '' : 'unread'}" data-notif-id="${n.id}" data-project-id="${n.projectId || ''}" data-task-id="${n.taskId || ''}">
      ${renderAvatar({ name: n.actorName || 'LF', avatarColor: n.actorColor || '#D9F97A', avatarInitials: n.actorInitials || 'LF' }, 'avatar-sm')}
      <div class="notif-item-body">
        <strong>${esc(n.title)}</strong>
        <p>${esc(n.message)}</p>
        <time>${formatTimeAgo(n.createdAt)}</time>
      </div>
    </div>
  `
    )
    .join('');

  $$('.notif-item', list).forEach((el) => {
    el.addEventListener('click', async () => {
      const id = Number(el.dataset.notifId);
      const pid = Number(el.dataset.projectId);
      const tid = Number(el.dataset.taskId);
      await api(`/api/notifications/${id}/read`, { method: 'PATCH' });
      const target = state.notifications.find((x) => x.id === id);
      if (target && !target.isRead) {
        target.isRead = true;
        state.unreadCount = Math.max(0, state.unreadCount - 1);
        renderNotificationsUI();
      }
      $('#notif-dropdown').classList.add('hidden');
      if (pid) {
        await openProjectBoard(pid);
      }
      if (tid) {
        await openTaskDrawer(tid);
      }
    });
  });
}

// ─── Navigation & Views ───────────────────────────────────────────────────────
async function switchView(viewName) {
  state.view = viewName;
  $$('.sidebar-nav .nav-item, .sidebar-footer .nav-item[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === viewName);
  });
  $('#sidebar').classList.remove('open');

  if (viewName === 'boards' && state.activeProjectId) {
    state.activeBoard = await api(`/api/projects/${state.activeProjectId}`);
  }
  renderCurrentView();
}

async function openProjectBoard(projectId) {
  state.activeProjectId = Number(projectId);
  state.view = 'boards';
  $$('.sidebar-nav .nav-item, .sidebar-footer .nav-item[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === 'boards');
  });
  state.activeBoard = await api(`/api/projects/${state.activeProjectId}`);
  renderCurrentView();
}

function renderCurrentView() {
  const container = $('#view-container');
  if (!container) return;
  if (state.view === 'dashboard') return renderDashboardView(container);
  if (state.view === 'boards') return renderBoardsView(container);
  if (state.view === 'tasks') return renderMyTasksView(container);
  if (state.view === 'team') return renderTeamView(container);
  if (state.view === 'calendar') return renderDeadlinesView(container);
  if (state.view === 'reports') return renderReportsView(container);
  if (state.view === 'settings') return renderSettingsView(container);
}

// ─── SVG Charts (Ref Images 2 & 3) ────────────────────────────────────────────
function renderSplineChartSVG(series) {
  const W = 560;
  const H = 200;
  const padL = 32;
  const padR = 20;
  const padT = 28;
  const padB = 28;
  const maxVal = Math.max(40, ...series.flatMap((d) => [d.completed, d.planned])) * 1.15;

  const xAt = (i) => padL + (i * (W - padL - padR)) / Math.max(1, series.length - 1);
  const yAt = (v) => H - padB - (v / maxVal) * (H - padT - padB);

  function smoothPath(pts) {
    if (pts.length === 0) return '';
    let d = `M ${pts[0].x} ${pts[0].y}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const cx = (pts[i].x + pts[i + 1].x) / 2;
      d += ` C ${cx} ${pts[i].y}, ${cx} ${pts[i + 1].y}, ${pts[i + 1].x} ${pts[i + 1].y}`;
    }
    return d;
  }

  const ptsCompleted = series.map((d, i) => ({ x: xAt(i), y: yAt(d.completed), val: d.completed, label: d.label }));
  const ptsPlanned = series.map((d, i) => ({ x: xAt(i), y: yAt(d.planned), val: d.planned, label: d.label }));

  const peakIdx = ptsCompleted.reduce((best, p, i, arr) => (p.val > arr[best].val ? i : best), 0);
  const peak = ptsCompleted[peakIdx];
  const last = ptsCompleted[ptsCompleted.length - 1];

  return `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <defs>
        <linearGradient id="purpleGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#B388FF" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="#B388FF" stop-opacity="0"/>
        </linearGradient>
      </defs>
      ${[0.25, 0.5, 0.75, 1]
        .map((f) => {
          const y = yAt(maxVal * f);
          return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="3 4"/>
                  <text x="2" y="${y + 4}" fill="var(--text-muted)" font-size="10">${Math.round(maxVal * f)}</text>`;
        })
        .join('')}
      <rect x="${peak.x - 16}" y="${padT - 8}" width="32" height="${H - padB - padT + 8}" rx="8" fill="rgba(179,136,255,0.12)" />
      <path d="${smoothPath(ptsPlanned)}" fill="none" stroke="#F5CB6B" stroke-width="2.5" stroke-linecap="round"/>
      <path d="${smoothPath(ptsCompleted)} L ${last.x} ${H - padB} L ${ptsCompleted[0].x} ${H - padB} Z" fill="url(#purpleGrad)"/>
      <path d="${smoothPath(ptsCompleted)}" fill="none" stroke="#B388FF" stroke-width="3" stroke-linecap="round"/>
      <circle cx="${peak.x}" cy="${peak.y}" r="5.5" fill="#101218" stroke="#B388FF" stroke-width="3"/>
      <rect x="${peak.x - 22}" y="${peak.y - 28}" width="44" height="20" rx="10" fill="#B388FF"/>
      <text x="${peak.x}" y="${peak.y - 14}" text-anchor="middle" fill="#101218" font-size="10" font-weight="800">${peak.val}</text>
      <circle cx="${last.x}" cy="${last.y}" r="5" fill="#101218" stroke="#F5CB6B" stroke-width="3"/>
      <rect x="${last.x - 20}" y="${last.y - 28}" width="40" height="20" rx="10" fill="#F5CB6B"/>
      <text x="${last.x}" y="${last.y - 14}" text-anchor="middle" fill="#101218" font-size="10" font-weight="800">${last.val}</text>
      ${series
        .map((d, i) => `<text x="${xAt(i)}" y="${H - 6}" text-anchor="middle" fill="var(--text-muted)" font-size="11">${esc(d.label)}</text>`)
        .join('')}
    </svg>
  `;
}

function renderHatchedBarChartSVG(series) {
  const W = 560;
  const H = 200;
  const padL = 32;
  const padR = 20;
  const padT = 30;
  const padB = 28;
  const maxVal = Math.max(40, ...series.map((d) => d.completed)) * 1.15;
  const slotW = (W - padL - padR) / series.length;
  const barW = Math.min(44, slotW * 0.56);
  const peakIdx = series.reduce((best, d, i, arr) => (d.completed > arr[best].completed ? i : best), 0);

  return `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <defs>
        <pattern id="diagHatch" width="8" height="8" patternTransform="rotate(45 0 0)" patternUnits="userSpaceOnUse">
          <rect width="8" height="8" fill="rgba(179,136,255,0.12)"/>
          <line x1="0" y1="0" x2="0" y2="8" stroke="rgba(179,136,255,0.45)" stroke-width="3"/>
        </pattern>
      </defs>
      ${[0.25, 0.5, 0.75, 1]
        .map((f) => {
          const y = H - padB - f * (H - padT - padB);
          return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="3 4"/>
                  <text x="2" y="${y + 4}" fill="var(--text-muted)" font-size="10">${Math.round(maxVal * f)}</text>`;
        })
        .join('')}
      ${series
        .map((d, i) => {
          const bh = (d.completed / maxVal) * (H - padT - padB);
          const x = padL + i * slotW + (slotW - barW) / 2;
          const y = H - padB - bh;
          const isPeak = i === peakIdx;
          const fill = isPeak ? '#B388FF' : 'url(#diagHatch)';
          return `
            <rect x="${x}" y="${y}" width="${barW}" height="${bh}" rx="14" fill="${fill}"/>
            <circle cx="${x + barW / 2}" cy="${y}" r="4.5" fill="#ffffff" stroke="#B388FF" stroke-width="2.5"/>
            ${
              isPeak
                ? `<rect x="${x + barW / 2 - 32}" y="${Math.max(4, y - 34)}" width="64" height="24" rx="10" fill="var(--bg-card-elevated)" stroke="var(--border-strong)"/>
                   <text x="${x + barW / 2}" y="${Math.max(20, y - 18)}" text-anchor="middle" fill="var(--text-primary)" font-size="11" font-weight="800">${d.completed} tasks</text>`
                : ''
            }
            <text x="${x + barW / 2}" y="${H - 6}" text-anchor="middle" fill="var(--text-muted)" font-size="11">${esc(d.label)}</text>
          `;
        })
        .join('')}
    </svg>
  `;
}

// ─── Dashboard View ───────────────────────────────────────────────────────────
function renderDashboardView(container) {
  const dash = state.dashboard;
  if (!dash) {
    container.innerHTML = `<div class="bento-card">Loading workspace...</div>`;
    return;
  }

  const filteredProjects = dash.projects.filter((p) => {
    if (state.dashFilter === 'all') return true;
    return p.status === state.dashFilter;
  });

  const times = ['2pm', '1pm', '12am', '11am', '10am', '9am', '8am'];
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  container.innerHTML = `
    <div class="filter-toolbar">
      <div class="pill-group">
        ${[
          ['all', 'All Projects'],
          ['active', 'Active'],
          ['in_review', 'In Review'],
          ['completed', 'Completed'],
        ]
          .map(
            ([key, label]) =>
              `<button class="filter-pill ${state.dashFilter === key ? 'active' : ''}" data-dash-filter="${key}">${label}</button>`
          )
          .join('')}
      </div>
      <div class="pill-group">
        <button id="dash-new-project-btn" class="btn btn-ghost btn-sm">+ Group Project</button>
        <button id="dash-new-task-btn" class="btn btn-lime btn-sm">+ Assign Task</button>
      </div>
    </div>

    <!-- 4 Pastel Bento KPI Cards -->
    <section class="kpi-grid">
      <div class="kpi-card kpi-amber" data-jump="boards">
        <div class="kpi-top">
          <span class="kpi-label">Active Projects</span>
          <span class="arrow-circle">↗</span>
        </div>
        <div class="kpi-value">${dash.kpis.activeProjects}</div>
        <div class="kpi-delta">+2 collaborative boards</div>
      </div>

      <div class="kpi-card kpi-purple" data-jump="tasks">
        <div class="kpi-top">
          <span class="kpi-label">Open Tasks</span>
          <span class="arrow-circle">↗</span>
        </div>
        <div class="kpi-value">${dash.kpis.openTasks}</div>
        <div class="kpi-delta">Across ${dash.kpis.totalTasks} total tracked cards</div>
      </div>

      <div class="kpi-card kpi-lime" data-jump="team">
        <div class="kpi-top">
          <span class="kpi-label">Team Capacity</span>
          <span class="arrow-circle">↗</span>
        </div>
        <div class="kpi-value">${dash.kpis.teamCapacityPct}%</div>
        <div class="kpi-delta">${(() => {
          const online = dash.teamMembers.filter((m) => m.isOnline).length;
          return `${online} teammate${online === 1 ? '' : 's'} online now`;
        })()}</div>
      </div>

      <div class="kpi-card kpi-mint" data-jump="reports">
        <div class="kpi-top">
          <span class="kpi-label">Completed Tasks</span>
          <span class="arrow-circle">↗</span>
        </div>
        <div class="kpi-value">${dash.kpis.completedTasks}</div>
        <div class="kpi-delta">Synced across all boards</div>
      </div>
    </section>

    <!-- Row 2: Velocity Chart + Project Progress -->
    <section class="bento-grid-main">
      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Sprint Velocity &amp; Completion</h3>
            <p>Completed vs planned deliverables across group projects</p>
          </div>
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
            <div class="chart-legend">
              <span><i class="legend-dot" style="background:#B388FF"></i>Completed</span>
              <span><i class="legend-dot" style="background:#F5CB6B"></i>Planned</span>
            </div>
            <div class="segmented">
              <button class="${state.chartMode === 'spline' ? 'active' : ''}" data-chart-mode="spline">Spline</button>
              <button class="${state.chartMode === 'bars' ? 'active' : ''}" data-chart-mode="bars">Hatched</button>
            </div>
          </div>
        </div>
        <div class="chart-box">
          ${state.chartMode === 'spline' ? renderSplineChartSVG(dash.velocitySeries) : renderHatchedBarChartSVG(dash.velocitySeries)}
        </div>
      </div>

      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Project Progress</h3>
            <p>Click any group project to open its Kanban board</p>
          </div>
          <button class="text-btn" data-jump="boards">View all →</button>
        </div>
        <div class="progress-list">
          ${
            filteredProjects.length === 0
              ? `<div style="color:var(--text-muted);font-size:0.85rem;padding:12px 0">No projects match this filter.</div>`
              : filteredProjects
                  .map(
                    (p) => `
              <div class="progress-row" data-open-project="${p.id}">
                <div class="progress-row-top">
                  <span style="display:flex;align-items:center;gap:8px">
                    <span class="project-dot" style="background:${esc(p.accentColor)}"></span>
                    ${esc(p.name)}
                  </span>
                  <span style="font-family:var(--font-mono);font-size:0.8rem">${p.progress}%</span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill" style="width:${p.progress}%;background:${esc(p.accentColor)}"></div>
                </div>
                <div style="display:flex;align-items:center;justify-content:space-between;margin-top:2px">
                  <div class="avatar-stack">
                    ${p.members.slice(0, 4).map((m) => renderAvatar(m, 'avatar-xs')).join('')}
                  </div>
                  <span style="font-size:0.73rem;color:var(--text-muted)">${p.doneTasks}/${p.totalTasks} tasks done</span>
                </div>
              </div>
            `
                  )
                  .join('')
          }
        </div>
      </div>
    </section>

    <!-- Row 3: Activity Heatmap + Team Members + Task Comments / Messages -->
    <section class="bento-grid-3">
      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Collaboration Heatmap</h3>
            <p>Peak team task &amp; comment activity</p>
          </div>
        </div>
        <div class="heatmap-wrap">
          <div class="heatmap-legend">
            <span><i class="hm-swatch hm-lvl-1"></i>Low</span>
            <span><i class="hm-swatch hm-lvl-2"></i>Active</span>
            <span><i class="hm-swatch hm-lvl-3"></i>High</span>
            <span><i class="hm-swatch hm-lvl-4"></i>Peak</span>
          </div>
          <div class="heatmap-grid">
            ${dash.heatmap
              .map(
                (row, rIdx) => `
              <div class="hm-time">${times[rIdx]}</div>
              ${row.map((lvl, cIdx) => `<div class="hm-cell hm-lvl-${lvl}" title="${days[cIdx]} ${times[rIdx]}"></div>`).join('')}
            `
              )
              .join('')}
            <div></div>
            ${days.map((d) => `<div class="hm-day">${d}</div>`).join('')}
          </div>
        </div>
      </div>

      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Team Members</h3>
            <p>Live presence &amp; active workload</p>
          </div>
          <button class="text-btn" data-jump="team">View all →</button>
        </div>
        <div class="member-list">
          ${dash.teamMembers
            .slice(0, 5)
            .map(
              (m) => `
            <div class="member-row">
              <div class="member-info">
                ${renderAvatar(m, 'avatar-sm')}
                <div>
                  <strong>${esc(m.name)}</strong>
                  <span>${esc(m.role)} · ${m.openTasks} open</span>
                </div>
              </div>
              <span class="presence-badge">
                <span class="presence-dot ${m.isOnline ? 'online' : 'away'}"></span>
                ${m.isOnline ? 'Online' : 'Away'}
              </span>
            </div>
          `
            )
            .join('')}
        </div>
      </div>

      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Task Discussions</h3>
            <p>Recent comments across boards</p>
          </div>
          <button id="msg-quick-task-btn" class="icon-btn" style="width:32px;height:32px;font-size:1rem" title="Create Task">+</button>
        </div>
        <input id="dash-msg-search" type="search" placeholder="Search comments..." style="width:100%;background:var(--bg-input);border:1px solid var(--border);border-radius:999px;padding:8px 13px;font-size:0.8rem;outline:none" />
        <div id="dash-messages-list" class="messages-list">
          ${renderMessagesListHTML(state.recentMessages)}
        </div>
      </div>
    </section>

    <!-- Row 4: Upcoming Deadlines + Recent Activity -->
    <section class="bento-grid-main">
      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Upcoming Deadlines</h3>
            <p>Open tasks ordered by nearest due date</p>
          </div>
          <button class="text-btn" data-jump="calendar">Schedule →</button>
        </div>
        <div class="deadline-list">
          ${
            dash.upcomingDeadlines.length === 0
              ? `<div style="color:var(--text-muted);font-size:0.84rem">No upcoming deadlines.</div>`
              : dash.upcomingDeadlines
                  .map((t) => {
                    const pill = formatDatePill(t.dueDate);
                    return `
                  <div class="deadline-row" data-open-task="${t.id}">
                    <div class="member-info">
                      <div class="date-pill"><span>${esc(pill.mon)}</span><strong>${esc(pill.day)}</strong></div>
                      <div>
                        <strong>${esc(t.title)}</strong>
                        <span>${esc(t.projectName)} · ${esc(t.columnTitle)}</span>
                      </div>
                    </div>
                    <span class="priority-pill priority-${esc(t.priority)}">${esc(t.priority)}</span>
                  </div>
                `;
                  })
                  .join('')
          }
        </div>
      </div>

      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Recent Activity</h3>
            <p>Live audit stream across team projects</p>
          </div>
        </div>
        <div class="activity-list">
          ${dash.recentActivity
            .slice(0, 6)
            .map(
              (a) => `
            <div class="activity-row" ${a.taskId ? `data-open-task="${a.taskId}" style="cursor:pointer"` : ''}>
              <div class="member-info">
                ${renderAvatar({ name: a.userName, avatarColor: a.avatarColor, avatarInitials: a.avatarInitials }, 'avatar-sm')}
                <div>
                  <strong>${esc(a.userName)}</strong>
                  <span>${esc(a.details)}</span>
                </div>
              </div>
              <span style="font-size:0.72rem;color:var(--text-muted);flex-shrink:0">${formatTimeAgo(a.createdAt)}</span>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    </section>
  `;

  // Bind Dashboard Interactions
  $$('[data-dash-filter]', container).forEach((b) => {
    b.addEventListener('click', () => {
      state.dashFilter = b.dataset.dashFilter;
      renderDashboardView(container);
    });
  });

  $$('[data-chart-mode]', container).forEach((b) => {
    b.addEventListener('click', () => {
      state.chartMode = b.dataset.chartMode;
      renderDashboardView(container);
    });
  });

  $$('[data-jump]', container).forEach((el) => {
    el.addEventListener('click', () => switchView(el.dataset.jump));
  });

  $$('[data-open-project]', container).forEach((el) => {
    el.addEventListener('click', () => openProjectBoard(Number(el.dataset.openProject)));
  });

  $$('[data-open-task]', container).forEach((el) => {
    el.addEventListener('click', () => openTaskDrawer(Number(el.dataset.openTask)));
  });

  $('#dash-new-project-btn')?.addEventListener('click', () => openProjectModal());
  $('#dash-new-task-btn')?.addEventListener('click', () => openCreateTaskModal());
  $('#msg-quick-task-btn')?.addEventListener('click', () => openCreateTaskModal());

  $('#dash-msg-search')?.addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    const filtered = state.recentMessages.filter(
      (m) =>
        m.body.toLowerCase().includes(q) ||
        m.userName.toLowerCase().includes(q) ||
        m.taskTitle.toLowerCase().includes(q)
    );
    $('#dash-messages-list').innerHTML = renderMessagesListHTML(filtered);
    $$('[data-open-task]', $('#dash-messages-list')).forEach((el) => {
      el.addEventListener('click', () => openTaskDrawer(Number(el.dataset.openTask)));
    });
  });
}

function renderMessagesListHTML(messages) {
  if (!messages || messages.length === 0) {
    return `<div style="color:var(--text-muted);font-size:0.83rem;padding:10px 0">No task comments yet. Open any task to start collaborating!</div>`;
  }
  return messages
    .slice(0, 5)
    .map(
      (m) => `
    <div class="message-row" data-open-task="${m.taskId}">
      <div class="member-info" style="min-width:0;flex:1">
        ${renderAvatar({ name: m.userName, avatarColor: m.avatarColor, avatarInitials: m.avatarInitials }, 'avatar-sm')}
        <div style="min-width:0;flex:1">
          <strong>${esc(m.userName)} <span style="font-weight:500;color:var(--text-muted);display:inline">· ${esc(m.taskTitle)}</span></strong>
          <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(m.body)}</span>
        </div>
      </div>
      <span style="font-size:0.7rem;color:var(--text-muted);flex-shrink:0">${formatTimeAgo(m.createdAt)}</span>
    </div>
  `
    )
    .join('');
}

// ─── Project Boards (Kanban) View ─────────────────────────────────────────────
function renderBoardsView(container) {
  if (state.projects.length === 0) {
    container.innerHTML = `
      <div class="bento-card" style="text-align:center;padding:48px 24px;align-items:center">
        <h3>No Group Projects Yet</h3>
        <p style="color:var(--text-secondary);max-width:420px">Create your first collaborative project board to organize tasks, invite teammates, and track progress in real time.</p>
        <button id="empty-new-proj" class="btn btn-lime">+ Create Group Project</button>
      </div>
    `;
    $('#empty-new-proj')?.addEventListener('click', () => openProjectModal());
    return;
  }

  const board = state.activeBoard;
  if (!board) {
    container.innerHTML = `<div class="bento-card">Loading board...</div>`;
    return;
  }

  const { project, columns, tasks } = board;
  const nonMembers = state.users.filter((u) => !project.members.some((m) => m.id === u.id));

  const filteredTasks = tasks.filter((t) => {
    if (state.boardFilters.priority !== 'all' && t.priority !== state.boardFilters.priority) return false;
    if (state.boardFilters.assigneeId !== 'all') {
      const aid = Number(state.boardFilters.assigneeId);
      if (!t.assignees.some((a) => a.id === aid)) return false;
    }
    if (state.boardFilters.q) {
      const q = state.boardFilters.q.toLowerCase();
      if (!t.title.toLowerCase().includes(q) && !t.description.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  container.innerHTML = `
    <div class="board-header-card">
      <div class="project-tabs-row">
        ${state.projects
          .map(
            (p) => `
          <button class="project-tab ${p.id === project.id ? 'active' : ''}" data-select-proj="${p.id}">
            <span class="project-dot" style="background:${esc(p.accentColor)}"></span>
            <span>${esc(p.name)}</span>
          </button>
        `
          )
          .join('')}
        <button id="board-new-project-btn" class="btn btn-ghost btn-sm">+ New Group Project</button>
      </div>

      <div class="board-meta-row">
        <div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <h2 style="margin:0;font-size:1.2rem;font-weight:800">${esc(project.name)}</h2>
            <span class="tag-chip">${esc(project.category)}</span>
            <span class="tag-chip" style="font-family:var(--font-mono)">${project.progress}% complete</span>
          </div>
          <p style="margin:4px 0 0;font-size:0.82rem;color:var(--text-secondary)">${esc(project.description || 'Collaborative project workspace')}</p>
        </div>

        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <div class="avatar-stack" title="Project members">
            ${project.members.map((m) => renderAvatar(m, 'avatar-sm')).join('')}
          </div>
          ${
            nonMembers.length > 0
              ? `
            <select id="invite-member-select" style="background:var(--bg-input);border:1px solid var(--border);border-radius:999px;padding:7px 12px;font-size:0.78rem">
              <option value="">+ Add teammate...</option>
              ${nonMembers.map((u) => `<option value="${u.id}">${esc(u.name)} (${esc(u.role)})</option>`).join('')}
            </select>
          `
              : ''
          }
          <button id="board-edit-proj-btn" class="btn btn-ghost btn-sm">Edit Project</button>
          <button id="board-add-task-btn" class="btn btn-lime btn-sm">+ Add Task</button>
        </div>
      </div>

      <div class="board-meta-row">
        <div class="pill-group">
          <input id="board-search" type="search" value="${esc(state.boardFilters.q)}" placeholder="Filter cards..." style="background:var(--bg-input);border:1px solid var(--border);border-radius:999px;padding:7px 14px;font-size:0.8rem;outline:none" />
          <select id="board-priority-filter" style="background:var(--bg-input);border:1px solid var(--border);border-radius:999px;padding:7px 12px;font-size:0.8rem">
            <option value="all">All Priorities</option>
            <option value="urgent" ${state.boardFilters.priority === 'urgent' ? 'selected' : ''}>Urgent</option>
            <option value="high" ${state.boardFilters.priority === 'high' ? 'selected' : ''}>High</option>
            <option value="medium" ${state.boardFilters.priority === 'medium' ? 'selected' : ''}>Medium</option>
            <option value="low" ${state.boardFilters.priority === 'low' ? 'selected' : ''}>Low</option>
          </select>
          <select id="board-assignee-filter" style="background:var(--bg-input);border:1px solid var(--border);border-radius:999px;padding:7px 12px;font-size:0.8rem">
            <option value="all">All Assignees</option>
            ${project.members
              .map(
                (m) =>
                  `<option value="${m.id}" ${String(state.boardFilters.assigneeId) === String(m.id) ? 'selected' : ''}>${esc(m.name)}</option>`
              )
              .join('')}
          </select>
        </div>
      </div>
    </div>

    <div class="kanban-scroll">
      ${columns
        .map((col) => {
          const colTasks = filteredTasks.filter((t) => t.columnId === col.id);
          return `
          <div class="kanban-column" data-column-id="${col.id}">
            <div class="column-header">
              <div class="column-title-wrap">
                <span class="project-dot" style="background:${esc(col.color)}"></span>
                <h4>${esc(col.title)}</h4>
                <span class="col-count">${colTasks.length}</span>
              </div>
              <button class="text-btn col-add-task-btn" data-col-id="${col.id}" title="Add task to ${esc(col.title)}">+ Task</button>
            </div>
            <div class="column-tasks" data-drop-col="${col.id}">
              ${colTasks
                .map((t) => {
                  const doneSub = t.subtasks.filter((s) => s.completed).length;
                  return `
                  <article class="task-card" draggable="true" data-task-id="${t.id}" data-col-id="${col.id}">
                    <div class="task-card-top">
                      <span class="priority-pill priority-${esc(t.priority)}">${esc(t.priority)}</span>
                      ${t.dueDate ? `<span style="font-size:0.72rem;color:var(--text-muted);font-family:var(--font-mono)">${esc(t.dueDate)}</span>` : ''}
                    </div>
                    <h5 class="task-card-title">${esc(t.title)}</h5>
                    ${
                      t.tags.length > 0
                        ? `<div class="task-tags">${t.tags.map((tag) => `<span class="tag-chip">${esc(tag)}</span>`).join('')}</div>`
                        : ''
                    }
                    <div class="task-card-footer">
                      <div class="avatar-stack">
                        ${
                          t.assignees.length > 0
                            ? t.assignees.map((a) => renderAvatar(a, 'avatar-xs')).join('')
                            : `<span style="font-size:0.72rem;color:var(--text-muted)">Unassigned</span>`
                        }
                      </div>
                      <div class="task-stats">
                        ${t.subtasks.length > 0 ? `<span>☑ ${doneSub}/${t.subtasks.length}</span>` : ''}
                        <span>💬 ${t.commentCount}</span>
                      </div>
                    </div>
                  </article>
                `;
                })
                .join('')}
            </div>
          </div>
        `;
        })
        .join('')}
      <button id="add-column-btn" class="add-col-card">+ Add Column</button>
    </div>
  `;

  // Bind board events
  $$('[data-select-proj]', container).forEach((b) => {
    b.addEventListener('click', () => openProjectBoard(Number(b.dataset.selectProj)));
  });
  $('#board-new-project-btn')?.addEventListener('click', () => openProjectModal());
  $('#board-edit-proj-btn')?.addEventListener('click', () => openProjectModal(project));
  $('#board-add-task-btn')?.addEventListener('click', () => openCreateTaskModal(project.id));

  $$('.col-add-task-btn', container).forEach((b) => {
    b.addEventListener('click', () => openCreateTaskModal(project.id, Number(b.dataset.colId)));
  });

  $('#invite-member-select')?.addEventListener('change', async (e) => {
    const uid = Number(e.target.value);
    if (!uid) return;
    await api(`/api/projects/${project.id}/members`, { method: 'POST', body: { userId: uid } });
    showToast('Member Added', 'Teammate invited to the group project.');
    await refreshWorkspaceData({ reloadActiveBoard: true });
  });

  $('#board-search')?.addEventListener('input', (e) => {
    state.boardFilters.q = e.target.value;
    renderBoardsView(container);
    $('#board-search')?.focus();
  });
  $('#board-priority-filter')?.addEventListener('change', (e) => {
    state.boardFilters.priority = e.target.value;
    renderBoardsView(container);
  });
  $('#board-assignee-filter')?.addEventListener('change', (e) => {
    state.boardFilters.assigneeId = e.target.value;
    renderBoardsView(container);
  });

  $('#add-column-btn')?.addEventListener('click', async () => {
    const title = prompt('Enter new column name (e.g., QA Testing):');
    if (!title || !title.trim()) return;
    await api(`/api/projects/${project.id}/columns`, {
      method: 'POST',
      body: { title: title.trim(), color: '#67E8F9' },
    });
    await refreshWorkspaceData({ reloadActiveBoard: true });
  });

  // Task clicks + Drag & Drop
  let draggedTaskId = null;
  $$('.task-card', container).forEach((card) => {
    card.addEventListener('click', () => openTaskDrawer(Number(card.dataset.taskId)));
    card.addEventListener('dragstart', (e) => {
      draggedTaskId = Number(card.dataset.taskId);
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(draggedTaskId));
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      $$('.kanban-column', container).forEach((c) => c.classList.remove('drag-over'));
    });
  });

  $$('.kanban-column', container).forEach((colEl) => {
    const targetColId = Number(colEl.dataset.columnId);
    colEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      colEl.classList.add('drag-over');
    });
    colEl.addEventListener('dragleave', () => {
      colEl.classList.remove('drag-over');
    });
    colEl.addEventListener('drop', async (e) => {
      e.preventDefault();
      colEl.classList.remove('drag-over');
      const tid = draggedTaskId || Number(e.dataTransfer.getData('text/plain'));
      if (!tid) return;
      const taskObj = tasks.find((t) => t.id === tid);
      if (!taskObj || taskObj.columnId === targetColId) return;
      taskObj.columnId = targetColId;
      renderBoardsView(container);
      await api(`/api/tasks/${tid}`, { method: 'PATCH', body: { columnId: targetColId } });
      await refreshWorkspaceData({ reloadActiveBoard: true });
    });
  });
}

// ─── My Tasks View ────────────────────────────────────────────────────────────
async function renderMyTasksView(container) {
  const { tasks } = await api('/api/tasks?assignedToMe=true');
  container.innerHTML = `
    <div class="bento-card">
      <div class="card-header">
        <div class="card-title-group">
          <h3>My Assigned Tasks</h3>
          <p>${tasks.length} tasks assigned to ${esc(state.user.name)} across all projects</p>
        </div>
        <button id="mytasks-create-btn" class="btn btn-lime btn-sm">+ New Task</button>
      </div>
      <div class="task-table">
        ${
          tasks.length === 0
            ? `<div style="color:var(--text-muted);padding:20px 0">No tasks assigned to you yet.</div>`
            : tasks
                .map(
                  (t) => `
            <div class="task-list-row" data-open-task="${t.id}">
              <div>
                <strong style="font-size:0.9rem">${esc(t.title)}</strong>
                <div style="font-size:0.75rem;color:var(--text-muted)">${esc(t.projectName)}</div>
              </div>
              <span class="tag-chip">${esc(t.columnTitle)}</span>
              <span class="priority-pill priority-${esc(t.priority)}">${esc(t.priority)}</span>
              <span style="font-size:0.78rem;font-family:var(--font-mono);color:var(--text-secondary)">${esc(t.dueDate || 'No date')}</span>
              <span style="font-size:0.78rem;color:var(--text-muted)">💬 ${t.commentCount} comments</span>
              <span class="arrow-circle" style="width:28px;height:28px;font-size:0.8rem">↗</span>
            </div>
          `
                )
                .join('')
        }
      </div>
    </div>
  `;
  $('#mytasks-create-btn')?.addEventListener('click', () => openCreateTaskModal());
  $$('[data-open-task]', container).forEach((r) => {
    r.addEventListener('click', () => openTaskDrawer(Number(r.dataset.openTask)));
  });
}

// ─── Team View ────────────────────────────────────────────────────────────────
function renderTeamView(container) {
  container.innerHTML = `
    <div class="bento-card">
      <div class="card-header">
        <div class="card-title-group">
          <h3>Team Directory &amp; Live Presence</h3>
          <p>${state.users.filter((u) => u.isOnline).length} online now · ${state.users.length} total collaborators</p>
        </div>
        <button id="team-new-proj" class="btn btn-lime btn-sm">+ Create Group Project</button>
      </div>
      <div class="kpi-grid" style="grid-template-columns:repeat(auto-fill,minmax(260px,1fr))">
        ${state.users
          .map(
            (u) => `
          <div class="bento-card" style="background:var(--bg-card-elevated)">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
              <div class="member-info">
                ${renderAvatar(u)}
                <div>
                  <strong>${esc(u.name)}</strong>
                  <span>${esc(u.role)}</span>
                </div>
              </div>
              <span class="presence-badge">
                <span class="presence-dot ${u.isOnline ? 'online' : 'away'}"></span>
                ${u.isOnline ? 'Online' : 'Away'}
              </span>
            </div>
            <div style="font-size:0.77rem;color:var(--text-muted)">${esc(u.email)}</div>
            <div>
              <div style="display:flex;justify-content:space-between;font-size:0.76rem;margin-bottom:5px">
                <span>Workload (${u.openTasks} open / ${u.doneTasks} done)</span>
                <span style="font-family:var(--font-mono)">${u.capacityPct}%</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill" style="width:${u.capacityPct}%;background:${esc(u.avatarColor)}"></div>
              </div>
            </div>
          </div>
        `
          )
          .join('')}
      </div>
    </div>
  `;
  $('#team-new-proj')?.addEventListener('click', () => openProjectModal());
}

// ─── Deadlines View ───────────────────────────────────────────────────────────
async function renderDeadlinesView(container) {
  const { tasks } = await api('/api/tasks');
  const scheduled = tasks.filter((t) => t.dueDate);
  container.innerHTML = `
    <div class="bento-card">
      <div class="card-header">
        <div class="card-title-group">
          <h3>Upcoming Deadlines &amp; Milestones</h3>
          <p>Chronological timeline across your group projects</p>
        </div>
        <button id="cal-new-task" class="btn btn-lime btn-sm">+ Schedule Task</button>
      </div>
      <div class="deadline-list">
        ${
          scheduled.length === 0
            ? `<div style="color:var(--text-muted)">No dated tasks yet.</div>`
            : scheduled
                .map((t) => {
                  const pill = formatDatePill(t.dueDate);
                  return `
                <div class="deadline-row" data-open-task="${t.id}">
                  <div class="member-info">
                    <div class="date-pill"><span>${esc(pill.mon)}</span><strong>${esc(pill.day)}</strong></div>
                    <div>
                      <strong>${esc(t.title)}</strong>
                      <span>${esc(t.projectName)} · ${esc(t.columnTitle)} ${t.isDone ? '✓ Done' : ''}</span>
                    </div>
                  </div>
                  <div style="display:flex;align-items:center;gap:10px">
                    <div class="avatar-stack">${t.assignees.map((a) => renderAvatar(a, 'avatar-xs')).join('')}</div>
                    <span class="priority-pill priority-${esc(t.priority)}">${esc(t.priority)}</span>
                  </div>
                </div>
              `;
                })
                .join('')
        }
      </div>
    </div>
  `;
  $('#cal-new-task')?.addEventListener('click', () => openCreateTaskModal());
  $$('[data-open-task]', container).forEach((el) => {
    el.addEventListener('click', () => openTaskDrawer(Number(el.dataset.openTask)));
  });
}

// ─── Reports View ─────────────────────────────────────────────────────────────
function renderReportsView(container) {
  const dash = state.dashboard;
  if (!dash) return;
  container.innerHTML = `
    <div class="bento-grid-main">
      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Monthly Throughput (Spline)</h3>
            <p>Completed deliverables vs sprint plans</p>
          </div>
        </div>
        <div class="chart-box">${renderSplineChartSVG(dash.velocitySeries)}</div>
      </div>
      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Engagement &amp; Task Bars</h3>
            <p>Peak execution sprint highlighted</p>
          </div>
        </div>
        <div class="chart-box">${renderHatchedBarChartSVG(dash.velocitySeries)}</div>
      </div>
    </div>
    <div class="bento-card">
      <div class="card-header">
        <div class="card-title-group">
          <h3>Project Completion Breakdown</h3>
          <p>Live status across all collaborative boards</p>
        </div>
      </div>
      <div class="progress-list">
        ${dash.projects
          .map(
            (p) => `
          <div class="progress-row" data-open-project="${p.id}">
            <div class="progress-row-top">
              <span>${esc(p.name)} <span style="color:var(--text-muted);font-weight:500">(${esc(p.category)})</span></span>
              <span style="font-family:var(--font-mono)">${p.doneTasks}/${p.totalTasks} (${p.progress}%)</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${p.progress}%;background:${esc(p.accentColor)}"></div>
            </div>
          </div>
        `
          )
          .join('')}
      </div>
    </div>
  `;
  $$('[data-open-project]', container).forEach((el) => {
    el.addEventListener('click', () => openProjectBoard(Number(el.dataset.openProject)));
  });
}

// ─── Settings View ────────────────────────────────────────────────────────────
function renderSettingsView(container) {
  container.innerHTML = `
    <div class="bento-grid-main">
      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Profile &amp; Presence</h3>
            <p>Update your workspace display details</p>
          </div>
        </div>
        <form id="profile-form" class="modal-form">
          <div class="field">
            <label for="prof-name">Display Name</label>
            <input id="prof-name" type="text" value="${esc(state.user.name)}" required />
          </div>
          <div class="field">
            <label for="prof-role">Role / Title</label>
            <input id="prof-role" type="text" value="${esc(state.user.role)}" />
          </div>
          <div class="field">
            <label for="prof-status">Availability Status</label>
            <select id="prof-status">
              <option value="online" ${state.user.status === 'online' ? 'selected' : ''}>Online</option>
              <option value="away" ${state.user.status === 'away' ? 'selected' : ''}>Away</option>
            </select>
          </div>
          <button type="submit" class="btn btn-lime" style="align-self:flex-start">Save Profile</button>
        </form>
      </div>

      <div class="bento-card">
        <div class="card-header">
          <div class="card-title-group">
            <h3>Dashboard Appearance</h3>
            <p>Switch between Obsidian Dark Bento and Lithe Warm Editorial</p>
          </div>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap">
          <button id="choose-obsidian" class="btn ${state.theme === 'obsidian' ? 'btn-lime' : 'btn-ghost'}">Obsidian Dark Bento</button>
          <button id="choose-lithe" class="btn ${state.theme === 'lithe' ? 'btn-lime' : 'btn-ghost'}">Lithe Warm Teal</button>
        </div>
      </div>
    </div>
  `;

  $('#profile-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const { user } = await api('/api/auth/me', {
      method: 'PATCH',
      body: {
        name: $('#prof-name').value.trim(),
        role: $('#prof-role').value.trim(),
        status: $('#prof-status').value,
      },
    });
    state.user = user;
    updateTopbarUser();
    showToast('Profile Saved', 'Your workspace profile has been updated.');
    await refreshWorkspaceData();
  });

  $('#choose-obsidian')?.addEventListener('click', () => {
    applyTheme('obsidian');
    renderSettingsView(container);
  });
  $('#choose-lithe')?.addEventListener('click', () => {
    applyTheme('lithe');
    renderSettingsView(container);
  });
}

// ─── Modals: Project & Create Task ────────────────────────────────────────────
let selectedProjColor = '#D9F97A';
let selectedProjMembers = new Set();

function openProjectModal(editingProject = null) {
  $('#pm-id').value = editingProject ? String(editingProject.id) : '';
  $('#project-modal-title').textContent = editingProject ? 'Edit Group Project' : 'Create Group Project';
  $('#pm-submit-btn').textContent = editingProject ? 'Save Changes' : 'Create Project';
  $('#pm-name').value = editingProject ? editingProject.name : '';
  $('#pm-desc').value = editingProject ? editingProject.description : '';
  $('#pm-category').value = editingProject ? editingProject.category : 'Product';
  $('#pm-due').value = editingProject?.dueDate || '';
  selectedProjColor = editingProject?.accentColor || '#D9F97A';

  $$('#pm-colors .swatch').forEach((s) => {
    s.classList.toggle('active', s.dataset.color === selectedProjColor);
  });

  const membersWrap = $('#pm-members-wrap');
  if (editingProject) {
    membersWrap.classList.add('hidden');
  } else {
    membersWrap.classList.remove('hidden');
    selectedProjMembers = new Set([state.user.id]);
    const picker = $('#pm-members-picker');
    picker.innerHTML = state.users
      .filter((u) => u.id !== state.user.id)
      .map(
        (u) => `
      <button type="button" class="member-chip-btn" data-uid="${u.id}">
        ${renderAvatar(u, 'avatar-xs')}
        <span>${esc(u.name)}</span>
      </button>
    `
      )
      .join('');
    $$('.member-chip-btn', picker).forEach((btn) => {
      btn.addEventListener('click', () => {
        const uid = Number(btn.dataset.uid);
        if (selectedProjMembers.has(uid)) {
          selectedProjMembers.delete(uid);
          btn.classList.remove('selected');
        } else {
          selectedProjMembers.add(uid);
          btn.classList.add('selected');
        }
      });
    });
  }

  $('#project-modal').classList.remove('hidden');
}

let createTaskAssignees = new Set();

async function openCreateTaskModal(defaultProjectId = null, defaultColumnId = null) {
  if (state.projects.length === 0) {
    showToast('Create a Project First', 'You need at least one group project to create tasks.');
    openProjectModal();
    return;
  }

  const projSel = $('#ct-project');
  projSel.innerHTML = state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  const pid = defaultProjectId || state.activeProjectId || state.projects[0].id;
  projSel.value = String(pid);

  async function syncColumnsAndMembers(projectId, presetColId = null) {
    const board = await api(`/api/projects/${projectId}`);
    const colSel = $('#ct-column');
    colSel.innerHTML = board.columns.map((c) => `<option value="${c.id}">${esc(c.title)}</option>`).join('');
    if (presetColId) colSel.value = String(presetColId);

    createTaskAssignees = new Set();
    const picker = $('#ct-assignees-picker');
    picker.innerHTML = board.project.members
      .map(
        (m) => `
      <button type="button" class="member-chip-btn" data-uid="${m.id}">
        ${renderAvatar(m, 'avatar-xs')}
        <span>${esc(m.name)}</span>
      </button>
    `
      )
      .join('');
    $$('.member-chip-btn', picker).forEach((btn) => {
      btn.addEventListener('click', () => {
        const uid = Number(btn.dataset.uid);
        if (createTaskAssignees.has(uid)) {
          createTaskAssignees.delete(uid);
          btn.classList.remove('selected');
        } else {
          createTaskAssignees.add(uid);
          btn.classList.add('selected');
        }
      });
    });
  }

  await syncColumnsAndMembers(pid, defaultColumnId);
  projSel.onchange = () => syncColumnsAndMembers(Number(projSel.value));

  $('#ct-title').value = '';
  $('#ct-desc').value = '';
  $('#ct-priority').value = 'medium';
  $('#ct-due').value = '';
  $('#ct-tags').value = '';
  $('#create-task-modal').classList.remove('hidden');
}

// ─── Task Detail & Real-Time Comments Drawer ──────────────────────────────────
async function openTaskDrawer(taskId) {
  state.openTaskId = Number(taskId);
  $('#task-drawer-backdrop').classList.remove('hidden');
  await loadAndRenderTaskDrawer(taskId);
}

function closeTaskDrawer() {
  state.openTaskId = null;
  state.openTaskData = null;
  state.typingUsers = {};
  $('#task-drawer-backdrop').classList.add('hidden');
}

function updateTypingIndicator() {
  const el = $('#drawer-typing-indicator');
  if (!el) return;
  const names = Object.values(state.typingUsers);
  if (names.length === 0) {
    el.textContent = '';
    el.classList.add('hidden');
  } else {
    el.textContent = `${names.join(', ')} typing...`;
    el.classList.remove('hidden');
  }
}

async function loadAndRenderTaskDrawer(taskId) {
  const data = await api(`/api/tasks/${taskId}`);
  const board = await api(`/api/projects/${data.task.projectId}`);
  state.openTaskData = { ...data, board };
  renderTaskDrawer();
}

function renderTaskDrawer() {
  const ctx = state.openTaskData;
  if (!ctx) return;
  const { task, comments, activities, board } = ctx;
  const drawer = $('#task-drawer');

  drawer.innerHTML = `
    <div class="drawer-top">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="tag-chip">${esc(task.projectName)}</span>
        <span class="priority-pill priority-${esc(task.priority)}">${esc(task.priority)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:8px">
        <button id="drawer-delete-task" class="btn btn-danger btn-sm">Delete</button>
        <button id="drawer-close-btn" class="icon-btn" aria-label="Close">&times;</button>
      </div>
    </div>

    <div class="drawer-section">
      <div class="field">
        <label>Task Title</label>
        <input id="td-title" type="text" value="${esc(task.title)}" />
      </div>
      <div class="field">
        <label>Description</label>
        <textarea id="td-desc" rows="3">${esc(task.description)}</textarea>
      </div>
      <div class="field-row">
        <div class="field">
          <label>Board Column</label>
          <select id="td-col">
            ${board.columns.map((c) => `<option value="${c.id}" ${c.id === task.columnId ? 'selected' : ''}>${esc(c.title)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label>Priority</label>
          <select id="td-priority">
            <option value="urgent" ${task.priority === 'urgent' ? 'selected' : ''}>Urgent</option>
            <option value="high" ${task.priority === 'high' ? 'selected' : ''}>High</option>
            <option value="medium" ${task.priority === 'medium' ? 'selected' : ''}>Medium</option>
            <option value="low" ${task.priority === 'low' ? 'selected' : ''}>Low</option>
          </select>
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label>Due Date</label>
          <input id="td-due" type="date" value="${esc(task.dueDate || '')}" />
        </div>
        <div class="field">
          <label>Tags (comma separated)</label>
          <input id="td-tags" type="text" value="${esc(task.tags.join(', '))}" />
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end">
        <button id="td-save-meta" class="btn btn-lime btn-sm">Save Task Changes</button>
      </div>
    </div>

    <div class="drawer-section">
      <h4>Assigned Team Members (Click to Assign / Unassign)</h4>
      <div class="member-chips-picker">
        ${board.project.members
          .map((m) => {
            const isAssigned = task.assignees.some((a) => a.id === m.id);
            return `
            <button type="button" class="member-chip-btn ${isAssigned ? 'selected' : ''}" data-toggle-assignee="${m.id}">
              ${renderAvatar(m, 'avatar-xs')}
              <span>${esc(m.name)}</span>
            </button>
          `;
          })
          .join('')}
      </div>
    </div>

    <div class="drawer-section">
      <h4>Subtasks (${task.subtasks.filter((s) => s.completed).length}/${task.subtasks.length})</h4>
      <div style="display:flex;flex-direction:column;gap:7px">
        ${task.subtasks
          .map(
            (s) => `
          <div class="subtask-item ${s.completed ? 'done' : ''}">
            <label>
              <input type="checkbox" data-toggle-subtask="${s.id}" ${s.completed ? 'checked' : ''} />
              <span>${esc(s.title)}</span>
            </label>
            <button class="text-btn" style="color:var(--accent-coral)" data-del-subtask="${s.id}">&times;</button>
          </div>
        `
          )
          .join('')}
      </div>
      <form id="add-subtask-form" style="display:flex;gap:8px">
        <input id="new-subtask-input" type="text" placeholder="Add checklist item..." style="flex:1;background:var(--bg-input);border:1px solid var(--border);border-radius:10px;padding:8px 11px;font-size:0.83rem;outline:none" />
        <button type="submit" class="btn btn-ghost btn-sm">Add</button>
      </form>
    </div>

    <div class="drawer-section">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <h4>Comments &amp; Discussion (${comments.length})</h4>
        <span id="drawer-typing-indicator" class="typing-indicator hidden"></span>
      </div>
      <div class="comments-thread" id="drawer-comments-thread">
        ${
          comments.length === 0
            ? `<div style="color:var(--text-muted);font-size:0.82rem">No comments yet. Mention teammates with @Name!</div>`
            : comments
                .map(
                  (c) => `
            <div class="comment-bubble">
              ${renderAvatar({ name: c.userName, avatarColor: c.avatarColor, avatarInitials: c.avatarInitials }, 'avatar-sm')}
              <div style="flex:1;min-width:0">
                <div class="comment-meta">
                  <strong>${esc(c.userName)}</strong>
                  <span class="tag-chip">${esc(c.userRole || 'Member')}</span>
                  <time>${formatTimeAgo(c.createdAt)}</time>
                  ${
                    c.userId === state.user.id
                      ? `<button class="text-btn" style="margin-left:auto;color:var(--accent-coral)" data-del-comment="${c.id}">Delete</button>`
                      : ''
                  }
                </div>
                <div class="comment-body">${highlightMentions(c.body)}</div>
              </div>
            </div>
          `
                )
                .join('')
        }
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap">
        ${board.project.members
          .filter((m) => m.id !== state.user.id)
          .map((m) => `<button type="button" class="tag-chip mention-quick-btn" data-mention="@${esc(m.name.split(' ')[0])}">@${esc(m.name.split(' ')[0])}</button>`)
          .join('')}
      </div>

      <form id="post-comment-form" style="display:flex;gap:8px">
        <input id="new-comment-input" type="text" placeholder="Write a comment or @mention a teammate..." required style="flex:1;background:var(--bg-input);border:1px solid var(--border);border-radius:999px;padding:10px 14px;font-size:0.85rem;outline:none" />
        <button type="submit" class="btn btn-lime btn-sm">Send</button>
      </form>
    </div>

    <div class="drawer-section">
      <h4>Task Activity</h4>
      <div style="display:flex;flex-direction:column;gap:6px;font-size:0.78rem;color:var(--text-secondary)">
        ${activities
          .slice(0, 6)
          .map((a) => `<div><strong>${esc(a.userName)}</strong> ${esc(a.details)} · <span style="color:var(--text-muted)">${formatTimeAgo(a.createdAt)}</span></div>`)
          .join('')}
      </div>
    </div>
  `;

  $('#drawer-close-btn')?.addEventListener('click', closeTaskDrawer);

  $('#drawer-delete-task')?.addEventListener('click', async () => {
    if (!confirm('Delete this task permanently?')) return;
    await api(`/api/tasks/${task.id}`, { method: 'DELETE' });
    closeTaskDrawer();
    await refreshWorkspaceData({ reloadActiveBoard: true });
    showToast('Task Deleted', `"${task.title}" was removed.`);
  });

  $('#td-save-meta')?.addEventListener('click', async () => {
    const tags = $('#td-tags')
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    await api(`/api/tasks/${task.id}`, {
      method: 'PATCH',
      body: {
        title: $('#td-title').value.trim(),
        description: $('#td-desc').value.trim(),
        columnId: Number($('#td-col').value),
        priority: $('#td-priority').value,
        dueDate: $('#td-due').value || null,
        tags,
      },
    });
    showToast('Task Updated', 'Changes saved and synced with your team.');
    await loadAndRenderTaskDrawer(task.id);
    await refreshWorkspaceData({ reloadActiveBoard: true });
  });

  $$('[data-toggle-assignee]', drawer).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uid = Number(btn.dataset.toggleAssignee);
      const currentIds = new Set(task.assignees.map((a) => a.id));
      if (currentIds.has(uid)) currentIds.delete(uid);
      else currentIds.add(uid);
      await api(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        body: { assigneeIds: Array.from(currentIds) },
      });
      await loadAndRenderTaskDrawer(task.id);
      await refreshWorkspaceData({ reloadActiveBoard: true });
    });
  });

  $$('[data-toggle-subtask]', drawer).forEach((cb) => {
    cb.addEventListener('change', async () => {
      await api(`/api/subtasks/${cb.dataset.toggleSubtask}`, {
        method: 'PATCH',
        body: { completed: cb.checked },
      });
      await loadAndRenderTaskDrawer(task.id);
      await refreshWorkspaceData({ reloadActiveBoard: true });
    });
  });

  $$('[data-del-subtask]', drawer).forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/subtasks/${btn.dataset.delSubtask}`, { method: 'DELETE' });
      await loadAndRenderTaskDrawer(task.id);
      await refreshWorkspaceData({ reloadActiveBoard: true });
    });
  });

  $('#add-subtask-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#new-subtask-input');
    if (!input.value.trim()) return;
    await api(`/api/tasks/${task.id}/subtasks`, {
      method: 'POST',
      body: { title: input.value.trim() },
    });
    await loadAndRenderTaskDrawer(task.id);
    await refreshWorkspaceData({ reloadActiveBoard: true });
  });

  $$('.mention-quick-btn', drawer).forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = $('#new-comment-input');
      inp.value = `${inp.value ? inp.value + ' ' : ''}${btn.dataset.mention} `;
      inp.focus();
    });
  });

  let typingTimer = null;
  $('#new-comment-input')?.addEventListener('input', () => {
    if (typingTimer || !state.ws || state.ws.readyState !== 1) return;
    state.ws.send(JSON.stringify({ event: 'typing', payload: { projectId: task.projectId, taskId: task.id } }));
    typingTimer = setTimeout(() => {
      typingTimer = null;
    }, 1500);
  });

  $('#post-comment-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#new-comment-input');
    const body = input.value.trim();
    if (!body) return;
    await api(`/api/tasks/${task.id}/comments`, {
      method: 'POST',
      body: { body },
    });
    input.value = '';
    await loadAndRenderTaskDrawer(task.id);
    await refreshWorkspaceData({ reloadActiveBoard: true });
    const thread = $('#drawer-comments-thread');
    if (thread) thread.scrollTop = thread.scrollHeight;
  });

  $$('[data-del-comment]', drawer).forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/comments/${btn.dataset.delComment}`, { method: 'DELETE' });
      await loadAndRenderTaskDrawer(task.id);
      await refreshWorkspaceData({ reloadActiveBoard: true });
    });
  });
}

// ─── Global Event Wiring ──────────────────────────────────────────────────────
function initEvents() {
  // Auth tabs
  $$('.auth-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $$('.auth-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const isLogin = tab.dataset.authTab === 'login';
      $('#login-form').classList.toggle('hidden', !isLogin);
      $('#register-form').classList.toggle('hidden', isLogin);
    });
  });

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await handleLogin($('#login-email').value.trim(), $('#login-password').value);
  });

  $('#register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('#register-error');
    errBox.classList.add('hidden');
    try {
      const { token, user } = await api('/api/auth/register', {
        method: 'POST',
        body: {
          name: $('#reg-name').value.trim(),
          email: $('#reg-email').value.trim(),
          role: $('#reg-role').value.trim(),
          password: $('#reg-password').value,
        },
      });
      state.token = token;
      state.user = user;
      localStorage.setItem('litheflow_token', token);
      await enterWorkspace();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    }
  });

  // Sidebar navigation
  $$('.sidebar-nav .nav-item, .sidebar-footer .nav-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('#promo-new-project-btn').addEventListener('click', () => openProjectModal());
  $('#logout-btn').addEventListener('click', logout);
  $('#mobile-menu-btn').addEventListener('click', () => $('#sidebar').classList.add('open'));
  $('#sidebar-close-btn').addEventListener('click', () => $('#sidebar').classList.remove('open'));
  $('#user-profile-btn').addEventListener('click', () => switchView('settings'));

  $('#theme-toggle-btn').addEventListener('click', () => {
    applyTheme(state.theme === 'obsidian' ? 'lithe' : 'obsidian');
    if (state.view === 'settings') renderCurrentView();
  });

  // Notifications dropdown
  $('#notif-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#notif-dropdown').classList.toggle('hidden');
  });
  $('#mark-all-read-btn').addEventListener('click', async () => {
    await api('/api/notifications/read-all', { method: 'POST' });
    state.notifications.forEach((n) => (n.isRead = true));
    state.unreadCount = 0;
    renderNotificationsUI();
  });

  // Global search
  let searchTimer = null;
  $('#global-search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    const dd = $('#global-search-results');
    if (!q) {
      dd.classList.add('hidden');
      return;
    }
    searchTimer = setTimeout(async () => {
      const lower = q.toLowerCase();
      const matchedProjects = state.projects.filter((p) => p.name.toLowerCase().includes(lower)).slice(0, 3);
      const { tasks } = await api(`/api/tasks?q=${encodeURIComponent(q)}`);
      const matchedTasks = tasks.slice(0, 5);
      if (matchedProjects.length === 0 && matchedTasks.length === 0) {
        dd.innerHTML = `<div style="padding:12px;font-size:0.8rem;color:var(--text-muted)">No matches for "${esc(q)}"</div>`;
      } else {
        dd.innerHTML = [
          ...matchedProjects.map(
            (p) => `<button class="search-result-item" data-sr-proj="${p.id}"><span><strong>${esc(p.name)}</strong> <small style="color:var(--text-muted)">Project</small></span><span>↗</span></button>`
          ),
          ...matchedTasks.map(
            (t) => `<button class="search-result-item" data-sr-task="${t.id}"><span><strong>${esc(t.title)}</strong> <small style="color:var(--text-muted)">${esc(t.projectName)}</small></span><span class="priority-pill priority-${esc(t.priority)}">${esc(t.priority)}</span></button>`
          ),
        ].join('');
        $$('[data-sr-proj]', dd).forEach((b) =>
          b.addEventListener('click', () => {
            dd.classList.add('hidden');
            openProjectBoard(Number(b.dataset.srProj));
          })
        );
        $$('[data-sr-task]', dd).forEach((b) =>
          b.addEventListener('click', () => {
            dd.classList.add('hidden');
            openTaskDrawer(Number(b.dataset.srTask));
          })
        );
      }
      dd.classList.remove('hidden');
    }, 180);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.notif-wrap')) $('#notif-dropdown').classList.add('hidden');
    if (!e.target.closest('.search-wrap')) $('#global-search-results').classList.add('hidden');
  });

  // Modals close
  $$('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => $(`#${btn.dataset.closeModal}`).classList.add('hidden'));
  });
  $('#task-drawer-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'task-drawer-backdrop') closeTaskDrawer();
  });

  // Project color swatches
  $$('#pm-colors .swatch').forEach((s) => {
    s.addEventListener('click', () => {
      selectedProjColor = s.dataset.color;
      $$('#pm-colors .swatch').forEach((x) => x.classList.toggle('active', x === s));
    });
  });

  // Submit Project Modal
  $('#project-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('#pm-id').value;
    const payload = {
      name: $('#pm-name').value.trim(),
      description: $('#pm-desc').value.trim(),
      category: $('#pm-category').value,
      dueDate: $('#pm-due').value || null,
      accentColor: selectedProjColor,
      memberIds: Array.from(selectedProjMembers),
    };
    if (id) {
      await api(`/api/projects/${id}`, { method: 'PATCH', body: payload });
      showToast('Project Updated', `"${payload.name}" saved.`);
    } else {
      const { project } = await api('/api/projects', { method: 'POST', body: payload });
      state.activeProjectId = project.id;
      state.view = 'boards';
      showToast('Project Created', `"${project.name}" is ready for collaboration.`);
    }
    $('#project-modal').classList.add('hidden');
    await refreshWorkspaceData({ reloadActiveBoard: true });
    if (!id) switchView('boards');
  });

  // Submit Create Task Modal
  $('#create-task-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pid = Number($('#ct-project').value);
    const tags = $('#ct-tags')
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const { task } = await api(`/api/projects/${pid}/tasks`, {
      method: 'POST',
      body: {
        columnId: Number($('#ct-column').value),
        title: $('#ct-title').value.trim(),
        description: $('#ct-desc').value.trim(),
        priority: $('#ct-priority').value,
        dueDate: $('#ct-due').value || null,
        tags,
        assigneeIds: Array.from(createTaskAssignees),
      },
    });
    $('#create-task-modal').classList.add('hidden');
    showToast('Task Created', `"${task.title}" added to board.`);
    await refreshWorkspaceData({ reloadActiveBoard: true });
  });
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────
async function bootstrap() {
  applyTheme(state.theme);
  initEvents();

  if (state.token) {
    try {
      const { user } = await api('/api/auth/me');
      state.user = user;
      await enterWorkspace();
      return;
    } catch {
      state.token = '';
      localStorage.removeItem('litheflow_token');
    }
  }

  $('#auth-screen').classList.remove('hidden');
  await loadDemoUsers();
}

bootstrap();
