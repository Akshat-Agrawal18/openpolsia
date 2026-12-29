/* Drawings for the dashboard: small DOM helpers, icons and the five team members. */
(function () {
  'use strict';

  var SVG = 'http://www.w3.org/2000/svg';

  /* Element builder. Text is always set as text, never as HTML: a lot of it is model output. */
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

  function s(tag, attrs) {
    var node = document.createElementNS(SVG, tag);
    if (attrs) Object.keys(attrs).forEach(function (key) { node.setAttribute(key, String(attrs[key])); });
    for (var i = 2; i < arguments.length; i++) if (arguments[i]) node.append(arguments[i]);
    return node;
  }

  var ICONS = {
    home: 'M4 11.5 12 5l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z',
    coin: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zm2.6 6.2c-.6-.9-1.5-1.3-2.6-1.3-1.5 0-2.6.8-2.6 2.1 0 2.800 5.4 1.400 5.400 4.100 0 1.3-1.2 2.1-2.800 2.1-1.200 0-2.200-.5-2.800-1.400M12 6v1.900M12 16.2V18',
    box: 'M4 8.5 12 4l8 4.5v7L12 20l-8-4.500zM4 8.500l8 4.500 8-4.500M12 13v7',
    plug: 'M9 3v5m6-5v5M6.500 8h11v3a5.500 5.500 0 0 1-11 0zM12 16.500V21',
    spark: 'M12 3l2.1 5.900L20 11l-5.900 2.100L12 19l-2.100-5.900L4 11l5.900-2.100zM19 3v4M21 5h-4',
    speaker: 'M4 9.500h3.500L12 5.500v13l-4.500-4H4zM15.500 9a4 4 0 0 1 0 6M18 6.500a8 8 0 0 1 0 11',
    door: 'M6 21V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17M4 21h16M14.500 12h.01',
    check: 'M5 12.500l4.500 4.500L19 7.500',
    cross: 'M6.500 6.500l11 11m0-11-11 11',
    globe: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
    pencil: 'M4 20l1-4L16.500 4.500a2.100 2.100 0 0 1 3 3L8 19zM14.500 6.500l3 3',
    mail: 'M3.500 6h17v12h-17zM4 6.500l8 6.500 8-6.500',
    bag: 'M4 8h16v12H4zM9 8V5h6v3M4 13h16',
    people: 'M9 11a3.500 3.500 0 1 0 0-7 3.500 3.500 0 0 0 0 7zM2.500 20a6.500 6.500 0 0 1 13 0M16 4.500a3.500 3.500 0 0 1 0 6.500M18 14.500a6 6 0 0 1 3.500 5.500',
    play: 'M7 5l12 7-12 7z',
    back: 'M14.500 5 8 12l6.500 7',
  };

  function icon(name, size) {
    return s('svg', { viewBox: '0 0 24 24', width: size || 24, height: size || 24, class: 'icon', 'aria-hidden': 'true', focusable: 'false' },
      s('path', { d: ICONS[name] || ICONS.spark, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  }

  /* The team. `agent` is the name the runtime uses; `name` is what people see. */
  var CREW = [
    { agent: 'ceo', name: 'Boss', tone: 'boss', job: 'makes the plan' },
    { agent: 'engineer', name: 'Builder', tone: 'builder', job: 'builds your website' },
    { agent: 'marketer', name: 'Writer', tone: 'writer', job: 'writes posts' },
    { agent: 'ops', name: 'Mail helper', tone: 'mail', job: 'reads and answers email' },
    { agent: 'analyst', name: 'Checker', tone: 'checker', job: 'checks how it is going' },
  ];

  var BODIES = {
    boss: 'M26 40 Q26 24 50 24 Q74 24 74 40 L74 92 Q74 100 66 100 L34 100 Q26 100 26 92 Z',
    builder: 'M18 52 Q18 36 36 36 L64 36 Q82 36 82 52 L82 86 Q82 100 66 100 L34 100 Q18 100 18 86 Z',
    writer: 'M50 30 C74 30 86 48 86 68 C86 90 70 100 50 100 C30 100 14 90 14 68 C14 48 26 30 50 30 Z',
    mail: 'M22 100 L22 58 Q22 30 50 30 Q78 30 78 58 L78 100 Z',
    checker: 'M32 30 L68 30 Q80 30 80 42 L84 92 Q84 100 74 100 L26 100 Q16 100 16 92 L20 42 Q20 30 32 30 Z',
  };

  function prop(tone) {
    if (tone === 'boss') return s('g', { class: 'prop' },
      s('path', { d: 'M50 24 V6', class: 'line' }),
      s('path', { d: 'M51 6 L70 11 L51 17 Z', class: 'sun' }));
    if (tone === 'builder') return s('g', { class: 'prop' },
      s('path', { d: 'M28 38 Q28 17 50 17 Q72 17 72 38 Z', class: 'sun' }),
      s('rect', { x: 22, y: 35, width: 56, height: 6, rx: 3, class: 'sun' }),
      s('path', { d: 'M50 17 V35', class: 'line' }));
    if (tone === 'writer') return s('g', { class: 'prop', transform: 'rotate(38 78 36)' },
      s('rect', { x: 74, y: 18, width: 8, height: 28, rx: 2, class: 'sun' }),
      s('path', { d: 'M74 46 L78 55 L82 46 Z', class: 'ink' }));
    if (tone === 'mail') return s('g', { class: 'prop' },
      s('rect', { x: 32, y: 70, width: 36, height: 24, rx: 3, class: 'paper' }),
      s('path', { d: 'M33 72 L50 84 L67 72', class: 'line' }));
    return s('g', { class: 'prop' },
      s('circle', { cx: 38, cy: 56, r: 11, class: 'ring' }),
      s('circle', { cx: 62, cy: 56, r: 11, class: 'ring' }),
      s('path', { d: 'M49 55 Q50 52 51 55', class: 'ring' }));
  }

  /* state: work | ask | sleep | stuck | idle */
  function face(tone, state) {
    var y = tone === 'writer' || tone === 'checker' || tone === 'builder' ? 56 : 52;
    var eyes = state === 'sleep'
      ? [s('path', { d: 'M33 ' + y + ' q5 5 10 0', class: 'line' }), s('path', { d: 'M57 ' + y + ' q5 5 10 0', class: 'line' })]
      : [s('circle', { cx: 38, cy: y, r: 4.5, class: 'ink' }), s('circle', { cx: 62, cy: y, r: 4.5, class: 'ink' })];
    var mouth = state === 'stuck' ? 'M42 ' + (y + 17) + ' q8 -7 16 0'
      : state === 'sleep' ? 'M46 ' + (y + 14) + ' h8'
      : 'M41 ' + (y + 12) + ' q9 9 18 0';
    return s('g', null, eyes[0], eyes[1], s('path', { d: mouth, class: 'line' }));
  }

  function character(member, state) {
    return s('svg', { viewBox: '0 0 100 108', class: 'bot bot-' + member.tone, 'aria-hidden': 'true', focusable: 'false' },
      s('path', { d: 'M34 100 v5 M66 100 v5', class: 'line feet' }),
      s('path', { d: BODIES[member.tone], class: 'body' }),
      face(member.tone, state),
      prop(member.tone));
  }

  /* The app's mark: three of the team peeking over a bench. */
  function mark() {
    return s('svg', { viewBox: '0 0 40 40', width: 40, height: 40, 'aria-hidden': 'true' },
      s('circle', { cx: 11, cy: 21, r: 8, class: 'm-builder' }),
      s('circle', { cx: 29, cy: 21, r: 8, class: 'm-writer' }),
      s('circle', { cx: 20, cy: 14, r: 9, class: 'm-boss' }),
      s('rect', { x: 2, y: 25, width: 36, height: 9, rx: 4.5, class: 'm-bench' }));
  }

  window.OP = { h: h, icon: icon, crew: CREW, character: character, mark: mark };
})();
