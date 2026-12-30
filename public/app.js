// Task List frontend: vanilla ES module, no framework, no innerHTML with
// user content (all rendering goes through textContent / DOM APIs).

const $ = (id) => document.getElementById(id);

const views = {
  auth: $('auth-view'),
  tasks: $('task-view')
};

let currentUser = null;
let activeStatus = ''; // '' = all
let searchTimer = null;
let editingTaskId = null;
// Monotonic counter so only the newest loadTasks() response renders when
// overlapping requests resolve out of order (see review finding C1).
let loadGeneration = 0;

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

/** Fetch JSON with same-origin credentials; never throws. */
async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    method: options.method ?? 'GET',
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  let data = null;
  if (res.status !== 204) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  }
  return { ok: res.ok, status: res.status, data };
}

function errorMessage(data, fallback) {
  if (data?.details?.length) {
    return data.details.map((d) => d.message).join('; ');
  }
  return data?.error ?? fallback;
}

function showError(el, message) {
  el.textContent = message;
  el.hidden = !message;
}

function announce(message) {
  $('live-region').textContent = message;
}

// ---------------------------------------------------------------------------
// View switching with focus management
// ---------------------------------------------------------------------------

function showView(name, focusTarget) {
  for (const [key, section] of Object.entries(views)) {
    section.hidden = key !== name;
  }
  $('user-bar').hidden = name !== 'tasks';
  $('user-name').textContent = currentUser
    ? `Signed in as ${currentUser.name}`
    : '';
  // Move focus into the incoming view so keyboard/AT users land there.
  if (focusTarget) {
    focusTarget.focus();
  }
}

// ---------------------------------------------------------------------------
// Auth view
// ---------------------------------------------------------------------------

function setAuthTab(tab) {
  const isLogin = tab === 'login';
  $('tab-login').setAttribute('aria-selected', String(isLogin));
  $('tab-register').setAttribute('aria-selected', String(!isLogin));
  $('login-form').hidden = !isLogin;
  $('register-form').hidden = isLogin;
  $('auth-heading').textContent = isLogin ? 'Sign in' : 'Create account';
  (isLogin ? $('login-email') : $('register-name')).focus();
}

async function handleAuthSubmit(event, kind) {
  event.preventDefault();
  const form = event.currentTarget;
  const errorEl = $(`${kind}-error`);
  showError(errorEl, '');

  const body =
    kind === 'login'
      ? {
          email: $('login-email').value,
          password: $('login-password').value
        }
      : {
          name: $('register-name').value,
          email: $('register-email').value,
          password: $('register-password').value
        };

  const { ok, status, data } = await api(
    `/api/auth/${kind === 'login' ? 'login' : 'register'}`,
    { method: 'POST', body }
  );

  if (!ok) {
    if (status === 401) {
      showError(errorEl, 'Invalid email or password.');
    } else {
      showError(errorEl, errorMessage(data, 'Something went wrong.'));
    }
    return;
  }

  currentUser = data.user;
  form.reset();
  await enterTaskView($('create-heading'));
  announce(kind === 'login' ? 'Signed in.' : 'Account created.');
}

async function logout() {
  await api('/api/auth/logout', { method: 'POST' });
  currentUser = null;
  showView('auth', $('auth-heading'));
  announce('Signed out.');
}

// ---------------------------------------------------------------------------
// Task view
// ---------------------------------------------------------------------------

