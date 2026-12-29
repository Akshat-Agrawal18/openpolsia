/* OpenPolsia dashboard: no framework, no build step, polls the local API.
 * Made so a young child can use it: one question per screen, big buttons, plain words.
 * Everything technical lives behind "Grown-ups". */
(function () {
  'use strict';

  var h = window.OP.h;
  var icon = window.OP.icon;
  var CREW = window.OP.crew;

  var csrf = document.querySelector('meta[name="csrf-token"]').content;
  var view = document.getElementById('view');
  var tabsEl = document.getElementById('tabs');
  var actionsEl = document.getElementById('topActions');
  var toastEl = document.getElementById('toast');

  var TABS = [
    { id: 'home', label: 'Home', icon: 'home' },
    { id: 'money', label: 'Money', icon: 'coin' },
    { id: 'work', label: 'Our work', icon: 'box' },
    { id: 'connect', label: 'Connect', icon: 'plug' },
  ];
  var SECTIONS = [
    { id: 'jobs', label: 'Jobs' },
    { id: 'diary', label: 'Diary' },
    { id: 'plan', label: 'Plan' },
    { id: 'computer', label: 'This computer' },
    { id: 'logs', label: 'Logs' },
  ];
  /* Old addresses keep working, including the one the OAuth callback page links to. */
  var OLD_HASH = {
    overview: 'home', approvals: 'money', integrations: 'connect', sites: 'work',
    tasks: 'grownups/jobs', activity: 'grownups/diary', logs: 'grownups/logs', settings: 'grownups/computer',
  };

  var EXAMPLES = [
    'A website for my lemonade stand',
    'Flashcards made from school notes',
    'A dog walking club for my street',
  ];

  var DOING = {
    plan: 'making the plan', decompose: 'sharing out the jobs', 'build-site': 'building your website',
    'verify-site': 'checking your website opens', 'write-content': 'writing a post',
    'publish-social': 'sharing a post', review: 'checking how it is going',
    'next-goal': 'choosing the next goal', 'poll-inbox': 'reading your email',
  };

  var state = {
    data: null,
    offline: false,
    brain: null, // null = loading, false = not supported by this server
    route: 'home',
    section: 'jobs',
    logs: null,
    idea: '',
    notes: {},
    pastes: {},
    content: {},
    confirm: null,
    open: {},
    sending: false,
  };

  /* ---------- talking to the app ---------- */
  async function api(path, options) {
    var response = await fetch(path, options);
    var data = null;
    try { data = await response.json(); } catch (err) { data = null; }
    // The app was restarted since this page loaded: fetch a fresh page and token.
    if (response.status === 403 && data && data.error === 'csrf') window.location.reload();
    if (!response.ok) {
      var error = new Error((data && (data.message || data.error)) || 'HTTP ' + response.status);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function send(method, path, body) {
    return api(path, {
      method: method,
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify(body || {}),
    });
  }

  function post(path, body) { return send('POST', path, body); }

  function act(promise, message) {
    return promise
      .then(function () { if (message) toast(message); return load(); })
      .catch(function (error) { toast(error.message, true); render(); });
  }

  function toast(message, isError) {
    toastEl.textContent = message;
    toastEl.className = 'toast show' + (isError ? ' err' : '');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () { toastEl.className = 'toast'; }, 4500);
  }

  async function load() {
    try {
      state.data = await api('/api/state', { headers: { accept: 'application/json' } });
      state.offline = false;
    } catch (error) {
      state.offline = true;
    }
    render();
  }

  async function loadBrain() {
    try {
      state.brain = await api('/api/llm', { headers: { accept: 'application/json' } });
    } catch (error) {
      if (error.status === 404) state.brain = false;
    }
    render();
  }

  function skippedBrain() {
    try { return sessionStorage.getItem('op.skipBrain') === '1'; } catch (err) { return false; }
  }

  function brainContext(firstTime) {
    return {
      brain: state.brain,
      firstTime: firstTime,
      send: send,
      details: details,
      rerender: render,
      saved: function (message) {
        toast(message);
        if (state.route === 'brain') go('home');
        loadBrain();
        load();
      },
    };
  }

  /* ---------- words ---------- */
  function member(agent) {
    for (var i = 0; i < CREW.length; i++) if (CREW[i].agent === agent) return CREW[i];
    return { agent: agent, name: agent || 'Team', tone: 'boss' };
  }

  function ago(iso) {
    if (!iso) return '';
    var minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes === 1) return '1 minute ago';
    if (minutes < 60) return minutes + ' minutes ago';
    var hours = Math.floor(minutes / 60);
    if (hours < 24) return hours === 1 ? '1 hour ago' : hours + ' hours ago';
    var days = Math.floor(hours / 24);
    return days === 1 ? 'yesterday' : days + ' days ago';
  }

  function clockTime(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function money(amount, currency) {
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD', minimumFractionDigits: amount % 1 ? 2 : 0 }).format(amount);
    } catch (err) {
      return (currency || 'USD') + ' ' + amount;
    }
  }

  function words(name) { return String(name || '').replace(/[_-]+/g, ' '); }

  function bytes(value) {
    if (!value) return '0 MB';
    if (value >= 1073741824) return (value / 1073741824).toFixed(2) + ' GB';
    return Math.round(value / 1048576) + ' MB';
  }

  function webLink(url) { return /^https?:\/\//i.test(url || ''); }

  function story(event) {
    var who = member(event.agent).name;
    switch (event.type) {
      case 'company.created': return 'You started the company.';
      case 'plan.created': return 'Boss made a plan.';
      case 'tasks.created': return 'Boss shared out the jobs.';
      case 'site.built': return 'Builder made your website.';
      case 'site.verified': return 'Builder checked that your website opens.';
      case 'site.deployed': return 'Your website was put online.';
      case 'content.drafted': return 'Writer wrote something new.';
      case 'social.posted': return 'Writer shared a post.';
      case 'email.sent': return 'Mail helper answered an email.';
      case 'goal.created': return 'Your team chose a new goal.';
      case 'goal.met': return 'You reached a goal!';
      case 'llm.switched': return 'Your team got a new brain.';
      case 'money.gated': return 'Your team stopped to ask you about money.';
      case 'approval.approved': return 'You said yes to spending.';
      case 'approval.rejected': return 'You said no to spending.';
      case 'task.done': return who + ' finished a job.';
      default: return '';
    }
  }

  /* ---------- small pieces ---------- */
  function details(id, children) {
    var node = h('details', { id: id, open: state.open[id] ? true : false }, children);
    node.addEventListener('toggle', function () { state.open[id] = node.open; });
    return node;
  }

  function speakButton(text) {
    if (!('speechSynthesis' in window)) return null;
    return h('button', {
      type: 'button', class: 'speak', 'aria-label': 'Read this to me', title: 'Read this to me',
      onclick: function () {
        // Only voices that run on this computer, so no words leave the machine.
        var voices = window.speechSynthesis.getVoices().filter(function (v) { return v.localService; });
        if (!voices.length) { toast('This computer has no reading voice.', true); return; }
        var speech = new SpeechSynthesisUtterance(text);
        var lang = (navigator.language || 'en').slice(0, 2);
        speech.voice = voices.filter(function (v) { return v.lang.slice(0, 2) === lang; })[0] || voices[0];
        speech.rate = 0.9;
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(speech);
      },
    }, icon('speaker', 26));
  }

  function headline(text, sub) {
    return h('div', { class: 'headline' },
      h('div', null, h('h1', { text: text }), sub ? h('p', { class: 'lead', text: sub }) : null),
      speakButton(sub ? text + ' ' + sub : text));
  }

  function btn(label, onclick, cls, attrs) {
    var all = { type: 'button', class: 'btn' + (cls ? ' ' + cls : ''), onclick: onclick };
    Object.keys(attrs || {}).forEach(function (key) { all[key] = attrs[key]; });
    return h('button', all, label);
  }

  function empty(text) { return h('p', { class: 'empty', text: text }); }

  function stage(states, bubble) {
    return h('div', { class: 'stage' }, CREW.map(function (person) {
      var pose = states[person.agent] || 'idle';
      var label = { work: 'working', ask: 'has a question', sleep: 'resting', stuck: 'stuck', idle: 'waiting' }[pose];
      return h('div', { class: 'seat is-' + pose, title: person.name + ' ' + person.job, role: 'img', 'aria-label': person.name + ', ' + label },
        bubble && bubble.agent === person.agent ? h('span', { class: 'bubble', text: bubble.text }) : null,
        pose === 'ask' ? h('span', { class: 'flag', text: '?' }) : null,
        pose === 'sleep' ? h('span', { class: 'zzz', text: 'z z' }) : null,
        window.OP.character(person, pose),
        h('span', { class: 'seat-name', text: person.name }));
    }));
  }

  /* ---------- what is going on ---------- */
  function situation(data) {
    var tasks = data.tasks.items;
    var quiet = data.app.model.quietHours || {};
    var watchdog = data.resources.watchdog;
    var running = tasks.filter(function (t) { return t.status === 'running'; });
    var waiting = tasks.filter(function (t) { return t.status === 'awaiting_approval'; });
    var failed = tasks.filter(function (t) { return t.status === 'failed'; });
    var queued = tasks.filter(function (t) { return t.status === 'queued'; });
    var poses = {};
    var bubble = null;

    if (quiet.blocked) CREW.forEach(function (p) { poses[p.agent] = 'sleep'; });
    failed.forEach(function (t) { poses[t.agent] = 'stuck'; });
    waiting.forEach(function (t) { poses[t.agent] = 'ask'; });
    data.approvals.items.forEach(function (a) { if (a.status === 'pending') poses[a.agent] = 'ask'; });
    running.forEach(function (t) { poses[t.agent] = 'work'; });
    if (running[0]) bubble = { agent: running[0].agent, text: DOING[running[0].kind] || 'busy' };

    var title;
    var sub = '';
    if (data.approvals.pendingCount > 0) {
      title = 'We need to ask you about money.';
      sub = 'Nothing is bought until you say yes.';
    } else if (running.length) {
      var t = running[0];
      title = 'Your ' + member(t.agent).name + ' is ' + (DOING[t.kind] || 'busy') + '.';
      sub = 'You can watch, or come back later.';
    } else if (quiet.blocked) {
      title = 'Your team is napping until ' + clockTime(quiet.resumesAt) + '.';
      sub = 'Thinking costs less later, so they wait.';
    } else if (watchdog.state !== 'ok') {
      title = 'Your team is taking a short rest.';
      sub = 'This keeps your computer fast. They start again by themselves.';
    } else if (queued.length) {
      title = 'Your team is getting ready.';
      sub = 'The next job starts soon.';
    } else if (failed.length) {
      title = 'One job got stuck.';
      sub = 'Tap Try again.';
    } else {
      title = 'All done for now.';
      sub = 'Your team will look again later.';
    }
    return { title: title, sub: sub, poses: poses, bubble: bubble, failed: failed };
  }

  /* ---------- counting users ---------- */
  var COUNT_WORDS = 'Once a day this app sends a random number so its maker can count users. Nothing else.';
  function setCount(on) {
    act(post('/api/count', { on: on }), on ? 'Thank you.' : 'Counting is off.');
  }
  function countNotice(data) {
    if (!data.count || data.count.seen || data.count.blocked) return null;
    return h('div', { class: 'notice' }, h('p', { text: COUNT_WORDS }),
      h('div', { class: 'actions' }, btn('OK', function () { setCount(true); }, 'small'), btn('Turn it off', function () { setCount(false); }, 'small plain')));
  }

  /* ---------- home ---------- */
  function screenHome(data) {
    if (!data.company) return screenStart(data);
    var now = situation(data);
    var nodes = [headline(now.title, now.sub), stage(now.poses, now.bubble)];

    if (data.app.model.mode === 'mock') {
      nodes.push(h('div', { class: 'notice' },
        h('p', { text: 'Your team is using a pretend brain, so the writing is made up from a pattern.' }),
        btn('Pick a real brain', function () { go('brain'); }, 'primary')));
    }

    var pending = data.approvals.items.filter(function (a) { return a.status === 'pending'; });
    if (pending.length) nodes.push(moneyCard(pending[0], pending.length));

    now.failed.slice(0, 1).forEach(function (task) {
      nodes.push(h('div', { class: 'notice bad', 'data-id': task.id },
        h('div', null,
          h('p', { text: member(task.agent).name + ' got stuck on: ' + task.title }),
          details('why-' + task.id, [h('summary', { text: 'What went wrong' }), h('p', { class: 'quiet', text: task.error || 'No reason was written down.' })])),
        btn('Try again', function () { act(post('/api/tasks/' + task.id + '/retry'), 'Trying again.'); }, 'primary')));
    });

    var shortcuts = [];
    var site = (data.sites || [])[0];
    if (site) shortcuts.push(h('a', { class: 'btn primary big', href: site.url, target: '_blank', rel: 'noreferrer' }, icon('globe'), 'See my website'));
    shortcuts.push(btn([icon('box'), 'See our work'], function () { go('work'); }, 'big'));
    nodes.push(h('div', { class: 'actions' }, shortcuts));

    if (data.goals.length) nodes.push(goalPath(data));

    var stories = data.events.map(function (event) { return { event: event, text: story(event) }; })
      .filter(function (item) { return item.text; })
      .filter(function (item, i, all) { return !i || item.text !== all[i - 1].text; })
      .slice(0, 4);
    if (stories.length) {
      nodes.push(h('section', { class: 'block' },
        h('h2', { text: 'What just happened' }),
        h('ul', { class: 'stories' }, stories.map(function (item) {
          return h('li', null,
            h('span', { class: 'dot tone-' + member(item.event.agent).tone, 'aria-hidden': 'true' }),
            h('span', { class: 'grow', text: item.text }),
            h('span', { class: 'quiet', text: ago(item.event.at) }));
        }))));
    }
    return nodes;
  }

  function screenStart(data) {
    var brain = state.brain;
    var current = (brain && brain.current) || {};
    // A fresh install has no key yet. Someone who chose the pretend brain is not asked again.
    var needsBrain = brain && !skippedBrain() && !current.ready && current.provider !== 'mock';
    if (needsBrain) {
      return window.OP.brainScreen(brainContext(true)).concat(
        btn('Skip, just let me look around', function () {
          try { sessionStorage.setItem('op.skipBrain', '1'); } catch (err) { /* private mode */ }
          window.OP.brainReset();
          render();
        }, 'plain'));
    }

    var box = h('textarea', { id: 'idea', class: 'field idea', rows: 3, maxlength: 2000, placeholder: 'Type it here', 'aria-label': 'Your idea' });
    box.value = state.idea;
    box.addEventListener('input', function () { state.idea = box.value; });
    return [
      headline('What should your team make?', 'Say it in your own words.'),
      stage({}, null),
      box,
      h('div', { class: 'chips' }, h('span', { class: 'quiet', text: 'Or tap one:' }), EXAMPLES.map(function (example) {
        return btn(example, function () { state.idea = example; render(); document.getElementById('idea').focus(); }, 'chip');
      })),
      h('div', { class: 'actions' }, btn([icon('play'), 'Start the company'], function () {
        var idea = state.idea.trim();
        if (idea.length < 10) { toast('Tell us a little more, a whole sentence.', true); document.getElementById('idea').focus(); return; }
        if (state.sending) return;
        state.sending = true;
        act(post('/api/company', { idea: idea }), 'Your team is on it.').finally(function () { state.sending = false; });
      }, 'primary big')),
      h('p', { class: 'quiet', text: 'Nothing is bought unless you say yes. Nothing is posted or emailed until you connect an account.' }),
      data.app.model.mode === 'mock'
        ? h('p', { class: 'quiet' }, 'Using a pretend brain. ', h('a', { href: '#brain', text: 'Pick a real one' }))
        : null,
    ];
  }

  function goalPath(data) {
    var goals = data.goals.slice(-4);
    var current = data.goal;
    var progress = null;
    if (current && current.target) {
      var done = Number(current.current || 0);
      var target = Number(current.target);
      progress = h('div', { class: 'progress' },
        h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': target, 'aria-valuenow': done, 'aria-label': current.title },
          h('span', { style: 'width:' + Math.min(100, Math.round((done / target) * 100)) + '%' })),
        h('span', { class: 'quiet', text: done + ' of ' + target }));
    }
    return h('section', { class: 'block' },
      h('h2', { text: 'Your goals' }),
      h('ol', { class: 'path' }, goals.map(function (goal) {
        var isNow = current && goal.id === current.id;
        return h('li', { class: goal.status === 'met' ? 'met' : isNow ? 'now' : '' },
          h('span', { class: 'stone', 'aria-hidden': 'true' }, goal.status === 'met' ? icon('check', 20) : String(goal.seq)),
          h('div', { class: 'grow' },
            h('strong', { text: goal.title }),
            h('span', { class: 'sr', text: goal.status === 'met' ? ' (done)' : isNow ? ' (working on it)' : '' }),
            isNow ? progress : null));
      })));
  }

  /* ---------- money ---------- */
  function moneyCard(approval, total) {
    var cost = money(approval.costAmount, approval.costCurrency);
    var again = approval.recurring ? ', again and again' : '';
    var who = member(approval.agent).name;
    var confirming = state.confirm === approval.id;
    var note = h('input', { id: 'note-' + approval.id, class: 'field', placeholder: 'You can leave this empty', 'aria-label': 'Note' });
    note.value = state.notes[approval.id] || '';
    note.addEventListener('input', function () { state.notes[approval.id] = note.value; });

    function decide(kind, message) {
      if (state.sending) return;
      state.sending = true;
      state.confirm = null;
      act(post('/api/approvals/' + approval.id + '/' + kind, { note: state.notes[approval.id] || '' }), message)
        .finally(function () { state.sending = false; });
    }

    var buttons = confirming
      ? [
        h('p', { class: 'grow really', role: 'alert', text: 'Really spend ' + cost + again + '?' }),
        btn('Go back', function () { state.confirm = null; render(); }, 'big'),
        btn([icon('check'), 'Yes, I am sure'], function () { decide('approve', 'You said yes. Your team carries on.'); }, 'yes big'),
      ]
      : [
        btn([icon('cross'), 'No, do not spend'], function () { decide('reject', 'You said no. Everything else keeps going.'); }, 'no big'),
        btn([icon('check'), 'Yes, spend ' + cost], function () { state.confirm = approval.id; render(); }, 'yes big'),
      ];

    return h('section', { class: 'ask' },
      h('h2', { text: who + ' wants to spend ' + cost + again }),
      h('p', { class: 'quiet', text: 'Asked ' + ago(approval.requestedAt) + (total > 1 ? '. This is 1 of ' + total + ' money questions.' : '') }),
      h('p', { class: 'ask-title' }, approval.title, ' ', speakButton(who + ' wants to spend ' + cost + again + '. ' + approval.title + '. Say yes or no.')),
      h('p', { text: approval.description }),
      approval.alternatives ? h('p', { class: 'free' }, h('strong', { text: 'Free ways instead: ' }), approval.alternatives) : null,
      h('div', { class: 'actions' }, buttons),
      details('note-box-' + approval.id, [h('summary', { text: 'Add a note' }), note]));
  }

  function screenMoney(data) {
    var pending = data.approvals.items.filter(function (a) { return a.status === 'pending'; });
    var decided = data.approvals.items.filter(function (a) { return a.status !== 'pending'; });
    var nodes = [headline(pending.length ? 'Can your team spend money?' : 'No money questions.', 'Nothing is bought unless you say yes.')];
    pending.forEach(function (approval) { nodes.push(moneyCard(approval, 1)); });
    if (decided.length) {
      nodes.push(h('section', { class: 'block' },
        h('h2', { text: 'What you said before' }),
        h('ul', { class: 'stories' }, decided.map(function (approval) {
          var yes = approval.status === 'approved';
          return h('li', null,
            h('span', { class: 'said ' + (yes ? 'yes' : 'no'), text: yes ? 'Yes' : approval.status === 'rejected' ? 'No' : words(approval.status) }),
            h('span', { class: 'grow', text: approval.title + ' (' + money(approval.costAmount, approval.costCurrency) + ')' }),
            h('span', { class: 'quiet', text: ago(approval.decidedAt) }));
        }))));
    }
    return nodes;
  }

  /* ---------- our work ---------- */
  function screenWork(data) {
    var sites = data.sites || [];
    var content = data.content || [];
    var nodes = [headline(sites.length || content.length ? 'Here is what your team made.' : 'Nothing made yet.',
      sites.length || content.length ? '' : 'Your website and posts will show up here.')];

    sites.forEach(function (site) {
      var deployed = site.deployment;
      var online = deployed && deployed.provider !== 'local' && webLink(deployed.url);
      nodes.push(h('section', { class: 'block' },
        h('h2', { text: 'Your website' }),
        h('div', { class: 'browser' },
          h('div', { class: 'browser-bar', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
          // sandbox="" : the preview can show the page but cannot run anything in it.
          h('iframe', { src: '/sites/' + site.slug + '/', title: 'Preview of your website', sandbox: '', loading: 'lazy', tabindex: '-1' })),
        h('div', { class: 'actions' },
          h('a', { class: 'btn primary big', href: site.url, target: '_blank', rel: 'noreferrer' }, icon('globe'), 'Open my website'),
          online ? h('a', { class: 'btn big', href: deployed.url, target: '_blank', rel: 'noreferrer' }, 'Open it on the internet') : null),
        h('p', { class: 'quiet', text: online ? 'It is on the internet at ' + deployed.url : 'Only this computer can see it right now.' })));
    });

    if (content.length) {
      nodes.push(h('section', { class: 'block' },
        h('h2', { text: 'Writing' }),
        h('ul', { class: 'stories' }, content.map(function (file, index) {
          var text = state.content[file.name];
          return h('li', { class: 'piece', 'data-id': file.name },
            h('span', { class: 'dot tone-writer', 'aria-hidden': 'true' }),
            h('span', { class: 'grow' }, 'Post ' + (content.length - index), h('span', { class: 'quiet', text: ' written ' + ago(file.modifiedAt) })),
            text === undefined
              ? btn('Read it', function () { read(file.name); }, 'small', { 'aria-label': 'Read post ' + (content.length - index) })
              : btn('Close', function () { delete state.content[file.name]; render(); }, 'small', { 'aria-label': 'Close post ' + (content.length - index) }),
            text === undefined ? null : h('pre', { class: 'post', text: text }));
        }))));
    }
    return nodes;
  }

  /* Drafts start with a small header block for the program. People only need the title and the words. */
  function draftText(raw) {
    var match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    if (!match) return raw.trim();
    var title = (match[1].match(/^title:\s*(.*)$/m) || [])[1] || '';
    try { title = JSON.parse(title); } catch (err) { /* keep it as written */ }
    return (title ? title + '\n\n' : '') + raw.slice(match[0].length).trim();
  }

  function read(name) {
    api('/api/content/' + encodeURIComponent(name))
      .then(function (payload) { state.content[name] = draftText(String(payload.text || '')); render(); })
      .catch(function () {
        state.content[name] = 'A grown-up can open it on this computer: workspace/content/' + name;
        render();
      });
  }

  /* ---------- connect ---------- */
  var ACCOUNTS = {
    google: { name: 'Email (Gmail)', icon: 'mail', use: 'Read and answer email.' },
    linkedin: { name: 'LinkedIn', icon: 'bag', use: 'Share posts for work.' },
    meta: { name: 'Facebook and Instagram', icon: 'people', use: 'Share posts on your page.' },
  };

  function connectStart(item, label) {
    var tab = window.open('', '_blank');
    post('/api/integrations/' + item.id + '/connect').then(function (res) {
      if (tab) tab.location = res.url; else window.location = res.url;
      toast('Say yes to ' + label + ' in the new tab.');
    }).catch(function (error) { if (tab) tab.close(); toast(error.message, true); });
  }

  function accountCard(item) {
    var meta = ACCOUNTS[item.id] || { name: item.label, icon: 'plug', use: '' };
    var status = item.connected
      ? 'Connected' + (item.account ? ' as ' + item.account : '')
      : item.configured ? 'Ready. Press Connect.' : 'A grown-up has to set this up first.';
    var main = item.connected
      ? btn('Disconnect', function () { act(post('/api/integrations/' + item.id + '/disconnect'), 'Disconnected ' + meta.name + '.'); }, 'big', { 'aria-label': 'Disconnect ' + meta.name })
      : item.configured
        ? btn('Connect', function () { connectStart(item, meta.name); }, 'primary big', { 'aria-label': 'Connect ' + meta.name })
        : btn(state.open['setup-' + item.id] ? 'Hide' : 'Show how', function () { state.open['setup-' + item.id] = !state.open['setup-' + item.id]; render(); }, 'big', { 'aria-label': 'Set-up steps for ' + meta.name, 'aria-expanded': state.open['setup-' + item.id] ? 'true' : 'false' });

    var paste = null;
    if (!item.connected && item.configured && item.redirectMode === 'manual') {
      var field = h('input', { id: 'paste-' + item.id, class: 'field', placeholder: 'Paste the whole address you landed on', 'aria-label': 'Address you were sent to' });
      field.value = state.pastes[item.id] || '';
      field.addEventListener('input', function () { state.pastes[item.id] = field.value; });
      paste = h('div', { class: 'paste' },
        h('p', { text: 'After you say yes, copy the address at the top of that page and paste it here.' }),
        field,
        btn('Finish', function () {
          act(post('/api/integrations/' + item.id + '/complete', { redirectUrl: state.pastes[item.id] || '' }), meta.name + ' connected.');
        }, 'primary'));
    }

    var expires = item.connected && item.expiresAt ? 'This sign-in lasts until ' + new Date(item.expiresAt).toLocaleDateString() + '.' : '';

    return h('li', { class: 'account' + (item.connected ? ' on' : '') },
      h('span', { class: 'account-icon' }, icon(meta.icon, 30)),
      h('div', { class: 'grow' }, h('h2', { text: meta.name }), h('p', { text: meta.use }),
        h('p', { class: 'status', text: status }), expires ? h('p', { class: 'quiet', text: expires }) : null),
      main,
      paste,
      details('setup-' + item.id, [
        h('summary', { text: 'Grown-up setup' }),
        item.missing && item.missing.length ? h('p', null, 'Put these in the .env file, then restart: ', h('code', { text: item.missing.join(', ') })) : null,
        h('ol', { class: 'steps' }, item.setupSteps.map(function (step) { return h('li', { text: step }); })),
        h('p', null, 'Redirect address to register: ', h('code', { text: item.redirectUri }), ' ',
          btn('Copy', function () {
            if (navigator.clipboard) navigator.clipboard.writeText(item.redirectUri).then(function () { toast('Copied.'); });
          }, 'small', { 'aria-label': 'Copy redirect address for ' + meta.name })),
        h('p', null, h('a', { href: item.docsUrl, target: '_blank', rel: 'noreferrer', text: 'Open the developer site' })),
        h('p', { class: 'quiet' }, 'Permissions asked: ', h('code', { text: item.scopes.join(' ') })),
        h('ul', { class: 'quiet' }, item.caveats.map(function (caveat) { return h('li', { text: caveat }); })),
      ]));
  }

  function screenConnect(data) {
    return [
      headline('Connect your accounts', 'Your team can only email or post after you connect an account.'),
      h('ul', { class: 'accounts' }, (data.integrations || []).map(accountCard)),
      h('p', { class: 'quiet', text: 'Sign-ins are locked and saved on this computer only.' }),
    ];
  }

  /* ---------- grown-ups ---------- */
  function rows(pairs) {
    return h('dl', { class: 'rows' }, pairs.map(function (pair) {
      return [h('dt', { text: pair[0] }), h('dd', { text: pair[1] })];
    }));
  }

  function taskItem(task) {
    var actions = [];
    var id = task.id;
    if (task.status === 'queued' || task.status === 'paused') {
      actions.push(btn('Run now', function () { act(post('/api/tasks/' + id + '/run-now'), 'Starting it.'); }, 'small', { 'aria-label': 'Run now: ' + task.title }));
    }
    if (task.status === 'queued') {
      actions.push(btn('Pause', function () { act(post('/api/tasks/' + id + '/pause'), 'Paused.'); }, 'small', { 'aria-label': 'Pause: ' + task.title }));
    }
    if (task.status === 'failed' || task.status === 'cancelled') {
      actions.push(btn('Try again', function () { act(post('/api/tasks/' + id + '/retry'), 'Trying again.'); }, 'small', { 'aria-label': 'Try again: ' + task.title }));
    }
    var result = task.result ? task.result.summary || task.result.status : '';
    var tag = task.status === 'failed' || task.status === 'cancelled' ? task.status : '';
    return h('li', { class: 'job', 'data-id': task.id },
      h('strong', { text: task.title }),
      h('p', { class: 'quiet', text: member(task.agent).name + (task.attempts > 1 ? ', try ' + task.attempts + ' of ' + task.maxAttempts : '') + (tag ? ', ' + tag : '') }),
      task.error ? h('p', { class: 'problem', text: task.error }) : null,
      result ? h('p', { text: result }) : null,
      actions.length ? h('div', { class: 'actions' }, actions) : null);
  }

  function sectionJobs(data) {
    var groups = [
      ['Needs you', ['awaiting_approval']], ['Working', ['running']], ['Waiting', ['queued']],
      ['Paused', ['paused']], ['Finished', ['done', 'failed', 'cancelled']],
    ];
    return groups.map(function (group) {
      var items = data.tasks.items.filter(function (t) { return group[1].indexOf(t.status) !== -1; });
      if (!items.length) return null;
      return h('section', { class: 'block' },
        h('h2', { text: group[0] + ' (' + items.length + ')' }),
        h('ul', { class: 'jobs' }, items.slice(0, 12).map(taskItem)));
    }).filter(Boolean).concat(data.tasks.items.length ? [] : [empty('No jobs yet.')]);
  }

  function sectionDiary(data) {
    if (!data.events.length) return [empty('Nothing has happened yet.')];
    return [h('ul', { class: 'diary' }, data.events.map(function (event) {
      return h('li', { class: event.level === 'error' ? 'bad' : event.level === 'warn' ? 'warn' : '' },
        h('span', { class: 'quiet', text: clockTime(event.at) }),
        h('span', { class: 'grow' }, event.message,
          h('span', { class: 'quiet', text: ' ' + (event.agent ? member(event.agent).name + ', ' : '') + event.type + (event.level === 'info' ? '' : ', ' + event.level) })));
    }))];
  }

  function sectionPlan(data) {
    if (!data.company) return [empty('No company yet.')];
    var doc = (data.plan && data.plan.document) || {};
    var nodes = [h('section', { class: 'block' },
      h('h2', { text: data.company.name }),
      rows([['Your idea', data.company.idea || data.company.mission || '-'],
        ['Who it is for', doc.market || '-'], ['What you sell', doc.product || '-'], ['Why pick you', doc.positioning || '-'],
        ['Plan number', data.plan ? String(data.plan.version) : '-'], ['Why this plan', (data.plan && data.plan.rationale) || '-']]))];

    if (data.goals.length) {
      nodes.push(h('section', { class: 'block' }, h('h2', { text: 'Goals' }),
        rows(data.goals.map(function (g) { return ['Goal ' + g.seq, g.title + ' (' + words(g.status) + ')']; })),
        data.goal && data.goal.description ? h('p', { text: data.goal.description }) : null,
        data.goal && data.goal.milestones && data.goal.milestones.length
          ? h('ul', { class: 'steps' }, data.goal.milestones.map(function (m) { return h('li', { text: m.title + (m.status === 'done' ? ' (done)' : '') }); }))
          : null));
    }
    if (data.metrics && data.metrics.length) {
      nodes.push(h('section', { class: 'block' }, h('h2', { text: 'Numbers' }),
        rows(data.metrics.map(function (m) { return [words(m.name), m.value + ', ' + ago(m.at)]; }))));
    }
    if (data.notes && data.notes.length) {
      nodes.push(h('section', { class: 'block' }, h('h2', { text: 'What the team remembers' }),
        h('ul', { class: 'steps' }, data.notes.map(function (n) { return h('li', { text: n.kind + ': ' + n.text }); }))));
    }
    if (data.agents.runs.length) {
      nodes.push(h('section', { class: 'block' }, h('h2', { text: 'Recent turns' }),
        rows(data.agents.runs.slice(0, 8).map(function (run) {
          return [member(run.agent).name, words(run.status) + ', ' + run.steps + ' steps, ' + (run.tokens_in + run.tokens_out) + ' tokens, ' + ago(run.started_at)];
        }))));
    }
    return nodes;
  }

  function sectionComputer(data) {
    var sample = data.resources.sample;
    var budget = data.resources.budget;
    var settings = data.settings;
    var model = data.app.model;
    var quiet = model.quietHours || {};
    var used = sample ? sample.rssBytes : 0;
    var percent = budget.effectiveBytes ? Math.min(100, Math.round((used / budget.effectiveBytes) * 100)) : 0;
    return [
      h('section', { class: 'block' },
        h('h2', { text: 'Memory in use' }),
        h('div', { class: 'progress' },
          h('div', { class: 'bar' + (percent > 90 ? ' hot' : ''), role: 'progressbar', 'aria-label': 'Memory in use', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': percent }, h('span', { style: 'width:' + percent + '%' })),
          h('span', { class: 'quiet', text: bytes(used) + ' of ' + bytes(budget.effectiveBytes) })),
        rows([
          ['Free on computer', sample ? bytes(sample.systemFreeBytes) : '-'],
          ['Always kept free', bytes(budget.effectiveReserveBytes || budget.reserveBytes)],
          ['Processor', (sample ? sample.cpuPercent : 0) + '%'],
          ['Watchdog', data.resources.watchdog.state],
          ['Holding back because', data.resources.watchdog.reasons.join('; ') || 'nothing'],
          ['Helpers at once', String(data.agents.concurrency) + ' (most: ' + settings.maxConcurrentAgents + ')'],
        ])),
      h('section', { class: 'block' },
        h('h2', { text: 'Safety rules' }),
        h('p', { class: 'quiet', text: 'These are built into the code, so the AI cannot talk its way past them.' }),
        rows([
          ['Spending', 'every purchase asks you first'],
          ['Most it may ask for', money(settings.spendHardLimitUsd, 'USD')],
          ['Emails a day', 'at most ' + settings.dailyEmailSendCap],
          ['Posts a day', 'at most ' + settings.dailySocialPostCap],
        ])),
      data.count ? h('section', { class: 'block' },
        h('h2', { text: 'Counting users' }),
        h('p', { class: 'quiet', text: COUNT_WORDS }),
        data.count.blocked ? h('p', { text: 'Off, because DO_NOT_TRACK is set on this computer.' })
          : h('div', { class: 'actions' }, btn(data.count.on && data.count.seen ? 'On. Turn it off' : 'Off. Turn it on', function () { setCount(!(data.count.on && data.count.seen)); }))) : null,
      h('section', { class: 'block' },
        h('h2', { text: 'Brain and timing' }),
        rows([
          ['Brain', model.label + (model.model ? ' (' + model.model + ')' : '')],
          ['Brain status', model.status.detail],
          ['Quiet hours', quiet.enabled === false ? 'off' : quiet.description || '-'],
          ['Checks for work every', settings.tickMs / 1000 + ' seconds'],
          ['Looks at the plan every', settings.reviewIntervalHours + ' hours'],
          ['Steps per job', 'at most ' + settings.maxAgentSteps],
          ['Version', data.app.version],
        ]),
        h('div', { class: 'actions' }, btn('Change the brain', function () { go('brain'); }))),
    ];
  }

  function sectionLogs() {
    var nodes = [
      h('p', { class: 'quiet', text: 'Today\u0027s log file, with secrets blanked out.' }),
      h('div', { class: 'actions' }, btn(state.logs ? 'Reload' : 'Load logs', function () {
        api('/api/logs?tail=400').then(function (payload) { state.logs = payload.lines; render(); })
          .catch(function (error) { toast(error.message, true); });
      }, 'primary')),
    ];
    if (state.logs) nodes.push(state.logs.length ? h('pre', { class: 'logs', tabindex: 0, text: state.logs.join('\n') }) : empty('No log lines for today yet.'));
    return nodes;
  }

  function screenGrownups(data) {
    var builders = { jobs: sectionJobs, diary: sectionDiary, plan: sectionPlan, computer: sectionComputer, logs: sectionLogs };
    return [
      h('div', { class: 'headline' }, h('h1', { text: 'Grown-ups' }),
        btn('Do the next step now', function () { act(post('/api/tick'), 'Asked the team to do the next step.'); })),
      h('nav', { class: 'subtabs', 'aria-label': 'Grown-up pages' }, SECTIONS.map(function (section) {
        return h('a', { href: '#grownups/' + section.id, 'aria-current': state.section === section.id ? 'page' : false, text: section.label });
      })),
    ].concat(builders[state.section](data));
  }

  /* ---------- shell ---------- */
  function renderShell(data) {
    var pending = data && data.approvals ? data.approvals.pendingCount : 0;
    var tabs = TABS.map(function (tab) {
      var on = state.route === tab.id;
      return h('a', { href: '#' + tab.id, class: 'tab', 'aria-current': on ? 'page' : false },
        icon(tab.icon, 26), h('span', { text: tab.label }),
        tab.id === 'money' && pending > 0 ? h('span', { class: 'badge' }, String(pending), h('span', { class: 'sr', text: ' waiting' })) : null);
    });
    var mode = data && data.app.model;
    var actions = [
      h('a', { href: '#brain', class: 'pillbtn', 'aria-current': state.route === 'brain' ? 'page' : false, title: 'Change the brain' },
        icon('spark', 20), h('span', { class: 'pill-text', text: mode ? (mode.mode === 'mock' ? 'Pretend brain' : mode.label) : 'Brain' })),
      h('a', { href: '#grownups', class: 'pillbtn', 'aria-current': state.route === 'grownups' ? 'page' : false },
        icon('door', 20), h('span', { class: 'pill-text', text: 'Grown-ups' })),
    ];
    swap(tabsEl, tabs);
    swap(actionsEl, actions);
    var name = data && data.company ? data.company.name : 'OpenPolsia';
    var brand = document.getElementById('brandName');
    if (brand.textContent !== name) brand.textContent = name;
    var title = name === 'OpenPolsia' ? name : name + ' - OpenPolsia';
    if (document.title !== title) document.title = title;
  }

  /* Only touch the page when something visibly changed, and keep the person's place.
     Anything a button acts on must show up in the markup (a data-id is enough). */
  var shown = new WeakMap();
  function swap(container, children) {
    var next = document.createElement('div');
    children.forEach(function (child) { if (child) next.append(child); });
    if (next.innerHTML === shown.get(container)) return;
    var active = container.contains(document.activeElement) ? document.activeElement : null;
    var id = active && active.id;
    var label = active && (active.getAttribute('aria-label') || active.textContent);
    var tag = active && active.tagName;
    var caret = active && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    var html = next.innerHTML;
    container.replaceChildren.apply(container, Array.prototype.slice.call(next.childNodes));
    shown.set(container, html);
    if (!active) return;
    var again = id ? document.getElementById(id) : Array.prototype.filter.call(container.querySelectorAll(tag), function (node) {
      return (node.getAttribute('aria-label') || node.textContent) === label;
    })[0];
    if (!again) return;
    again.focus({ preventScroll: true });
    if (caret) try { again.setSelectionRange(caret[0], caret[1]); } catch (err) { /* field type has no caret */ }
  }

  function render() {
    var data = state.data;
    renderShell(data);
    var content;
    if (state.offline) {
      content = [headline('I cannot reach your team.', 'Is OpenPolsia still running? This page tries again by itself.')];
    } else if (!data) {
      content = [h('h1', { text: 'Waking up...' })];
    } else if (state.route === 'brain') {
      content = [h('a', { class: 'back', href: '#home' }, icon('back', 22), 'Back')].concat(window.OP.brainScreen(brainContext(false)));
    } else if (state.route === 'money') content = screenMoney(data);
    else if (state.route === 'work') content = screenWork(data);
    else if (state.route === 'connect') content = screenConnect(data);
    else if (state.route === 'grownups') content = screenGrownups(data);
    else content = screenHome(data).concat(countNotice(data));
    swap(view, content);
  }

  function go(hash) {
    if (location.hash === '#' + hash) applyHash();
    else location.hash = hash;
  }

  function applyHash() {
    var raw = location.hash.replace('#', '');
    if (raw === 'view') return; // the "skip to the page" link
    raw = OLD_HASH[raw] || raw || 'home';
    var parts = raw.split('/');
    var routes = ['home', 'money', 'work', 'connect', 'brain', 'grownups'];
    var route = routes.indexOf(parts[0]) !== -1 ? parts[0] : 'home';
    var changed = route !== state.route || (parts[1] && parts[1] !== state.section);
    if (state.route === 'brain' && route !== 'brain') window.OP.brainReset();
    state.route = route;
    if (route === 'grownups' && SECTIONS.some(function (s) { return s.id === parts[1]; })) state.section = parts[1];
    state.confirm = null;
    if (route === 'brain') loadBrain();
    render();
    if (changed) window.scrollTo(0, 0);
  }

  document.getElementById('brandMark').append(window.OP.mark());
  window.addEventListener('hashchange', applyHash);
  applyHash();
  loadBrain();
  load();
  setInterval(load, 2000);
})();
