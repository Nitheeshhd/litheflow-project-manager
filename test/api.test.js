const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { startServer } = require('../src/server');

async function runTests() {
  const srv = await startServer(0);
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  async function req(path, { method = 'GET', token, body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  }

  function connectWs(token) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
      const events = [];
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        events.push(msg);
      });
      ws.on('open', () => resolve({ ws, events }));
      ws.on('error', reject);
    });
  }

  try {
    // 1. Health & Auth
    const health = await req('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    const uniqueEmail = `tester.${Date.now()}@litheflow.io`;
    const reg = await req('/api/auth/register', {
      method: 'POST',
      body: { name: 'Alex Tester', email: uniqueEmail, password: 'password123', role: 'QA Lead' },
    });
    assert.equal(reg.status, 201);
    assert.ok(reg.data.token);
    assert.equal(reg.data.user.email, uniqueEmail);
    const testerToken = reg.data.token;

    const badLogin = await req('/api/auth/login', {
      method: 'POST',
      body: { email: uniqueEmail, password: 'wrong' },
    });
    assert.equal(badLogin.status, 401);

    const darleneLogin = await req('/api/auth/login', {
      method: 'POST',
      body: { email: 'darlene@litheflow.io', password: 'demo1234' },
    });
    assert.equal(darleneLogin.status, 200);
    const darleneToken = darleneLogin.data.token;
    const darleneId = darleneLogin.data.user.id;

    // 2. Connect both users over WebSocket
    const wsDarlene = await connectWs(darleneToken);
    const wsTester = await connectWs(testerToken);

    // 3. Create Group Project & Invite Darlene
    const projRes = await req('/api/projects', {
      method: 'POST',
      token: testerToken,
      body: {
        name: 'Integration Test Board',
        description: 'Automated test project',
        category: 'Engineering',
        accentColor: '#D9F97A',
        memberIds: [darleneId],
      },
    });
    assert.equal(projRes.status, 201);
    const projectId = projRes.data.project.id;
    assert.equal(projRes.data.project.members.length, 2);

    // Fetch board & columns
    const boardRes = await req(`/api/projects/${projectId}`, { token: testerToken });
    assert.equal(boardRes.status, 200);
    assert.equal(boardRes.data.columns.length, 4);
    const backlogCol = boardRes.data.columns[0];
    const doneCol = boardRes.data.columns.find((c) => c.isDone);

    // 4. Create Task & Assign Darlene
    const taskRes = await req(`/api/projects/${projectId}/tasks`, {
      method: 'POST',
      token: testerToken,
      body: {
        title: 'Verify WebSocket Sync',
        description: 'Ensure comments and task moves arrive in real time',
        columnId: backlogCol.id,
        priority: 'urgent',
        tags: ['Realtime', 'Test'],
        assigneeIds: [darleneId],
        subtasks: ['Check notification', 'Check comment'],
      },
    });
    assert.equal(taskRes.status, 201);
    const taskId = taskRes.data.task.id;
    assert.equal(taskRes.data.task.assignees.length, 1);
    assert.equal(taskRes.data.task.subtasks.length, 2);

    // 5. Post Comment on Task
    const commentRes = await req(`/api/tasks/${taskId}/comments`, {
      method: 'POST',
      token: testerToken,
      body: { body: '@Darlene please verify this task card!' },
    });
    assert.equal(commentRes.status, 201);
    assert.equal(commentRes.data.comment.body, '@Darlene please verify this task card!');

    // 6. Move Task to Done Column
    const moveRes = await req(`/api/tasks/${taskId}`, {
      method: 'PATCH',
      token: darleneToken,
      body: { columnId: doneCol.id },
    });
    assert.equal(moveRes.status, 200);
    assert.equal(moveRes.data.task.isDone, true);

    // Allow brief WebSocket message delivery
    await new Promise((r) => setTimeout(r, 150));

    // Verify Darlene received WebSocket events (notification + task_created + comment_created)
    const darleneEventNames = wsDarlene.events.map((e) => e.event);
    assert.ok(darleneEventNames.includes('notification'), 'Expected notification over WebSocket');
    assert.ok(darleneEventNames.includes('task_created'), 'Expected task_created over WebSocket');
    assert.ok(darleneEventNames.includes('comment_created'), 'Expected comment_created over WebSocket');

    // Verify Tester received task_updated from Darlene's move
    const testerEventNames = wsTester.events.map((e) => e.event);
    assert.ok(testerEventNames.includes('task_updated'), 'Expected task_updated over WebSocket');

    // Verify Dashboard & Notifications API
    const notifRes = await req('/api/notifications', { token: darleneToken });
    assert.equal(notifRes.status, 200);
    assert.ok(notifRes.data.unreadCount >= 1);

    const dashRes = await req('/api/dashboard', { token: testerToken });
    assert.equal(dashRes.status, 200);
    assert.ok(dashRes.data.kpis.activeProjects >= 1);

    // 7. Cleanup created test project & temporary test user
    const delProj = await req(`/api/projects/${projectId}`, { method: 'DELETE', token: testerToken });
    assert.equal(delProj.status, 200);

    const { db } = require('../src/db');
    db.prepare('DELETE FROM users WHERE email = ?').run(uniqueEmail);

    wsDarlene.ws.close();
    wsTester.ws.close();
    console.log('ALL API & WEBSOCKET TESTS PASSED');
  } finally {
    srv.close();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
