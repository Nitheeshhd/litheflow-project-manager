const http = require('node:http');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');
const { db, hashPassword, verifyPassword, getInitials } = require('./db');

const PORT = Number(process.env.PORT || 3456);
const JWT_SECRET = process.env.JWT_SECRET || 'litheflow-dev-secret-change-in-prod';
const AVATAR_COLORS = ['#D9F97A', '#B388FF', '#F5CB6B', '#86EFAC', '#FB7185', '#67E8F9', '#FDBA74'];

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ─── WebSocket Hub ────────────────────────────────────────────────────────────
const userSockets = new Map(); // userId -> Set<WebSocket>

function isUserOnline(userId) {
  const set = userSockets.get(Number(userId));
  return Boolean(set && set.size > 0);
}

function sendToUser(userId, event, payload) {
  const set = userSockets.get(Number(userId));
  if (!set) return;
  const msg = JSON.stringify({ event, payload, ts: Date.now() });
  for (const ws of set) {
    if (ws.readyState === 1) {
      ws.send(msg);
    }
  }
}

function broadcastToProject(projectId, event, payload, excludeUserId = null) {
  const members = db
    .prepare('SELECT user_id FROM project_members WHERE project_id = ?')
    .all(Number(projectId));
  for (const m of members) {
    if (excludeUserId && Number(m.user_id) === Number(excludeUserId)) continue;
    sendToUser(m.user_id, event, payload);
  }
}

