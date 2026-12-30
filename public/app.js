// Task List frontend: vanilla ES module, no framework, no innerHTML with
// user content (all rendering goes through textContent / DOM APIs).

const $ = (id) => document.getElementById(id);

const views = {
  auth: $('auth-view'),
  tasks: $('task-view')
};

let currentUser = null;

// View state (ADR-008): status/priority filters + sort/order, persisted
// under VIEW_STORAGE_KEY (never search text or offset — those would
// surprise the user on next login). Every value is validated against the
// enum sets below before use, so a corrupt/foreign localStorage payload
// falls back to defaults instead of being sent raw.
const VIEW_STORAGE_KEY = 'tasklist.view.v1';
const STATUSES = ['todo', 'in_progress', 'done'];
const PRIORITIES = ['low', 'medium', 'high'];
const SORT_FIELDS = ['created_at', 'due_at', 'priority'];
const SORT_ORDERS = ['asc', 'desc'];

const view = {
  status: '', // '' = all
  priority: '', // '' = all
  sort: 'created_at',
  order: 'desc'
};

// Tag filter state (m8.4 / ADR-011): selected tag names joined into the
// tags= list param. Not persisted — tag names are user data, not view prefs.
let selectedTagNames = [];
// Last known tag list (GET /api/tags), used for chips/autocomplete and to
// resolve names → ids when linking tags on create/save.
let allTags = [];

function loadViewPrefs() {
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(VIEW_STORAGE_KEY));
  } catch {
    stored = null;
  }
  if (!stored || typeof stored !== 'object') return;
  // Validate every restored value against the known enum sets; unknown
  // values fall back to the defaults above.
  if (stored.status === '' || STATUSES.includes(stored.status)) {
    view.status = stored.status;
  }
  if (stored.priority === '' || PRIORITIES.includes(stored.priority)) {
    view.priority = stored.priority;
  }
  if (SORT_FIELDS.includes(stored.sort)) {
    view.sort = stored.sort;
  }
  if (SORT_ORDERS.includes(stored.order)) {
    view.order = stored.order;
  }
}

function saveViewPrefs() {
  try {
    localStorage.setItem(
      VIEW_STORAGE_KEY,
      JSON.stringify({
        status: view.status,
        priority: view.priority,
        sort: view.sort,
        order: view.order
      })
    );
  } catch {
    // Storage unavailable (private mode, quota): view state is best-effort.
  }
}

function syncViewControls() {
  $('priority-filter').value = view.priority;
  $('sort-field').value = view.sort;
  $('sort-order').value = view.order;
  for (const button of $('status-filters').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.status === view.status));
  }
}

let searchTimer = null;
let editingTaskId = null;
// Monotonic counter so only the newest loadTasks() response renders when
// overlapping requests resolve out of order (see review finding C1).
let loadGeneration = 0;

// Load-more pagination (ADR-008): fixed page size, append mode adds a page
// without resetting offset/accumulated list.
const PAGE_SIZE = 50;
let loadedCount = 0;
let totalTasks = 0;

// Trash view (ADR-009): when true the list shows trashed tasks with
// Restore / Delete-forever actions instead of the normal task actions.
// Not persisted (never restore a surprising view on next login).
let trashMode = false;

// Undo toast state (ADR-009): one reusable toast, ~5 s auto-dismiss.
const UNDO_TOAST_MS = 5000;
let undoTimer = null;
let undoTask = null;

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
// Tags (m8.4 / ADR-011)
// ---------------------------------------------------------------------------

/** Fetch the caller's tag list; refreshes autocomplete + filter chips. */
async function loadTags() {
  const { ok, data } = await api('/api/tags');
  if (!ok) {
    allTags = [];
    return;
  }
  allTags = data.tags;
  const list = $('tag-suggestions');
  list.replaceChildren();
  for (const tag of allTags) {
    const option = document.createElement('option');
    option.value = tag.name;
    list.append(option);
  }
  renderTagFilterChips();
}

