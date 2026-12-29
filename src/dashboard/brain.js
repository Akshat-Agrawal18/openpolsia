/* "Pick a brain": tap an AI company, paste a key, press one button.
 * Talks to GET/POST /api/llm and POST /api/llm/models. The key is sent to this computer's
 * app only, stored encrypted there, and never read back. */
(function () {
  'use strict';
  var h = window.OP.h;
  var icon = window.OP.icon;

  var HINTS = {
    deepseek: 'Very low price',
    openai: 'The makers of ChatGPT',
    anthropic: 'The makers of Claude',
    google: 'The makers of Gemini',
    openrouter: 'Many brains, one key',
    groq: 'Very fast',
    mistral: 'Made in France',
    xai: 'The makers of Grok',
    together: 'Open models, one key',
    ollama: 'Runs on this computer. Free, no key',
    lmstudio: 'Runs on this computer. Free, no key',
    custom: 'Any OpenAI-style address',
    mock: 'Free. Only for trying it out',
  };
  var NAMES = { ollama: 'Ollama', lmstudio: 'LM Studio', custom: 'Another one', mock: 'Pretend brain' };
  /* Few choices at a time: two short groups up front, everything else one tap away. */
  var GROUPS = [
    ['Popular', ['deepseek', 'openai', 'anthropic', 'google']],
    ['Free, no key', ['ollama', 'lmstudio', 'mock']],
  ];
  /* Where each company hands out keys. */
  var KEY_PAGES = {
    deepseek: 'https://platform.deepseek.com/api_keys',
    openai: 'https://platform.openai.com/api-keys',
    anthropic: 'https://console.anthropic.com/settings/keys',
    google: 'https://aistudio.google.com/apikey',
    openrouter: 'https://openrouter.ai/keys',
    groq: 'https://console.groq.com/keys',
    mistral: 'https://console.mistral.ai/api-keys',
    xai: 'https://console.x.ai',
    together: 'https://api.together.xyz/settings/api-keys',
  };

  var draft;
  function reset() {
    draft = { provider: '', key: '', model: '', baseUrl: '', error: '', busy: false, models: null };
  }
  reset();

  /* Pick only from the low-price families, so nobody is signed up for a costly model by accident.
     Returns '' when there is no obvious cheap one: then a person chooses. */
  function cheapModel(models, usual) {
    if (usual && models.indexOf(usual) !== -1) return usual;
    var chat = models.filter(function (name) {
      return !/embed|whisper|tts|image|dall|moderat|audio|realtime|transcri|search|rerank|guard|ocr|sora|veo|imagen|vision|live/i.test(name);
    });
    if (chat.length === 1) return chat[0];
    var cheap = chat.filter(function (name) { return /(^|[-_\/.:])(mini|flash|haiku|small|instant|lite|nano)([-_.:]|$)/i.test(name); });
    var steady = cheap.filter(function (name) { return !/preview|exp|beta/i.test(name); });
    var list = (steady.length ? steady : cheap).sort(function (a, b) { return a.localeCompare(b, 'en', { numeric: true }); });
    return list.length ? list[list.length - 1] : '';
  }

  function field(id, type, value, placeholder, onInput) {
    var node = h('input', { id: id, class: 'field', type: type, placeholder: placeholder, autocomplete: 'off', spellcheck: 'false' });
    node.value = value;
    node.addEventListener('input', function () { onInput(node.value); });
    return node;
  }

  function choose(id, ctx) {
    var current = ctx.brain.current || {};
    reset();
    draft.provider = id;
    if (current.provider === id) {
      draft.model = current.model || '';
      draft.baseUrl = current.baseUrl || '';
    }
    ctx.rerender();
    var next = document.getElementById('brain-key') || document.getElementById('brain-save');
    if (next) next.focus();
  }

  function body(info) {
    var out = { provider: info.id };
    if (draft.key.trim()) out.apiKey = draft.key.trim();
    if (info.editableBaseUrl && draft.baseUrl.trim()) out.baseUrl = draft.baseUrl.trim();
    return out;
  }

  function save(info, ctx) {
    if (info.needsKey && !draft.key.trim() && !info.keySaved) {
      draft.error = 'Paste your key first.';
      return ctx.rerender();
    }
    if (info.editableBaseUrl && !info.baseUrl && !draft.baseUrl.trim()) {
      draft.error = 'Type the address of your AI first.';
      return ctx.rerender();
    }
    var picked = draft.model.trim();
    draft.busy = true;
    draft.error = '';
    ctx.rerender();

    var chosen;
    if (info.id === 'mock') chosen = Promise.resolve('');
    else if (picked && draft.models) chosen = Promise.resolve(picked);
    else {
      // Asking for the model list also checks the key.
      chosen = ctx.send('POST', '/api/llm/models', body(info)).then(function (result) {
        draft.models = result.models || [];
        return picked || cheapModel(draft.models, info.defaultModel);
      }).catch(function (error) {
        // Some gateways have no list. A typed model name is enough for them.
        if (picked) return picked;
        draft.models = draft.models || [];
        throw error;
      });
    }

    chosen.then(function (model) {
      if (!model && info.id !== 'mock') {
        draft.busy = false;
        draft.error = draft.models && draft.models.length ? 'It works. Now pick one model below.' : 'Type the model name below.';
        return ctx.rerender();
      }
      var out = body(info);
      if (model) out.model = model;
      return ctx.send('POST', '/api/llm', out).then(function () {
        reset();
        ctx.saved(info.id === 'mock' ? 'Using the pretend brain.' : 'Your team has a brain now: ' + model);
      });
    }).catch(function (error) {
      draft.busy = false;
      draft.error = error.message;
      ctx.rerender();
    });
  }

  function modelChoice(info, ctx) {
    var models = draft.models;
    if (models && models.length) {
      var select = h('select', { id: 'brain-model', class: 'field' },
        h('option', { value: '', text: 'Pick one' }),
        models.map(function (name) { return h('option', { value: name, selected: name === draft.model, text: name }); }));
      select.addEventListener('change', function () { draft.model = select.value; draft.error = ''; ctx.rerender(); });
      return [h('label', { for: 'brain-model', text: 'Model' }), select];
    }
    return [h('label', { for: 'brain-model', text: 'Model name' }),
      field('brain-model', 'text', draft.model, info.defaultModel || 'We pick a cheap one', function (v) { draft.model = v; })];
  }

  function form(info, ctx) {
    var name = NAMES[info.id] || info.label;
    var kids = [h('h2', { text: info.id === 'mock' ? 'Try it with a pretend brain' : info.needsKey ? 'Paste your ' + name + ' key' : info.id === 'custom' ? 'Use your own AI' : 'Use ' + name })];

    if (info.id === 'mock') {
      kids.push(h('p', { text: 'It copies ready-made answers, so you can look around without paying. It cannot really think.' }));
    }
    if (info.needsKey) {
      kids.push(h('p', null, 'A key is like a password for the brain. ',
        KEY_PAGES[info.id] ? h('a', { href: KEY_PAGES[info.id], target: '_blank', rel: 'noreferrer', text: 'Get a key from ' + name }) : null));
      kids.push(h('label', { class: 'sr', for: 'brain-key', text: name + ' key' }));
      kids.push(field('brain-key', 'password', draft.key, info.keySaved ? 'Already saved. Leave empty to keep it' : 'Paste it here', function (v) { draft.key = v; draft.models = null; }));
    }
    if (info.id === 'custom') {
      kids.push(h('label', { for: 'brain-url', text: 'Address of your AI' }));
      kids.push(field('brain-url', 'url', draft.baseUrl, 'https://example.com/v1', function (v) { draft.baseUrl = v; draft.models = null; }));
      kids.push(h('label', { for: 'brain-key', text: 'Key, if it needs one' }));
      kids.push(field('brain-key', 'password', draft.key, 'Leave empty if not', function (v) { draft.key = v; draft.models = null; }));
    }

    if (draft.error) kids.push(h('p', { class: 'problem', role: 'alert', text: draft.error }));

    if (info.id !== 'mock') {
      // Once the list has arrived and nothing obvious was picked, show the choice without digging.
      var mustChoose = draft.models !== null && !draft.busy && draft.error;
      if (mustChoose) kids.push(modelChoice(info, ctx));
      else {
        var more = [h('summary', { text: 'More choices' }), modelChoice(info, ctx)];
        if (info.editableBaseUrl && info.id !== 'custom') {
          more.push(h('label', { for: 'brain-url', text: 'Address' }));
          more.push(field('brain-url', 'url', draft.baseUrl, info.baseUrl, function (v) { draft.baseUrl = v; draft.models = null; }));
        }
        kids.push(ctx.details('brain-more', more));
      }
    }

    kids.push(h('div', { class: 'actions' }, h('button', {
      id: 'brain-save', type: 'button', class: 'btn primary big', disabled: draft.busy,
      onclick: function () { save(info, ctx); },
    }, draft.busy ? 'Trying it...' : info.id === 'mock' ? 'Use the pretend brain' : 'Check and save')));
    if (info.needsKey) kids.push(h('p', { class: 'quiet', text: 'Your key is locked and saved on this computer. It is only sent to ' + name + '.' }));
    return h('section', { class: 'panel' }, kids);
  }

  /* ctx: { brain, send(method, path, body), rerender(), saved(message), details(id, children), firstTime } */
  function screen(ctx) {
    if (ctx.brain === null) return [h('h1', { text: 'Checking the brain...' })];
    if (ctx.brain === false) return [h('h1', { text: 'I cannot check the brain.' }), h('p', { text: 'Stop OpenPolsia and start it again.' })];
    var current = ctx.brain.current || {};
    var providers = ctx.brain.providers || [];
    var tile = function (info) {
      var using = info.id === 'mock' ? current.provider === 'mock' : current.ready && current.provider === info.id;
      return h('button', {
        type: 'button', class: 'tile' + (draft.provider === info.id ? ' picked' : ''),
        'aria-pressed': draft.provider === info.id ? 'true' : 'false',
        onclick: function () { choose(info.id, ctx); },
      },
      h('span', { class: 'tile-name', text: NAMES[info.id] || info.label }),
      h('span', { class: 'tile-hint', text: HINTS[info.id] || '' }),
      using ? h('span', { class: 'tile-using' }, icon('check', 18), 'Using now') : null);
    };
    var grouped = [];
    var groups = GROUPS.map(function (group) {
      var members = providers.filter(function (info) { return group[1].indexOf(info.id) !== -1; });
      members.sort(function (a, b) { return group[1].indexOf(a.id) - group[1].indexOf(b.id); });
      grouped = grouped.concat(members);
      return members.length ? h('section', { class: 'brain-group', 'aria-label': group[0] },
        h('h2', { text: group[0] }), h('div', { class: 'tiles' }, members.map(tile))) : null;
    });
    var others = providers.filter(function (info) { return grouped.indexOf(info) === -1; });
    var more = others.length ? ctx.details('brain-others', [
      h('summary', { text: 'More brains (' + others.length + ')' }), h('div', { class: 'tiles' }, others.map(tile))]) : null;
    // Never hide the one in use or the one just tapped.
    if (more && others.some(function (info) { return info.id === draft.provider || (current.ready && info.id === current.provider); })) more.open = true;
    var picked = providers.filter(function (info) { return info.id === draft.provider; })[0];
    return [
      h('h1', { text: ctx.firstTime ? 'First, give your team a brain' : 'Pick a brain for your team' }),
      h('p', { class: 'lead', text: 'The brain is the AI that does the thinking. Tap one.' }),
      !ctx.firstTime && !current.ready && current.provider !== 'mock' && current.detail ? h('p', { class: 'problem', text: current.detail }) : null,
      picked ? form(picked, ctx) : null,
    ].concat(groups, more);
  }

  window.OP.brainScreen = screen;
  window.OP.brainReset = reset;
})();