function broadcastAll(event, payload) {
  const msg = JSON.stringify({ event, payload, ts: Date.now() });
  for (const set of userSockets.values()) {
    for (const ws of set) {
      if (ws.readyState === 1) ws.send(msg);
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function daysFromNow(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    tier: row.tier,
    avatarColor: row.avatar_color,
    avatarInitials: row.avatar_initials,
    status: isUserOnline(row.id) ? 'online' : row.status,
    isOnline: isUserOnline(row.id),
    createdAt: row.created_at,
  };
}

function signToken(user) {
  return jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(decoded.id);
    if (!user) return res.status(401).json({ error: 'Invalid session' });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function isProjectMember(projectId, userId) {
  const row = db
    .prepare('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?')
    .get(Number(projectId), Number(userId));
  return Boolean(row);
}

function getProjectSummary(projectRow) {
  const members = db
    .prepare(`
      SELECT u.id, u.name, u.email, u.role, u.tier, u.avatar_color, u.avatar_initials, u.status, pm.role AS project_role
      FROM project_members pm
      JOIN users u ON u.id = pm.user_id
      WHERE pm.project_id = ?
      ORDER BY CASE pm.role WHEN 'owner' THEN 0 ELSE 1 END, u.name ASC
    `)
    .all(projectRow.id)
    .map((u) => ({
      ...sanitizeUser(u),
      projectRole: u.project_role,
    }));

  const stats = db
    .prepare(`
      SELECT
        COUNT(t.id) AS total_tasks,
        SUM(CASE WHEN c.is_done = 1 THEN 1 ELSE 0 END) AS done_tasks
      FROM tasks t
      JOIN columns c ON c.id = t.column_id
      WHERE t.project_id = ?
    `)
    .get(projectRow.id);

  const totalTasks = Number(stats?.total_tasks || 0);
  const doneTasks = Number(stats?.done_tasks || 0);
  const progress = totalTasks > 0 ? Math.round((doneTasks / totalTasks) * 100) : 0;

  return {
    id: projectRow.id,
    name: projectRow.name,
    description: projectRow.description,
    category: projectRow.category,
    accentColor: projectRow.accent_color,
    status: projectRow.status,
    dueDate: projectRow.due_date,
    ownerId: projectRow.owner_id,
    createdAt: projectRow.created_at,
    members,
    totalTasks,
    doneTasks,
    openTasks: totalTasks - doneTasks,
    progress,
  };
}

function enrichTask(taskRow) {
  const assignees = db
    .prepare(`
      SELECT u.id, u.name, u.email, u.role, u.tier, u.avatar_color, u.avatar_initials, u.status
      FROM task_assignees ta
      JOIN users u ON u.id = ta.user_id
      WHERE ta.task_id = ?
      ORDER BY u.name ASC
    `)
    .all(taskRow.id)
    .map(sanitizeUser);

  const subtasks = db
    .prepare('SELECT id, task_id, title, completed, position FROM subtasks WHERE task_id = ? ORDER BY position ASC, id ASC')
    .all(taskRow.id)
    .map((s) => ({
      id: s.id,
      taskId: s.task_id,
      title: s.title,
      completed: Boolean(s.completed),
      position: s.position,
    }));

  const commentCountRow = db.prepare('SELECT COUNT(*) AS count FROM comments WHERE task_id = ?').get(taskRow.id);
  const col = db.prepare('SELECT id, title, color, is_done FROM columns WHERE id = ?').get(taskRow.column_id);
  const proj = db.prepare('SELECT id, name, accent_color FROM projects WHERE id = ?').get(taskRow.project_id);

  let parsedTags = [];
  try {
    parsedTags = JSON.parse(taskRow.tags || '[]');
  } catch {
    parsedTags = [];
  }

  return {
    id: taskRow.id,
    projectId: taskRow.project_id,
    projectName: proj ? proj.name : '',
    projectAccent: proj ? proj.accent_color : '#D9F97A',
    columnId: taskRow.column_id,
    columnTitle: col ? col.title : '',
    columnColor: col ? col.color : '#94A3B8',
    isDone: Boolean(col?.is_done),
    title: taskRow.title,
    description: taskRow.description,
    priority: taskRow.priority,
    tags: parsedTags,
    dueDate: taskRow.due_date,
    position: taskRow.position,
    creatorId: taskRow.creator_id,
    createdAt: taskRow.created_at,
    updatedAt: taskRow.updated_at,
    assignees,
    subtasks,
    commentCount: Number(commentCountRow?.count || 0),
  };
}

function createNotification({ userId, actorId, projectId, taskId, type, title, message }) {
  if (!userId || Number(userId) === Number(actorId)) return null;
  const info = db
    .prepare(`
      INSERT INTO notifications (user_id, actor_id, project_id, task_id, type, title, message)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    .run(Number(userId), actorId ? Number(actorId) : null, projectId || null, taskId || null, type, title, message);

  const notif = db
    .prepare(`
      SELECT n.*, u.name AS actor_name, u.avatar_color AS actor_color, u.avatar_initials AS actor_initials
      FROM notifications n
      LEFT JOIN users u ON u.id = n.actor_id
      WHERE n.id = ?
    `)
    .get(info.lastInsertRowid);

  const formatted = {
    id: notif.id,
    userId: notif.user_id,
    actorId: notif.actor_id,
    actorName: notif.actor_name,
    actorColor: notif.actor_color,
    actorInitials: notif.actor_initials,
    projectId: notif.project_id,
    taskId: notif.task_id,
    type: notif.type,
    title: notif.title,
    message: notif.message,
    isRead: Boolean(notif.is_read),
    createdAt: notif.created_at,
  };

  sendToUser(userId, 'notification', formatted);
  return formatted;
}

function logActivity({ projectId, taskId, userId, action, details }) {
  db.prepare(`
    INSERT INTO activities (project_id, task_id, user_id, action, details)
    VALUES (?, ?, ?, ?, ?)
  `).run(projectId || null, taskId || null, Number(userId), action, details);
}

// ─── Auth Routes ──────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'LitheFlow API', time: new Date().toISOString() });
});

app.get('/api/auth/demo-users', (_req, res) => {
  const rows = db
    .prepare('SELECT id, name, email, role, tier, avatar_color, avatar_initials FROM users ORDER BY id ASC LIMIT 6')
    .all();
  res.json({
    users: rows.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      tier: u.tier,
      avatarColor: u.avatar_color,
      avatarInitials: u.avatar_initials,
    })),
  });
});

app.post('/api/auth/register', (req, res) => {
  const { name, email, password, role } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name is required' });
  if (!email || !String(email).includes('@')) return res.status(400).json({ error: 'Valid email is required' });
  if (!password || String(password).length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
  if (existing) return res.status(409).json({ error: 'An account with this email already exists' });

  const cleanName = String(name).trim();
  const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
  const initials = getInitials(cleanName);
  const hash = hashPassword(String(password));

  const info = db
    .prepare(`
      INSERT INTO users (name, email, password_hash, role, tier, avatar_color, avatar_initials, status)
      VALUES (?, ?, ?, ?, 'Member', ?, ?, 'online')
    `)
    .run(cleanName, normalizedEmail, hash, String(role || 'Collaborator').trim(), color, initials);

  const userId = Number(info.lastInsertRowid);

  // Automatically add new collaborator to the first flagship team project so they can collaborate immediately
  const firstProj = db.prepare('SELECT id FROM projects ORDER BY id ASC LIMIT 1').get();
  if (firstProj) {
    db.prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)').run(
      firstProj.id,
      userId,
      'member'
    );
    logActivity({
      projectId: firstProj.id,
      userId,
      action: 'added_member',
      details: 'joined the workspace',
    });
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  const token = signToken(user);
  res.status(201).json({ token, user: sanitizeUser(user) });
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

  const normalizedEmail = String(email).trim().toLowerCase();
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(normalizedEmail);
  if (!user || !verifyPassword(String(password), user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  db.prepare("UPDATE users SET status = 'online' WHERE id = ?").run(user.id);
  const refreshed = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  const token = signToken(refreshed);
  res.json({ token, user: sanitizeUser(refreshed) });
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
});

app.patch('/api/auth/me', authMiddleware, (req, res) => {
  const { name, role, status } = req.body || {};
  const nextName = name ? String(name).trim() : req.user.name;
  const nextRole = role ? String(role).trim() : req.user.role;
  const nextStatus = ['online', 'away', 'offline'].includes(status) ? status : req.user.status;
  const nextInitials = getInitials(nextName);

  db.prepare('UPDATE users SET name = ?, role = ?, status = ?, avatar_initials = ? WHERE id = ?').run(
    nextName,
    nextRole,
    nextStatus,
    nextInitials,
    req.user.id
  );
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  broadcastAll('presence_update', { userId: updated.id, status: nextStatus, isOnline: isUserOnline(updated.id) });
  res.json({ user: sanitizeUser(updated) });
});

// ─── Users / Team Roster ──────────────────────────────────────────────────────
app.get('/api/users', authMiddleware, (_req, res) => {
  const rows = db.prepare('SELECT * FROM users ORDER BY id ASC').all();
  const users = rows.map((u) => {
    const taskCounts = db
      .prepare(`
        SELECT
          COUNT(t.id) AS total,
          SUM(CASE WHEN c.is_done = 0 THEN 1 ELSE 0 END) AS open_count,
          SUM(CASE WHEN c.is_done = 1 THEN 1 ELSE 0 END) AS done_count
        FROM task_assignees ta
        JOIN tasks t ON t.id = ta.task_id
        JOIN columns c ON c.id = t.column_id
        WHERE ta.user_id = ?
      `)
      .get(u.id);
    const openTasks = Number(taskCounts?.open_count || 0);
    const doneTasks = Number(taskCounts?.done_count || 0);
    return {
      ...sanitizeUser(u),
      openTasks,
      doneTasks,
      capacityPct: Math.min(100, Math.max(25, openTasks * 18 + 30)),
    };
  });
  res.json({ users });
});

// ─── Projects (Group Projects) ────────────────────────────────────────────────
app.get('/api/projects', authMiddleware, (req, res) => {
  const rows = db
    .prepare(`
      SELECT p.*
      FROM projects p
      JOIN project_members pm ON pm.project_id = p.id
      WHERE pm.user_id = ?
      ORDER BY p.created_at DESC, p.id DESC
    `)
    .all(req.user.id);

  res.json({ projects: rows.map(getProjectSummary) });
});

app.post('/api/projects', authMiddleware, (req, res) => {
  const { name, description, category, accentColor, dueDate, memberIds } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Project name is required' });

  const cleanName = String(name).trim();
  const info = db
    .prepare(`
      INSERT INTO projects (name, description, category, accent_color, status, due_date, owner_id)
      VALUES (?, ?, ?, ?, 'active', ?, ?)
    `)
    .run(
      cleanName,
      String(description || '').trim(),
      String(category || 'Product').trim(),
      accentColor || '#D9F97A',
      dueDate || daysFromNow(14),
      req.user.id
    );

  const projectId = Number(info.lastInsertRowid);
  const insertMember = db.prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)');
  insertMember.run(projectId, req.user.id, 'owner');

  const invitedIds = Array.isArray(memberIds) ? memberIds.map(Number).filter(Boolean) : [];
  for (const uid of invitedIds) {
    if (uid !== req.user.id) {
      insertMember.run(projectId, uid, 'member');
      createNotification({
        userId: uid,
        actorId: req.user.id,
        projectId,
        type: 'project_invite',
        title: 'Added to group project',
        message: `${req.user.name} added you to "${cleanName}"`,
      });
    }
  }

  // Default Kanban columns
  const insertCol = db.prepare('INSERT INTO columns (project_id, title, color, position, is_done) VALUES (?, ?, ?, ?, ?)');
  insertCol.run(projectId, 'Backlog', '#94A3B8', 0, 0);
  insertCol.run(projectId, 'In Progress', '#B388FF', 1, 0);
  insertCol.run(projectId, 'In Review', '#F5CB6B', 2, 0);
  insertCol.run(projectId, 'Done', '#D9F97A', 3, 1);

  logActivity({
    projectId,
    userId: req.user.id,
    action: 'created_project',
    details: `created group project "${cleanName}"`,
  });

  const projectRow = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  const summary = getProjectSummary(projectRow);
  broadcastToProject(projectId, 'project_created', summary);
  res.status(201).json({ project: summary });
});

app.get('/api/projects/:id', authMiddleware, (req, res) => {
  const projectId = Number(req.params.id);
  if (!isProjectMember(projectId, req.user.id)) {
    return res.status(403).json({ error: 'Not a member of this project' });
  }
  const projectRow = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!projectRow) return res.status(404).json({ error: 'Project not found' });

  const columns = db
    .prepare('SELECT id, project_id, title, color, position, is_done FROM columns WHERE project_id = ? ORDER BY position ASC, id ASC')
    .all(projectId)
    .map((c) => ({
      id: c.id,
      projectId: c.project_id,
      title: c.title,
      color: c.color,
      position: c.position,
      isDone: Boolean(c.is_done),
    }));

  const tasks = db
    .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY position ASC, id DESC')
    .all(projectId)
    .map(enrichTask);

  const activities = db
    .prepare(`
      SELECT a.*, u.name AS user_name, u.avatar_color, u.avatar_initials
      FROM activities a
      JOIN users u ON u.id = a.user_id
      WHERE a.project_id = ?
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 25
    `)
    .all(projectId)
    .map((a) => ({
      id: a.id,
      projectId: a.project_id,
      taskId: a.task_id,
      userId: a.user_id,
      userName: a.user_name,
      avatarColor: a.avatar_color,
      avatarInitials: a.avatar_initials,
      action: a.action,
      details: a.details,
      createdAt: a.created_at,
    }));

  res.json({
    project: getProjectSummary(projectRow),
    columns,
    tasks,
    activities,
  });
});

app.patch('/api/projects/:id', authMiddleware, (req, res) => {
  const projectId = Number(req.params.id);
  if (!isProjectMember(projectId, req.user.id)) {
    return res.status(403).json({ error: 'Not a member of this project' });
  }
  const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!existing) return res.status(404).json({ error: 'Project not found' });

  const { name, description, category, accentColor, status, dueDate } = req.body || {};
  db.prepare(`
    UPDATE projects
    SET name = ?, description = ?, category = ?, accent_color = ?, status = ?, due_date = ?
    WHERE id = ?
  `).run(
    name !== undefined ? String(name).trim() : existing.name,
    description !== undefined ? String(description).trim() : existing.description,
    category !== undefined ? String(category).trim() : existing.category,
    accentColor || existing.accent_color,
    status || existing.status,
    dueDate !== undefined ? dueDate : existing.due_date,
    projectId
  );

  const updated = getProjectSummary(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId));
  broadcastToProject(projectId, 'project_updated', updated);
  res.json({ project: updated });
});

app.delete('/api/projects/:id', authMiddleware, (req, res) => {
  const projectId = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!existing) return res.status(404).json({ error: 'Project not found' });
  if (Number(existing.owner_id) !== Number(req.user.id)) {
    return res.status(403).json({ error: 'Only the project owner can delete this project' });
  }
  broadcastToProject(projectId, 'project_deleted', { id: projectId });
  db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  res.json({ ok: true });
});

app.post('/api/projects/:id/members', authMiddleware, (req, res) => {
  const projectId = Number(req.params.id);
  if (!isProjectMember(projectId, req.user.id)) {
    return res.status(403).json({ error: 'Not a member of this project' });
  }
  const { userId, role } = req.body || {};
  const targetUser = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
  if (!targetUser) return res.status(404).json({ error: 'User not found' });

  const proj = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  db.prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)').run(
    projectId,
    targetUser.id,
    role || 'member'
  );

  logActivity({
    projectId,
    userId: req.user.id,
    action: 'added_member',
    details: `added ${targetUser.name} to ${proj.name}`,
  });

  createNotification({
    userId: targetUser.id,
    actorId: req.user.id,
    projectId,
    type: 'project_invite',
    title: 'Added to group project',
    message: `${req.user.name} added you to "${proj.name}"`,
  });

  const updated = getProjectSummary(proj);
  broadcastToProject(projectId, 'project_updated', updated);
  res.json({ project: updated });
});

app.delete('/api/projects/:id/members/:userId', authMiddleware, (req, res) => {
  const projectId = Number(req.params.id);
  const targetId = Number(req.params.userId);
  if (!isProjectMember(projectId, req.user.id)) {
    return res.status(403).json({ error: 'Not a member of this project' });
  }
  const proj = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!proj) return res.status(404).json({ error: 'Project not found' });
  if (Number(proj.owner_id) === targetId) {
    return res.status(400).json({ error: 'Cannot remove the project owner' });
  }
  db.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(projectId, targetId);
  const updated = getProjectSummary(proj);
  broadcastToProject(projectId, 'project_updated', updated);
  res.json({ project: updated });
});

// ─── Columns ──────────────────────────────────────────────────────────────────
app.post('/api/projects/:id/columns', authMiddleware, (req, res) => {
  const projectId = Number(req.params.id);
  if (!isProjectMember(projectId, req.user.id)) return res.status(403).json({ error: 'Forbidden' });
  const { title, color, isDone } = req.body || {};
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'Column title required' });
  const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM columns WHERE project_id = ?').get(projectId).m;
  const info = db
    .prepare('INSERT INTO columns (project_id, title, color, position, is_done) VALUES (?, ?, ?, ?, ?)')
    .run(projectId, String(title).trim(), color || '#94A3B8', Number(maxPos) + 1, isDone ? 1 : 0);

  const col = db.prepare('SELECT * FROM columns WHERE id = ?').get(info.lastInsertRowid);
  const formatted = {
    id: col.id,
    projectId: col.project_id,
    title: col.title,
    color: col.color,
    position: col.position,
    isDone: Boolean(col.is_done),
  };
  broadcastToProject(projectId, 'column_updated', { projectId });
  res.status(201).json({ column: formatted });
});

app.patch('/api/columns/:id', authMiddleware, (req, res) => {
  const colId = Number(req.params.id);
  const col = db.prepare('SELECT * FROM columns WHERE id = ?').get(colId);
  if (!col) return res.status(404).json({ error: 'Column not found' });
  if (!isProjectMember(col.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const { title, color, isDone } = req.body || {};
  db.prepare('UPDATE columns SET title = ?, color = ?, is_done = ? WHERE id = ?').run(
    title !== undefined ? String(title).trim() : col.title,
    color || col.color,
    isDone !== undefined ? (isDone ? 1 : 0) : col.is_done,
    colId
  );
  broadcastToProject(col.project_id, 'column_updated', { projectId: col.project_id });
  res.json({ ok: true });
});

app.delete('/api/columns/:id', authMiddleware, (req, res) => {
  const colId = Number(req.params.id);
  const col = db.prepare('SELECT * FROM columns WHERE id = ?').get(colId);
  if (!col) return res.status(404).json({ error: 'Column not found' });
  if (!isProjectMember(col.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const siblingCols = db
    .prepare('SELECT id FROM columns WHERE project_id = ? AND id != ? ORDER BY position ASC LIMIT 1')
    .get(col.project_id, colId);
  if (!siblingCols) return res.status(400).json({ error: 'Project must keep at least one column' });

  db.prepare('UPDATE tasks SET column_id = ? WHERE column_id = ?').run(siblingCols.id, colId);
  db.prepare('DELETE FROM columns WHERE id = ?').run(colId);
  broadcastToProject(col.project_id, 'column_updated', { projectId: col.project_id });
  res.json({ ok: true });
});

// ─── Tasks ────────────────────────────────────────────────────────────────────
app.get('/api/tasks', authMiddleware, (req, res) => {
  const { assignedToMe, projectId, priority, q } = req.query;
  let sql = `
    SELECT DISTINCT t.*
    FROM tasks t
    JOIN project_members pm ON pm.project_id = t.project_id AND pm.user_id = ?
    LEFT JOIN task_assignees ta ON ta.task_id = t.id
    WHERE 1=1
  `;
  const params = [req.user.id];

  if (assignedToMe === 'true') {
    sql += ' AND ta.user_id = ?';
    params.push(req.user.id);
  }
  if (projectId) {
    sql += ' AND t.project_id = ?';
    params.push(Number(projectId));
  }
  if (priority && priority !== 'all') {
    sql += ' AND t.priority = ?';
    params.push(String(priority));
  }
  if (q && String(q).trim()) {
    sql += ' AND (t.title LIKE ? OR t.description LIKE ?)';
    const like = `%${String(q).trim()}%`;
    params.push(like, like);
  }
  sql += ' ORDER BY t.due_date IS NULL, t.due_date ASC, t.id DESC';

  const rows = db.prepare(sql).all(...params);
  res.json({ tasks: rows.map(enrichTask) });
});

app.get('/api/tasks/:id', authMiddleware, (req, res) => {
  const taskId = Number(req.params.id);
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (!isProjectMember(task.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const comments = db
    .prepare(`
      SELECT c.*, u.name AS user_name, u.role AS user_role, u.avatar_color, u.avatar_initials
      FROM comments c
      JOIN users u ON u.id = c.user_id
      WHERE c.task_id = ?
      ORDER BY c.created_at ASC, c.id ASC
    `)
    .all(taskId)
    .map((c) => ({
      id: c.id,
      taskId: c.task_id,
      userId: c.user_id,
      userName: c.user_name,
      userRole: c.user_role,
      avatarColor: c.avatar_color,
      avatarInitials: c.avatar_initials,
      body: c.body,
      createdAt: c.created_at,
    }));

  const activities = db
    .prepare(`
      SELECT a.*, u.name AS user_name, u.avatar_color, u.avatar_initials
      FROM activities a
      JOIN users u ON u.id = a.user_id
      WHERE a.task_id = ?
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 20
    `)
    .all(taskId)
    .map((a) => ({
      id: a.id,
      userId: a.user_id,
      userName: a.user_name,
      avatarColor: a.avatar_color,
      avatarInitials: a.avatar_initials,
      action: a.action,
      details: a.details,
      createdAt: a.created_at,
    }));

  res.json({ task: enrichTask(task), comments, activities });
});

app.post('/api/projects/:id/tasks', authMiddleware, (req, res) => {
  const projectId = Number(req.params.id);
  if (!isProjectMember(projectId, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const { title, description, columnId, priority, dueDate, tags, assigneeIds, subtasks } = req.body || {};
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'Task title is required' });

  let targetColId = columnId ? Number(columnId) : null;
  if (!targetColId) {
    const firstCol = db
      .prepare('SELECT id FROM columns WHERE project_id = ? ORDER BY position ASC LIMIT 1')
      .get(projectId);
    targetColId = firstCol?.id;
  }
  if (!targetColId) return res.status(400).json({ error: 'No column found for project' });

  const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM tasks WHERE column_id = ?').get(targetColId).m;
  const cleanTitle = String(title).trim();

  const info = db
    .prepare(`
      INSERT INTO tasks (project_id, column_id, title, description, priority, tags, due_date, position, creator_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      projectId,
      targetColId,
      cleanTitle,
      String(description || '').trim(),
      ['urgent', 'high', 'medium', 'low'].includes(priority) ? priority : 'medium',
      JSON.stringify(Array.isArray(tags) ? tags : []),
      dueDate || null,
      Number(maxPos) + 1,
      req.user.id
    );

  const taskId = Number(info.lastInsertRowid);
  const assignees = Array.isArray(assigneeIds) ? assigneeIds.map(Number).filter(Boolean) : [];
  const insertAssignee = db.prepare('INSERT OR IGNORE INTO task_assignees (task_id, user_id) VALUES (?, ?)');
  for (const uid of assignees) {
    insertAssignee.run(taskId, uid);
    createNotification({
      userId: uid,
      actorId: req.user.id,
      projectId,
      taskId,
      type: 'task_assigned',
      title: 'Assigned to task',
      message: `${req.user.name} assigned you to "${cleanTitle}"`,
    });
  }

  if (Array.isArray(subtasks)) {
    const insSub = db.prepare('INSERT INTO subtasks (task_id, title, completed, position) VALUES (?, ?, 0, ?)');
    subtasks.forEach((st, idx) => {
      if (st && String(st).trim()) insSub.run(taskId, String(st).trim(), idx);
    });
  }

  logActivity({
    projectId,
    taskId,
    userId: req.user.id,
    action: 'created_task',
    details: `created task "${cleanTitle}"`,
  });

  const enriched = enrichTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
  broadcastToProject(projectId, 'task_created', enriched);
  res.status(201).json({ task: enriched });
});

app.patch('/api/tasks/:id', authMiddleware, (req, res) => {
  const taskId = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!existing) return res.status(404).json({ error: 'Task not found' });
  if (!isProjectMember(existing.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const { title, description, columnId, priority, dueDate, tags, position, assigneeIds } = req.body || {};

  const nextColumnId = columnId !== undefined ? Number(columnId) : existing.column_id;
  const nextTitle = title !== undefined ? String(title).trim() : existing.title;
  const nextDesc = description !== undefined ? String(description).trim() : existing.description;
  const nextPriority = ['urgent', 'high', 'medium', 'low'].includes(priority) ? priority : existing.priority;
  const nextDue = dueDate !== undefined ? dueDate || null : existing.due_date;
  const nextTags = tags !== undefined ? JSON.stringify(Array.isArray(tags) ? tags : []) : existing.tags;
  const nextPos = position !== undefined ? Number(position) : existing.position;

  db.prepare(`
    UPDATE tasks
    SET title = ?, description = ?, column_id = ?, priority = ?, due_date = ?, tags = ?, position = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(nextTitle, nextDesc, nextColumnId, nextPriority, nextDue, nextTags, nextPos, taskId);

  // Track column transition
  if (Number(nextColumnId) !== Number(existing.column_id)) {
    const newCol = db.prepare('SELECT * FROM columns WHERE id = ?').get(nextColumnId);
    if (newCol) {
      logActivity({
        projectId: existing.project_id,
        taskId,
        userId: req.user.id,
        action: newCol.is_done ? 'completed_task' : 'moved_task',
        details: newCol.is_done
          ? `completed "${nextTitle}"`
          : `moved "${nextTitle}" to ${newCol.title}`,
      });

      const currentAssignees = db.prepare('SELECT user_id FROM task_assignees WHERE task_id = ?').all(taskId);
      const notifyIds = new Set([existing.creator_id, ...currentAssignees.map((a) => a.user_id)]);
      for (const uid of notifyIds) {
        createNotification({
          userId: uid,
          actorId: req.user.id,
          projectId: existing.project_id,
          taskId,
          type: 'task_moved',
          title: newCol.is_done ? 'Task completed' : `Moved to ${newCol.title}`,
          message: `${req.user.name} moved "${nextTitle}" to ${newCol.title}`,
        });
      }
    }
  }

  // Update assignees if provided
  if (Array.isArray(assigneeIds)) {
    const prevRows = db.prepare('SELECT user_id FROM task_assignees WHERE task_id = ?').all(taskId);
    const prevSet = new Set(prevRows.map((r) => Number(r.user_id)));
    const nextIds = [...new Set(assigneeIds.map(Number).filter(Boolean))];

    db.prepare('DELETE FROM task_assignees WHERE task_id = ?').run(taskId);
    const ins = db.prepare('INSERT OR IGNORE INTO task_assignees (task_id, user_id) VALUES (?, ?)');
    for (const uid of nextIds) {
      ins.run(taskId, uid);
      if (!prevSet.has(uid)) {
        const assignee = db.prepare('SELECT name FROM users WHERE id = ?').get(uid);
        logActivity({
          projectId: existing.project_id,
          taskId,
          userId: req.user.id,
          action: 'assigned_task',
          details: `assigned ${assignee ? assignee.name : 'a teammate'} to "${nextTitle}"`,
        });
        createNotification({
          userId: uid,
          actorId: req.user.id,
          projectId: existing.project_id,
          taskId,
          type: 'task_assigned',
          title: 'Assigned to task',
          message: `${req.user.name} assigned you to "${nextTitle}"`,
        });
      }
    }
  }

  const enriched = enrichTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
  broadcastToProject(existing.project_id, 'task_updated', enriched);
  res.json({ task: enriched });
});

app.delete('/api/tasks/:id', authMiddleware, (req, res) => {
  const taskId = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!existing) return res.status(404).json({ error: 'Task not found' });
  if (!isProjectMember(existing.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
  broadcastToProject(existing.project_id, 'task_deleted', { id: taskId, projectId: existing.project_id });
  res.json({ ok: true });
});

// ─── Subtasks ─────────────────────────────────────────────────────────────────
app.post('/api/tasks/:id/subtasks', authMiddleware, (req, res) => {
  const taskId = Number(req.params.id);
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (!isProjectMember(task.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const { title } = req.body || {};
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'Subtask title required' });
  const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM subtasks WHERE task_id = ?').get(taskId).m;
  db.prepare('INSERT INTO subtasks (task_id, title, completed, position) VALUES (?, ?, 0, ?)').run(
    taskId,
    String(title).trim(),
    Number(maxPos) + 1
  );
  const enriched = enrichTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
  broadcastToProject(task.project_id, 'task_updated', enriched);
  res.status(201).json({ task: enriched });
});

app.patch('/api/subtasks/:id', authMiddleware, (req, res) => {
  const stId = Number(req.params.id);
  const st = db.prepare('SELECT * FROM subtasks WHERE id = ?').get(stId);
  if (!st) return res.status(404).json({ error: 'Subtask not found' });
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(st.task_id);
  if (!isProjectMember(task.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const { completed, title } = req.body || {};
  db.prepare('UPDATE subtasks SET completed = ?, title = ? WHERE id = ?').run(
    completed !== undefined ? (completed ? 1 : 0) : st.completed,
    title !== undefined ? String(title).trim() : st.title,
    stId
  );
  const enriched = enrichTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id));
  broadcastToProject(task.project_id, 'task_updated', enriched);
  res.json({ task: enriched });
});

app.delete('/api/subtasks/:id', authMiddleware, (req, res) => {
  const stId = Number(req.params.id);
  const st = db.prepare('SELECT * FROM subtasks WHERE id = ?').get(stId);
  if (!st) return res.status(404).json({ error: 'Subtask not found' });
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(st.task_id);
  if (!isProjectMember(task.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  db.prepare('DELETE FROM subtasks WHERE id = ?').run(stId);
  const enriched = enrichTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id));
  broadcastToProject(task.project_id, 'task_updated', enriched);
  res.json({ task: enriched });
});

// ─── Comments & Team Messages ─────────────────────────────────────────────────
app.get('/api/tasks/:id/comments', authMiddleware, (req, res) => {
  const taskId = Number(req.params.id);
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (!isProjectMember(task.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const comments = db
    .prepare(`
      SELECT c.*, u.name AS user_name, u.role AS user_role, u.avatar_color, u.avatar_initials
      FROM comments c
      JOIN users u ON u.id = c.user_id
      WHERE c.task_id = ?
      ORDER BY c.created_at ASC, c.id ASC
    `)
    .all(taskId)
    .map((c) => ({
      id: c.id,
      taskId: c.task_id,
      userId: c.user_id,
      userName: c.user_name,
      userRole: c.user_role,
      avatarColor: c.avatar_color,
      avatarInitials: c.avatar_initials,
      body: c.body,
      createdAt: c.created_at,
    }));

  res.json({ comments });
});

app.post('/api/tasks/:id/comments', authMiddleware, (req, res) => {
  const taskId = Number(req.params.id);
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (!isProjectMember(task.project_id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const { body } = req.body || {};
  if (!body || !String(body).trim()) return res.status(400).json({ error: 'Comment text is required' });
  const cleanBody = String(body).trim();

  const info = db
    .prepare('INSERT INTO comments (task_id, user_id, body) VALUES (?, ?, ?)')
    .run(taskId, req.user.id, cleanBody);

  const comment = db
    .prepare(`
      SELECT c.*, u.name AS user_name, u.role AS user_role, u.avatar_color, u.avatar_initials
      FROM comments c
      JOIN users u ON u.id = c.user_id
      WHERE c.id = ?
    `)
    .get(info.lastInsertRowid);

  const formatted = {
    id: comment.id,
    taskId: comment.task_id,
    projectId: task.project_id,
    taskTitle: task.title,
    userId: comment.user_id,
    userName: comment.user_name,
    userRole: comment.user_role,
    avatarColor: comment.avatar_color,
    avatarInitials: comment.avatar_initials,
    body: comment.body,
    createdAt: comment.created_at,
  };

  logActivity({
    projectId: task.project_id,
    taskId,
    userId: req.user.id,
    action: 'commented',
    details: `commented on "${task.title}"`,
  });

  // Notify assignees, creator, and @mentioned project members
  const assignees = db.prepare('SELECT user_id FROM task_assignees WHERE task_id = ?').all(taskId);
  const projectMembers = db
    .prepare(`
      SELECT u.id, u.name
      FROM project_members pm
      JOIN users u ON u.id = pm.user_id
      WHERE pm.project_id = ?
    `)
    .all(task.project_id);

  const notifyIds = new Set([task.creator_id, ...assignees.map((a) => a.user_id)]);
  const lowerBody = cleanBody.toLowerCase();
  for (const pm of projectMembers) {
    const first = pm.name.split(/\s+/)[0].toLowerCase();
    if (lowerBody.includes(`@${first}`) || lowerBody.includes(`@${pm.name.toLowerCase()}`)) {
      notifyIds.add(pm.id);
    }
  }

  for (const uid of notifyIds) {
    createNotification({
      userId: uid,
      actorId: req.user.id,
      projectId: task.project_id,
      taskId,
      type: 'task_comment',
      title: `Comment on ${task.title}`,
      message: `${req.user.name}: ${cleanBody.slice(0, 90)}`,
    });
  }

  broadcastToProject(task.project_id, 'comment_created', formatted);
  broadcastToProject(task.project_id, 'task_updated', enrichTask(task));
  res.status(201).json({ comment: formatted });
});

app.delete('/api/comments/:id', authMiddleware, (req, res) => {
  const commentId = Number(req.params.id);
  const c = db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId);
  if (!c) return res.status(404).json({ error: 'Comment not found' });
  if (Number(c.user_id) !== Number(req.user.id)) return res.status(403).json({ error: 'Can only delete own comments' });

  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(c.task_id);
  db.prepare('DELETE FROM comments WHERE id = ?').run(commentId);
  if (task) {
    broadcastToProject(task.project_id, 'comment_deleted', { id: commentId, taskId: task.id, projectId: task.project_id });
    broadcastToProject(task.project_id, 'task_updated', enrichTask(task));
  }
  res.json({ ok: true });
});

app.get('/api/messages/recent', authMiddleware, (req, res) => {
  const rows = db
    .prepare(`
      SELECT c.*, u.name AS user_name, u.role AS user_role, u.avatar_color, u.avatar_initials,
             t.title AS task_title, t.project_id, p.name AS project_name
      FROM comments c
      JOIN users u ON u.id = c.user_id
      JOIN tasks t ON t.id = c.task_id
      JOIN projects p ON p.id = t.project_id
      JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT 15
    `)
    .all(req.user.id);

  res.json({
    messages: rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      taskTitle: r.task_title,
      projectId: r.project_id,
      projectName: r.project_name,
      userId: r.user_id,
      userName: r.user_name,
      userRole: r.user_role,
      avatarColor: r.avatar_color,
      avatarInitials: r.avatar_initials,
      body: r.body,
      createdAt: r.created_at,
    })),
  });
});

// ─── Notifications ────────────────────────────────────────────────────────────
app.get('/api/notifications', authMiddleware, (req, res) => {
  const rows = db
    .prepare(`
      SELECT n.*, u.name AS actor_name, u.avatar_color AS actor_color, u.avatar_initials AS actor_initials
      FROM notifications n
      LEFT JOIN users u ON u.id = n.actor_id
      WHERE n.user_id = ?
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT 40
    `)
    .all(req.user.id);

  const unreadCount = rows.filter((r) => !r.is_read).length;
  res.json({
    notifications: rows.map((n) => ({
      id: n.id,
      userId: n.user_id,
      actorId: n.actor_id,
      actorName: n.actor_name,
      actorColor: n.actor_color,
      actorInitials: n.actor_initials,
      projectId: n.project_id,
      taskId: n.task_id,
      type: n.type,
      title: n.title,
      message: n.message,
      isRead: Boolean(n.is_read),
      createdAt: n.created_at,
    })),
    unreadCount,
  });
});

app.patch('/api/notifications/:id/read', authMiddleware, (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').run(
    Number(req.params.id),
    req.user.id
  );
  res.json({ ok: true });
});

app.post('/api/notifications/read-all', authMiddleware, (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});

// ─── Dashboard Aggregate Endpoint ─────────────────────────────────────────────
app.get('/api/dashboard', authMiddleware, (req, res) => {
  const projectRows = db
    .prepare(`
      SELECT p.*
      FROM projects p
      JOIN project_members pm ON pm.project_id = p.id
      WHERE pm.user_id = ?
      ORDER BY p.id ASC
    `)
    .all(req.user.id);

  const projects = projectRows.map(getProjectSummary);

  const allTasksRows = db
    .prepare(`
      SELECT t.*
      FROM tasks t
      JOIN project_members pm ON pm.project_id = t.project_id AND pm.user_id = ?
    `)
    .all(req.user.id);
  const allTasks = allTasksRows.map(enrichTask);

  const openTasks = allTasks.filter((t) => !t.isDone);
  const doneTasks = allTasks.filter((t) => t.isDone);

  const upcomingDeadlines = openTasks
    .filter((t) => t.dueDate)
    .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)))
    .slice(0, 6);

  const recentActivity = db
    .prepare(`
      SELECT a.*, u.name AS user_name, u.avatar_color, u.avatar_initials, p.name AS project_name
      FROM activities a
      JOIN users u ON u.id = a.user_id
      LEFT JOIN projects p ON p.id = a.project_id
      JOIN project_members pm ON pm.project_id = a.project_id AND pm.user_id = ?
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 12
    `)
    .all(req.user.id)
    .map((a) => ({
      id: a.id,
      projectId: a.project_id,
      projectName: a.project_name,
      taskId: a.task_id,
      userId: a.user_id,
      userName: a.user_name,
      avatarColor: a.avatar_color,
      avatarInitials: a.avatar_initials,
      action: a.action,
      details: a.details,
      createdAt: a.created_at,
    }));

  const teamRows = db.prepare('SELECT * FROM users ORDER BY id ASC').all();
  const teamMembers = teamRows.map((u) => {
    const assignedOpen = openTasks.filter((t) => t.assignees.some((a) => a.id === u.id)).length;
    return {
      ...sanitizeUser(u),
      openTasks: assignedOpen,
      capacityPct: Math.min(100, Math.max(30, assignedOpen * 18 + 32)),
    };
  });

  const avgCapacity =
    teamMembers.length > 0
      ? Math.round(teamMembers.reduce((acc, m) => acc + m.capacityPct, 0) / teamMembers.length)
      : 82;

  // Build 6-month velocity + engagement series incorporating real current DB metrics
  const baseVelocity = [
    { label: 'Jan', completed: 14, planned: 18 },
    { label: 'Feb', completed: 21, planned: 24 },
    { label: 'Mar', completed: 28, planned: 30 },
    { label: 'Apr', completed: 34, planned: 32 },
    { label: 'May', completed: 26, planned: 29 },
    { label: 'Jun', completed: 18 + doneTasks.length * 3, planned: 20 + allTasks.length },
  ];

  // 7x7 heatmap (days Sun..Sat x time slots 8am..2pm) enriched by live comment/task count
  const commentTotal = db.prepare('SELECT COUNT(*) AS c FROM comments').get().c;
  const heatmap = [
    [1, 1, 2, 2, 1, 1, 0],
    [1, 2, 3, 2, 2, 1, 1],
    [2, 3, 4, 3, 3, 2, 1],
    [1, 3, 4, 4, 3, 3, 2],
    [1, 2, 3, 4, 3, 2, 1],
    [0, 1, 2, 2, 2, 1, 1],
    [0, 1, 1, 2, 1, 1, 0],
  ];
  // Bump today's activity intensity dynamically based on live comments & tasks
  const todayCol = new Date().getDay();
  heatmap[3][todayCol] = Math.min(4, 2 + (commentTotal % 3));
  heatmap[2][todayCol] = Math.min(4, 2 + (doneTasks.length % 3));

  res.json({
    kpis: {
      activeProjects: projects.filter((p) => p.status !== 'archived').length,
      openTasks: openTasks.length,
      teamCapacityPct: avgCapacity,
      completedTasks: doneTasks.length,
      totalTasks: allTasks.length,
    },
    projects,
    upcomingDeadlines,
    recentActivity,
    teamMembers,
    velocitySeries: baseVelocity,
    heatmap,
  });
});

// SPA fallback
app.get('/{*splat}', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// ─── HTTP & WebSocket Server ──────────────────────────────────────────────────
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const token = url.searchParams.get('token');
    if (!token) {
      ws.close(4001, 'Missing token');
      return;
    }
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(decoded.id);
    if (!user) {
      ws.close(4001, 'Invalid user');
      return;
    }

    ws.userId = user.id;
    ws.isAlive = true;

    if (!userSockets.has(user.id)) userSockets.set(user.id, new Set());
    userSockets.get(user.id).add(ws);

    db.prepare("UPDATE users SET status = 'online' WHERE id = ?").run(user.id);
    broadcastAll('presence_update', { userId: user.id, status: 'online', isOnline: true });

    ws.send(JSON.stringify({ event: 'connected', payload: { userId: user.id }, ts: Date.now() }));

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.event === 'typing' && msg.payload?.projectId && msg.payload?.taskId) {
          broadcastToProject(
            msg.payload.projectId,
            'task_typing',
            {
              taskId: msg.payload.taskId,
              userId: user.id,
              userName: user.name,
            },
            user.id
          );
        }
      } catch {
        // ignore malformed frames
      }
    });

    ws.on('close', () => {
      const set = userSockets.get(user.id);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          userSockets.delete(user.id);
          broadcastAll('presence_update', { userId: user.id, status: 'away', isOnline: false });
        }
      }
    });
  } catch {
    ws.close(4001, 'Unauthorized');
  }
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
heartbeat.unref();

server.on('close', () => {
  clearInterval(heartbeat);
  wss.close();
});

function startServer(port = PORT) {
  return new Promise((resolve) => {
    server.listen(port, () => {
      console.log(`LitheFlow server running at http://localhost:${port}`);
      resolve(server);
    });
  });
}

if (require.main === module) {
  startServer();
}

module.exports = { app, server, startServer };
