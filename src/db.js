const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'litheflow.db');
const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, key] = String(storedHash || '').split(':');
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function getInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'Product Designer',
      tier TEXT NOT NULL DEFAULT 'Member',
      avatar_color TEXT NOT NULL DEFAULT '#B388FF',
      avatar_initials TEXT NOT NULL DEFAULT 'U',
      status TEXT NOT NULL DEFAULT 'online',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'Product',
      accent_color TEXT NOT NULL DEFAULT '#D9F97A',
      status TEXT NOT NULL DEFAULT 'active',
      due_date TEXT,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS project_members (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member',
      joined_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS columns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#94A3B8',
      position INTEGER NOT NULL DEFAULT 0,
      is_done INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      column_id INTEGER NOT NULL REFERENCES columns(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'medium',
      tags TEXT NOT NULL DEFAULT '[]',
      due_date TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS task_assignees (
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS subtasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
      task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
      task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function daysFromNow(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function hoursAgo(h) {
  const d = new Date(Date.now() - h * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function seedDatabase() {
  const countRow = db.prepare('SELECT COUNT(*) AS count FROM users').get();
  if (countRow.count > 0) return;

  const demoPass = hashPassword('demo1234');
  const insertUser = db.prepare(`
    INSERT INTO users (name, email, password_hash, role, tier, avatar_color, avatar_initials, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const users = [
    ['Darlene Robertson', 'darlene@litheflow.io', demoPass, 'Product Lead', 'Admin', '#D9F97A', 'DR', 'online'],
    ['Daniel Kim', 'daniel@litheflow.io', demoPass, 'Staff Engineer', 'Lead', '#B388FF', 'DK', 'online'],
    ['Sofia Martinez', 'sofia@litheflow.io', demoPass, 'UI/UX Architect', 'Pro', '#F5CB6B', 'SM', 'online'],
    ['James Wilson', 'james@litheflow.io', demoPass, 'Backend Engineer', 'Member', '#86EFAC', 'JW', 'away'],
    ['Emily Davis', 'emily@litheflow.io', demoPass, 'QA & Release Lead', 'Member', '#FB7185', 'ED', 'online'],
    ['Robert Chen', 'robert@litheflow.io', demoPass, 'Growth Strategist', 'Member', '#67E8F9', 'RC', 'online'],
  ];

  const userIds = users.map((u) => Number(insertUser.run(...u).lastInsertRowid));
  const [darlene, daniel, sofia, james, emily, robert] = userIds;

  const insertProject = db.prepare(`
    INSERT INTO projects (name, description, category, accent_color, status, due_date, owner_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const projectsData = [
    [
      'Talent Acquisition Portal',
      'Revamp candidate pipeline, automated interview scheduling, and collaborative scorecards.',
      'Platform',
      '#D9F97A',
      'active',
      daysFromNow(14),
      darlene,
    ],
    [
      'Client Onboarding 2.0',
      'Self-serve workspace provisioning, interactive checklists, and milestone alerts.',
      'Customer',
      '#B388FF',
      'active',
      daysFromNow(9),
      daniel,
    ],
    [
      'Design System & Tokens',
      'Unified dark obsidian bento tokens, accessibility contrast checks, and Figma sync.',
      'Design',
      '#F5CB6B',
      'in_review',
      daysFromNow(5),
      sofia,
    ],
    [
      'Realtime Sync Engine',
      'Low-latency WebSocket event bus, presence heartbeats, and optimistic board sync.',
      'Engineering',
      '#86EFAC',
      'active',
      daysFromNow(21),
      james,
    ],
  ];

  const projectIds = projectsData.map((p) => Number(insertProject.run(...p).lastInsertRowid));
  const [p1, p2, p3, p4] = projectIds;

  const insertMember = db.prepare(`
    INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)
  `);

  // Add team members to projects
  [darlene, daniel, sofia, james, emily, robert].forEach((uid, idx) => {
    insertMember.run(p1, uid, idx === 0 ? 'owner' : 'member');
  });
  [daniel, darlene, sofia, emily].forEach((uid, idx) => {
    insertMember.run(p2, uid, idx === 0 ? 'owner' : 'member');
  });
  [sofia, darlene, daniel, robert].forEach((uid, idx) => {
    insertMember.run(p3, uid, idx === 0 ? 'owner' : 'member');
  });
  [james, daniel, darlene, emily].forEach((uid, idx) => {
    insertMember.run(p4, uid, idx === 0 ? 'owner' : 'member');
  });

  const insertCol = db.prepare(`
    INSERT INTO columns (project_id, title, color, position, is_done) VALUES (?, ?, ?, ?, ?)
  `);

  const projectColumns = {};
  for (const pid of projectIds) {
    projectColumns[pid] = [
      Number(insertCol.run(pid, 'Backlog', '#94A3B8', 0, 0).lastInsertRowid),
      Number(insertCol.run(pid, 'In Progress', '#B388FF', 1, 0).lastInsertRowid),
      Number(insertCol.run(pid, 'In Review', '#F5CB6B', 2, 0).lastInsertRowid),
      Number(insertCol.run(pid, 'Done', '#D9F97A', 3, 1).lastInsertRowid),
    ];
  }

  const insertTask = db.prepare(`
    INSERT INTO tasks (project_id, column_id, title, description, priority, tags, due_date, position, creator_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertAssignee = db.prepare(`INSERT OR IGNORE INTO task_assignees (task_id, user_id) VALUES (?, ?)`);
  const insertSubtask = db.prepare(`INSERT INTO subtasks (task_id, title, completed, position) VALUES (?, ?, ?, ?)`);
  const insertComment = db.prepare(`INSERT INTO comments (task_id, user_id, body, created_at) VALUES (?, ?, ?, ?)`);
  const insertActivity = db.prepare(`
    INSERT INTO activities (project_id, task_id, user_id, action, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertNotification = db.prepare(`
    INSERT INTO notifications (user_id, actor_id, project_id, task_id, type, title, message, is_read, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const tasksSeed = [
    // Project 1: Talent Acquisition Portal
    {
      pid: p1,
      colIdx: 1,
      title: 'Client interview scorecard UI — Acme Corp',
      desc: 'Design and wire structured evaluation rubrics with instant consensus scoring for hiring panels.',
      priority: 'urgent',
      tags: ['UI/UX', 'Scorecard'],
      due: daysFromNow(1),
      creator: darlene,
      assignees: [sofia, darlene],
      subtasks: [
        ['Draft rating matrix layout', 1],
        ['Add keyboard shortcut navigation', 1],
        ['Connect real-time comment sync', 0],
      ],
      comments: [
        [sofia, 'Updated the rubric chips to match the new obsidian contrast spec. Ready for review!', 4],
        [darlene, '@Sofia looks super crisp! Let us test the mobile drawer spacing before final sign-off.', 2],
      ],
    },
    {
      pid: p1,
      colIdx: 2,
      title: 'Submit candidate shortlist for Staff PM',
      desc: 'Compile top 5 technical profiles, portfolio links, and interview notes into the executive brief.',
      priority: 'high',
      tags: ['Hiring', 'Review'],
      due: daysFromNow(2),
      creator: daniel,
      assignees: [daniel, robert],
      subtasks: [
        ['Verify portfolio links', 1],
        ['Attach panel feedback summary', 1],
        ['Share with VP of Product', 0],
      ],
      comments: [
        [daniel, 'Added the 5th candidate from the Berlin pipeline and attached benchmark scores.', 6],
      ],
    },
    {
      pid: p1,
      colIdx: 0,
      title: 'Automated calendar slot negotiation',
      desc: 'Allow candidates to pick multi-panel time windows across timezones without manual back-and-forth.',
      priority: 'medium',
      tags: ['Automation', 'Calendar'],
      due: daysFromNow(6),
      creator: james,
      assignees: [james],
      subtasks: [
        ['Timezone offset resolver', 1],
        ['ICS invite generator', 0],
      ],
      comments: [],
    },
    {
      pid: p1,
      colIdx: 3,
      title: 'Role-based permissions for hiring managers',
      desc: 'Enforce strict project-level access controls for compensation notes and offer letters.',
      priority: 'high',
      tags: ['Security', 'Auth'],
      due: daysFromNow(-1),
      creator: daniel,
      assignees: [daniel, emily],
      subtasks: [
        ['JWT middleware verification', 1],
        ['Audit log coverage', 1],
      ],
      comments: [
        [emily, 'All 14 permission matrix test cases passed in staging.', 12],
      ],
    },
    {
      pid: p1,
      colIdx: 3,
      title: 'Candidate pipeline analytics widget',
      desc: 'Interactive conversion funnel and time-to-hire spline chart for weekly ops sync.',
      priority: 'low',
      tags: ['Analytics'],
      due: daysFromNow(-2),
      creator: robert,
      assignees: [robert, sofia],
      subtasks: [['Export CSV action', 1]],
      comments: [],
    },

    // Project 2: Client Onboarding 2.0
    {
      pid: p2,
      colIdx: 1,
      title: 'Interactive workspace welcome checklist',
      desc: 'Guide new enterprise admins through SSO setup, team invites, and board templates.',
      priority: 'high',
      tags: ['Onboarding', 'UX'],
      due: daysFromNow(3),
      creator: daniel,
      assignees: [sofia, darlene],
      subtasks: [
        ['Step progress ring', 1],
        ['Sample board importer', 0],
        ['Celebration confetti micro-state', 0],
      ],
      comments: [
        [darlene, 'Keep the checklist compact so it fits cleanly inside the side rail card.', 5],
      ],
    },
    {
      pid: p2,
      colIdx: 2,
      title: 'Offer follow-up automation triggers',
      desc: 'Send automated reminders 48 hours before contract expiration with Slack & WebSocket alerts.',
      priority: 'medium',
      tags: ['Workflow', 'Alerts'],
      due: daysFromNow(4),
      creator: emily,
      assignees: [emily, daniel],
      subtasks: [
        ['Webhook retry backoff', 1],
        ['Notification bell template', 1],
      ],
      comments: [
        [emily, 'Tested duplicate alert suppression — works cleanly.', 8],
      ],
    },
    {
      pid: p2,
      colIdx: 0,
      title: 'Migrate legacy client CSV importer',
      desc: 'Support bulk task import from Trello JSON and Asana CSV exports with column mapping.',
      priority: 'medium',
      tags: ['Data', 'Migration'],
      due: daysFromNow(8),
      creator: daniel,
      assignees: [daniel],
      subtasks: [['CSV parser validation', 0]],
      comments: [],
    },
    {
      pid: p2,
      colIdx: 3,
      title: 'Provision default project board templates',
      desc: 'Ship Product Launch, Sprint Board, and Marketing Calendar starter kits.',
      priority: 'low',
      tags: ['Templates'],
      due: daysFromNow(-3),
      creator: sofia,
      assignees: [sofia],
      subtasks: [['Sprint board seed', 1]],
      comments: [],
    },

    // Project 3: Design System & Tokens
    {
      pid: p3,
      colIdx: 2,
      title: 'Dark Obsidian bento elevation tokens',
      desc: 'Finalize surface hierarchy (#0C0D12 -> #161821 -> #1E212D) and electric lime contrast ratios.',
      priority: 'urgent',
      tags: ['Tokens', 'Design'],
      due: daysFromNow(1),
      creator: sofia,
      assignees: [sofia, darlene],
      subtasks: [
        ['WCAG AA contrast audit', 1],
        ['Hover & focus ring tokens', 1],
        ['Publish CSS variables', 1],
      ],
      comments: [
        [sofia, 'Electric lime #D9F97A against #0D0E12 gives 15.8:1 contrast — passes AAA!', 3],
      ],
    },
    {
      pid: p3,
      colIdx: 1,
      title: 'Hatched bar & heatmap visualization kit',
      desc: 'Reusable SVG chart primitives for velocity trends and team activity matrices.',
      priority: 'high',
      tags: ['Charts', 'SVG'],
      due: daysFromNow(4),
      creator: robert,
      assignees: [robert, sofia],
      subtasks: [
        ['Diagonal hatch pattern', 1],
        ['Floating tooltip card', 0],
      ],
      comments: [],
    },
    {
      pid: p3,
      colIdx: 3,
      title: 'Typography & tabular numerals scale',
      desc: 'Configure Plus Jakarta Sans & JetBrains Mono with tabular-nums for KPI cards.',
      priority: 'medium',
      tags: ['Typography'],
      due: daysFromNow(-1),
      creator: sofia,
      assignees: [sofia],
      subtasks: [['KPI card hierarchy', 1]],
      comments: [],
    },

    // Project 4: Realtime Sync Engine
    {
      pid: p4,
      colIdx: 1,
      title: 'WebSocket room fanout for project boards',
      desc: 'Broadcast task moves, assignments, and comments to connected collaborators in <30ms.',
      priority: 'urgent',
      tags: ['WebSockets', 'Backend'],
      due: daysFromNow(2),
      creator: james,
      assignees: [james, daniel],
      subtasks: [
        ['Token handshake auth', 1],
        ['Heartbeat & reconnect backoff', 1],
        ['Broadcast diff payload', 0],
      ],
      comments: [
        [james, 'Latency benchmarked at 11ms locally across 40 concurrent sockets.', 1],
        [daniel, 'Awesome! Make sure notification counts sync across tabs too.', 0.5],
      ],
    },
    {
      pid: p4,
      colIdx: 0,
      title: 'Presence indicator & away timeout',
      desc: 'Track active browser tabs via WebSocket ping/pong and display live green/amber dots.',
      priority: 'medium',
      tags: ['Presence', 'Realtime'],
      due: daysFromNow(7),
      creator: emily,
      assignees: [emily, james],
      subtasks: [['Idle timer hook', 0]],
      comments: [],
    },
    {
      pid: p4,
      colIdx: 3,
      title: 'SQLite WAL mode & foreign key cascade',
      desc: 'Ensure clean concurrency and automatic cascade cleanup on project or task deletion.',
      priority: 'high',
      tags: ['Database'],
      due: daysFromNow(-4),
      creator: james,
      assignees: [james],
      subtasks: [['PRAGMA WAL verified', 1]],
      comments: [],
    },
  ];

  tasksSeed.forEach((t, idx) => {
    const colId = projectColumns[t.pid][t.colIdx];
    const createdAt = hoursAgo(24 - (idx % 18));
    const taskId = Number(
      insertTask.run(
        t.pid,
        colId,
        t.title,
        t.desc,
        t.priority,
        JSON.stringify(t.tags),
        t.due,
        idx,
        t.creator,
        createdAt,
        createdAt
      ).lastInsertRowid
    );

    t.assignees.forEach((uid) => insertAssignee.run(taskId, uid));
    t.subtasks.forEach(([stTitle, done], sIdx) => insertSubtask.run(taskId, stTitle, done, sIdx));
    t.comments.forEach(([uid, body, h]) => {
      const ts = hoursAgo(h);
      insertComment.run(taskId, uid, body, ts);
      insertActivity.run(t.pid, taskId, uid, 'commented', `commented on "${t.title}"`, ts);
    });

    insertActivity.run(
      t.pid,
      taskId,
      t.creator,
      t.colIdx === 3 ? 'completed_task' : 'created_task',
      t.colIdx === 3 ? `completed "${t.title}"` : `created task "${t.title}"`,
      createdAt
    );
  });

  // Seed initial notifications for Darlene & Daniel so the bell immediately shines
  insertNotification.run(
    darlene,
    sofia,
    p1,
    1,
    'task_comment',
    'New comment on scorecard UI',
    'Sofia Martinez commented on "Client interview scorecard UI — Acme Corp"',
    0,
    hoursAgo(1)
  );
  insertNotification.run(
    darlene,
    james,
    p4,
    13,
    'task_assigned',
    'WebSocket sync update',
    'James Wilson updated "WebSocket room fanout for project boards"',
    0,
    hoursAgo(2)
  );
  insertNotification.run(
    darlene,
    daniel,
    p1,
    2,
    'task_moved',
    'Moved to In Review',
    'Daniel Kim moved "Submit candidate shortlist for Staff PM" to In Review',
    1,
    hoursAgo(5)
  );
  insertNotification.run(
    daniel,
    darlene,
    p1,
    1,
    'task_assigned',
    'Assigned to new task',
    'Darlene Robertson assigned you to "Submit candidate shortlist for Staff PM"',
    0,
    hoursAgo(3)
  );
}

initSchema();
seedDatabase();

module.exports = {
  db,
  hashPassword,
  verifyPassword,
  getInitials,
};