/**
 * Create (or reuse) the tag with the given name, then return its id, or
 * null when the request failed. Idempotent create means an existing
 * case-insensitive duplicate comes back with 200 — no special-casing.
 */
async function ensureTag(name) {
  const { ok, status, data } = await api('/api/tags', {
    method: 'POST',
    body: { name }
  });
  if (!ok) {
    if (status === 401) {
      await dropToAuthView();
    }
    return null;
  }
  return data.tag;
}

/** Resolve chip names to tag ids (creating missing ones). Null on failure. */
async function resolveTagIds(names) {
  const ids = [];
  for (const name of names) {
    const tag = await ensureTag(name);
    if (!tag) {
      return null;
    }
    ids.push(tag.id);
  }
  return ids;
}

/**
 * Build one chip-input widget. Chips are removable <span>s (textContent
 * only); Enter/comma commits the typed text, Backspace on empty removes
 * the last chip. `container` holds the chips followed by the text input.
 *
 * @param {{ containerId: string, inputId: string }} ids
 * @returns {{ chips: () => string[], commit: () => boolean, reset: () => void }}
 */
function createChipInput({ containerId, inputId }) {
  const container = $(containerId);
  const input = $(inputId);
  let selected = [];

  function render() {
    // Remove existing chip spans; keep the text input last.
    for (const node of container.querySelectorAll('.tag-chip')) {
      node.remove();
    }
    for (const name of selected) {
      const chip = document.createElement('span');
      chip.className = 'tag-chip tag-chip-removable';
      chip.textContent = name; // never innerHTML
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'tag-chip-remove';
      remove.setAttribute('aria-label', `Remove tag ${name}`);
      remove.textContent = '×';
      remove.addEventListener('click', () => {
        selected = selected.filter((n) => n !== name);
        render();
      });
      chip.append(remove);
      container.insertBefore(chip, input);
    }
  }

  function commit() {
    const name = input.value.trim();
    if (!name) return false;
    if (!selected.includes(name) && selected.length < 20) {
      selected.push(name);
      render();
    }
    input.value = '';
    return true;
  }

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      commit();
      return;
    }
    if (event.key === 'Backspace' && input.value === '' && selected.length > 0) {
      event.preventDefault();
      selected.pop();
      render();
    }
  });
  // Commits on blur so a typed-but-uncommitted tag is not silently lost.
  input.addEventListener('blur', commit);

  return {
    chips: () => [...selected],
    commit,
    reset() {
      selected = [];
      input.value = '';
      render();
    }
  };
}

const createTags = createChipInput({
  containerId: 'create-tags-chips',
  inputId: 'create-tags-input'
});
const editTags = createChipInput({
  containerId: 'edit-tags-chips',
  inputId: 'edit-tags-input'
});

/** Rebuild the toggle-chip filter row from the caller's tags. */
function renderTagFilterChips() {
  const row = $('tag-filter-row');
  row.replaceChildren();
  row.hidden = allTags.length === 0 || trashMode;
  for (const tag of allTags) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-chip tag-chip-toggle';
    const on = selectedTagNames.includes(tag.name);
    chip.textContent = tag.name; // never innerHTML
    chip.setAttribute('aria-pressed', String(on));
    chip.addEventListener('click', async () => {
      if (selectedTagNames.includes(tag.name)) {
        selectedTagNames = selectedTagNames.filter((n) => n !== tag.name);
      } else {
        selectedTagNames.push(tag.name);
      }
      renderTagFilterChips();
      // Any view-state change resets pagination (ADR-008) and bumps the
      // generation guard inside loadTasks().
      await loadTasks();
    });
    row.append(chip);
  }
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
// Account: change password + account deletion (m8.3 / ADR-010)
// ---------------------------------------------------------------------------

function resetAccountForms() {
  $('change-password-form').reset();
  showError($('change-password-error'), '');
  $('change-password-success').hidden = true;
  $('delete-account-form').reset();
  showError($('delete-account-error'), '');
}

