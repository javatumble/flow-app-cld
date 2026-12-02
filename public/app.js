(() => {
  'use strict';

  /* ================================================================
     Helpers
  ================================================================ */
  const $ = (id) => document.getElementById(id);

  const PRIORITY_LABEL = { low: 'Low', medium: 'Medium', high: 'High' };
  const STATUS_LABEL = { todo: 'To Do', inprogress: 'In Progress', done: 'Done' };
  const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

  /** Tiny DOM builder. Text is always set as text, never as HTML. */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  const state = {
    user: null,
    tasks: [],
    assistantEnabled: false,
    filters: { priority: 'all', status: 'all', due: 'all', sort: 'newest' },
  };

  /* ---------- dates (always the user's local calendar day) ---------- */
  const pad = (n) => String(n).padStart(2, '0');
  const toDateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayStr = () => toDateStr(new Date());
  const parseDate = (s) => {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  const addDays = (s, n) => {
    const d = parseDate(s);
    d.setDate(d.getDate() + n);
    return toDateStr(d);
  };
  function formatDate(s) {
    const d = parseDate(s);
    const opts = { month: 'short', day: 'numeric' };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString(undefined, opts);
  }
  const isOverdue = (t) => Boolean(t.dueDate) && t.dueDate < todayStr() && t.status !== 'done';

  function dueLabel(t) {
    if (!t.dueDate) return 'No due date';
    const today = todayStr();
    if (t.dueDate === today) return 'Due today';
    if (t.dueDate === addDays(today, 1)) return 'Due tomorrow';
    return (isOverdue(t) ? 'Overdue · ' : 'Due ') + formatDate(t.dueDate);
  }

  /* ---------- network ---------- */
  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* no body */
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Something went wrong (${res.status}).`);
      err.status = res.status;
      err.code = data && data.code;
      if (res.status === 401 && state.user && !url.startsWith('/api/auth/')) {
        leaveApp('Your session ended. Please log in again.');
      }
      throw err;
    }
    return data;
  }

  let toastTimer = null;
  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 4500);
  }

  /** Runs an async action; shows a toast if it fails. */
  async function guarded(fn) {
    try {
      await fn();
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  }

  /* ================================================================
     Sign in / sign up
  ================================================================ */
  let authMode = 'login';

  function showAuthError(message) {
    const el = $('auth-error');
    el.textContent = message;
    el.hidden = !message;
  }

  function setAuthMode(mode) {
    authMode = mode;
    const login = mode === 'login';
    $('auth-title').textContent = login ? 'Welcome back' : 'Create your account';
    $('auth-sub').textContent = login ? 'Log in to see your tasks.' : 'Your tasks are private to you.';
    $('auth-submit').textContent = login ? 'Log in' : 'Sign up';
    $('auth-switch-text').textContent = login ? 'New here?' : 'Already have an account?';
    $('auth-switch').textContent = login ? 'Create an account' : 'Log in';
    $('auth-hint').hidden = login;
    $('auth-password').setAttribute('autocomplete', login ? 'current-password' : 'new-password');
    showAuthError('');
  }

  $('auth-switch').addEventListener('click', () => setAuthMode(authMode === 'login' ? 'signup' : 'login'));

  $('auth-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const username = $('auth-username').value.trim();
    const password = $('auth-password').value;
    if (!username || !password) return showAuthError('Enter a username and a password.');
    if (authMode === 'signup' && password.length < 8) return showAuthError('Use at least 8 characters for your password.');

    const button = $('auth-submit');
    button.disabled = true;
    showAuthError('');
    try {
      const data = await api('POST', authMode === 'login' ? '/api/auth/login' : '/api/auth/signup', { username, password });
      $('auth-form').reset();
      await enterApp(data);
    } catch (err) {
      showAuthError(err.message);
    } finally {
      button.disabled = false;
    }
  });

  function showAuthScreen() {
    $('app-screen').hidden = true;
    $('auth-screen').hidden = false;
    setAuthMode('login');
  }

  async function enterApp(data) {
    state.user = data.user;
    state.assistantEnabled = Boolean(data.assistantEnabled);
    state.filters = { priority: 'all', status: 'all', due: 'all', sort: 'newest' };
    syncFilterControls();
    resetChat();

    $('user-name').textContent = state.user.username;
    $('user-avatar').textContent = state.user.username[0].toUpperCase();
    $('auth-screen').hidden = true;
    $('app-screen').hidden = false;

    state.tasks = [];
    renderAll();
    await guarded(async () => {
      state.tasks = (await api('GET', '/api/tasks')).tasks;
      renderAll();
    });
  }

  function leaveApp(message) {
    state.user = null;
    state.tasks = [];
    resetChat();
    if ($('task-dialog').open) $('task-dialog').close();
    showAuthScreen();
    if (message) showAuthError(message);
  }

  $('logout-btn').addEventListener('click', async () => {
    try {
      await api('POST', '/api/auth/logout');
    } catch {
      /* leave anyway */
    }
    leaveApp();
  });

  /* ================================================================
     Tasks: data
  ================================================================ */
  function upsert(task) {
    const i = state.tasks.findIndex((t) => t.id === task.id);
    if (i >= 0) state.tasks[i] = task;
    else state.tasks.push(task);
  }

  const changeStatus = (task, status) =>
    guarded(async () => {
      upsert((await api('PATCH', `/api/tasks/${task.id}`, { status })).task);
      renderAll();
    });

  const removeTask = (task) =>
    guarded(async () => {
      await api('DELETE', `/api/tasks/${task.id}`);
      state.tasks = state.tasks.filter((t) => t.id !== task.id);
      renderAll();
    });

  /* ================================================================
     Tasks: filtering and sorting
  ================================================================ */
  function visibleTasks() {
    const { priority, status, due, sort } = state.filters;
    const today = todayStr();
    const weekEnd = addDays(today, 7);

    let list = state.tasks.filter((t) => {
      if (priority !== 'all' && t.priority !== priority) return false;
      if (status !== 'all' && t.status !== status) return false;
      if (due === 'overdue') return isOverdue(t);
      if (due === 'today') return t.dueDate === today;
      if (due === 'week') return Boolean(t.dueDate) && t.dueDate >= today && t.dueDate <= weekEnd;
      if (due === 'none') return !t.dueDate;
      return true;
    });

    const newestFirst = (a, b) => b.createdAt - a.createdAt;
    if (sort === 'duedate') {
      list = list.slice().sort((a, b) => {
        if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
        if (a.dueDate !== b.dueDate) return a.dueDate ? -1 : 1; // tasks without a date go last
        return newestFirst(a, b);
      });
    } else if (sort === 'priority') {
      list = list.slice().sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || newestFirst(a, b));
    } else {
      list = list.slice().sort(newestFirst);
    }
    return list;
  }

  const filtersActive = () => {
    const f = state.filters;
    return f.priority !== 'all' || f.status !== 'all' || f.due !== 'all';
  };

  function syncFilterControls() {
    $('filter-priority').value = state.filters.priority;
    $('filter-status').value = state.filters.status;
    $('filter-due').value = state.filters.due;
    $('sort-by').value = state.filters.sort;
  }

  [
    ['filter-priority', 'priority'],
    ['filter-status', 'status'],
    ['filter-due', 'due'],
    ['sort-by', 'sort'],
  ].forEach(([id, key]) =>
    $(id).addEventListener('change', (e) => {
      state.filters[key] = e.target.value;
      renderBoard();
    })
  );

  $('clear-filters').addEventListener('click', () => {
    state.filters.priority = 'all';
    state.filters.status = 'all';
    state.filters.due = 'all';
    syncFilterControls();
    renderBoard();
  });

  /* ================================================================
     Tasks: rendering
  ================================================================ */
  const NEXT_STEP = {
    todo: ['Start', 'inprogress'],
    inprogress: ['Complete', 'done'],
    done: ['Reopen', 'todo'],
  };

  function deleteButton(task) {
    const button = h('button', { class: 'chip-btn chip-danger', type: 'button' }, 'Delete');
    let armed = false;
    let timer = null;
    button.addEventListener('click', () => {
      if (!armed) {
        armed = true;
        button.textContent = 'Sure?';
        button.classList.add('is-armed');
        timer = setTimeout(() => {
          armed = false;
          button.textContent = 'Delete';
          button.classList.remove('is-armed');
        }, 3000);
        return;
      }
      clearTimeout(timer);
      removeTask(task);
    });
    return button;
  }

  function taskCard(task) {
    const [nextLabel, nextStatus] = NEXT_STEP[task.status];
    return h(
      'article',
      { class: 'task-card' + (task.status === 'done' ? ' is-done' : '') },
      h('h3', { class: 'task-title' }, task.title),
      task.description ? h('p', { class: 'task-desc' }, task.description) : null,
      h(
        'div',
        { class: 'task-meta' },
        h('span', { class: `badge badge-${task.priority}` }, PRIORITY_LABEL[task.priority]),
        h('span', { class: 'due' + (isOverdue(task) ? ' is-overdue' : '') }, dueLabel(task))
      ),
      h(
        'div',
        { class: 'task-actions' },
        h('button', { class: 'chip-btn', type: 'button', onclick: () => openTaskDialog(task) }, 'Edit'),
        h('button', { class: 'chip-btn', type: 'button', onclick: () => changeStatus(task, nextStatus) }, nextLabel),
        deleteButton(task)
      )
    );
  }

  function renderDashboard() {
    const total = state.tasks.length;
    const inProgress = state.tasks.filter((t) => t.status === 'inprogress').length;
    const done = state.tasks.filter((t) => t.status === 'done').length;
    const overdue = state.tasks.filter(isOverdue).length;
    const pct = total ? Math.round((done / total) * 100) : 0;

    $('stat-total').textContent = total;
    $('stat-inprogress').textContent = inProgress;
    $('stat-overdue').textContent = overdue;
    $('stat-done').textContent = done;
    $('stat-overdue-card').classList.toggle('has-overdue', overdue > 0);

    $('progress-pct').textContent = `${pct}%`;
    $('progress-fill').style.width = `${pct}%`;
    $('progress-track').setAttribute('aria-valuenow', String(pct));
  }

  function renderBoard() {
    const visible = visibleTasks();
    const columns = { todo: [], inprogress: [], done: [] };
    visible.forEach((t) => columns[t.status].push(t));

    for (const status of Object.keys(columns)) {
      $(`count-${status}`).textContent = columns[status].length;
      const body = $(`col-${status}`);
      body.replaceChildren();
      if (columns[status].length) {
        columns[status].forEach((t) => body.append(taskCard(t)));
      } else {
        let message = 'Nothing here.';
        if (!state.tasks.length) {
          message = status === 'todo' ? 'No tasks yet. Add one with “New task”, or ask the assistant.' : 'Nothing here yet.';
        } else if (filtersActive()) {
          message = 'No matching tasks.';
        }
        body.append(h('div', { class: 'empty-col' }, message));
      }
    }

    const note = $('filter-note');
    note.hidden = !(filtersActive() && state.tasks.length);
    $('filter-note-text').textContent = `Showing ${visible.length} of ${state.tasks.length} tasks.`;
  }

  function renderAll() {
    renderDashboard();
    renderBoard();
  }

  /* ================================================================
     Task dialog
  ================================================================ */
  const dialog = $('task-dialog');
  let editingId = null;

  function openTaskDialog(task) {
    editingId = task ? task.id : null;
    $('task-dialog-title').textContent = task ? 'Edit task' : 'New task';
    $('task-title').value = task ? task.title : '';
    $('task-desc').value = task ? task.description : '';
    $('task-due').value = task ? task.dueDate : '';
    $('task-priority').value = task ? task.priority : 'medium';
    $('task-status').value = task ? task.status : 'todo';
    $('task-error').hidden = true;
    dialog.showModal();
    $('task-title').focus();
  }

  $('new-task-btn').addEventListener('click', () => openTaskDialog(null));
  $('task-cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });

  $('task-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = $('task-title').value.trim();
    const errorEl = $('task-error');
    if (!title) {
      errorEl.textContent = 'Give the task a title.';
      errorEl.hidden = false;
      return;
    }
    const fields = {
      title,
      description: $('task-desc').value.trim(),
      dueDate: $('task-due').value,
      priority: $('task-priority').value,
      status: $('task-status').value,
    };

    const save = $('task-save');
    save.disabled = true;
    try {
      const result = editingId
        ? await api('PATCH', `/api/tasks/${editingId}`, fields)
        : await api('POST', '/api/tasks', fields);
      upsert(result.task);
      renderAll();
      dialog.close();
    } catch (err) {
      if (err.status !== 401) {
        errorEl.textContent = err.message;
        errorEl.hidden = false;
      }
    } finally {
      save.disabled = false;
    }
  });

  /* ================================================================
     Assistant
  ================================================================ */
  const chat = {
    history: [], // { role, text, proposal? }  proposal: { summary, outcome }
    busy: false,
    pending: null, // { entry, card } while a proposal card is waiting for a decision
    greeted: false,
  };

  const chatPanel = $('chat-panel');
  const chatLog = $('chat-log');
  const chatInput = $('chat-input');
  const chatSend = $('chat-send');
  const chatToggle = $('chat-toggle');

  function resetChat() {
    chat.history = [];
    chat.busy = false;
    chat.pending = null;
    chat.greeted = false;
    chatLog.replaceChildren();
    chatInput.value = '';
    closeChat();
  }

  function openChat() {
    chatPanel.hidden = false;
    chatToggle.setAttribute('aria-expanded', 'true');
    chatToggle.setAttribute('aria-label', 'Close task assistant');
    if (!chat.greeted) greet();
    chatInput.focus();
  }

  function closeChat() {
    chatPanel.hidden = true;
    chatToggle.setAttribute('aria-expanded', 'false');
    chatToggle.setAttribute('aria-label', 'Open task assistant');
  }

  chatToggle.addEventListener('click', () => (chatPanel.hidden ? openChat() : closeChat()));
  $('chat-close').addEventListener('click', () => {
    closeChat();
    chatToggle.focus();
  });
  chatPanel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeChat();
      chatToggle.focus();
    }
  });

  function scrollChat() {
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  function addBubble(role, text, extraClass) {
    const el = h('div', { class: `msg msg-${role}` + (extraClass ? ` ${extraClass}` : '') }, text);
    chatLog.append(el);
    scrollChat();
    return el;
  }

  function greet() {
    chat.greeted = true;
    if (!state.assistantEnabled) {
      addBubble(
        'assistant',
        'The assistant is not switched on for this server yet. Whoever runs the app needs to add an API key (the README explains how). Everything else in Flow works without it.'
      );
      chatInput.disabled = true;
      chatSend.disabled = true;
      chatInput.placeholder = 'Assistant unavailable';
      return;
    }
    chatInput.disabled = false;
    chatSend.disabled = false;
    chatInput.placeholder = 'Ask about your tasks…';
    addBubble(
      'assistant',
      `Hi ${state.user.username}! I can add or update tasks, mark things done, answer questions about your list and suggest what to do next. What would you like?`
    );
    const prompts = ['What’s overdue?', 'What should I focus on next?', 'I want to add a task', 'Suggest some related tasks'];
    const box = h(
      'div',
      { class: 'suggestions' },
      prompts.map((p) =>
        h(
          'button',
          {
            class: 'suggestion',
            type: 'button',
            onclick: () => {
              box.remove();
              sendChat(p);
            },
          },
          p
        )
      )
    );
    chatLog.append(box);
  }

  /* ---------- describing proposed changes ---------- */
  function actionView(a) {
    if (a.type === 'create') {
      const f = a.fields;
      const bits = [];
      if (f.dueDate) bits.push(`Due ${formatDate(f.dueDate)}`);
      bits.push(`${PRIORITY_LABEL[f.priority]} priority`, STATUS_LABEL[f.status]);
      return { kind: 'Add', title: f.title, detail: bits.join(' · ') };
    }
    if (a.type === 'delete') {
      return { kind: 'Delete', title: a.taskTitle, detail: 'This cannot be undone.' };
    }
    const show = {
      status: (v) => STATUS_LABEL[v],
      priority: (v) => PRIORITY_LABEL[v],
      dueDate: (v) => (v ? formatDate(v) : 'none'),
      title: (v) => `“${v}”`,
    };
    const names = { status: 'Status', priority: 'Priority', dueDate: 'Due', title: 'Title' };
    const lines = Object.keys(a.fields).map((key) =>
      key === 'description' ? 'Description updated' : `${names[key]}: ${show[key](a.before[key])} → ${show[key](a.fields[key])}`
    );
    return { kind: 'Update', title: a.taskTitle, detail: lines.join(' · ') };
  }

  const summarize = (actions) =>
    actions
      .map((a) => {
        const v = actionView(a);
        return `${v.kind} “${v.title}”${v.detail ? ` (${v.detail})` : ''}`;
      })
      .join('; ');

  function joinNatural(parts) {
    if (parts.length <= 1) return parts.join('');
    return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  }

  function appliedSentence(actions) {
    const parts = actions.map((a) => {
      if (a.type === 'create') return `added “${a.fields.title}”`;
      if (a.type === 'delete') return `deleted “${a.taskTitle}”`;
      const keys = Object.keys(a.fields);
      if (keys.length === 1 && keys[0] === 'status') {
        if (a.fields.status === 'done') return `marked “${a.taskTitle}” as done`;
        if (a.fields.status === 'inprogress') return `moved “${a.taskTitle}” to In Progress`;
        return `moved “${a.taskTitle}” back to To Do`;
      }
      return `updated “${a.taskTitle}”`;
    });
    return `All set! I ${joinNatural(parts)}.`;
  }

  /* ---------- proposal card ---------- */
  function settlePending(outcome, message, summary) {
    if (!chat.pending) return;
    const { entry, card } = chat.pending;
    entry.proposal.outcome = outcome;
    if (summary) entry.proposal.summary = summary;
    card.replaceChildren(h('p', { class: 'proposal-done' }, message));
    chat.pending = null;
  }

  function addProposalCard(entry, actions) {
    const selected = new Set(actions.map((a) => a.id));
    const card = h('div', { class: 'proposal' });
    const applyButton = h('button', { class: 'btn btn-primary btn-sm', type: 'button' });
    const cancelButton = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, 'Cancel');
    const errorLine = h('p', { class: 'proposal-error', hidden: true });

    const refreshApply = () => {
      applyButton.textContent = selected.size === actions.length ? 'Apply' : `Apply ${selected.size}`;
      applyButton.disabled = selected.size === 0;
    };

    const items = actions.map((a) => {
      const v = actionView(a);
      const box = h('input', { type: 'checkbox', checked: true, 'aria-label': `${v.kind} ${v.title}` });
      box.addEventListener('change', () => {
        if (box.checked) selected.add(a.id);
        else selected.delete(a.id);
        refreshApply();
      });
      return h(
        'li',
        {},
        h(
          'label',
          { class: 'proposal-item' },
          box,
          h('span', { class: 'proposal-text' }, h('strong', {}, `${v.kind} “${v.title}”`), h('span', { class: 'proposal-detail' }, v.detail))
        )
      );
    });

    card.append(
      h('p', { class: 'proposal-title' }, actions.length === 1 ? 'Confirm this change' : 'Pick the changes to apply'),
      h('ul', { class: 'proposal-list' }, items),
      errorLine,
      h('div', { class: 'proposal-buttons' }, cancelButton, applyButton)
    );
    refreshApply();

    cancelButton.addEventListener('click', () => {
      settlePending('declined', 'Cancelled. Nothing was changed.');
      addBubble('assistant', 'No problem, I have not changed anything. Want me to try something different?');
    });

    applyButton.addEventListener('click', async () => {
      const chosen = actions.filter((a) => selected.has(a.id));
      applyButton.disabled = true;
      cancelButton.disabled = true;
      errorLine.hidden = true;
      try {
        const data = await api('POST', '/api/chat/apply', {
          actions: chosen.map((a) => ({ type: a.type, taskId: a.taskId, fields: a.fields })),
        });
        state.tasks = data.tasks;
        renderAll();
        const all = chosen.length === actions.length;
        const skipped = actions.filter((a) => !selected.has(a.id));
        settlePending(
          all ? 'applied' : 'partly applied',
          `Applied ${chosen.length} change${chosen.length === 1 ? '' : 's'}.`,
          all ? undefined : `applied: ${summarize(chosen)}; not applied: ${summarize(skipped)}`
        );
        addBubble('assistant', appliedSentence(chosen));
      } catch (err) {
        if (err.status === 401) return;
        errorLine.textContent =
          err.status === 400 || err.status === 404
            ? 'Your tasks changed since I suggested this, so I could not apply it. Ask me again and I will take another look.'
            : err.message;
        errorLine.hidden = false;
        cancelButton.disabled = false;
        refreshApply();
        if (err.status === 400 || err.status === 404) {
          guarded(async () => {
            state.tasks = (await api('GET', '/api/tasks')).tasks;
            renderAll();
          });
        }
      }
    });

    chatLog.append(card);
    scrollChat();
    return card;
  }

  /* ---------- sending ---------- */
  function apiMessages() {
    return chat.history.map((m) => ({
      role: m.role,
      content: m.proposal ? `${m.text}\n[Proposal ${m.proposal.outcome}: ${m.proposal.summary}]` : m.text,
    }));
  }

  function setBusy(busy) {
    chat.busy = busy;
    if (state.assistantEnabled) {
      chatInput.disabled = busy;
      chatSend.disabled = busy;
    }
  }

  async function sendChat(text) {
    text = text.trim();
    if (!text || chat.busy) return;

    chat.history.push({ role: 'user', text });
    addBubble('user', text);
    chatInput.value = '';
    const typing = h('div', { class: 'msg msg-assistant msg-typing', 'aria-label': 'Assistant is typing' }, h('span'), h('span'), h('span'));
    chatLog.append(typing);
    scrollChat();
    setBusy(true);

    try {
      const data = await api('POST', '/api/chat', { messages: apiMessages(), today: todayStr() });
      typing.remove();
      const entry = { role: 'assistant', text: data.reply };
      chat.history.push(entry);
      addBubble('assistant', data.reply);

      if (data.actions && data.actions.length) {
        settlePending('replaced by a newer suggestion', 'Replaced by a newer suggestion.');
        entry.proposal = { summary: summarize(data.actions), outcome: 'awaiting confirmation' };
        chat.pending = { entry, card: addProposalCard(entry, data.actions) };
      }
    } catch (err) {
      typing.remove();
      if (err.status !== 401) addBubble('assistant', err.message, 'msg-error');
    } finally {
      setBusy(false);
      if (!chatPanel.hidden && state.assistantEnabled) chatInput.focus();
    }
  }

  $('chat-form').addEventListener('submit', (event) => {
    event.preventDefault();
    sendChat(chatInput.value);
  });

  /* ================================================================
     Start
  ================================================================ */
  async function init() {
    setAuthMode('login');
    try {
      const data = await api('GET', '/api/auth/me');
      await enterApp(data);
    } catch {
      showAuthScreen();
    }
  }

  init();
})();
