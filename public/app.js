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

// Undo toast state (ADR-009): one reusable toast, ~5 s auto-dismiss. The
// timer pauses while the pointer hovers or focus is inside the toast
// (ux-review finding 11); undoRemainingMs/undoExpiresAt track the pause.
const UNDO_TOAST_MS = 5000;
let undoTimer = null;
let undoTask = null;
let undoExpiresAt = 0;
let undoRemainingMs = UNDO_TOAST_MS;

// Shared error toast state (ux-review finding 2): visible counterpart to
// announce() for mutation failures; auto-dismisses after 6 s.
const ERROR_TOAST_MS = 6000;
let errorToastTimer = null;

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

/**
 * Show the shared error toast for mutation failures (ux-review finding 2),
 * so sighted users get visible feedback in addition to announce().
 */
function showErrorToast(message) {
  $('error-toast-text').textContent = message; // never innerHTML
  $('error-toast').hidden = false;
  clearTimeout(errorToastTimer);
  errorToastTimer = setTimeout(hideErrorToast, ERROR_TOAST_MS);
}

function hideErrorToast() {
  clearTimeout(errorToastTimer);
  errorToastTimer = null;
  $('error-toast').hidden = true;
}

// ---------------------------------------------------------------------------
// Confirm dialog (ux-review finding 10 / ADR-014)
// ---------------------------------------------------------------------------

let confirmResolve = null;

/**
 * Promise-based replacement for native confirm(): shows the reusable
 * <dialog> and resolves true only when the user confirms (Cancel, Esc, or
 * backdrop cancel resolve false).
 */
function confirmDialog({ title, message, confirmLabel }) {
  $('confirm-dialog-title').textContent = title;
  $('confirm-dialog-message').textContent = message; // never innerHTML
  $('confirm-ok').textContent = confirmLabel;
  $('confirm-dialog').showModal();
  $('confirm-cancel').focus();
  return new Promise((resolve) => {
    confirmResolve = resolve;
  });
}

function settleConfirm(result) {
  const resolve = confirmResolve;
  confirmResolve = null; // clear before close() so its handler is a no-op
  $('confirm-dialog').close();
  resolve?.(result);
}

// ---------------------------------------------------------------------------
// Focus preservation across list re-renders (ux-review finding 4)
// ---------------------------------------------------------------------------

/**
 * Remember which task item + control had focus before a mutation-triggered
 * re-render removes it from the DOM.
 */
function captureListFocus() {
  const active = document.activeElement;
  if (!active || active === document.body) return null;
  const item = active.closest?.('.task-item');
  if (!item) return null;
  return { taskId: item.dataset.id, label: active.getAttribute('aria-label') };
}

/**
 * Re-focus the same control (matched by aria-label) in the re-rendered
 * item; falls back to the item's first button, or does nothing when the
 * task is gone (e.g. deleted) — graceful by design.
 */