async function handleChangePassword(event) {
  event.preventDefault();
  const errorEl = $('change-password-error');
  const successEl = $('change-password-success');
  showError(errorEl, '');
  successEl.hidden = true;

  const currentPassword = $('cp-current').value;
  const newPassword = $('cp-new').value;
  const confirm = $('cp-confirm').value;

  if (newPassword !== confirm) {
    showError(errorEl, 'New passwords do not match.');
    return;
  }
  if (newPassword.length < 8) {
    showError(errorEl, 'New password must be at least 8 characters.');
    return;
  }

  const { ok, status, data } = await api('/api/auth/change-password', {
    method: 'POST',
    body: { currentPassword, newPassword }
  });

  if (!ok) {
    if (status === 401) {
      showError(errorEl, 'Current password is incorrect.');
    } else {
      showError(errorEl, errorMessage(data, 'Something went wrong.'));
    }
    return;
  }

  $('change-password-form').reset();
  successEl.textContent = 'Password changed. Other sessions were signed out.';
  successEl.hidden = false;
  announce('Password changed.');
}

function openDeleteAccountDialog() {
  resetAccountForms();
  $('delete-account-dialog').showModal();
  $('delete-account-password').focus();
}

// Account controls dialog (account-controls redesign): opened from the
// header "Account" button — the sole entry point. The password form is a
// collapsed disclosure; aria-expanded tracks it for assistive tech.
function openAccountDialog() {
  $('account-dialog').showModal();
  $('account-dialog-heading').focus();
}

function setPasswordDisclosure(open) {
  $('password-disclosure-btn').setAttribute('aria-expanded', String(open));
  $('change-password-form').hidden = !open;
}

