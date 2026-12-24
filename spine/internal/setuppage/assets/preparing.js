// Preparing YouEye: polls /api/preparing every 2 s and, once the box is
// ready, reloads the same address, which then shows the claim page.
// The YouEye symbol watches the bar: its pupil follows the fill's end (the logo kit's "Loading bar" motion),
// circles while the box restarts or has not answered yet ("Thinking"), blinks now and then, and smiles when
// setup is ready.
(function () {
  "use strict";
  var started = Date.now();
  var GRACE_MS = 60000;      // errors in the first minute just mean "starting"
  var HTTPS_SWITCH_MS = 20000; // on HTTPS a new certificate can block the probe
  var everAnswered = false;
  var switchingSince = 0;
  var openedLogForError = false;
  var LEAD = "This usually takes 3 to 15 minutes. Setup opens here by itself.";
  var $ = function (id) { return document.getElementById(id); };

  var stageNames = {
    starting: "Starting", network: "Checking the network", system_image: "Downloading the updated system", core_selection: "Checking the System selection",
    adopting_spine: "Starting the system service", core_convergence: "Checking the System release",
    release_convergence: "Checking the System release", system_restart: "Restarting to continue",
    preparing: "Preparing the installation", storage: "Preparing storage", incus: "Starting the container runtime",
    system_core: "Starting the system core", server_interface: "Installing the Control Panel",
    database: "Setting up the database", web_gateway: "Setting up the web gateway",
    network_shield: "Setting up the network shield", ui: "Installing the dashboard", ai: "Building the AI service",
    verifying: "Running health checks", finalizing: "Finishing up", setup: "Opening setup", complete: "Ready",
    retrying: "Retrying", needs_attention: "Needs attention"
  };

  // The eye. Look offsets are in the kit's units: 1 = 44.4 of the symbol's 256 (its resting glance, 0.27 / -0.27,
  // is the symbol's own pupil position).
  var REST = [0.27, -0.27], MAX_OFFSET = 44.4;
  var calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  function eye(mode, progress) {
    var el = $("eye"), lx = REST[0], ly = REST[1];
    el.classList.toggle("thinking", mode === "thinking" && !calm);
    el.classList.toggle("happy", mode === "happy");
    if (mode === "watching") { lx = -0.8 + 1.6 * Math.max(0, Math.min(1, progress)); ly = 0.75; }
    else if (mode === "thinking") { lx = calm ? REST[0] : 0; ly = calm ? REST[1] : 0; }
    else if (mode === "worried") { lx = 0; ly = 0.9; }
    $("look").style.transform = "translate(" + (lx * MAX_OFFSET).toFixed(1) + "px, " + (ly * MAX_OFFSET).toFixed(1) + "px)";
  }
  function blink() {
    if (calm) { return; }
    window.setTimeout(function () {
      $("eye").classList.add("blink");
      window.setTimeout(function () { $("eye").classList.remove("blink"); blink(); }, 140);
    }, 3500 + Math.random() * 3500);
  }

  function text(id, value) { $(id).textContent = value; }
  function show(id, on) { $(id).classList.toggle("hidden", !on); }

  function notice(message, isError) {
    var el = $("notice");
    el.textContent = message || "";
    el.classList.toggle("error", !!isError);
    show("notice", !!message);
  }

  function render(s) {
    var missing = s.state === "waiting"; // no failure: it goes on by itself
    var waiting = s.state === "restarting" || missing;
    if (missing && s.title) { text("title", s.title); text("lead", s.detail); }
    $("bar").classList.toggle("waiting", waiting);
    $("bar").classList.toggle("error", s.state === "needs_attention");
    eye(missing ? "worried" : waiting ? "thinking" : s.state === "needs_attention" || (s.network && !s.network.online) ? "worried" : "watching", s.percent / 100);
    $("fill").style.width = waiting ? "" : Math.max(2, s.percent) + "%";
    $("bar").setAttribute("aria-valuenow", String(s.percent));
    text("stage", missing ? "Waiting" : stageNames[s.stage] || s.detail || "Working");
    text("percent", waiting ? "" : s.percent + "%");
    var message = "", isError = false;
    if (missing) {
      // The title and the sentence under it say it all.
    } else if (s.state === "needs_attention" && s.title) {
      message = s.title + ". " + (s.detail || "");
      isError = true;
    } else if (s.state === "needs_attention") {
      message = "Setup stopped after " + s.attempt + " attempts. " + (s.detail || "") +
        " Check the network cable and internet connection, then try again.";
      isError = true;
    } else if (s.network && !s.network.online) {
      message = "The box has no working network yet. " + (s.network.problem || "Check the network cable.");
      isError = true;
    } else if (s.network && !s.network.dns) {
      message = "The box can't look up internet names (DNS). " + (s.network.problem || "") + " It keeps trying.";
    } else if (s.state === "retrying") {
      message = "Something went wrong; trying again (attempt " + (s.attempt + 1) + " of " + s.max_attempts + "). " + (s.detail || "");
    } else if (s.state === "restarting") {
      message = "The box is restarting to continue. This page comes back by itself.";
    } else if (s.network && s.network.no_internet && s.state !== "complete") {
      message = "No internet: YouEye sets itself up from the installer's files, and updates itself once the box is online.";
    }
    notice(message, isError);
    show("retry", s.state === "needs_attention");
    text("logtext", s.log && s.log.length ? s.log.join("\n") : "No details yet.");
    if (isError && !openedLogForError) { $("log").open = true; openedLogForError = true; }
    if (!isError) { openedLogForError = false; }
    var parts = [];
    if (s.addresses && s.addresses.local) parts.push("http://" + s.addresses.local);
    if (s.addresses && s.addresses.ip) parts.push("http://" + s.addresses.ip);
    if (s.ca_fingerprint) {
      $("fingerprint").textContent = "Box certificate (SHA-256): " + s.ca_fingerprint +
        ". If you trust the box's certificate, check that it matches the one on the box's screen.";
      show("fingerprint", true);
    }
    if (parts.length) {
      $("addresses").textContent = "This page is also at " + parts.join(" and ") + ".";
      show("addresses", true);
    }
  }

  function showSwitching() {
    eye("happy");
    $("bar").classList.remove("waiting", "error");
    text("title", "Almost ready");
    text("lead", "Setup opens in a moment.");
    text("stage", "Opening setup");
    text("percent", "");
    $("fill").style.width = "100%";
    notice("", false);
    show("retry", false);
  }

  function reload() { window.location.reload(); }

  // The Control Panel answers /api/ping; this page's server never does.
  function probe() {
    if (!switchingSince) switchingSince = Date.now();
    fetch("/api/ping", { cache: "no-store" }).then(function (res) {
      if (res.ok) { reload(); }
      else { maybeReloadAnyway(); }
    }, maybeReloadAnyway);
  }

  // Over HTTPS the Control Panel has a different certificate, so the browser
  // refuses the probe until the owner accepts it; reload and let it ask.
  function maybeReloadAnyway() {
    if (location.protocol === "https:" && Date.now() - switchingSince > HTTPS_SWITCH_MS) { reload(); }
  }

  function tick() {
    fetch("/api/preparing", { cache: "no-store", headers: { "Accept": "application/json" } }).then(function (res) {
      if (!res.ok) { throw new Error("status " + res.status); }
      return res.json();
    }).then(function (s) {
      everAnswered = true;
      if (s.state === "complete") { showSwitching(); probe(); return; }
      switchingSince = 0;
      text("title", "Preparing YouEye");
      text("lead", LEAD);
      render(s);
    }, function () {
      if (!everAnswered && Date.now() - started < GRACE_MS) {
        text("stage", "Starting");
        $("bar").classList.add("waiting");
        eye("thinking");
        probe();
        return;
      }
      if (everAnswered) { showSwitching(); }
      else { notice("Waiting for the box to answer…", false); }
      probe();
    }).then(function () { window.setTimeout(tick, 2000); });
  }

  $("retry").addEventListener("click", function () {
    var button = $("retry");
    button.disabled = true;
    fetch("/api/preparing/retry", { method: "POST", headers: { "X-YouEye-Preparing": "retry" } }).then(function (res) {
      if (!res.ok && res.status !== 409) { notice("Retry didn't start. Wait a minute and try again.", true); }
    }, function () {}).then(function () { window.setTimeout(function () { button.disabled = false; }, 5000); });
  });

  eye("thinking");
  blink();
  tick();
})();
