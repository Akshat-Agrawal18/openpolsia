/* OpenPolsia dashboard: no framework, no build step, polls the local API. */
(function () {
  'use strict';

  var csrf = document.querySelector('meta[name="csrf-token"]').content;
  var view = document.getElementById('view');
  var navEl = document.getElementById('nav');
  var toastEl = document.getElementById('toast');

  var PANELS = [
    { id: 'overview', label: 'Overview' },
    { id: 'activity', label: 'Activity' },
    { id: 'tasks', label: 'Tasks' },
    { id: 'approvals', label: 'Approvals' },
    { id: 'integrations', label: 'Integrations' },
    { id: 'sites', label: 'Sites' },
    { id: 'logs', label: 'Logs' },
    { id: 'settings', label: 'Settings' },
  ];

  var current = { data: null, panel: 'overview', logs: null, idea: '', signature: '', busy: false };

  /* ---------- tiny DOM helpers (no innerHTML with model output) ---------- */
  function h(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === null || value === undefined || value === false) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key.slice(0, 2) === 'on' && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? '' : String(value));
      });
    }
    for (var i = 2; i < arguments.length; i++) append(node, arguments[i]);
    return node;
  }

  function append(node, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) { child.forEach(function (inner) { append(node, inner); }); return; }
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }

  function pill(text, tone) {
    return h('span', { class: 'pill' + (tone ? ' ' + tone : ''), text: text });
  }

  function relTime(iso) {
    if (!iso) return '-';
    var ms = Date.now() - new Date(iso).getTime();
    if (ms < 1000) return 'now';
    if (ms < 60000) return Math.floor(ms / 1000) + 's ago';
    if (ms < 3600000) return Math.floor(ms / 60000) + 'm ago';
    if (ms < 86400000) return Math.floor(ms / 3600000) + 'h ago';
    return Math.floor(ms / 86400000) + 'd ago';
  }

  function clock(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return d.toISOString().slice(11, 19);
  }

  function fmtBytes(bytes) {
    if (!bytes) return '0 MB';
    if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
    return Math.round(bytes / 1048576) + ' MB';
  }

  function toast(message, isError) {
    toastEl.textContent = message;
    toastEl.className = 'toast show' + (isError ? ' err' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { toastEl.className = 'toast'; }, 4200);
  }

  async function api(path, options) {
    var response = await fetch(path, options);
    var data = null;
    try { data = await response.json(); } catch (err) { data = null; }
    if (!response.ok) throw new Error((data && (data.message || data.error)) || 'HTTP ' + response.status);
    return data;
  }

  function post(path, body) {
    return api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify(body || {}),
    });
  }

  function act(promise, okMessage) {
    current.busy = true;
    promise
      .then(function () { if (okMessage) toast(okMessage, false); return load(); })
      .catch(function (error) { toast(error.message, true); })
      .finally(function () { current.busy = false; });
  }

  /* ---------- data ---------- */
  async function load() {
    try {
      var data = await api('/api/state', { headers: { accept: 'application/json' } });
      current.data = data;
      render();
    } catch (error) {
      toast('Cannot reach the OpenPolsia API: ' + error.message, true);
    }
  }

  /* ---------- shell ---------- */
  function renderNav(data) {
    var pending = data && data.approvals ? data.approvals.pendingCount : 0;
    navEl.replaceChildren();
    PANELS.forEach(function (panel) {
      var button = h('button', {
        class: 'nav-item' + (current.panel === panel.id ? ' active' : ''),
        type: 'button',
        onclick: function () {
          current.panel = panel.id;
          if (location.hash !== '#' + panel.id) location.hash = panel.id;
          render();
        },
      }, h('span', { text: panel.label }));
      if (panel.id === 'approvals' && pending > 0) button.append(h('span', { class: 'badge', text: String(pending) }));
      navEl.append(button);
    });
  }

  function renderHeader(data) {
    var company = data.company;
    document.getElementById('companyTitle').textContent = company ? company.name : 'OpenPolsia';
    document.getElementById('companyMission').textContent = company
      ? company.mission
      : 'Describe an idea once. The company plans, builds, markets and reports.';
    document.getElementById('companyMini').textContent = company
      ? company.name + ' - ' + (data.goal ? data.goal.title : 'no open goal')
      : 'No company yet';
    document.getElementById('brandSub').textContent = data.app.model.mode === 'mock' ? 'offline mock mode' : 'local company OS';

    var stats = document.getElementById('topstats');
    stats.replaceChildren();

    var watchdog = data.resources.watchdog;
    var tone = watchdog.state === 'ok' ? 'ok' : watchdog.state === 'throttled' ? 'warn' : 'bad';
    stats.append(statCard('AGENTS', data.agents.inFlight + ' / ' + data.agents.concurrency, watchdog.state === 'ok' ? 'mono' : 'mono'));
    stats.append(h('div', { class: 'stat' },
      h('div', { class: 'stat-label', text: 'WATCHDOG' }),
      h('div', { class: 'stat-value' }, pill(watchdog.state, tone))));
    var quiet = data.app.model.quietHours || { blocked: false, enabled: false };
    if (quiet.blocked) {
      stats.append(h('div', { class: 'stat', title: 'Quiet hours: ' + (quiet.description || '') },
        h('div', { class: 'stat-label', text: 'MODEL' }),
        h('div', { class: 'stat-value' }, pill('paused by clock', 'warn'))));
    } else {
      stats.append(statCard('MODEL', data.app.model.mode === 'mock' ? 'mock (offline)' : 'deepseek', 'mono'));
    }
    var rss = data.resources.sample ? data.resources.sample.rssBytes : 0;
    stats.append(statCard('RAM', fmtBytes(rss) + ' / ' + fmtBytes(data.resources.budget.effectiveBytes), 'mono'));
  }

  function statCard(label, value, cls) {
    return h('div', { class: 'stat' },
      h('div', { class: 'stat-label', text: label }),
      h('div', { class: 'stat-value ' + (cls || ''), text: value }));
  }

  /* ---------- panels ---------- */
  function utcClock(iso) {
    var d = new Date(iso);
    return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ' UTC';
  }

  function panelOverview(data) {
    if (!data.company) return hero();
    var nodes = [];

    var quiet = data.app.model.quietHours;
    if (quiet && quiet.blocked) {
      nodes.push(h('div', { class: 'card flat' },
        h('div', { class: 'row' },
          pill('MODEL PAUSED BY CLOCK', 'warn'),
          h('span', { class: 'small muted', text:
            'DeepSeek calls are disabled until ' + utcClock(quiet.resumesAt) +
            ' (quiet hours ' + quiet.description + '). Queued work and approvals stay put and resume automatically.' }))));
    }

    if (data.app.model.mode === 'mock') {
      nodes.push(h('div', { class: 'card flat' },
        h('div', { class: 'spread' },
          h('div', { class: 'row' }, pill('OFFLINE MOCK MODEL', 'warn'),
            h('span', { class: 'small muted', text: 'No DEEPSEEK_API_KEY set. Plans and copy come from deterministic templates, not a model. Add your key to .env for real work.' })))));
    }

    // Current goal
    var goal = data.goal;
    if (goal) {
      var target = goal.target === null || goal.target === undefined ? null : Number(goal.target);
      var value = Number(goal.current || 0);
      var pct = target && target > 0 ? Math.min(100, Math.round((value / target) * 100)) : 0;
      var goalCard = h('div', { class: 'card' },
        h('div', { class: 'spread' },
          h('h2', { text: goal.title }),
          pill(goal.status, goal.status === 'open' ? 'info' : 'ok')),
        h('p', { class: 'card-sub', text: goal.description }),
        target !== null ? h('div', null,
          h('div', { class: 'bar-label' }, h('span', { text: goal.metric || 'progress' }), h('span', { text: value + ' / ' + target })),
          h('div', { class: 'bar' }, h('span', { style: 'width:' + pct + '%' }))) : null,
        goal.milestones && goal.milestones.length
          ? h('div', { class: 'stack mt' }, goal.milestones.map(function (milestone) {
              return h('div', { class: 'row small' },
                h('span', { class: 'level-dot ' + (milestone.status === 'done' ? 'info' : ''), style: 'opacity:' + (milestone.status === 'done' ? 1 : 0.35) }),
                h('span', { class: milestone.status === 'done' ? 'muted' : '', text: milestone.title }));
            }))
          : null);
      nodes.push(goalCard);
    }

    var grid = h('div', { class: 'grid two' });

    // Plan
    if (data.plan) {
      var doc = data.plan.document || {};
      grid.append(h('div', { class: 'card' },
        h('div', { class: 'spread' }, h('h2', { text: 'Company plan' }), pill('v' + data.plan.version, 'info')),
        h('p', { class: 'card-sub', text: data.plan.rationale || '' }),
        kvRows([
          ['Positioning', doc.positioning || '-'],
          ['Product', doc.product || '-'],
          ['Market', doc.market || '-'],
        ])));
    }

    // Goals
    grid.append(h('div', { class: 'card' },
      h('h2', { text: 'Goals' }),
      h('p', { class: 'card-sub', text: 'Met goals close automatically and the CEO sets the next one.' }),
      h('div', { class: 'stack' }, data.goals.length === 0
        ? h('span', { class: 'muted small', text: 'No goals yet.' })
        : data.goals.map(function (goal) {
            return h('div', { class: 'spread' },
              h('span', { class: 'small', text: '#' + goal.seq + ' ' + goal.title }),
              pill(goal.status, goal.status === 'met' ? 'ok' : goal.status === 'open' ? 'info' : ''));
          }))));

    nodes.push(grid);

    // Metrics
    if (data.metrics && data.metrics.length) {
      nodes.push(h('div', { class: 'grid four' }, data.metrics.map(function (metric) {
        return h('div', { class: 'card flat' },
          h('div', { class: 'stat-label', text: metric.name }),
          h('div', { class: 'stat-value', text: String(metric.value) }),
          h('div', { class: 'small muted', text: relTime(metric.at) }));
      })));
    }

    // Agents + memory
    var lower = h('div', { class: 'grid two' });
    lower.append(h('div', { class: 'card' },
      h('div', { class: 'spread' }, h('h2', { text: 'Recent agent runs' }), pill(data.agents.inFlight + ' live', data.agents.inFlight ? 'info' : '')),
      h('div', { class: 'stack' }, data.agents.runs.length === 0
        ? h('span', { class: 'muted small', text: 'No runs yet.' })
        : data.agents.runs.slice(0, 8).map(function (run) {
            return h('div', { class: 'spread small' },
              h('span', null,
                h('span', { class: 'mono muted', text: run.agent }),
                '  ',
                h('span', { text: run.status })),
              h('span', { class: 'mono muted', text: run.steps + ' steps, ' + (run.tokens_in + run.tokens_out) + ' tok, ' + relTime(run.started_at) }));
          }))));

    lower.append(h('div', { class: 'card' },
      h('h2', { text: 'Company memory' }),
      h('p', { class: 'card-sub', text: 'Durable notes the agents wrote for each other.' }),
      h('div', { class: 'stack' }, (!data.notes || data.notes.length === 0)
        ? h('span', { class: 'muted small', text: 'Nothing remembered yet.' })
        : data.notes.slice(0, 8).map(function (note) {
            return h('div', { class: 'small' },
              pill(note.kind, ''), ' ', h('span', { text: note.text }));
          }))));
    nodes.push(lower);

    // Resource detail
    nodes.push(resourceCard(data));
    return nodes;
  }

  function hero() {
    var textarea = h('textarea', {
      class: 'idea-box',
      placeholder: 'A tool that turns hand-written lecture notes into spaced-repetition flashcards for students',
      oninput: function (event) { current.idea = event.target.value; },
    });
    textarea.value = current.idea;
    var button = h('button', {
      class: 'btn primary',
      type: 'button',
      onclick: function () {
        var idea = textarea.value.trim();
        if (idea.length < 10) { toast('Write at least a sentence about the idea.', true); return; }
        button.disabled = true;
        act(post('/api/company', { idea: idea }), 'Company created. The CEO is planning.');
      },
    }, 'Start the company');
    return h('div', { class: 'hero' },
      h('h2', { text: 'One idea. Then it runs.' }),
      h('p', { text: 'Describe the business in plain English. A CEO agent turns it into a plan with goals, then engineer, marketer, ops and analyst agents execute it. Spending always stops for your approval.' }),
      textarea,
      h('div', { class: 'row' }, button,
        h('span', { class: 'small muted', text: 'Everything stays on this laptop. Nothing is posted or emailed unless you connect an account.' })));
  }

  function kvRows(rows) {
    return h('dl', { class: 'kv' }, rows.map(function (row) {
      return [h('dt', { text: row[0] }), h('dd', { text: row[1] })];
    }));
  }

  function resourceCard(data) {
    var sample = data.resources.sample;
    var budget = data.resources.budget;
    var rss = sample ? sample.rssBytes : 0;
    var pct = budget.effectiveBytes ? Math.round((rss / budget.effectiveBytes) * 100) : 0;
    return h('div', { class: 'card' },
      h('div', { class: 'spread' }, h('h2', { text: 'Resources' }),
        pill(data.resources.watchdog.state, data.resources.watchdog.state === 'ok' ? 'ok' : 'warn')),
      h('div', { class: 'grid three mt' },
        h('div', null,
          h('div', { class: 'bar-label' }, h('span', { text: 'process RAM' }), h('span', { text: pct + '% of budget' })),
          h('div', { class: 'bar' + (pct > 90 ? ' warn' : '') }, h('span', { style: 'width:' + Math.min(100, pct) + '%' })),
          h('div', { class: 'small muted mt', text: fmtBytes(rss) + ' of ' + fmtBytes(budget.effectiveBytes) + ' allowed' })),
        h('div', null,
          h('div', { class: 'stat-label', text: 'free system RAM' }),
          h('div', { class: 'stat-value', text: sample ? fmtBytes(sample.systemFreeBytes) : '-' }),
          h('div', { class: 'small muted', text: 'reserve kept: ' + fmtBytes(budget.effectiveReserveBytes || budget.reserveBytes) })),
        h('div', null,
          h('div', { class: 'stat-label', text: 'CPU / heap cap' }),
          h('div', { class: 'stat-value', text: (sample ? sample.cpuPercent : 0) + '% / ' + budget.heapLimitMb + ' MB' }),
          h('div', { class: 'small muted', text: 'concurrency ' + data.agents.concurrency }))),
      data.resources.watchdog.reasons.length
        ? h('div', { class: 'small mt', style: 'color:var(--warn)', text: 'Holding back: ' + data.resources.watchdog.reasons.join('; ') })
        : null);
  }

  function panelActivity(data) {
    var feed = h('div', { class: 'card' },
      h('div', { class: 'spread' }, h('h2', { text: 'Activity feed' }),
        h('span', { class: 'small muted', text: data.events.length + ' recent events' })),
      h('div', { class: 'feed mt' }, data.events.length === 0
        ? h('div', { class: 'muted small', text: 'Nothing has happened yet.' })
        : data.events.map(function (event) {
            return h('div', { class: 'event' },
              h('div', { class: 'event-time', text: clock(event.at) }),
              h('div', { class: 'event-body' },
                h('div', { class: 'event-head' },
                  h('span', { class: 'level-dot ' + event.level }),
                  h('span', { class: 'event-type', text: event.type }),
                  event.agent ? pill(event.agent, '') : null),
                h('div', { class: 'event-msg', text: event.message })));
          })));
    return [feed];
  }

  function taskCard(task) {
    var actions = h('div', { class: 'task-actions' });
    if (task.status === 'queued' || task.status === 'paused') {
      actions.append(h('button', { class: 'btn small', type: 'button', onclick: function () { act(post('/api/tasks/' + task.id + '/run-now'), 'Task queued now.'); } }, 'Run now'));
    }
    if (task.status === 'queued') {
      actions.append(h('button', { class: 'btn small ghost', type: 'button', onclick: function () { act(post('/api/tasks/' + task.id + '/pause'), 'Task paused.'); } }, 'Pause'));
    }
    if (task.status === 'failed' || task.status === 'cancelled') {
      actions.append(h('button', { class: 'btn small', type: 'button', onclick: function () { act(post('/api/tasks/' + task.id + '/retry'), 'Task retried.'); } }, 'Retry'));
    }
    var result = task.result ? (task.result.summary || task.result.status) : null;
    return h('div', { class: 'task' },
      h('div', { class: 'task-title', text: task.title }),
      h('div', { class: 'task-meta' },
        pill(task.agent, ''),
        task.kind ? h('span', { class: 'mono', text: task.kind }) : null,
        task.attempts > 0 ? h('span', { text: 'try ' + task.attempts + '/' + task.maxAttempts }) : null,
        task.approvalId ? h('span', { class: 'mono', text: 'approval' }) : null),
      task.error ? h('div', { class: 'task-error', text: task.error }) : null,
      result ? h('div', { class: 'task-result', text: result }) : null,
      actions.childElementCount ? actions : null);
  }

  function panelTasks(data) {
    var items = data.tasks.items;
    var groups = [
      { id: 'queued', label: 'Queued' },
      { id: 'running', label: 'Running' },
      { id: 'awaiting_approval', label: 'Awaiting approval' },
      { id: 'paused', label: 'Paused' },
      { id: 'finished', label: 'Finished' },
    ];
    var board = h('div', { class: 'board' }, groups.map(function (group) {
      var tasks = items.filter(function (task) {
        if (group.id === 'finished') return ['done', 'failed', 'cancelled'].indexOf(task.status) !== -1;
        return task.status === group.id;
      });
      return h('div', { class: 'column' },
        h('div', { class: 'column-head' },
          h('span', { class: 'column-title', text: group.label }),
          h('span', { class: 'small muted', text: String(tasks.length) })),
        tasks.slice(0, 12).map(taskCard));
    }));
    return [
      h('div', { class: 'row' },
        pill(data.tasks.counts.queued + ' queued', ''),
        pill(data.tasks.counts.running + ' running', data.tasks.counts.running ? 'info' : ''),
        pill(data.tasks.counts.awaiting_approval + ' awaiting approval', data.tasks.counts.awaiting_approval ? 'warn' : ''),
        pill(data.tasks.counts.done + ' done', 'ok'),
        pill(data.tasks.counts.failed + ' failed', data.tasks.counts.failed ? 'bad' : '')),
      board,
    ];
  }

  function panelApprovals(data) {
    var pending = data.approvals.items.filter(function (item) { return item.status === 'pending'; });
    var decided = data.approvals.items.filter(function (item) { return item.status !== 'pending'; });
    var nodes = [];

    if (pending.length === 0) {
      nodes.push(h('div', { class: 'card empty' }, 'No spending requests waiting. Nothing is bought without your yes.'));
    } else {
      pending.forEach(function (approval) {
        var note = h('input', { class: 'note-input', placeholder: 'Optional note for the audit trail' });
        var approve = h('button', {
          class: 'btn primary', type: 'button',
          onclick: function () { approve.disabled = true; act(post('/api/approvals/' + approval.id + '/approve', { note: note.value }), 'Approved. That task resumes.'); },
        }, 'Approve');
        var reject = h('button', {
          class: 'btn danger', type: 'button',
          onclick: function () { reject.disabled = true; act(post('/api/approvals/' + approval.id + '/reject', { note: note.value }), 'Rejected. The task is cancelled; everything else continues.'); },
        }, 'Reject');
        nodes.push(h('div', { class: 'approval' },
          h('div', { class: 'spread' },
            h('h2', { text: approval.title }),
            h('span', { class: 'cost', text: (approval.costCurrency || 'USD') + ' ' + approval.costAmount + (approval.recurring ? ' / period' : ' one-off') })),
          h('div', { class: 'small muted', text: 'Requested by ' + approval.agent + ' - ' + relTime(approval.requestedAt) + ' - ' + approval.kind }),
          h('dl', { class: 'kv mt' },
            h('dt', { text: 'What' }), h('dd', { text: approval.description }),
            h('dt', { text: 'Cost' }), h('dd', { text: (approval.costCurrency || 'USD') + ' ' + approval.costAmount + (approval.recurring ? ' recurring' : '') }),
            h('dt', { text: 'Free alternatives' }), h('dd', { text: approval.alternatives || '-' })),
          note,
          h('div', { class: 'row mt' }, approve, reject)));
      });
    }

    if (decided.length) {
      nodes.push(h('div', { class: 'card' },
        h('h2', { text: 'Decided' }),
        h('div', { class: 'stack mt' }, decided.map(function (approval) {
          return h('div', { class: 'spread small' },
            h('span', null, approval.title, ' ',
              h('span', { class: 'muted', text: '(' + approval.costCurrency + ' ' + approval.costAmount + ')' })),
            h('span', { class: 'row' },
              pill(approval.status, approval.status === 'approved' ? 'ok' : 'bad'),
              h('span', { class: 'muted', text: relTime(approval.decidedAt) })));
        }))));
    }
    return nodes;
  }

  function copyButton(text) {
    return h('button', {
      class: 'btn small ghost', type: 'button',
      onclick: function () {
        if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { toast('Copied.'); });
      },
    }, 'Copy');
  }

  function integrationCard(item) {
    var tone = item.connected ? 'ok' : item.configured ? 'warn' : 'bad';
    var label = item.connected ? 'connected' : item.configured ? 'ready to connect' : 'needs credentials';

    var actionRow = h('div', { class: 'row mt' });
    if (item.connected) {
      actionRow.append(h('button', {
        class: 'btn small danger', type: 'button',
        onclick: function () { act(post('/api/integrations/' + item.id + '/disconnect'), 'Disconnected ' + item.label + '.'); },
      }, 'Disconnect'));
    } else if (item.configured) {
      actionRow.append(h('button', {
        class: 'btn small primary', type: 'button',
        onclick: function () {
          var win = window.open('', '_blank');
          post('/api/integrations/' + item.id + '/connect').then(function (res) {
            if (win) win.location = res.url; else window.location = res.url;
            toast('Authorize ' + item.label + ' in the new tab.', false);
          }).catch(function (error) { if (win) win.close(); toast(error.message, true); });
        },
      }, 'Connect'));
      if (item.redirectMode === 'manual') {
        var paste = h('input', { class: 'note-input', placeholder: 'Paste the full URL you were redirected to (it contains ?code=...)' });
        var finish = h('button', {
          class: 'btn small', type: 'button',
          onclick: function () {
            finish.disabled = true;
            act(post('/api/integrations/' + item.id + '/complete', { redirectUrl: paste.value }), item.label + ' connected.')
              .finally(function () { finish.disabled = false; });
          },
        }, 'Finish');
        actionRow.append(paste, finish);
      }
    }

    return h('div', { class: 'card' },
      h('div', { class: 'spread' },
        h('h2', { text: item.label }),
        pill(label, tone)),
      item.connected
        ? h('div', { class: 'small muted', text: 'Account: ' + (item.account || 'connected') + (item.expiresAt ? ' - token expires ' + new Date(item.expiresAt).toLocaleString() : '') })
        : h('div', { class: 'small muted', text: item.configured ? 'Credentials found. Authorize the account to start using it.' : 'Add ' + item.missing.join(', ') + ' to .env, then restart.' }),
      h('div', { class: 'row mt' },
        h('span', { class: 'small muted', text: 'Redirect URI' }),
        h('span', { class: 'mono small', text: item.redirectUri, style: 'overflow-wrap:anywhere' }),
        copyButton(item.redirectUri)),
      h('div', { class: 'small muted', style: 'margin-top:6px', text: 'Register this exact URI in ' + item.label + '\u0027s console. ' + (item.redirectMode === 'manual' ? 'This provider requires HTTPS, so use your HTTPS redirect and paste the result back here.' : 'The callback lands on this app.') }),
      actionRow,
      h('details', { class: 'mt' },
        h('summary', { class: 'small', text: 'Setup steps (' + item.setupSteps.length + ')' }),
        h('ol', { class: 'small muted', style: 'padding-left:18px;margin:8px 0 0' },
          item.setupSteps.map(function (step) { return h('li', { text: step }); }))),
      h('details', {},
        h('summary', { class: 'small', text: 'Scopes and caveats' }),
        h('div', { class: 'small mono muted', style: 'margin:8px 0;overflow-wrap:anywhere', text: item.scopes.join(' ') }),
        h('ul', { class: 'small muted', style: 'padding-left:18px;margin:0' },
          item.caveats.map(function (caveat) { return h('li', { text: caveat }); }))),
      h('div', { class: 'row mt' },
        h('a', { class: 'small', href: item.docsUrl, target: '_blank', rel: 'noreferrer', style: 'color:var(--accent)', text: 'Open the developer console' })));
  }

  function panelIntegrations(data) {
    var integrations = data.integrations || [];
    return [
      h('div', { class: 'card flat' },
        h('div', { class: 'row' },
          pill('LOCAL AND PRIVATE', 'info'),
          h('span', { class: 'small muted', text: 'OAuth runs on this laptop; tokens are encrypted under data/secrets/ and never leave the machine. Nothing is posted, sent or read until you connect an account.' }))),
      h('div', { class: 'grid two' }, integrations.map(integrationCard)),
    ];
  }

  function panelSites(data) {
    var nodes = [];
    var sites = data.sites || [];
    if (sites.length === 0) {
      nodes.push(h('div', { class: 'card empty' },
        'No product site yet. The Engineer builds one when the current goal calls for it.'));
    } else {
      nodes.push(h('div', { class: 'grid two' }, sites.map(function (site) {
        var deployed = site.deployment;
        return h('div', { class: 'card' },
          h('div', { class: 'spread' },
            h('h2', { text: '/' + site.slug + '/' }),
            deployed ? pill(deployed.provider, 'ok') : pill('not deployed', 'warn')),
          h('p', { class: 'card-sub', text: 'index.html ' + Math.round(site.bytes / 1024) + ' KB, updated ' + relTime(site.modifiedAt) }),
          deployed && deployed.url ? h('div', { class: 'small mono muted', text: deployed.url }) : null,
          h('div', { class: 'row mt' },
            h('a', { class: 'btn small primary', href: site.url, target: '_blank', rel: 'noreferrer' }, 'Open site')));
      })));
    }

    var content = data.content || [];
    nodes.push(h('div', { class: 'card' },
      h('div', { class: 'spread' }, h('h2', { text: 'Content drafts' }),
        h('span', { class: 'small muted', text: content.length + ' files in workspace/content/' })),
      h('div', { class: 'stack mt' }, content.length === 0
        ? h('span', { class: 'muted small', text: 'Nothing drafted yet.' })
        : content.map(function (file) {
            return h('div', { class: 'spread small' },
              h('span', { class: 'mono', text: file.name }),
              h('span', { class: 'muted', text: Math.round(file.bytes / 1024) + ' KB - ' + relTime(file.modifiedAt) }));
          }))));
    return nodes;
  }

  function panelLogs(data) {
    var nodes = [h('div', { class: 'card' },
      h('div', { class: 'spread' },
        h('div', null, h('h2', { text: 'Logs' }),
          h('div', { class: 'card-sub', text: 'Today\u0027s JSONL application log at logs/app-' + new Date().toISOString().slice(0, 10) + '.log (secrets redacted on write).' })),
        h('button', {
          class: 'btn small', type: 'button',
          onclick: function () {
            api('/api/logs?tail=400').then(function (payload) {
              current.logs = payload.lines;
              render();
            }).catch(function (error) { toast(error.message, true); });
          },
        }, current.logs ? 'Reload' : 'Load logs')))];
    if (current.logs) {
      nodes.push(current.logs.length
        ? h('pre', { class: 'logs', text: current.logs.join('\n') })
        : h('div', { class: 'card empty' }, 'No log entries for today yet.'));
    }
    return nodes;
  }

  function panelSettings(data) {
    var settings = data.settings;
    return [h('div', { class: 'grid two' },
      h('div', { class: 'card' },
        h('h2', { text: 'Runtime' }),
        h('p', { class: 'card-sub', text: 'Configured in .env; restart to change. The watchdog may lower concurrency automatically.' }),
        kvRows([
          ['Version', data.app.version],
          ['Model', data.app.model.label + ' (' + data.app.model.mode + ')'],
          ['Model status', data.app.model.status.detail],
          ['Quiet hours', (data.app.model.quietHours.description || 'disabled')],
          ['Model paused now', data.app.model.quietHours.blocked ? 'yes, until ' + utcClock(data.app.model.quietHours.resumesAt) : 'no'],
          ['Max agents', String(settings.maxConcurrentAgents)],
          ['Tick', settings.tickMs + ' ms'],
          ['Review interval', settings.reviewIntervalHours + ' h'],
          ['Agent step cap', String(settings.maxAgentSteps)],
        ])),
      h('div', { class: 'card' },
        h('h2', { text: 'Hard gates' }),
        h('p', { class: 'card-sub', text: 'These are enforced in code, not by prompt.' }),
        kvRows([
          ['Spending', settings.allowSpend ? 'pre-approved below ceiling' : 'every action needs approval'],
          ['Policy ceiling', 'USD ' + settings.spendHardLimitUsd],
          ['Daily email cap', String(settings.dailyEmailSendCap)],
          ['Daily post cap', String(settings.dailySocialPostCap)],
          ['Watchdog', data.resources.watchdog.state],
          ['Budget', fmtBytes(data.resources.budget.effectiveBytes) + ' (cap ' + fmtBytes(data.resources.budget.capBytes) + ')'],
          ['Reserve', fmtBytes(data.resources.budget.reserveBytes)],
        ])))];
  }

  /* ---------- render ---------- */
  function render() {
    var data = current.data;
    if (!data) return;

    renderNav(data);
    renderHeader(data);

    var signature = [
      current.panel,
      data.app.now.slice(0, 16),
      data.tasks.counts.queued,
      data.tasks.counts.running,
      data.tasks.counts.done,
      data.agents.inFlight,
      data.approvals.pendingCount,
      data.events.length ? data.events[0].id : 0,
      data.tasks.items.map(function (task) { return task.status; }).join(','),
      data.resources.sample ? data.resources.sample.rssBytes : 0,
      data.company ? data.company.name : 'none',
      data.app.model.quietHours ? data.app.model.quietHours.blocked : false,
      (data.integrations || []).map(function (item) { return item.id + ':' + (item.connected ? 1 : 0); }).join(','),
      current.logs ? current.logs.length : -1,
    ].join('|');
    if (signature === current.signature) return;
    current.signature = signature;

    var scrollTop = window.scrollY;
    var content;
    switch (current.panel) {
      case 'activity': content = panelActivity(data); break;
      case 'tasks': content = panelTasks(data); break;
      case 'approvals': content = panelApprovals(data); break;
      case 'integrations': content = panelIntegrations(data); break;
      case 'sites': content = panelSites(data); break;
      case 'logs': content = panelLogs(data); break;
      case 'settings': content = panelSettings(data); break;
      default: content = panelOverview(data);
    }
    view.replaceChildren.apply(view, Array.isArray(content) ? content : [content]);
    window.scrollTo(0, scrollTop);
  }

  /* ---------- boot ---------- */
  function applyHash() {
    var id = location.hash.replace('#', '');
    if (PANELS.some(function (panel) { return panel.id === id; })) {
      current.panel = id;
      current.signature = '';
    }
  }
  window.addEventListener('hashchange', function () { applyHash(); render(); });
  applyHash();

  document.getElementById('tickBtn').addEventListener('click', function () {
    act(post('/api/tick'), 'Supervisor tick dispatched.');
  });

  setInterval(load, 2000);
  load();
})();