async function handleDeleteAccount(event) {
  event.preventDefault();
  const errorEl = $('delete-account-error');
  showError(errorEl, '');

  const { ok, status, data } = await api('/api/account', {
    method: 'DELETE',
    body: { password: $('delete-account-password').value }
  });

  if (!ok) {
    if (status === 401) {
      showError(errorEl, 'Password is incorrect.');
    } else {
      showError(errorEl, errorMessage(data, 'Something went wrong.'));
    }
    return;
  }

  $('delete-account-dialog').close();
  currentUser = null;
  showView('auth', $('auth-heading'));
  announce('Account deleted.');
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

/**
 * Load a page of tasks (ADR-008).
 *
 * @param {boolean} [reset] When true (default), replace the list and reset
 *   the offset; when false (load-more), append the next page.
 */
/**
 * Keep the export anchors' hrefs in sync with the filters the list is
 * currently showing (ADR-012 "export what you see"). Built from the list
 * request's params minus pagination; plain anchor navigation sends the
 * session cookie same-origin — no fetch/blob handling, no CSP impact.
 *
 * @param {URLSearchParams} params the filter params assembled in loadTasks
 */
function syncExportLinks(params) {
  for (const [id, format] of [
    ['export-csv-link', 'csv'],
    ['export-json-link', 'json']
  ]) {
    const exportParams = new URLSearchParams(params);
    exportParams.set('format', format);
    $(id).href = `/api/tasks/export?${exportParams}`;
  }
}

async function loadTasks(reset = true) {
  const generation = ++loadGeneration;
  if (trashMode) {
    await loadTrash(reset, generation);
    return;
  }
  const params = new URLSearchParams();
  if (view.status) {
    params.set('status', view.status);
  } else {
    // 'All' filter: intentionally no includeDone param, so the server
    // default (includeDone=true) applies and the list shows done tasks too.
    params.set('includeDone', 'true');
  }
  if (view.priority) {
    params.set('priority', view.priority);
  }
  const q = $('search-input').value.trim();
  if (q) params.set('search', q);
  if (selectedTagNames.length > 0) {
    // AND semantics server-side; names are URL-encoded by URLSearchParams.
    params.set('tags', selectedTagNames.join(','));
  }
  params.set('sort', view.sort);
  params.set('order', view.order);
  syncExportLinks(params);
  params.set('limit', String(PAGE_SIZE));
  params.set('offset', String(reset ? 0 : loadedCount));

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
  totalTasks = data.total;
  // A reset load replaces the list, so the accumulated count starts over;
  // otherwise Load-more would send an inflated offset (ADR-008).
  if (reset) {
    loadedCount = 0;
  }
  loadedCount += data.tasks.length;
  renderTasks(data.tasks, !reset);
  updateLoadMore();
}

function updateLoadMore() {
  const btn = $('load-more-btn');
  btn.hidden = loadedCount >= totalTasks;
}

// ---------------------------------------------------------------------------
// Trash view (m8.2 / ADR-009)
// ---------------------------------------------------------------------------

async function loadTrash(reset = true, generation = ++loadGeneration) {
  const params = new URLSearchParams();
  params.set('limit', String(PAGE_SIZE));
  params.set('offset', String(reset ? 0 : loadedCount));

  const statusEl = $('list-status');
  const { ok, status, data } = await api(`/api/tasks/trash?${params}`);
  if (generation !== loadGeneration) {
    return; // a newer load is in flight; drop this stale response
  }
  if (!ok) {
    if (status === 401) {
      await dropToAuthView();
      return;
    }
    statusEl.textContent = errorMessage(data, 'Could not load trash.');
    return;
  }
  totalTasks = data.total;
  // Same reset accounting as loadTasks: a filtered reload replaces the list.
  if (reset) {
    loadedCount = 0;
  }
  loadedCount += data.tasks.length;
  renderTrash(data.tasks, !reset);
  updateLoadMore();
}

function renderTrash(tasks, append = false) {
  const list = $('task-list');
  if (!append) {
    list.replaceChildren();
  }
  $('list-status').textContent =
    loadedCount === 0
      ? 'Trash is empty.'
      : `${loadedCount} of ${totalTasks} trashed task(s) loaded`;

  for (const task of tasks) {
    list.append(renderTrashItem(task));
  }
}

function renderTrashItem(task) {
  const item = document.createElement('li');
  item.className = 'task-item task-item-trashed';
  item.dataset.id = String(task.id);

  const head = document.createElement('div');
  head.className = 'task-head';
  const title = document.createElement('h3');
  title.className = 'task-title';
  title.textContent = task.title; // never innerHTML
  head.append(title);
  item.append(head);

  if (task.due_at) {
    const due = document.createElement('span');
    due.className = 'badge due-chip';
    const d = new Date(task.due_at);
    due.textContent = Number.isNaN(d.getTime())
      ? task.due_at
      : `Due ${d.toLocaleString()}`;
    item.append(due);
  }

  const actions = document.createElement('div');
  actions.className = 'task-actions';

  const restoreBtn = document.createElement('button');
  restoreBtn.type = 'button';
  restoreBtn.className = 'btn btn-ghost';
  restoreBtn.textContent = 'Restore';
  restoreBtn.setAttribute('aria-label', `Restore task "${task.title}"`);
  restoreBtn.addEventListener('click', () => restoreTask(task));
  actions.append(restoreBtn);

  const purgeBtn = document.createElement('button');
  purgeBtn.type = 'button';
  purgeBtn.className = 'btn btn-danger';
  purgeBtn.textContent = 'Delete forever';
  purgeBtn.setAttribute('aria-label', `Permanently delete task "${task.title}"`);
  purgeBtn.addEventListener('click', () => confirmPermanentDelete(task));
  actions.append(purgeBtn);

  item.append(actions);
  return item;
}

async function restoreTask(task) {
  const { ok, status, data } = await api(`/api/tasks/${task.id}/restore`, {
    method: 'POST'
  });
  if (ok) {
    announce(`Task "${task.title}" restored.`);
  } else if (status === 401) {
    await dropToAuthView();
    return;
  } else {
    announce(errorMessage(data, 'Could not restore task.'));
  }
  // Tags came back with the restore (ADR-011 keeps links on trash);
  // refresh the tag list in case it is stale.
  await loadTags();
  await loadTasks();
}

function confirmPermanentDelete(task) {
  if (!confirm(`Permanently delete "${task.title}"? This cannot be undone.`)) {
    return;
  }
  (async () => {
    const { ok, status, data } = await api(`/api/tasks/${task.id}/permanent`, {
      method: 'DELETE'
    });
    if (ok) {
      announce(`Task "${task.title}" permanently deleted.`);
    } else if (status === 401) {
      await dropToAuthView();
      return;
    } else {
      announce(errorMessage(data, 'Could not delete task.'));
    }
    await loadTasks();
  })();
}

function setTrashMode(enabled) {
  trashMode = enabled;
  const btn = $('trash-toggle-btn');
  btn.textContent = enabled ? 'Back to tasks' : 'Show trash';
  btn.setAttribute('aria-pressed', String(enabled));
  // The tag filter row only applies to the active-task list (ADR-011).
  renderTagFilterChips();
}

// ---------------------------------------------------------------------------
// Undo toast (m8.2 / ADR-009)
// ---------------------------------------------------------------------------

function showUndoToast(task) {
  undoTask = task;
  const toast = $('undo-toast');
  $('undo-toast-text').textContent = `Task "${task.title}" deleted.`;
  toast.hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(hideUndoToast, UNDO_TOAST_MS);
  announce(`Task "${task.title}" deleted. Undo available for 5 seconds.`);
}

function hideUndoToast() {
  clearTimeout(undoTimer);
  undoTimer = null;
  undoTask = null;
  $('undo-toast').hidden = true;
}

async function undoDelete() {
  const task = undoTask;
  hideUndoToast();
  if (!task) return;
  const { ok, status, data } = await api(`/api/tasks/${task.id}/restore`, {
    method: 'POST'
  });
  if (ok) {
    announce(`Task "${task.title}" restored.`);
  } else if (status === 401) {
    await dropToAuthView();
    return;
  } else {
    announce(errorMessage(data, 'Could not restore task.'));
  }
  await loadTasks();
}

async function dropToAuthView() {
  currentUser = null;
  showView('auth', $('auth-heading'));
  announce('Your session expired. Please sign in again.');
}

function renderTasks(tasks, append = false) {
  const list = $('task-list');
  if (!append) {
    list.replaceChildren();
  }
  const statusEl = $('list-status');
  if (!append || tasks.length === 0) {
    statusEl.textContent =
      loadedCount === 0
        ? 'No tasks match.'
        : `${loadedCount} of ${totalTasks} task(s) loaded`;
  } else {
    statusEl.textContent = `${loadedCount} of ${totalTasks} task(s) loaded`;
  }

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
  // Read-only tag chips (ADR-011); textContent only, CSP-clean.
  if (Array.isArray(task.tags) && task.tags.length > 0) {
    const tagRow = document.createElement('div');
    tagRow.className = 'tag-chip-row';
    for (const tag of task.tags) {
      const chip = document.createElement('span');
      chip.className = 'tag-chip';
      chip.textContent = tag.name; // never innerHTML
      tagRow.append(chip);
    }
    item.append(tagRow);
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
      // Soft delete (ADR-009): offer undo via the toast; the task also
      // stays in the trash view for 30 days if the toast expires.
      showUndoToast(task);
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

  // Tag chips (ADR-011): commit any pending text, resolve names to ids
  // (creating missing tags), then link via the create → PATCH sequence
  // (POST has no tags field).
  createTags.commit();
  const tagNames = createTags.chips();
  let tagIds = [];
  if (tagNames.length > 0) {
    const ids = await resolveTagIds(tagNames);
    if (!ids) {
      showError(errorEl, 'Could not save tags.');
      return;
    }
    tagIds = ids;
  }

  if (tagIds.length > 0) {
    const linked = await api(`/api/tasks/${data.task.id}`, {
      method: 'PATCH',
      body: { tags: tagIds }
    });
    if (!linked.ok) {
      if (linked.status === 401) {
        await dropToAuthView();
        return;
      }
      // Surface the failure instead of silently saving without tags.
      showError(errorEl, errorMessage(linked.data, 'Could not save tags.'));
      await loadTasks();
      return;
    }
  }

  $('create-form').reset();
  createTags.reset();
  announce(`Task "${data.task.title}" created.`);
  await loadTags();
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
  editTags.reset();
  for (const tag of task.tags ?? []) {
    // Seed chips from the task's current tags (chips() dedupes).
    $('edit-tags-input').value = tag.name;
    editTags.commit();
  }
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

  // Tag chips (ADR-011): full-replace semantics via the PATCH tags field.
  // Always send `tags`, including the empty array, so removing every chip
  // actually clears the task's tags.
  editTags.commit();
  const tagNames = editTags.chips();
  if (tagNames.length > 0) {
    const ids = await resolveTagIds(tagNames);
    if (!ids) {
      showError(errorEl, 'Could not save tags.');
      return;
    }
    body.tags = ids;
  } else {
    body.tags = [];
  }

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
  await loadTags();
  await loadTasks();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function enterTaskView(focusTarget) {
  showView('tasks', focusTarget);
  await loadTags();
  await loadTasks();
}

async function boot() {
  loadViewPrefs();
  syncViewControls();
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

// Account controls dialog (account-controls redesign) + password-confirmed
// delete dialog (m8.3 / ADR-010).
$('change-password-form').addEventListener('submit', handleChangePassword);
$('account-btn').addEventListener('click', openAccountDialog);
$('account-dialog-close').addEventListener('click', () =>
  $('account-dialog').close()
);
$('password-disclosure-btn').addEventListener('click', () => {
  const expanded =
    $('password-disclosure-btn').getAttribute('aria-expanded') === 'true';
  setPasswordDisclosure(!expanded);
});
// Danger zone in the account dialog: close it, then stack the existing
// password-confirmed delete dialog on top.
$('account-dialog-delete-btn').addEventListener('click', () => {
  $('account-dialog').close();
  openDeleteAccountDialog();
});
$('delete-account-cancel').addEventListener('click', () =>
  $('delete-account-dialog').close()
);
$('delete-account-form').addEventListener('submit', handleDeleteAccount);

$('create-form').addEventListener('submit', handleCreate);
$('edit-form').addEventListener('submit', handleEditSave);
$('edit-cancel').addEventListener('click', () => $('edit-dialog').close());

for (const button of $('status-filters').querySelectorAll('button')) {
  button.addEventListener('click', async () => {
    view.status = button.dataset.status;
    saveViewPrefs();
    syncViewControls();
    await loadTasks();
  });
}

$('search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadTasks(), 250);
});

// Sort/priority controls (ADR-008): any change resets the list (offset → 0,
// generation bumped inside loadTasks) and persists the view state.
$('priority-filter').addEventListener('change', async () => {
  view.priority = $('priority-filter').value;
  saveViewPrefs();
  await loadTasks();
});
$('sort-field').addEventListener('change', async () => {
  view.sort = $('sort-field').value;
  saveViewPrefs();
  await loadTasks();
});
$('sort-order').addEventListener('change', async () => {
  view.order = $('sort-order').value;
  saveViewPrefs();
  await loadTasks();
});

$('load-more-btn').addEventListener('click', async () => {
  await loadTasks(false);
  announce(`Loaded more tasks. Showing ${loadedCount} of ${totalTasks}.`);
});

$('trash-toggle-btn').addEventListener('click', async () => {
  setTrashMode(!trashMode);
  $('list-status').textContent = 'Loading…';
  await loadTasks();
});

$('undo-btn').addEventListener('click', undoDelete);

boot();