function localInputValue(iso) {
  // 'YYYY-MM-DDTHH:mm' in local time for <input type="datetime-local">.
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function loadTasks() {
  const generation = ++loadGeneration;
  const params = new URLSearchParams();
  if (activeStatus) {
    params.set('status', activeStatus);
  } else {
    // 'All' filter: intentionally no includeDone param, so the server
    // default (includeDone=true) applies and the list shows done tasks too.
    params.set('includeDone', 'true');
  }
  const q = $('search-input').value.trim();
  if (q) params.set('search', q);
  params.set('sort', 'created_at');
  params.set('order', 'desc');
  // API supports limit/offset pagination (default limit 100, max 500).
  // Progressive loading is a future refinement; for now one page is enough.

  const statusEl = $('list-status');
  const { ok, status, data } = await api(`/api/tasks?${params}`);
  if (generation !== loadGeneration) {
    return; // a newer loadTasks() is in flight; drop this stale response
  }
  if (!ok) {
    if (status === 401) {
      await dropToAuthView();
      return;
    }
    statusEl.textContent = errorMessage(data, 'Could not load tasks.');
    return;
  }
  renderTasks(data.tasks);
}

async function dropToAuthView() {
  currentUser = null;
  showView('auth', $('auth-heading'));
  announce('Your session expired. Please sign in again.');
}

function renderTasks(tasks) {
  const list = $('task-list');
  list.replaceChildren();
  const statusEl = $('list-status');
  statusEl.textContent =
    tasks.length === 0 ? 'No tasks match.' : `${tasks.length} task(s)`;

  for (const task of tasks) {
    list.append(renderTaskItem(task));
  }
}

function renderTaskItem(task) {
  const item = document.createElement('li');
  item.className = 'task-item';
  item.dataset.status = task.status;
  item.dataset.id = String(task.id);

  const head = document.createElement('div');
  head.className = 'task-head';

  const title = document.createElement('h3');
  title.className = 'task-title';
  title.textContent = task.title; // never innerHTML
  head.append(title);

  item.append(head);

  if (task.description) {
    const desc = document.createElement('p');
    desc.className = 'task-description';
    desc.textContent = task.description;
    item.append(desc);
  }

  const meta = document.createElement('div');
  meta.className = 'task-meta';

  const priorityBadge = document.createElement('span');
  priorityBadge.className = `badge badge-${task.priority}`;
  priorityBadge.textContent = `${task.priority} priority`;
  meta.append(priorityBadge);

  if (task.due_at) {
    const due = document.createElement('span');
    due.className = 'badge due-chip';
    const d = new Date(task.due_at);
    due.textContent = Number.isNaN(d.getTime())
      ? task.due_at
      : `Due ${d.toLocaleString()}`;
    meta.append(due);
  }
  item.append(meta);

  const actions = document.createElement('div');
  actions.className = 'task-actions';

  const statusSelect = document.createElement('select');
  statusSelect.setAttribute(
    'aria-label',
    `Status for task "${task.title}"`
  );
  for (const [value, label] of [
    ['todo', 'To do'],
    ['in_progress', 'In progress'],
    ['done', 'Done']
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    option.selected = task.status === value;
    statusSelect.append(option);
  }
  statusSelect.addEventListener('change', async () => {
    const { ok, data } = await api(`/api/tasks/${task.id}`, {
      method: 'PATCH',
      body: { status: statusSelect.value }
    });
    if (ok) {
      announce(`Task "${task.title}" marked ${statusSelect.value.replace('_', ' ')}.`);
      await loadTasks();
    } else {
      announce('Could not update task.');
      await loadTasks();
    }
  });
  actions.append(statusSelect);

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'btn btn-ghost';
  editBtn.textContent = 'Edit';
  editBtn.setAttribute('aria-label', `Edit task "${task.title}"`);
  editBtn.addEventListener('click', () => openEditDialog(task));
  actions.append(editBtn);

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'btn btn-danger';
  deleteBtn.textContent = 'Delete';
  deleteBtn.setAttribute('aria-label', `Delete task "${task.title}"`);
  deleteBtn.addEventListener('click', () => confirmDelete(task));
  actions.append(deleteBtn);

  item.append(actions);
  return item;
}

function confirmDelete(task) {
  if (!confirm(`Delete "${task.title}"?`)) return; // only alert-style UI allowed
  (async () => {
    const { ok, status, data } = await api(`/api/tasks/${task.id}`, {
      method: 'DELETE'
    });
    if (ok) {
      announce(`Task "${task.title}" deleted.`);
    } else if (status === 401) {
      await dropToAuthView();
    } else {
      announce(errorMessage(data, 'Could not delete task.'));
    }
    await loadTasks();
  })();
}

// ---------------------------------------------------------------------------
// Create form
// ---------------------------------------------------------------------------

async function handleCreate(event) {
  event.preventDefault();
  const errorEl = $('create-error');
  showError(errorEl, '');

  const title = $('task-title').value.trim();
  if (!title) {
    showError(errorEl, 'Title is required.');
    $('task-title').focus();
    return;
  }
  const dueValue = $('task-due').value;
  const body = {
    title,
    description: $('task-description').value,
    priority: $('task-priority').value,
    // datetime-local is local wall time; send UTC ISO so z.iso.datetime passes.
    due_at: dueValue ? new Date(dueValue).toISOString() : null
  };

  const { ok, status, data } = await api('/api/tasks', {
    method: 'POST',
    body
  });
  if (!ok) {
    if (status === 401) {
      await dropToAuthView();
      return;
    }
    showError(errorEl, errorMessage(data, 'Could not create task.'));
    return;
  }

  $('create-form').reset();
  announce(`Task "${data.task.title}" created.`);
  await loadTasks();
}

// ---------------------------------------------------------------------------
// Edit dialog
// ---------------------------------------------------------------------------

function openEditDialog(task) {
  editingTaskId = task.id;
  $('edit-title').value = task.title;
  $('edit-description').value = task.description ?? '';
  $('edit-status').value = task.status;
  $('edit-priority').value = task.priority;
  $('edit-due').value = localInputValue(task.due_at);
  showError($('edit-error'), '');
  $('edit-dialog').showModal();
  $('edit-title').focus();
}

async function handleEditSave(event) {
  event.preventDefault();
  const errorEl = $('edit-error');
  showError(errorEl, '');

  const title = $('edit-title').value.trim();
  if (!title) {
    showError(errorEl, 'Title is required.');
    $('edit-title').focus();
    return;
  }
  const dueValue = $('edit-due').value;
  const body = {
    title,
    description: $('edit-description').value,
    status: $('edit-status').value,
    priority: $('edit-priority').value,
    due_at: dueValue ? new Date(dueValue).toISOString() : null
  };

  const { ok, status, data } = await api(`/api/tasks/${editingTaskId}`, {
    method: 'PATCH',
    body
  });
  if (!ok) {
    if (status === 401) {
      $('edit-dialog').close();
      await dropToAuthView();
      return;
    }
    showError(errorEl, errorMessage(data, 'Could not save task.'));
    return;
  }

  $('edit-dialog').close();
  announce(`Task "${data.task.title}" updated.`);
  await loadTasks();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function enterTaskView(focusTarget) {
  showView('tasks', focusTarget);
  await loadTasks();
}

async function boot() {
  const { ok, data } = await api('/api/auth/me');
  if (ok) {
    currentUser = data.user;
    await enterTaskView($('create-heading'));
  } else {
    showView('auth', $('auth-heading'));
  }
}

$('login-form').addEventListener('submit', (e) => handleAuthSubmit(e, 'login'));
$('register-form').addEventListener('submit', (e) =>
  handleAuthSubmit(e, 'register')
);
$('tab-login').addEventListener('click', () => setAuthTab('login'));
$('tab-register').addEventListener('click', () => setAuthTab('register'));
$('logout-btn').addEventListener('click', logout);

$('create-form').addEventListener('submit', handleCreate);
$('edit-form').addEventListener('submit', handleEditSave);
$('edit-cancel').addEventListener('click', () => $('edit-dialog').close());

for (const button of $('status-filters').querySelectorAll('button')) {
  button.addEventListener('click', async () => {
    activeStatus = button.dataset.status;
    for (const other of $('status-filters').querySelectorAll('button')) {
      other.setAttribute('aria-pressed', String(other === button));
    }
    await loadTasks();
  });
}

$('search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadTasks, 250);
});

boot();