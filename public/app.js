const $ = id => document.getElementById(id);
const view = { repo: '', id: '', tab: 'discussion.md', change: null, pending: false, generation: 0 };
const phases = {
  draft: 'Spec approval', queued: 'Queued', running: 'Running', paused: 'Paused',
  approval: 'Integration approval', integrated: 'Integrated', cancelled: 'Cancelled',
};
const labels = {
  'discussion.md': 'Discussion', 'proposal.md': 'Proposal', 'design.md': 'Design',
  'tasks.md': 'Tasks', 'review.md': 'Review and checks', diff: 'Code diff',
};
const repoURL = () => '/api/repos/' + encodeURIComponent(view.repo);

async function call(path, action) {
  const response = await fetch(path, action ? {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Nome-Action': '1' },
    body: JSON.stringify(action),
  } : undefined);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function button(label, handler, attributes = {}) {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  node.addEventListener('click', handler);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

async function act(type, id, message) {
  if (view.pending) return;
  view.pending = true;
  $('notice').textContent = '';
  try {
    await call(repoURL(), { type, id, message, expected: view.change?.oid });
    view.generation++;
    view.id = id;
    if (type === 'create' || type === 'message') view.tab = 'discussion.md';
    return true;
  } catch (error) {
    $('notice').textContent = error.message;
    return false;
  } finally {
    view.pending = false;
    await refresh().catch(error => { $('notice').textContent = error.message; });
  }
}

function render(change) {
  const { state, oid, artifacts, diff } = change;
  $('title').textContent = state.id;
  $('phase').textContent = phases[state.phase] + (state.step && ['running', 'queued'].includes(state.phase) ? ' · ' + state.step : '');
  $('checkpoint').textContent = 'Revision ' + oid.slice(0, 12) + (state.approved ? ' · Spec approved at ' + state.approved.slice(0, 12) : '');
  $('failure').textContent = state.error ?? '';
  const actions = [];
  if (state.phase === 'draft' && artifacts['tasks.md']) actions.push(['Approve spec', 'approve', true]);
  if (state.phase === 'approval') actions.push(['Approve and integrate', 'integrate', true]);
  if (state.phase === 'paused') actions.push(['Resume', 'resume', true]);
  if (!['cancelled', 'integrated'].includes(state.phase)) actions.push(['Cancel change', 'cancel', false]);
  $('actions').replaceChildren(...actions.map(([label, type, primary]) => button(label, () => {
    if (type !== 'cancel' || window.confirm('Cancel this change? Its branch will be retained.')) void act(type, state.id);
  }, primary ? { class: 'primary' } : {})));
  const files = Object.keys(artifacts).filter(name => name !== 'workflow.md');
  if (diff) files.push('diff');
  if (!files.includes(view.tab)) view.tab = files[0];
  $('tabs').replaceChildren(...files.map(file => button(labels[file] ?? file, () => {
    view.tab = file;
    render(change);
  }, { 'aria-pressed': String(file === view.tab) })));
  $('document').textContent = (view.tab === 'diff' ? diff : artifacts[view.tab]) ?? '';
  $('message').hidden = !['draft', 'approval', 'paused'].includes(state.phase);
}

async function refresh() {
  const generation = ++view.generation;
  const changes = await call(repoURL());
  if (generation !== view.generation) return;
  if (!view.id) view.id = changes.find(entry => !['cancelled', 'integrated'].includes(entry.state.phase))?.state.id ?? '';
  const detail = view.id ? await call(repoURL() + '/' + encodeURIComponent(view.id)) : null;
  if (generation !== view.generation) return;
  const changed = detail?.oid !== view.change?.oid;
  const firstRender = $('changes').childElementCount === 0;
  view.change = detail;
  if (changed || firstRender) {
    $('changes').replaceChildren(...changes.map(({ state }) => {
      const row = document.createElement('li');
      row.append(button(state.id, () => {
        view.id = state.id;
        view.tab = 'discussion.md';
        void refresh().catch(report);
      }, { 'aria-current': String(state.id === view.id), title: phases[state.phase] }));
      return row;
    }));
  }
  $('create').hidden = changes.some(entry => !['cancelled', 'integrated'].includes(entry.state.phase));
  $('empty').hidden = Boolean(detail);
  $('detail').hidden = !detail;
  if (detail && changed) render(detail);
}

const report = error => { $('notice').textContent = error.message; };
$('repos').addEventListener('change', () => {
  view.repo = $('repos').value;
  view.id = '';
  view.change = null;
  $('changes').replaceChildren();
  $('notice').textContent = '';
  void refresh().catch(report);
});
$('create').addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  if (await act('create', data.get('id'), data.get('message'))) $('create').reset();
});
$('message').addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  if (await act('message', view.id, data.get('message'))) $('message').reset();
});

try {
  const repos = await call('/api/repos');
  $('repos').replaceChildren(...repos.map(repo => new Option(repo.id, repo.id)));
  view.repo = $('repos').value;
  await refresh();
  setInterval(() => { if (!view.pending && !document.hidden) void refresh().catch(report); }, 2000);
} catch (error) { report(error); }