function restoreListFocus(captured) {
  if (!captured) return;
  const item = $('task-list').querySelector(
    `.task-item[data-id="${CSS.escape(captured.taskId)}"]`
  );
  if (!item) return;
  const buttons = [...item.querySelectorAll('button')];
  const match =
    (captured.label &&
      buttons.find((b) => b.getAttribute('aria-label') === captured.label)) ||
    buttons[0];
  match?.focus();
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
    if (selected.includes(name)) {
      // Duplicate: just drop the typed text.
    } else if (selected.length >= 20) {
      // Announce the cap instead of failing silently (ux-review finding 15).
      announce('Tag limit reached: 20 tags per task.');
      showErrorToast('Tag limit reached: 20 tags per task.');
    } else {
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
  // Prune selections whose tag no longer exists (e.g. after an account
  // switch; ux-review finding 3). Caller reloads the list when pruned.
  selectedTagNames = selectedTagNames.filter((name) =>
    allTags.some((tag) => tag.name === name)
  );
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
  // Toggle buttons with aria-pressed, not an ARIA tablist (finding 7).
  $('tab-login').setAttribute('aria-pressed', String(isLogin));
  $('tab-register').setAttribute('aria-pressed', String(!isLogin));
  $('login-form').hidden = !isLogin;
  $('register-form').hidden = isLogin;
  $('auth-heading').textContent = isLogin ? 'Sign in' : 'Create account';
  (isLogin ? $('login-email') : $('register-name')).focus();
}

/**
 * Client-side auth validation (ux-review finding 16): mirrors the
 * create-form pattern — show the error element and focus the invalid
 * field. The server still re-validates everything.
 */
function validateAuthForm(kind) {
  const errorEl = $(`${kind}-error`);
  if (kind === 'login') {
    const email = $('login-email').value.trim();
    const password = $('login-password').value;
    if (!email) {
      showError(errorEl, 'Email is required.');
      $('login-email').focus();
      return false;
    }
    if (!password) {
      showError(errorEl, 'Password is required.');
      $('login-password').focus();
      return false;
    }
    return true;
  }
  if (!$('register-name').value.trim()) {
    showError(errorEl, 'Name is required.');
    $('register-name').focus();
    return false;
  }
  if (!$('register-email').value.trim()) {
    showError(errorEl, 'Email is required.');
    $('register-email').focus();
    return false;
  }
  if ($('register-password').value.length < 8) {
    showError(errorEl, 'Password must be at least 8 characters.');
    $('register-password').focus();
    return false;
  }
  return true;
}

async function handleAuthSubmit(event, kind) {
  event.preventDefault();
  const form = event.currentTarget;
  const errorEl = $(`${kind}-error`);
  showError(errorEl, '');
  hideErrorToast(); // a failed sign-in is not a "mutation failure" toast
  showError($('auth-banner'), ''); // clear any stale session-expiry banner
  if (!validateAuthForm(kind)) return;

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
  // Tag selections belong to the previous session (finding 3).
  selectedTagNames = [];
  form.reset();
  await enterTaskView($('create-heading'));
  announce(kind === 'login' ? 'Signed in.' : 'Account created.');
}

async function logout() {
  await api('/api/auth/logout', { method: 'POST' });
  currentUser = null;
  selectedTagNames = []; // finding 3: never carry filters across sessions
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

  // In-flight guard (finding 5).
  const submitBtn = $('change-password-form').querySelector('button[type="submit"]');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Changing…';
  const done = () => {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Change password';
  };

  const currentPassword = $('cp-current').value;
  const newPassword = $('cp-new').value;
  const confirm = $('cp-confirm').value;

  if (newPassword !== confirm) {
    showError(errorEl, 'New passwords do not match.');
    done();
    return;
  }
  if (newPassword.length < 8) {
    showError(errorEl, 'New password must be at least 8 characters.');
    done();
    return;
  }

  const { ok, status, data } = await api('/api/auth/change-password', {
    method: 'POST',
    body: { currentPassword, newPassword }
  });

  if (!ok) {
    done();
    if (status === 401) {
      showError(errorEl, 'Current password is incorrect.');
    } else {
      showError(errorEl, errorMessage(data, 'Something went wrong.'));
    }
    return;
  }

  done();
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

  // In-flight guard (finding 5).
  const confirmBtn = $('delete-account-confirm');
  confirmBtn.disabled = true;
  confirmBtn.textContent = 'Deleting…';

  const { ok, status, data } = await api('/api/account', {
    method: 'DELETE',
    body: { password: $('delete-account-password').value }
  });

  // Re-enable for a possible retry; the dialog closes on success anyway.
  confirmBtn.disabled = false;
  confirmBtn.textContent = 'Delete forever';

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
  selectedTagNames = []; // finding 3: account is gone; drop its tag filters
  showView('auth', $('auth-heading'));
  announce('Account deleted.');
}

// ---------------------------------------------------------------------------
// Task view
// ---------------------------------------------------------------------------

/**
 * Build the due-date chip (ux-review findings 12): minute precision, and
 * an overdue treatment (danger tokens) when the due date has passed and
 * the task is not done.
 */
function buildDueChip(task) {
  const d = new Date(task.due_at);
  if (Number.isNaN(d.getTime())) return null;
  const chip = document.createElement('span');
  const overdue = d.getTime() < Date.now() && task.status !== 'done';
  chip.className = overdue ? 'badge due-chip due-chip-overdue' : 'badge due-chip';
  chip.textContent = overdue
    ? `Overdue: ${d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
    : `Due ${d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  return chip;
}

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

/**
 * Export is active-tasks-only (ADR-012), so in trash mode the anchors go
 * aria-disabled and href-less instead of keeping stale filter hrefs
 * (ux-review finding 14; the account dialog is unreachable there anyway).
 */
function setExportLinksEnabled(enabled) {
  for (const id of ['export-csv-link', 'export-json-link']) {
    const link = $(id);
    if (enabled) {
      link.removeAttribute('aria-disabled');
      link.removeAttribute('tabindex');
    } else {
      link.setAttribute('aria-disabled', 'true');
      link.setAttribute('tabindex', '-1');
      link.removeAttribute('href');
    }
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
  setExportLinksEnabled(true);
  params.set('limit', String(PAGE_SIZE));
  params.set('offset', String(reset ? 0 : loadedCount));

  const statusEl = $('list-status');
  const focusHint = captureListFocus(); // finding 4: survive the re-render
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
  if (reset) {
    restoreListFocus(focusHint);
  }
  updateLoadMore();
}

function updateLoadMore() {
  const btn = $('load-more-btn');
  btn.hidden = loadedCount >= totalTasks;
  // Never leave the button stuck in the "Loading…" state (finding 5).
  btn.disabled = false;
  btn.textContent = 'Load more';
}

// ---------------------------------------------------------------------------
// Trash view (m8.2 / ADR-009)
// ---------------------------------------------------------------------------

async function loadTrash(reset = true, generation = ++loadGeneration) {
  const params = new URLSearchParams();
  params.set('limit', String(PAGE_SIZE));
  params.set('offset', String(reset ? 0 : loadedCount));

  const statusEl = $('list-status');
  const focusHint = captureListFocus(); // finding 4: survive the re-render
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
  if (reset) {
    restoreListFocus(focusHint);
  }
  updateLoadMore();
}

/** "1 task" vs "N tasks" (ux-review finding 13). */
function pluralTasks(count) {
  return `${count} ${count === 1 ? 'task' : 'tasks'}`;
}

function renderTrash(tasks, append = false) {
  const list = $('task-list');
  if (!append) {
    list.replaceChildren();
  }
  $('list-status').textContent =
    loadedCount === 0
      ? 'Trash is empty.'
      : `Showing ${pluralTasks(loadedCount)} of ${pluralTasks(totalTasks)} loaded`;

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

  const dueChip = task.due_at ? buildDueChip(task) : null;
  if (dueChip) {
    item.append(dueChip);
  } else if (task.due_at) {
    const due = document.createElement('span');
    due.className = 'badge due-chip';
    due.textContent = task.due_at;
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
    const message = errorMessage(data, 'Could not restore task.');
    announce(message);
    showErrorToast(message); // finding 2: visible feedback too
  }
  // Tags came back with the restore (ADR-011 keeps links on trash);
  // refresh the tag list in case it is stale.
  await loadTags();
  await loadTasks();
}

async function confirmPermanentDelete(task) {
  // Styled confirm dialog instead of native confirm() (finding 10).
  const okToPurge = await confirmDialog({
    title: 'Delete forever',
    message: `Permanently delete "${task.title}"? This cannot be undone.`,
    confirmLabel: 'Delete forever'
  });
  if (!okToPurge) return;
  const { ok, status, data } = await api(`/api/tasks/${task.id}/permanent`, {
    method: 'DELETE'
  });
  if (ok) {
    announce(`Task "${task.title}" permanently deleted.`);
  } else if (status === 401) {
    await dropToAuthView();
    return;
  } else {
    const message = errorMessage(data, 'Could not delete task.');
    announce(message);
    showErrorToast(message); // finding 2
  }
  await loadTasks();
}

function setTrashMode(enabled) {
  trashMode = enabled;
  const btn = $('trash-toggle-btn');
  btn.textContent = enabled ? 'Back to tasks' : 'Show trash';
  btn.setAttribute('aria-pressed', String(enabled));
  // The tag filter row only applies to the active-task list (ADR-011).
  renderTagFilterChips();
  // Export is active-tasks-only (ADR-012): disable the anchors in trash
  // mode instead of leaving stale hrefs (finding 14).
  setExportLinksEnabled(!enabled);
}

// ---------------------------------------------------------------------------
// Undo toast (m8.2 / ADR-009)
// ---------------------------------------------------------------------------

function showUndoToast(task) {
  undoTask = task;
  const toast = $('undo-toast');
  $('undo-toast-text').textContent = `Task "${task.title}" deleted.`;
  toast.hidden = false;
  startUndoTimer(UNDO_TOAST_MS);
  announce(`Task "${task.title}" deleted. Undo available for 5 seconds.`);
}

function startUndoTimer(delayMs) {
  clearTimeout(undoTimer);
  undoRemainingMs = delayMs;
  undoExpiresAt = Date.now() + delayMs;
  undoTimer = setTimeout(hideUndoToast, delayMs);
}

/** Pause the auto-dismiss (hover/focus, finding 11), keeping remaining ms. */
function pauseUndoTimer() {
  if (!undoTimer) return;
  clearTimeout(undoTimer);
  undoTimer = null;
  undoRemainingMs = Math.max(0, undoExpiresAt - Date.now());
}

/** Resume with the remaining time; a no-op when the toast is hidden. */
function resumeUndoTimer() {
  if (undoTimer || undoTask === null) return;
  startUndoTimer(undoRemainingMs);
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
    const message = errorMessage(data, 'Could not restore task.');
    announce(message);
    showErrorToast(message); // finding 2
  }
  await loadTasks();
}

async function dropToAuthView() {
  currentUser = null;
  selectedTagNames = []; // finding 3: session is over; drop its filters
  // Visible banner next to the announced message (finding 6).
  showError(
    $('auth-banner'),
    'Your session expired. Please sign in again.'
  );
  // Hide the error toast so it does not overlap the auth view.
  hideErrorToast();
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
    // Distinct copy for a brand-new account vs. an empty filtered result
    // (finding 8); proper pluralization (finding 13).
    statusEl.textContent =
      loadedCount === 0
        ? hasActiveFilters()
          ? 'No tasks match your filters.'
          : 'No tasks yet. Add your first one above.'
        : `Showing ${pluralTasks(loadedCount)} of ${pluralTasks(totalTasks)} loaded`;
  }

  if (tasks.length === 0 && loadedCount === 0 && !hasActiveFilters()) {
    // Brand-new empty list: show the designed .empty-state card (finding 8).
    const empty = document.createElement('li');
    empty.className = 'empty-state';
    empty.textContent = 'No tasks yet. Add your first one above.';
    list.append(empty);
    return;
  }

  for (const task of tasks) {
    list.append(renderTaskItem(task));
  }
}

/** True when any search / status / priority / tag filter narrows the list. */
function hasActiveFilters() {
  return Boolean(
    $('search-input').value.trim() ||
      view.status ||
      view.priority ||
      selectedTagNames.length > 0
  );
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
    const due = buildDueChip(task) ?? null;
    if (due) {
      due.title = task.due_at; // full ISO timestamp for precision
      meta.append(due);
    } else {
      const fallback = document.createElement('span');
      fallback.className = 'badge due-chip';
      fallback.textContent = task.due_at;
      meta.append(fallback);
    }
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
    const focusHint = captureListFocus(); // finding 4
    const { ok, data } = await api(`/api/tasks/${task.id}`, {
      method: 'PATCH',
      body: { status: statusSelect.value }
    });
    if (ok) {
      announce(`Task "${task.title}" marked ${statusSelect.value.replace('_', ' ')}.`);
      await loadTasks();
      restoreListFocus(focusHint);
    } else {
      const message = errorMessage(data, 'Could not update task.');
      announce(message);
      showErrorToast(message); // finding 2: visible feedback too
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

async function confirmDelete(task) {
  // Soft delete is undoable (ADR-009), so delete directly and rely on the
  // undo toast for the escape hatch (finding 10); the styled confirm
  // dialog stays reserved for the irreversible permanent delete.
  const focusHint = captureListFocus(); // finding 4
  const { ok, status, data } = await api(`/api/tasks/${task.id}`, {
    method: 'DELETE'
  });
  if (ok) {
    // Soft delete (ADR-009): offer undo via the toast; the task also
    // stays in the trash view for 30 days if the toast expires.
    showUndoToast(task);
  } else if (status === 401) {
    await dropToAuthView();
    return;
  } else {
    const message = errorMessage(data, 'Could not delete task.');
    announce(message);
    showErrorToast(message); // finding 2
  }
  await loadTasks();
  restoreListFocus(focusHint);
}

// ---------------------------------------------------------------------------
// Create form
// ---------------------------------------------------------------------------

async function handleCreate(event) {
  event.preventDefault();
  const errorEl = $('create-error');
  showError(errorEl, '');

  // In-flight guard (finding 5): disable the submit button so a double
  // click cannot create duplicate tasks.
  const submitBtn = $('create-form').querySelector('button[type="submit"]');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Adding…';

  const title = $('task-title').value.trim();
  if (!title) {
    showError(errorEl, 'Title is required.');
    $('task-title').focus();
    submitBtn.disabled = false;
    submitBtn.textContent = 'Add task';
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
    submitBtn.disabled = false;
    submitBtn.textContent = 'Add task';
    if (status === 401) {
      await dropToAuthView();
      return;
    }
    showError(errorEl, errorMessage(data, 'Could not create task.'));
    return;
  }

  // Tag chips (ADR-011): commit any pending text, resolve names to ids
  // (creating missing tags), then link via the create → PATCH sequence
  // (POST has no tags field). Note (finding 17): tags created here can be
  // orphaned if the link PATCH fails — an accepted tradeoff, ADR-014.
  createTags.commit();
  const tagNames = createTags.chips();
  let tagIds = [];
  if (tagNames.length > 0) {
    const ids = await resolveTagIds(tagNames);
    if (!ids) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Add task';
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
      submitBtn.disabled = false;
      submitBtn.textContent = 'Add task';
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

  submitBtn.disabled = false;
  submitBtn.textContent = 'Add task';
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

  // In-flight guard (finding 5): prevent a double Save from firing two
  // PATCHes while the first is still in flight.
  const saveBtn = $('edit-save');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving…';
  const done = () => {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save';
  };

  const title = $('edit-title').value.trim();
  if (!title) {
    showError(errorEl, 'Title is required.');
    $('edit-title').focus();
    done();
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
      done();
      // Note (finding 17): names resolved/created above can be orphaned if
      // the PATCH below fails — an accepted tradeoff, ADR-014.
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
    done();
    if (status === 401) {
      $('edit-dialog').close();
      await dropToAuthView();
      return;
    }
    showError(errorEl, errorMessage(data, 'Could not save task.'));
    return;
  }

  done();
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
  // Both views start hidden in index.html; whichever branch runs below
  // reveals exactly one, so signed-in users never see a login-form flash
  // (finding 6). If /api/auth/me itself hangs, the user stays on the
  // minimal blank shell — an acceptable, non-misleading tradeoff.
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
  // In-flight guard with visible feedback (finding 5); updateLoadMore()
  // clears the state once the page is rendered.
  const btn = $('load-more-btn');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = 'Loading…';
  await loadTasks(false);
  announce(`Loaded more tasks. Showing ${loadedCount} of ${totalTasks}.`);
});

$('trash-toggle-btn').addEventListener('click', async () => {
  setTrashMode(!trashMode);
  $('list-status').textContent = 'Loading…';
  await loadTasks();
});

$('undo-btn').addEventListener('click', undoDelete);

// Toast auto-dismiss: pause on hover/focus, resume with the remaining
// time on leave/blur; × dismisses (finding 11).
const undoToast = $('undo-toast');
undoToast.addEventListener('pointerenter', pauseUndoTimer);
undoToast.addEventListener('focusin', pauseUndoTimer);
undoToast.addEventListener('pointerleave', resumeUndoTimer);
undoToast.addEventListener('focusout', (event) => {
  if (!undoToast.contains(event.relatedTarget)) resumeUndoTimer();
});
$('undo-dismiss-btn').addEventListener('click', hideUndoToast);

// Shared error toast (finding 2): dismissible; also clears on a fresh
// sign-in attempt and when dropping to the auth view.
$('error-toast-dismiss').addEventListener('click', hideErrorToast);

// Confirm dialog (finding 10 / ADR-014): Cancel or Esc/backdrop cancel
// resolve false, the styled danger button resolves true.
$('confirm-cancel').addEventListener('click', () => settleConfirm(false));
$('confirm-ok').addEventListener('click', () => settleConfirm(true));
$('confirm-dialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  settleConfirm(false);
});
$('confirm-dialog').addEventListener('close', () => {
  // Covers Escape/backdrop paths that never hit the buttons above.
  const resolve = confirmResolve;
  confirmResolve = null;
  resolve?.(false);
});

boot();
