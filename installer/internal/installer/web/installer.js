// YouEye installer web UI: plain JavaScript, no build step, no external assets.
// It shows the text installer's screens and sends the same choices to
// `youeye-installer serve`, which writes the same answer.
'use strict';

(() => {
  const CHANNELS = [
    { id: 'stable', title: 'Stable', detail: 'Recommended' },
    { id: 'beta', title: 'Beta', detail: 'Next release, tested' },
    { id: 'alpha', title: 'Alpha', detail: 'Early builds' },
    { id: 'dev', title: 'Dev', detail: 'Every build; may break' },
  ];
  // Until the state arrives; then the list the installer serves.
  let officialChannels = ['stable', 'beta'];
  const FIRST_START_INTERNET = 'The box needs the internet at its first start, to download the rest of YouEye.';
  const CUSTOM_REPOSITORY_REQUIRED = 'Enter the repository URL, or choose the official source.';
  // The channels the chosen source publishes: Stable and Beta on the official
  // one, every channel from a repository URL.
  const offeredChannels = () => CHANNELS.filter((channel) => ui.customSource || officialChannels.includes(channel.id));
  // Switching to the official source moves Alpha or Dev to Stable.
  const chooseSource = (custom) => {
    ui.customSource = custom;
    if (!offeredChannels().some((channel) => channel.id === ui.choices.channel)) ui.choices.channel = 'stable';
    render();
  };
  // The pause between two looks for Wi-Fi networks, in milliseconds.
  const SCAN_AGAIN = 10000;
  const ui = {
    server: null,
    screen: 'loading',
    error: '',
    choices: {
      disk: '', adapter_mac: '', network: 'dhcp', address: '', gateway: '', dns: '',
      channel: 'stable', repository: '', ssh_key: '',
    },
    // The Wi-Fi page is one of this installation's steps (no cable, but a radio).
    wifiStep: false,
    // Where the Wi-Fi page was opened from: 'disk' or 'network'.
    wifiFrom: 'disk',
    // The network page's settings while they are being edited.
    draft: null,
    // What the open page of Advanced options changes in place, as it was before.
    before: null,
    // The row of Advanced options that was opened last.
    optionFrom: '',
    // What the release of the chosen source and channel (key) means for this
    // installer. asking is the key of the question that is running; known keeps
    // the last answer for each key.
    release: { serial: 0, key: '', asking: '', state: '', text: '', channel: '', known: {} },
    customSource: false,
    sshPaste: false,
    rootPassword: false,
    passwordSSH: false,
    rootPasswordSummary: '',
    progress: { stage: 'Starting the installation', detail: '', percent: 0 },
    busy: false,
    navigation: 0,
    events: null,
    dialog: null,
    rendered: '',
    detailsOpen: false,
  };

  const app = document.getElementById('app');
  const hints = document.getElementById('hints');

  // ---- Never leave 127.0.0.1 -------------------------------------------------
  document.addEventListener('click', (event) => {
    if (event.target.closest && event.target.closest('a')) event.preventDefault();
  }, true);
  for (const type of ['dragstart', 'dragover', 'drop']) {
    window.addEventListener(type, (event) => event.preventDefault(), true);
  }
  window.addEventListener('submit', (event) => event.preventDefault(), true);
  window.open = () => null;

  // ---- Pointer only while a mouse is used ------------------------------------
  const root = document.documentElement;
  window.addEventListener('mousemove', (event) => {
    if (event.movementX || event.movementY) root.classList.remove('no-pointer');
  });
  window.addEventListener('keydown', () => root.classList.add('no-pointer'), true);

  // ---- DOM helpers ------------------------------------------------------------
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function option(name, value, checked, title, details, onSelect, disabled) {
    const input = el('input', { type: 'radio', name, value, checked, disabled });
    input.addEventListener('change', () => { if (input.checked) { ui.error = ''; showError(); onSelect(value); } });
    return el('label', { class: 'option' + (disabled ? ' disabled' : '') }, input,
      el('span', { class: 'option-body' }, el('span', { class: 'option-title' }, title),
        (details || []).filter(Boolean).map((detail) => typeof detail === 'string'
          ? el('span', { class: 'option-detail', text: detail })
          : el('span', { class: (detail.warn ? 'option-warn' : 'option-detail') + (detail.mono ? ' mono' : ''), text: detail.text }))));
  }

  // Sizes of 1000 GiB and more read better in TiB ("1.8 TiB", not "1863.0 GiB").
  function friendlySize(size) {
    const match = /^([0-9.]+) GiB$/.exec(size || '');
    if (!match || Number(match[1]) < 1000) return size;
    return `${(Number(match[1]) / 1024).toFixed(1)} TiB`;
  }

  // A drive card: its size large, the model under it, path and serial in Plex Mono, then what is on it.
  function driveOption(disk) {
    const input = el('input', { type: 'radio', name: 'disk', value: disk.path, checked: disk.path === ui.choices.disk, disabled: Boolean(disk.unavailable) });
    input.addEventListener('change', () => { if (input.checked) { ui.error = ''; ui.choices.disk = disk.path; } });
    let note;
    if (disk.installed) note = el('span', { class: 'drive-note youeye', text: `YouEye ${disk.installed_release || ''} is on this drive`.replace('  ', ' ') });
    else if (disk.warning) note = el('span', { class: 'drive-note youeye', text: disk.warning });
    else if (disk.contents.length) note = el('span', { class: 'drive-note', text: `On this drive: ${disk.contents.join(', ')}` });
    else note = el('span', { class: 'drive-note', text: 'Empty drive' });
    return el('label', { class: 'option drive' + (disk.unavailable ? ' disabled' : '') }, input,
      el('span', { class: 'drive-size', text: friendlySize(disk.size) }),
      el('span', { class: 'option-body' },
        el('span', { class: 'option-title', text: disk.model || 'Unknown model' }),
        el('span', { class: 'mono', text: `${disk.path} · serial ${disk.serial || 'unknown'}` }),
        note,
        disk.unavailable ? el('span', { class: 'drive-note', text: `Cannot be used: ${disk.unavailable}` }) : null));
  }

  function checkbox(checked, title, detail, onChange) {
    const input = el('input', { type: 'checkbox', checked });
    input.addEventListener('change', () => { ui.error = ''; onChange(input.checked); });
    return el('label', { class: 'option' }, input,
      el('span', { class: 'option-body' }, el('span', { class: 'option-title', text: title }),
        el('span', { class: 'option-detail', text: detail })));
  }

  function textField(id, label, value, placeholder, onInput, type) {
    const input = el('input', {
      id, type: type || 'text', value, placeholder, autocomplete: 'off', spellcheck: 'false',
    });
    input.addEventListener('input', () => { ui.error = ''; showError(); onInput(input.value); });
    return [el('label', { for: id, text: label }), input];
  }

  function hint(text) {
    hints.replaceChildren();
    const keys = new Set(['↑/↓', '←/→', 'Enter', 'Esc', 'Tab', 'Space']);
    text.split(' · ').forEach((part, index) => {
      if (index) hints.append(' · ');
      const [key, ...rest] = part.split(' ');
      if (keys.has(key)) hints.append(el('kbd', { text: key }), ' ' + rest.join(' '));
      else hints.append(part);
    });
  }

  function showError() {
    const node = document.getElementById('error');
    if (node) node.textContent = ui.error;
  }

  // The steps from the drive to the review; the text installer counts the same.
  function stepIndicator(screen) {
    const steps = order().slice(1, -1);
    const n = steps.indexOf(screen) + 1;
    const dots = steps.map((_, i) => el('i', { class: i + 1 < n ? 'done' : (i + 1 === n ? 'now' : '') }));
    return el('div', { class: 'steps' }, el('span', { text: `Step ${n} of ${steps.length}` }),
      el('span', { class: 'dots', 'aria-hidden': 'true' }, dots));
  }

  function errorLine() {
    return el('p', { id: 'error', class: 'error', role: 'alert', text: ui.error });
  }

  function card(step, title, body, actions) {
    return el('section', { class: 'card' },
      step ? stepIndicator(step) : null,
      el('h1', { text: title }),
      body,
      errorLine(),
      actions ? el('div', { class: 'actions' }, actions) : null);
  }

  // The kit's symbols, read once at the start: after "Turn off" the installer stops serving files, and the
  // closed eye must still show.
  const symbols = {};
  function loadSymbol(file) {
    if (!symbols[file]) {
      symbols[file] = fetch(file).then((response) => {
        if (!response.ok) throw new Error(`${file}: ${response.status}`);
        return response.text();
      });
      symbols[file].catch(() => { delete symbols[file]; });
    }
    return symbols[file];
  }
  for (const file of ['/youeye-symbol.svg', '/youeye-symbol-happy.svg', '/youeye-symbol-closed.svg']) loadSymbol(file).catch(() => {});

  // The file's own SVG, parsed as SVG (no HTML parsing of fetched text).
  function parseSymbol(text) {
    const svg = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
    if (!svg || svg.nodeName !== 'svg') throw new Error('not an SVG file');
    return document.importNode(svg, true);
  }

  function symbolNode(file) {
    const box = el('div', { class: 'eye', 'aria-hidden': 'true' });
    loadSymbol(file).then((text) => box.append(parseSymbol(text)))
      .catch(() => box.append(el('img', { src: file, alt: '' })));
    return box;
  }

  // A card led by one of the kit's symbols, large: the happy eye when installed, the closed eye when turning off.
  function heroCard(symbol, title, body, actions) {
    return el('section', { class: 'card watch' },
      symbolNode(symbol),
      el('h1', { text: title }),
      body,
      errorLine(),
      actions ? el('div', { class: 'actions' }, actions) : null);
  }

  function turnOffButton() {
    return [el('span'), el('div', { class: 'right' }, el('button', { type: 'button', class: 'primary', 'data-focus': true, onclick: powerOff, text: 'Turn off' }))];
  }

  function welcomeView(actions) {
    return el('section', { class: 'welcome' },
      el('img', { class: 'wordmark', src: '/youeye-wordmark-light.svg', alt: 'YouEye' }),
      actions
        ? el('p', { class: 'lead', text: 'Install YouEye on a drive in this machine. Nothing changes until you confirm.' })
        : el('p', { class: 'lead muted', text: 'Checking the USB stick and finding drives…' }),
      actions,
      errorLine());
  }

  // ---- The eye watches the bar ---------------------------------------------------
  // The kit's symbol file, inlined unchanged; only its pupil and catchlight move, together, as in the kit's
  // "Loading bar" (the logo kit's animations/youeye-motion.js): lx = -0.8 + 1.6p, ly = 0.75, in units of the farthest
  // the pupil may move, window/2 - 0.55 * pupil radius = 68 - 22 = 46 (view box 256). p is the installer's real
  // progress, nothing else. The file's pupil rests at (140, 116). As in the kit's motion code, the pupil is
  // seen through the window: pupil and catchlight go into one group clipped to the file's own window rect.
  const reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const eye = { node: null, parts: null, at: [0, 0], to: [0, 0], frame: 0 };

  function eyeNode() {
    if (eye.node) return eye.node;
    eye.node = el('div', { class: 'eye', 'aria-hidden': 'true' });
    loadSymbol('/youeye-symbol.svg').then((text) => {
      const svg = parseSymbol(text);
      eye.node.append(svg);
      const ns = svg.namespaceURI;
      const windowRect = svg.querySelectorAll('rect')[1];
      const clip = document.createElementNS(ns, 'clipPath');
      clip.id = 'youeye-eye-window';
      clip.append(windowRect.cloneNode(false));
      const defs = document.createElementNS(ns, 'defs');
      defs.append(clip);
      const look = document.createElementNS(ns, 'g');
      look.setAttribute('clip-path', 'url(#youeye-eye-window)');
      const pupil = document.createElementNS(ns, 'g');
      svg.querySelectorAll('circle').forEach((circle) => pupil.append(circle));
      look.append(pupil);
      svg.prepend(defs);
      svg.append(look);
      eye.parts = [pupil];
      drawEye();
    }).catch(() => eye.node.append(el('img', { src: '/youeye-symbol.svg', alt: '' })));
    return eye.node;
  }

  function lookAt(fraction) {
    const lx = -0.8 + 1.6 * fraction;
    const ly = 0.75;
    eye.to = [128 + 46 * lx - 140, 128 + 46 * ly - 116];
    cancelAnimationFrame(eye.frame);
    if (reduceMotion && reduceMotion.matches) {
      eye.at = eye.to.slice();
      drawEye();
      return;
    }
    const from = eye.at.slice();
    const to = eye.to.slice();
    const start = performance.now();
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const step = (now) => {
      const t = Math.min(1, (now - start) / 700);
      const k = ease(t);
      eye.at = [from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k];
      drawEye();
      if (t < 1) eye.frame = requestAnimationFrame(step);
    };
    eye.frame = requestAnimationFrame(step);
  }

  function drawEye() {
    if (!eye.parts) return;
    const move = `translate(${eye.at[0].toFixed(2)} ${eye.at[1].toFixed(2)})`;
    for (const part of eye.parts) part.setAttribute('transform', move);
  }

  // The progress screen is built once and then only updated, so the bar and the eye move smoothly.
  let progressView = null;

  function progressNode() {
    if (!progressView) {
      const v = {};
      v.stage = el('p', { class: 'stage' });
      v.percent = el('p', { class: 'percent' });
      v.fill = el('div', { class: 'bar-fill' });
      v.bar = el('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100 }, v.fill);
      v.detail = el('p', { class: 'detail' });
      v.node = el('section', { class: 'card watch' },
        el('h1', { text: 'Installing YouEye' }),
        eyeNode(),
        v.bar,
        el('div', { class: 'stage-line' }, v.stage, v.percent),
        v.detail,
        el('p', { class: 'notice calm', text: 'Keep the machine on until the installation finishes.' }));
      progressView = v;
    }
    updateProgress();
    return progressView.node;
  }

  function updateProgress() {
    const v = progressView;
    if (!v) return;
    const fraction = Math.min(1, Math.max(0, ui.progress.percent || 0));
    const percent = Math.round(fraction * 100);
    v.stage.textContent = ui.progress.stage || 'Working…';
    v.percent.textContent = `${percent}%`;
    v.fill.style.width = `${percent}%`;
    v.bar.setAttribute('aria-valuenow', percent);
    v.detail.textContent = ui.progress.detail || 'Nothing on the drive changes until every check has passed.';
    lookAt(fraction);
  }

  function navButtons(backLabel, nextLabel, nextClass) {
    return [
      backLabel ? el('button', { type: 'button', id: 'back', onclick: back, text: backLabel }) : el('span'),
      el('div', { class: 'right' },
        el('button', { type: 'button', id: 'next', class: nextClass || 'primary', onclick: next, text: nextLabel || 'Continue' })),
    ];
  }

  // ---- Server ------------------------------------------------------------------
  async function api(path, body, signal) {
    const init = body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    };
    const response = await fetch(path, { ...init, signal });
    let data = {};
    try { data = await response.json(); } catch (_) { /* empty */ }
    if (!response.ok) throw Object.assign(new Error(data.error || `The installer answered ${response.status}.`), { release: data.release });
    return data;
  }

  async function refresh() {
    try {
      ui.server = await api('/api/state');
    } catch (error) {
      setTimeout(refresh, 1000);
      return;
    }
    const state = ui.server;
    if (state.console) {
      ui.rootPasswordSummary = state.console.summary;
      ui.rootPassword = state.console.root_password;
      ui.passwordSSH = state.console.password_ssh;
    }
    if (Array.isArray(state.official_channels)) officialChannels = state.official_channels;
    if (state.phase === 'loading') {
      setTimeout(refresh, 500);
      return;
    }
    if (state.phase === 'error') return go('preflight');
    if (state.phase === 'installing') {
      if (state.progress) ui.progress = state.progress;
      go('progress');
      // A reloaded page (or a restarted kiosk) keeps following the installation.
      if (!ui.events) follow();
      return;
    }
    if (state.phase === 'complete') return go('done');
    if (state.phase === 'failed') {
      if (state.progress) ui.progress = state.progress;
      return go('failed');
    }
    // A new kiosk has no credentials or selection. Retire the previous
    // page's join (including an in-flight attempt) before offering DHCP.
    if (state.wifi && ui.screen === 'loading') {
      if (!await wifiAction('ethernet')) {
        ui.error = 'The network ports did not come back. Try again.';
        return go('resetFailed');
      }
      ui.choices.network = 'dhcp';
      wifi.joined = null;
    }
    if (!ui.choices.disk) ui.choices.disk = state.default_disk || (state.disks[0] && state.disks[0].path) || '';
    if (!state.default_disk) ui.error = 'No supported installation drive is available.';
    go(ui.screen === 'loading' ? 'welcome' : 'disk');
    if (!ui.watching) {
      ui.watching = true;
      void watchPorts();
    }
  }

  // Reads the wired ports every second while choices are made: a cable plugged
  // in or pulled meanwhile shows at once, without disturbing what is typed.
  async function watchPorts() {
    if (!choosing()) {
      ui.watching = false;
      return;
    }
    try {
      const { adapters } = await api('/api/network');
      if (JSON.stringify(adapters) !== JSON.stringify(ui.server.adapters)) {
        ui.server.adapters = adapters;
        portsChanged();
      }
    } catch (_) { /* The next second asks again. */ }
    setTimeout(watchPorts, 1000);
  }

  function portsChanged() {
    if (ui.screen === 'wifi') {
      const intro = document.getElementById('wifi-intro');
      if (intro) intro.textContent = wifiIntro();
    } else if (ui.screen === 'network') {
      const list = document.getElementById('port');
      if (list) list.replaceChildren(...portOptions());
    } else if (['disk', 'review', 'options'].includes(ui.screen)) render();
  }

  const cableIn = () => (ui.server.adapters || []).some((adapter) => adapter.cable);
  // Only a machine with a radio and no cable is asked about its network.
  const needsWiFi = () => Boolean(ui.server && ui.server.wifi) && !cableIn();

  function selectedDisk() {
    return (ui.server.disks || []).find((disk) => disk.path === ui.choices.disk);
  }

  function choices() {
    const c = { ...ui.choices };
    if (c.network === 'wifi' && wifi.joined) {
      c.wifi_ssid = wifi.joined.ssid;
      c.wifi_security = wifi.joined.security;
    }
    c.repository = ui.customSource ? c.repository : '';
    c.ssh_key = ui.sshPaste ? c.ssh_key : '';
    if (c.network !== 'static') { c.address = ''; c.gateway = ''; c.dns = ''; }
    return c;
  }

  // The review's Network row; the text installer says the same.
  function networkSummary(c) {
    if (c.network === 'wifi') return `Wi-Fi (${c.wifi_ssid})`;
    if (c.network === 'static') return `Fixed address ${c.address.trim()}`;
    const adapters = ui.server.adapters || [];
    if (c.adapter_mac) {
      const chosen = adapters.find((adapter) => adapter.mac === c.adapter_mac);
      return `Network cable, port ${chosen ? chosen.name : c.adapter_mac}${chosen && chosen.cable ? '' : ' (not plugged in yet)'}`;
    }
    if (cableIn()) return 'Network cable';
    return ui.server.wifi ? "Set up later on the box's screen" : 'Network cable (not plugged in yet)';
  }

  function portLabel(mac) {
    const adapter = (ui.server.adapters || []).find((entry) => entry.mac === mac);
    if (!adapter) return mac;
    return `${adapter.name}, ${adapter.cable ? 'cable plugged in' : 'no cable'}`;
  }

  // ---- The chosen channel's release ---------------------------------------------
  // Asked in the background when the review opens and when another source or
  // channel is saved. No answer changes nothing.
  function askRelease() {
    const release = ui.release;
    const c = choices();
    const key = JSON.stringify([c.repository.trim(), c.channel]);
    if (release.key !== key) Object.assign(release, { state: '', text: '', channel: '' }, release.known[key], { key });
    if (ui.server.offline || release.asking === key) return;
    const serial = ++release.serial;
    release.asking = key;
    api('/api/release', c).then((answer) => {
      if (serial !== release.serial) return;
      release.asking = '';
      released(answer);
    }, () => { if (serial === release.serial) release.asking = ''; });
  }

  function keepVerdict({ state = '', text = '', channel = '' }) {
    const { release } = ui;
    release.known[release.key] = { state, text, channel };
    Object.assign(release, release.known[release.key]);
  }

  function released(answer) {
    keepVerdict(answer);
    if (ui.screen === 'review') render();
    else if (ui.screen === 'erase' && refused() && !ui.busy) openReview();
  }

  const refused = () => ui.release.state === 'refused';
  const channelTitle = (id) => (CHANNELS.find((channel) => channel.id === id) || { title: id }).title;

  // The channel whose release takes this installer.
  function useOffered() {
    ui.choices.channel = ui.release.channel;
    openReview();
  }

  function openReview() {
    askRelease();
    go('review');
  }

  // ---- Wi-Fi ---------------------------------------------------------------------
  // joined is the Wi-Fi the installer is on; ssid and security are the row being chosen.
  // look refreshes the list while the page is open; text is what is said about it.
  const LOOKING = 'Looking for networks…';
  const wifi = {
    serial: 0, networks: [], text: LOOKING, ssid: '', security: '', hidden: false, joined: null, phase: '', controller: null,
    look: { serial: 0, timer: 0, controller: null },
  };
  const wifiSteps = {
    joining: 'Joining the Wi-Fi…', association: 'Joining the Wi-Fi…',
    dhcp: 'Getting an address from the router…', route: 'Getting an address from the router…',
    resetting: 'Leaving the Wi-Fi…',
  };

  async function wifiAction(action, data = {}) {
    const serial = ++wifi.serial;
    if (wifi.controller) wifi.controller.abort();
    wifi.controller = new AbortController();
    wifi.phase = ({ join: 'joining', ethernet: 'resetting' })[action];
    ui.error = '';
    render();
    const timer = setInterval(async () => {
      try {
        const result = await api('/api/wifi', { action: 'status' });
        if (serial === wifi.serial && wifi.phase && result.phase && result.phase !== wifi.phase) {
          wifi.phase = result.phase;
          render();
        }
      } catch (_) { /* The operation itself reports failures. */ }
    }, 500);
    try {
      await api('/api/wifi', { action, ...data }, wifi.controller.signal);
      if (serial !== wifi.serial) return false;
      return true;
    } catch (error) {
      if (serial !== wifi.serial) return false;
      ui.error = error.message;
      return false;
    } finally {
      clearInterval(timer);
      if (serial === wifi.serial) { wifi.phase = ''; wifi.controller = null; render(); }
    }
  }

  function invalidateNavigation() {
    ui.navigation++;
    ui.busy = false;
  }

  // ---- The list of networks refreshes itself while the page is open --------------
  const sameNetwork = (a, b) => a.ssid === b.ssid && a.security === b.security;
  const networkKey = (network) => `${network.security} ${network.ssid}`;
  const networkDetail = (network) => `${network.security}, ${strength(network.signal)}`;
  const networkChosen = () => !wifi.hidden && Boolean(wifi.ssid);
  const chosenRow = () => (networkChosen() ? wifi.networks.find((network) => sameNetwork(network, wifi)) : undefined);

  function lookForNetworks() {
    stopLooking();
    const { look } = wifi;
    const { serial } = look;
    const again = (pause) => { if (serial === look.serial) look.timer = setTimeout(round, pause); };
    const round = async () => {
      if (serial !== look.serial || wifi.joined) return;
      if (wifi.phase || typingWiFi()) return again(1000);
      look.controller = new AbortController();
      try {
        const kept = chosenRow();
        const chosen = kept ? { chosen: { ssid: kept.ssid, security: kept.security, signal: kept.signal } } : {};
        const found = await api('/api/wifi', { action: 'scan', ...chosen }, look.controller.signal);
        if (serial !== look.serial) return;
        again(showNetworks(found) ? SCAN_AGAIN : 1000);
      } catch (_) {
        again(1000);
      }
    };
    return round();
  }

  function stopLooking() {
    const { look } = wifi;
    look.serial++;
    clearTimeout(look.timer);
    if (look.controller) look.controller.abort();
    look.controller = null;
  }

  // A name or password that is being typed is not disturbed.
  function typingWiFi() {
    return ['wifi-name', 'wifi-password'].some((id) => {
      const field = document.getElementById(id);
      return Boolean(field) && (document.activeElement === field || Boolean(field.value));
    });
  }

  // Takes a refreshed list. False when nothing was looked for.
  function showNetworks(found) {
    if (found.state === 'busy') return false;
    const networks = [...(found.networks || [])];
    // A look that began before this network was chosen may drop it: it stays.
    const kept = chosenRow();
    if (kept && !networks.some((network) => sameNetwork(network, kept))) networks.push(kept);
    wifi.networks = networks;
    wifi.text = found.text || '';
    if (wifi.phase || wifi.joined) return true;
    if (!wifi.hidden && !wifi.ssid && networks.length) {
      // The first networks: the strongest is chosen, as long as nothing is.
      wifi.ssid = networks[0].ssid;
      wifi.security = networks[0].security;
      if (document.activeElement && document.activeElement.name === 'wifi') ui.rendered = '';
      render();
      return true;
    }
    updateNetworks();
    return true;
  }

  // Changes the shown list only: the choice, the focus and what is typed stay.
  function updateNetworks() {
    const list = document.getElementById('wifi-list');
    const status = document.getElementById('wifi-status');
    if (!list || !status) return;
    if (status.textContent !== wifi.text) status.textContent = wifi.text;
    const active = document.activeElement;
    const rows = new Map([...list.children].map((row) => [row.querySelector('input').value, row]));
    let at = list.firstElementChild;
    for (const network of wifi.networks) {
      const key = networkKey(network);
      const row = rows.get(key) || networkRow(network);
      rows.delete(key);
      row.querySelector('.option-detail').textContent = networkDetail(network);
      if (row === at) at = at.nextElementSibling;
      else list.insertBefore(row, at);
    }
    rows.delete('hidden');
    for (const row of rows.values()) row.remove();
    if (active !== document.activeElement && list.contains(active)) active.focus();
  }

  // openWiFi shows the page and looks for networks, unless one is joined.
  function openWiFi(from) {
    ui.wifiFrom = from;
    ui.error = '';
    go('wifi');
    if (!wifi.joined) void lookForNetworks();
  }

  function leaveWiFi() {
    if (ui.wifiFrom === 'network') return go('options');
    openReview();
  }

  // A joined network is done with, and the first one in the list is chosen again;
  // one whose join is stopped or failed stays in the form.
  function forgetWiFi() {
    if (wifi.joined) {
      const [first] = wifi.networks;
      Object.assign(wifi, { ssid: first ? first.ssid : '', security: first ? first.security : '', hidden: false });
    }
    wifi.joined = null;
    if (ui.choices.network === 'wifi') ui.choices.network = 'dhcp';
  }

  async function joinWiFi() {
    if (wifi.joined) return leaveWiFi();
    // Nothing chosen, as there is no network to choose: its name is asked for.
    if (!wifi.hidden && !wifi.ssid) chooseNetwork(null, true);
    const name = document.getElementById('wifi-name');
    if (name && !name.value) return name.focus();
    const input = document.getElementById('wifi-password');
    if (!input) return;
    // Enter on a network goes on to its password.
    if (!input.value && document.activeElement !== input) return input.focus();
    const credentials = { ssid: wifi.ssid, security: wifi.security, password: input.value };
    input.value = '';
    forgetWiFi();
    if (!await wifiAction('join', { credentials })) return;
    wifi.joined = { ssid: credentials.ssid, security: credentials.security };
    ui.choices.network = 'wifi';
    leaveWiFi();
  }

  async function withoutWiFi() {
    if (wifi.phase) return;
    forgetWiFi();
    if (await wifiAction('ethernet')) leaveWiFi();
    else lookFurther();
  }

  async function anotherWiFi() {
    forgetWiFi();
    await wifiAction('ethernet');
    lookFurther();
  }

  // The list refreshes again once the Wi-Fi was left, also when that failed.
  function lookFurther() {
    if (ui.screen === 'wifi' && !wifi.joined) void lookForNetworks();
  }

  // Ends a running join and puts the ports back; the page stays. Anything
  // else on the page is left at once.
  function backFromWiFi() {
    if (wifi.phase === 'resetting') return;
    if (wifi.phase) {
      void anotherWiFi();
      return;
    }
    ui.error = '';
    go(ui.wifiFrom);
  }

  // What the first start does; an offline installer has brought everything.
  function firstStart() {
    return `The first start ${ui.server.offline ? 'sets YouEye up' : 'downloads the rest of YouEye'} and says on its screen when it is ready.`;
  }

  // A signal in words; the text installer uses the same.
  function strength(signal) {
    if (signal >= -60) return 'strong';
    return signal >= -72 ? 'good' : 'weak';
  }

  function wifiIntro() {
    return cableIn() ? 'A network cable is plugged in, so Wi-Fi is optional.' : 'No network cable is plugged in. Choose a Wi-Fi, or plug in a cable.';
  }

  function chooseNetwork(network, hidden) {
    wifi.ssid = network ? network.ssid : '';
    wifi.security = network ? network.security : '';
    wifi.hidden = hidden;
    render();
  }

  function networkRow(network) {
    return option('wifi', networkKey(network), networkChosen() && sameNetwork(network, wifi), network.ssid, [networkDetail(network)],
      () => chooseNetwork(network, false));
  }

  function wifiStatus() {
    return el('p', { class: 'status', role: 'status', text: wifiSteps[wifi.phase] || 'Joining the Wi-Fi…' });
  }

  function wifiFields() {
    if (wifi.phase) return wifiStatus();
    if (wifi.joined) {
      return [
        el('p', { text: `The installer is on ${wifi.joined.ssid}. The box joins it at its first start.` }),
        el('button', { type: 'button', id: 'wifi-other', class: 'quiet', onclick: anotherWiFi, text: 'Choose another Wi-Fi' }),
      ];
    }
    return [
      el('p', { id: 'wifi-intro', class: 'intro', text: wifiIntro() }),
      el('p', { id: 'wifi-status', class: 'looking', role: 'status', text: wifi.text }),
      el('div', { id: 'wifi-list', class: 'options networks', role: 'radiogroup', 'aria-label': 'Wi-Fi networks' },
        wifi.networks.map(networkRow),
        option('wifi', 'hidden', wifi.hidden, 'Another network', ['Enter its hidden name'], () => chooseNetwork(null, true))),
      (wifi.hidden || wifi.ssid) && el('div', { class: 'fields' },
        wifi.hidden && textField('wifi-name', 'Network name', wifi.ssid, '', (value) => { wifi.ssid = value; }),
        textField('wifi-password', 'Password', '', '', () => {}, 'password')),
    ];
  }

  // ---- Advanced options -----------------------------------------------------------
  // A short list opened from the review, each row with its present value and
  // its own page. There Save keeps the change and Back drops it.
  const OPTIONS = [['software', 'Software'], ['ssh', 'SSH keys'], ['console', 'Root password'], ['network', 'Network']];

  function sshKeySummary(key) {
    const text = key.trim();
    if (!text) return 'None';
    return `Public key ${text.length > 32 ? `${text.slice(0, 32)}…` : text}`;
  }

  function softwareSummary(c) {
    if (ui.server.offline) return `${ui.server.offline.release} · offline installer`;
    return `${channelTitle(c.channel)} · ${ui.customSource ? 'Repository URL' : 'Official releases'}`;
  }

  function optionValue(screen) {
    const c = choices();
    return { software: softwareSummary(c), ssh: sshKeySummary(c.ssh_key), console: ui.rootPasswordSummary, network: networkSummary(c) }[screen];
  }

  function openOptions() {
    ui.optionFrom = '';
    ui.error = '';
    go('options');
  }

  function openOption(screen) {
    ui.optionFrom = screen;
    ui.error = '';
    if (screen === 'network') return openNetwork();
    const { channel, repository, ssh_key } = ui.choices;
    const { customSource, sshPaste, rootPassword, passwordSSH } = ui;
    ui.before = { choices: { channel, repository, ssh_key }, page: { customSource, sshPaste, rootPassword, passwordSSH } };
    go(screen);
  }

  function dropOption() {
    if (ui.screen !== 'network') {
      Object.assign(ui.choices, ui.before.choices);
      Object.assign(ui, ui.before.page);
    }
    go('options');
  }

  // The network page works on a draft: it may open the Wi-Fi page and come back.
  function openNetwork() {
    const c = ui.choices;
    ui.draft = { network: c.network, adapter_mac: c.adapter_mac, address: c.address, gateway: c.gateway, dns: c.dns };
    go('network');
  }

  function portOptions() {
    const entries = [['', 'Whichever has the cable'], ...(ui.server.adapters || []).map((adapter) => [adapter.mac, `${portLabel(adapter.mac)} (${adapter.mac})`])];
    return entries.map(([value, text]) => el('option', { value, selected: value === ui.draft.adapter_mac, text }));
  }

  async function saveNetwork(current) {
    const draft = { ...ui.draft };
    if (draft.network === 'wifi') return openWiFi('network');
    await api('/api/check', { ...choices(), wifi_ssid: '', wifi_security: '', ...draft });
    if (!current()) return;
    if (wifi.joined) {
      forgetWiFi();
      if (!await wifiAction('ethernet')) return;
    }
    Object.assign(ui.choices, draft);
    go('options');
  }

  // ---- Screens -----------------------------------------------------------------
  // Installing always erases the drive: there is no step to keep an existing YouEye.
  // Wi-Fi is a step only without a cable; the drive page still follows the cable.
  // The pages where something is chosen: the steps, Advanced options and its
  // pages, and Wi-Fi opened from there with a cable in.
  function choosing() {
    return order().includes(ui.screen) || ['options', ...OPTIONS.map(([screen]) => screen), 'wifi'].includes(ui.screen);
  }

  function order() {
    const wifiStep = ui.screen === 'disk' ? needsWiFi() : ui.wifiStep;
    return ['welcome', 'disk', ...(wifiStep ? ['wifi'] : []), 'review', 'erase'];
  }

  function screenAfter(screen) {
    return order()[order().indexOf(screen) + 1] || null;
  }

  function screenBefore(screen) {
    return order()[order().indexOf(screen) - 1] || null;
  }

  // The drive's warning in plain words: installing erases it, and says so when YouEye is on it.
  function eraseWarning(disk) {
    if (disk.installed || disk.warning) return 'This drive has YouEye on it. Installing erases it, with everything on it.';
    if (disk.contents.length) return 'This drive is not empty. Installing erases it, with everything on it.';
    return 'Installing erases this drive.';
  }

  function go(screen) {
    if (screen !== 'wifi') stopLooking();
    ui.screen = screen;
    document.body.dataset.screen = screen;
    ui.rendered = '';
    render();
  }

  // render redraws the screen; on the same screen the focused control keeps focus.
  function render() {
    const active = document.activeElement;
    const focusKey = active && active !== document.body
      ? (active.name && active.type === 'radio' ? `${active.name}=${active.value}` : active.id) : '';
    const sameScreen = ui.rendered === ui.screen;
    const view = SCREENS[ui.screen]();
    app.replaceChildren(view.node);
    hint(view.hint);
    if (ui.dialog) app.append(ui.dialog.node);
    ui.rendered = ui.screen;
    if (sameScreen && !ui.dialog && focusKey) {
      // A Wi-Fi's name may hold any character, also the separator.
      const at = focusKey.indexOf('=');
      const again = at >= 0
        ? [...app.querySelectorAll(`input[name="${focusKey.slice(0, at)}"]`)].find((input) => input.value === focusKey.slice(at + 1))
        : document.getElementById(focusKey);
      if (again) {
        again.focus();
        return;
      }
    }
    focusFirst(view.focus);
  }

  function focusFirst(preferred) {
    const scope = ui.dialog ? ui.dialog.node : app;
    const target = (!ui.dialog && preferred && scope.querySelector(preferred))
      || scope.querySelector('[data-focus]')
      || scope.querySelector('input[type="radio"]:checked:not(:disabled)')
      || scope.querySelector('input:not(:disabled)')
      || scope.querySelector('button.primary')
      || scope.querySelector('button');
    if (target) target.focus();
  }

  const SCREENS = {
    loading: () => ({
      node: welcomeView(null),
      hint: 'Please wait · No drive has been changed',
    }),

    welcome: () => ({
      node: welcomeView([
        el('button', { type: 'button', id: 'next', class: 'primary', onclick: next, text: 'Install YouEye' }),
        el('button', { type: 'button', id: 'back', class: 'quiet', onclick: back, text: 'Turn off' }),
      ]),
      hint: 'Enter install · Esc turn off',
      focus: '#next',
    }),

    resetFailed: () => ({
      node: card(0, 'Check the network connection', [
        el('p', { text: 'No drive has been changed.' }),
      ], [
        el('button', { type: 'button', onclick: askPowerOff, text: 'Turn off' }),
        el('button', { type: 'button', class: 'primary', 'data-focus': true, text: 'Retry', onclick: () => {
          ui.error = '';
          go('loading');
          void refresh();
        } }),
      ]),
      hint: 'Enter retry',
    }),

    preflight: () => ({
      node: card(0, 'The installer cannot start', [
        el('p', { class: 'notice', text: ui.server.error }),
        el('p', { class: 'muted', text: 'No drive has been changed.' }),
      ], turnOffButton()),
      hint: 'Enter turn off',
    }),

    disk: () => {
      const disks = ui.server.disks || [];
      const list = el('div', { class: 'options', role: 'radiogroup', 'aria-label': 'Installation drive' }, disks.map(driveOption));
      return {
        node: card('disk', 'Choose installation drive', [
          el('p', { class: 'intro', text: `YouEye takes the whole drive and erases it. It needs at least ${ui.server.minimum_size}; ${ui.server.recommended_size} or more is better.` }),
          disks.length ? list : el('p', { class: 'notice', text: 'No drives were found.' }),
        ], navButtons('Back', 'Continue')),
        hint: '↑/↓ select · Enter continue · Esc back',
      };
    },

    wifi: () => ({
      node: card(ui.wifiFrom === 'disk' && 'wifi', 'Wi-Fi', wifiFields(), [
        el('button', { type: 'button', id: 'back', onclick: back, text: wifi.phase ? 'Stop' : 'Back', disabled: wifi.phase === 'resetting' }),
        el('div', { class: 'right' },
          el('button', { type: 'button', id: 'without', onclick: withoutWiFi, text: 'Continue without Wi-Fi', disabled: Boolean(wifi.phase) }),
          el('button', { type: 'button', id: 'next', class: 'primary', onclick: next, text: wifi.joined ? 'Continue' : 'Connect', disabled: Boolean(wifi.phase) })),
      ]),
      hint: wifi.phase ? 'Esc stop' : wifi.joined ? 'Enter continue · Esc back' : '↑/↓ select · Tab next field · Enter connect · Esc back',
      focus: wifi.joined ? '#next' : undefined,
    }),

    options: () => ({
      node: card(0, 'Advanced options', [
        el('p', { class: 'intro', text: 'Most people change nothing here.' }),
        el('div', { class: 'rows' }, OPTIONS.map(([screen, title]) => (screen === 'software' && ui.server.offline
          // An offline installer installs its own release: nothing to choose.
          ? el('div', { class: 'row' }, el('span', { class: 'row-title', text: title }), el('span', { class: 'row-value', text: ui.server.offline.text }))
          : el('button', { type: 'button', id: `option-${screen}`, class: 'row', onclick: () => openOption(screen) },
            el('span', { class: 'row-title', text: title }), el('span', { class: 'row-value', text: optionValue(screen) }))))),
      ], el('button', { type: 'button', id: 'back', onclick: back, text: 'Back' })),
      hint: '↑/↓ select · Enter change · Esc back',
      focus: ui.optionFrom ? `#option-${ui.optionFrom}` : 'button.row',
    }),

    network: () => {
      const draft = ui.draft;
      const choose = (value) => { draft.network = value; render(); };
      return {
        node: card(0, 'Network', wifi.phase ? wifiStatus() : [
          el('div', { class: 'options pair', role: 'radiogroup', 'aria-label': 'Network' },
            option('network', 'dhcp', draft.network === 'dhcp', 'Network cable, automatic address', ['The router gives the box its address'], choose),
            option('network', 'static', draft.network === 'static', 'Network cable, fixed address', ['Set address, gateway and DNS yourself'], choose),
            ui.server.wifi && option('network', 'wifi', draft.network === 'wifi', 'Wi-Fi', ['WPA2 or WPA3 Personal'], choose)),
          draft.network === 'wifi' ? null : el('div', { class: 'fields' },
            el('label', { for: 'port', text: 'Port' }),
            el('select', { id: 'port', onchange: (event) => { ui.error = ''; showError(); draft.adapter_mac = event.target.value; } }, portOptions()),
            draft.network === 'static' && [
              textField('address', 'Address/CIDR', draft.address, '192.0.2.10/24', (value) => { draft.address = value; }),
              textField('gateway', 'Gateway', draft.gateway, '192.0.2.1', (value) => { draft.gateway = value; }),
              textField('dns', 'DNS', draft.dns, '192.0.2.53', (value) => { draft.dns = value; }),
            ]),
        ], navButtons('Back', draft.network === 'wifi' ? 'Choose a Wi-Fi' : 'Save')),
        hint: '↑/↓ select · Tab next field · Enter save · Esc back',
      };
    },

    software: () => ({
      node: card(0, 'Software', [
        el('h2', { text: 'Release source' }),
        el('div', { class: 'options pair', role: 'radiogroup' },
          option('source', 'official', !ui.customSource, 'Official releases', ['The public YouEye repository'], () => { chooseSource(false); }),
          option('source', 'custom', ui.customSource, 'Repository URL', ['Follow releases from another repository'], () => { chooseSource(true); })),
        ui.customSource ? el('div', { class: 'fields' },
          textField('repository', 'Repository URL', ui.choices.repository, 'https://forge.example/owner/YouEye', (value) => { ui.choices.repository = value; })) : null,
        el('h2', { text: 'Channel' }),
        el('div', { class: 'options pair', role: 'radiogroup' },
          offeredChannels().map((channel) => option('channel', channel.id, ui.choices.channel === channel.id, channel.title, [channel.detail], (value) => { ui.choices.channel = value; }))),
        ui.customSource ? null : el('p', { class: 'muted small', text: 'For Alpha or Dev builds, choose Repository URL as the source.' }),
      ], navButtons('Back', 'Save')),
      hint: '↑/↓ select · Tab next group · Enter save · Esc back',
    }),

    ssh: () => ({
      node: card(0, 'SSH keys', [
        el('div', { class: 'options', role: 'radiogroup' },
          option('ssh', 'none', !ui.sshPaste, 'No SSH key', ['Public-key SSH remains disabled unless added later'], () => { ui.sshPaste = false; render(); }),
          option('ssh', 'paste', ui.sshPaste, 'Paste public key', ['Authorize one public key for root SSH access'], () => { ui.sshPaste = true; render(); })),
        ui.sshPaste ? el('div', { class: 'fields' },
          textField('ssh-key', 'Public key', ui.choices.ssh_key, 'ssh-ed25519 AAAA...', (value) => { ui.choices.ssh_key = value; })) : null,
      ], navButtons('Back', 'Save')),
      hint: '↑/↓ select · Tab key field · Enter save · Esc back',
    }),

    console: () => {
      const rows = [
        el('p', { text: 'The owner and admins sign in on the console (Ctrl+Alt+F2) with their YouEye ID password. Root is locked unless you set a password here.' }),
        el('div', { class: 'options' },
          checkbox(ui.rootPassword, 'Root password', 'Advanced: for emergencies only; most people leave this off', (value) => {
            ui.rootPassword = value;
            if (!value) ui.passwordSSH = false;
            render();
          }),
          ui.rootPassword ? checkbox(ui.passwordSSH, 'Password SSH', 'Allow SSH with a password from the local network', (value) => { ui.passwordSSH = value; }) : null),
      ];
      if (ui.rootPassword) {
        rows.push(el('div', { class: 'fields' },
          textField('password', 'New password', '', '', () => {}, 'password'),
          textField('confirm', 'Confirm password', '', '', () => {}, 'password')));
        rows.push(el('p', { class: 'muted small', text: 'Only a yescrypt hash of the root password is stored. Leave both fields empty to keep a password set before.' }));
      }
      return {
        node: card(0, 'Root password', rows, navButtons('Back', 'Save')),
        hint: 'Tab move · Space toggle · Enter save · Esc back',
      };
    },

    review: () => {
      const disk = selectedDisk();
      const c = choices();
      const offer = refused() && ui.release.channel;
      const rows = [
        ['Drive', [`${disk.model || 'Unknown model'} · ${friendlySize(disk.size)}`, el('span', { class: 'mono', text: disk.path })]],
        ['Network', networkSummary(c)],
        ['Software', softwareSummary(c)],
        // What was set under Advanced options; the defaults are not worth a row.
        c.ssh_key.trim() ? ['SSH keys', sshKeySummary(c.ssh_key)] : null,
        ui.rootPassword ? ['Root password', ui.rootPasswordSummary] : null,
      ].filter(Boolean);
      const technical = [
        ['Drive', `${disk.path} · ${disk.size} · serial ${disk.serial}`, 'mono'],
        c.adapter_mac && c.network !== 'wifi' ? ['Port', `${portLabel(c.adapter_mac)} (${c.adapter_mac})`, 'mono'] : null,
        ui.customSource ? ['Repository', c.repository, 'mono'] : null,
        ['Source tree', ui.server.source_tree, 'mono'],
        ['Layout', '1 GiB ESP · 4 GiB Recovery · 6 GiB System A · 6 GiB System B · 4 GiB State; YE-DATA uses the rest'],
      ].filter(Boolean);
      const list = (entries) => el('dl', { class: 'review' },
        entries.map(([term, value, kind]) => [el('dt', { text: term }), el('dd', { class: kind }, value)]));
      const details = el('details', { open: ui.detailsOpen }, el('summary', { id: 'details', text: 'Details' }), list(technical));
      details.addEventListener('toggle', () => { ui.detailsOpen = details.open; });
      return {
        node: card('review', 'Review installation', [
          list(rows),
          details,
          refused() ? [
            el('p', { class: 'notice', role: 'alert', text: ui.release.text }),
            offer ? el('button', { type: 'button', id: 'use-channel', onclick: useOffered, text: `Use ${channelTitle(offer)}` }) : null,
          ] : [
            ui.server.offline ? null : el('p', { class: 'muted small', text: [FIRST_START_INTERNET, ui.release.state === 'downloads' && ui.release.text].filter(Boolean).join(' ') }),
            el('p', { class: 'notice', text: eraseWarning(disk) }),
          ],
        ], [
          el('button', { type: 'button', id: 'back', onclick: back, text: 'Back' }),
          el('div', { class: 'right' },
            el('button', { type: 'button', id: 'options', class: 'quiet', onclick: openOptions, text: 'Advanced options' }),
            // It keeps the focus when a refusal arrives; pressed then, it leads to what helps.
            el('button', { type: 'button', id: 'next', class: 'primary', onclick: next, text: 'Install', 'aria-disabled': refused() ? 'true' : null })),
        ]),
        hint: refused() ? 'Enter choose · Esc back' : 'Enter install · Esc back',
        focus: '#next',
      };
    },

    erase: () => {
      const disk = selectedDisk();
      return {
        node: card(0, 'Erase this drive?', [
          el('p', { class: 'notice', text: eraseWarning(disk) }),
          el('div', { class: 'erase-drive' },
            el('span', { class: 'drive-size', text: friendlySize(disk.size) }),
            el('span', { class: 'option-body' },
              el('span', { class: 'option-title', text: disk.model || 'Unknown model' }),
              el('span', { class: 'mono', text: `${disk.path} · serial ${disk.serial}` }))),
          el('p', { text: 'Every system, setting, app and file on this drive is lost. This cannot be undone.' }),
        ], [
          el('button', { type: 'button', id: 'back', 'data-focus': true, onclick: back, text: 'No, go back' }),
          el('div', { class: 'right' }, el('button', { type: 'button', id: 'next', class: 'danger', onclick: next, text: 'Yes, erase and install' })),
        ]),
        hint: '←/→ choose · Enter confirm · Esc back',
      };
    },

    progress: () => ({
      node: progressNode(),
      hint: 'Please wait',
    }),

    done: () => ({
      node: heroCard('/youeye-symbol-happy.svg', 'YouEye installed', [
        el('p', { text: 'YouEye is on the drive, with a second system for safe updates and a Recovery system. Everything that was written was read back and checked.' }),
        el('p', { class: 'notice calm big', text: 'Remove the USB stick or press Enter: the machine turns off.' }),
        el('p', { class: 'muted small', text: `${firstStart()} The owner and admins sign in on the console (Ctrl+Alt+F2) with their YouEye ID password. Root is for emergencies and stays locked unless you set a root password.` }),
      ], turnOffButton()),
      hint: 'Enter turn off',
    }),

    failed: () => ({
      node: card(0, 'Installation failed', [
        el('p', { class: 'notice', text: ui.progress.error || 'The installer stopped.' }),
        el('p', { class: 'muted', text: 'The installer changes nothing more on the drive.' }),
      ], turnOffButton()),
      hint: 'Enter turn off',
    }),

    off: () => ({
      node: heroCard('/youeye-symbol-closed.svg', 'Turning off', el('p', { class: 'big', text: 'The machine is turning off. You can remove the USB stick.' })),
      hint: 'Goodbye',
    }),
  };

  // ---- Moving between screens --------------------------------------------------
  async function check() {
    await api('/api/check', choices());
  }

  // Pages without the network leave it out: a fixed address may wait for its
  // cable, which the review and the network page say.
  async function checkPage() {
    await api('/api/check', { ...choices(), network: 'dhcp', adapter_mac: '', address: '', gateway: '', dns: '', wifi_ssid: '', wifi_security: '' });
  }

  async function next() {
    if (ui.busy || ui.dialog || wifi.phase) return;
    const ticket = ++ui.navigation;
    const screen = ui.screen;
    const selection = JSON.stringify(choices());
    const current = () => ticket === ui.navigation && ui.screen === screen && selection === JSON.stringify(choices());
    ui.busy = true;
    ui.error = '';
    try {
      switch (ui.screen) {
        case 'welcome':
          if (!ui.server || ui.server.phase !== 'choose') throw new Error('The installer is still getting ready.');
          break;
        case 'disk':
          if (!ui.choices.disk) throw new Error('No disk is selected.');
          await checkPage();
          if (!current()) return;
          ui.wifiStep = needsWiFi();
          if (ui.wifiStep) openWiFi('disk');
          else openReview();
          return;
        case 'wifi':
          ui.busy = false;
          await joinWiFi();
          return;
        case 'network':
          await saveNetwork(current);
          return;
        case 'software':
          if (ui.customSource && !ui.choices.repository.trim()) throw new Error(CUSTOM_REPOSITORY_REQUIRED);
          await checkPage();
          if (!current()) return;
          askRelease();
          break;
        case 'ssh':
          if (ui.sshPaste && !ui.choices.ssh_key.trim()) throw new Error('Paste a public SSH key, or select No SSH key.');
          await checkPage();
          break;
        case 'console': {
          const password = document.getElementById('password');
          const confirm = document.getElementById('confirm');
          const result = await api('/api/console', {
            root_password: ui.rootPassword, password_ssh: ui.passwordSSH,
            password: password ? password.value : '', confirm: confirm ? confirm.value : '',
          });
          if (password) password.value = '';
          if (confirm) confirm.value = '';
          ui.rootPasswordSummary = result.console.summary;
          break;
        }
        case 'review':
          if (!refused()) await check();
          if (!current()) return;
          if (refused()) {
            const helps = document.getElementById('use-channel') || document.getElementById('options');
            if (helps) helps.focus();
            return;
          }
          break;
        case 'erase':
          try {
            await api('/api/install', { choices: choices(), erase_confirmed: true });
          } catch (error) {
            // The release was refused meanwhile: the review says why.
            if (error.release) keepVerdict(error.release);
            if (!refused()) throw error;
            ui.busy = false;
            openReview();
            return;
          }
          ui.progress = { stage: 'Starting the installation', detail: '', percent: 0 };
          ui.busy = false;
          go('progress');
          follow();
          return;
        default:
          return;
      }
      if (current()) go(order().includes(screen) ? screenAfter(screen) : 'options');
    } catch (error) {
      if (!current()) return;
      ui.error = error.message;
      showError();
    } finally {
      if (ticket === ui.navigation) {
        ui.busy = false;
      }
    }
  }

  function back() {
    if (ui.screen === 'wifi') return backFromWiFi();
    // Save is leaving the Wi-Fi; that cannot be stopped halfway.
    if (ui.screen === 'network' && wifi.phase) return;
    if (['software', 'ssh', 'network'].includes(ui.screen)) invalidateNavigation();
    if (ui.busy) return;
    ui.error = '';
    if (ui.screen === 'welcome') return askPowerOff();
    if (ui.screen === 'options') return openReview();
    if (OPTIONS.some(([screen]) => screen === ui.screen)) return dropOption();
    if (ui.screen === 'erase') {
      ui.error = 'Installation cancelled. No disks were changed.';
      return openReview();
    }
    const previous = screenBefore(ui.screen);
    if (previous === 'wifi') return openWiFi('disk');
    if (previous) go(previous);
  }

  function askPowerOff() {
    const close = () => { ui.dialog = null; render(); };
    const node = el('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true' },
      el('section', { class: 'card' },
        el('h1', { text: 'Turn off without installing?' }),
        el('p', { class: 'muted', text: 'No drive has been changed.' }),
        el('div', { class: 'actions' },
          el('button', { type: 'button', 'data-focus': true, onclick: close, text: 'No, go back' }),
          el('div', { class: 'right' }, el('button', { type: 'button', class: 'danger', onclick: powerOff, text: 'Turn off' })))));
    ui.dialog = { node, close };
    render();
  }

  async function powerOff() {
    try {
      await api('/api/poweroff', {});
      ui.dialog = null;
      go('off');
    } catch (error) {
      ui.error = error.message;
      showError();
    }
  }

  function follow() {
    if (ui.events) ui.events.close();
    const events = new EventSource('/api/progress');
    ui.events = events;
    events.addEventListener('progress', (message) => {
      const event = JSON.parse(message.data);
      if (event.percent < ui.progress.percent) event.percent = ui.progress.percent;
      ui.progress = event;
      if (event.done) {
        events.close();
        ui.events = null;
        go(event.error ? 'failed' : 'done');
      } else if (ui.screen === 'progress') {
        if (ui.rendered === 'progress') updateProgress();
        else render();
      }
    });
    events.onerror = () => {
      if (ui.events === events && events.readyState === EventSource.CLOSED) {
        ui.events = null;
        setTimeout(refresh, 1000);
      }
    };
  }

  // ---- Keyboard ----------------------------------------------------------------
  window.addEventListener('keydown', (event) => {
    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      return;
    }
    const target = event.target;
    const typing = target && target.tagName === 'INPUT' && (target.type === 'text' || target.type === 'password');
    if (event.key === 'Backspace' && !typing) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (ui.dialog) return ui.dialog.close();
      if (choosing()) back();
      return;
    }
    if (event.key === 'Enter') {
      if (target && (target.tagName === 'BUTTON' || target.tagName === 'SUMMARY')) return; // it acts itself
      event.preventDefault();
      if (ui.dialog) return;
      if (target && target.type === 'checkbox') {
        target.click();
        return;
      }
      if (choosing()) next();
      return;
    }
    // Arrow keys move between buttons on the confirmation screens.
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown')
        && target && target.tagName === 'BUTTON') {
      const scope = ui.dialog ? ui.dialog.node : app;
      const buttons = [...scope.querySelectorAll('button:not(:disabled)')];
      const index = buttons.indexOf(target);
      if (index >= 0 && buttons.length > 1) {
        event.preventDefault();
        const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
        buttons[(index + step + buttons.length) % buttons.length].focus();
      }
    }
  });

  // A reload (or a restarted kiosk) resumes from the installer's own state.
  go('loading');
  refresh();
  // Tell the launcher the page really painted; without this it falls back to
  // the text installer.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    api('/api/ui-ready', {}).catch(() => {});
  }));
})();
