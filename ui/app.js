/*
 * Commonwealth Frontier RP terminal: page script.
 *
 * Runs inside the CEF view, not in the client isolate: there is no scripting API here. The whole
 * bridge is two things the framework provides:
 *   callEvent(name, payloadJson)                page -> client script (Web.on in client/ui.ts)
 *   window "CustomEvent" with event.detail      client script -> page (Web.emit)
 *
 * Every string shown here can come from another player (names, bounty reasons), so the DOM is only
 * ever built with textContent, never innerHTML.
 */
(function () {
  "use strict";

  // ------------------------------------------------------------------------------------------
  // Bridge
  // ------------------------------------------------------------------------------------------

  function send(name, payload) {
    var json = payload === undefined || payload === null ? null : JSON.stringify(payload);
    if (typeof window.callEvent === "function") {
      window.callEvent(name, json);
    } else {
      console.log("[cfrp:ui] (no callEvent bridge) " + name + " " + json);
    }
  }

  function listen(name, handler) {
    window.addEventListener(name, function (event) {
      try {
        handler(event.detail);
      } catch (error) {
        console.error("[cfrp:ui] " + name + " handler failed: " + (error && error.message ? error.message : error));
      }
    });
  }

  // ------------------------------------------------------------------------------------------
  // DOM helpers
  // ------------------------------------------------------------------------------------------

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, options, children) {
    var node = document.createElement(tag);
    options = options || {};
    if (options.className) node.className = options.className;
    if (options.text !== undefined) node.textContent = String(options.text);
    if (options.title) node.title = options.title;
    if (options.type) node.type = options.type;
    if (options.disabled) node.disabled = true;
    if (options.attrs) {
      Object.keys(options.attrs).forEach(function (key) {
        node.setAttribute(key, options.attrs[key]);
      });
    }
    if (options.onClick) node.addEventListener("click", options.onClick);
    (children || []).forEach(function (child) {
      if (child) node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function clock(ms) {
    var total = Math.max(0, Math.ceil(ms / 1000));
    var m = Math.floor(total / 60);
    var s = total % 60;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  function caps(n) {
    return Number(n || 0).toLocaleString("en-US") + " CAPS";
  }

  function footer(text) {
    $("foot-msg").textContent = "> " + text + "_";
  }


  // ------------------------------------------------------------------------------------------
  // Interface sounds: short synthesized clicks in the spirit of a Pip-Boy (no game audio files).
  // ------------------------------------------------------------------------------------------

  var audio = null;
  var lastSfx = 0;

  function sfx(kind) {
    try {
      var now = Date.now();
      if (kind === "move" && now - lastSfx < 40) return;
      lastSfx = now;
      if (!audio) {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        audio = new Ctx();
      }
      if (audio.state === "suspended") audio.resume();
      var t = audio.currentTime;
      var spec = {
        move: [[1800, 0.018, 0.035, "square"]],
        select: [[1200, 0.03, 0.05, "square"], [1650, 0.03, 0.04, "square", 0.035]],
        confirm: [[900, 0.05, 0.06, "square"], [1350, 0.05, 0.05, "square", 0.05], [1800, 0.06, 0.04, "square", 0.1]],
        tab: [[700, 0.04, 0.05, "triangle"], [1400, 0.03, 0.03, "square", 0.02]],
        open: [[180, 0.22, 0.06, "sawtooth"], [2400, 0.05, 0.02, "square", 0.18]],
        close: [[2000, 0.03, 0.03, "square"], [160, 0.16, 0.05, "sawtooth", 0.03]],
        warn: [[440, 0.09, 0.06, "square"], [440, 0.09, 0.06, "square", 0.13]],
        error: [[120, 0.22, 0.08, "sawtooth"]],
        notify: [[1500, 0.04, 0.03, "sine"], [2200, 0.06, 0.03, "sine", 0.05]],
        good: [[1200, 0.05, 0.03, "sine"], [1800, 0.08, 0.035, "sine", 0.06]],
        coin: [[2600, 0.05, 0.03, "triangle"], [3400, 0.09, 0.03, "triangle", 0.05], [3900, 0.12, 0.02, "sine", 0.1]],
        xp: [[660, 0.06, 0.03, "square"], [990, 0.06, 0.03, "square", 0.06], [1320, 0.1, 0.03, "square", 0.12]],
        siren: [[880, 0.12, 0.03, "triangle"], [660, 0.12, 0.03, "triangle", 0.13], [880, 0.12, 0.03, "triangle", 0.26]],
        level: [[523, 0.14, 0.05, "square"], [659, 0.14, 0.05, "square", 0.12], [784, 0.14, 0.05, "square", 0.24], [1047, 0.4, 0.06, "square", 0.36], [1568, 0.5, 0.025, "sine", 0.36]],
      }[kind];
      if (!spec) return;
      spec.forEach(function (s) {
        var osc = audio.createOscillator();
        var gain = audio.createGain();
        var start = t + (s[4] || 0);
        osc.type = s[3];
        osc.frequency.setValueAtTime(s[0], start);
        if (kind === "open") osc.frequency.exponentialRampToValueAtTime(s[0] * 3, start + s[1]);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(s[2], start + 0.005);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + s[1]);
        osc.connect(gain);
        gain.connect(audio.destination);
        osc.start(start);
        osc.stop(start + s[1] + 0.02);
      });
    } catch (e) {
      /* sound is decoration only */
    }
  }

  // Every button and list row ticks on hover and clicks on press, as the Pip-Boy does.
  document.addEventListener("mouseover", function (event) {
    var t = event.target && event.target.closest && event.target.closest(".btn, .tab, .list.selectable li, .cs-option, .cs-choice, .cs-step, .button-pill, .wheel-item, .cs-card");
    if (t && !t.disabled && t !== document.__cfrpHover) sfx("move");
    document.__cfrpHover = t;
  });
  document.addEventListener("click", function (event) {
    var t = event.target && event.target.closest && event.target.closest("button");
    if (!t) return;
    if (t.disabled) return sfx("error");
    if (t.classList.contains("tab") || t.classList.contains("cs-step")) return;
    if (t.id === "career-lock" || t.id === "close") return;
    sfx("select");
  });

  // ------------------------------------------------------------------------------------------
  // Voice HUD (client/voice.ts)
  // ------------------------------------------------------------------------------------------

  function renderVoice(v) {
    var box = $("voicehud");
    box.hidden = !v || !v.visible;
    if (box.hidden) return;
    box.classList.toggle("talking", !!v.talking);
    box.classList.toggle("nomic", !v.hasMic);
    $("vh-tier").textContent = v.tierName;
    $("vh-key").textContent = v.key || "N";
    Array.prototype.forEach.call($("vh-meter").children, function (seg, i) {
      seg.classList.toggle("on", i <= v.tier);
    });
    var list = $("vh-talkers");
    clear(list);
    (v.talkers || []).forEach(function (name) {
      list.appendChild(el("li", { text: name }));
    });
  }

  // ------------------------------------------------------------------------------------------
  // Custom HUD
  // ------------------------------------------------------------------------------------------

  var hud = { last: null, hpShown: -1, ghostTimer: null, compassBuilt: false, clipShown: null, voice: null };
  var COMPASS_PX_PER_DEG = 4;

  function buildCompass() {
    if (hud.compassBuilt) return;
    var strip = $("hud-compass-strip");
    clear(strip);
    var names = { 0: "N", 45: "NE", 90: "E", 135: "SE", 180: "S", 225: "SW", 270: "W", 315: "NW" };
    // Two and a half turns, so any heading has a full window of marks on both sides.
    for (var d = -360; d <= 720; d += 5) {
      var n = ((d % 360) + 360) % 360;
      var mark = el("div", { className: "hud-cmark" });
      mark.style.left = ((d + 360) * COMPASS_PX_PER_DEG) + "px";
      mark.appendChild(el("i"));
      if (names[n] !== undefined) {
        mark.className += " major cardinal" + (n === 0 ? " north" : "");
        mark.appendChild(el("span", { text: names[n] }));
      } else if (n % 15 === 0) {
        mark.className += " major";
        mark.appendChild(el("span", { text: String(n) }));
      }
      strip.appendChild(mark);
    }
    hud.compassBuilt = true;
  }

  function renderCompass(v) {
    var box = $("hud-compass");
    box.hidden = v.heading === null || v.heading === undefined;
    if (box.hidden) return;
    buildCompass();
    var win = box.querySelector(".hud-compass-window");
    var half = (win.clientWidth || 600) / 2;
    $("hud-compass-strip").style.transform = "translateX(" + (half - (v.heading + 360) * COMPASS_PX_PER_DEG) + "px)";
    $("hud-bearing").textContent = ("00" + v.heading).slice(-3);
    if (typeof v.hour === "number") {
      var h = Math.floor(v.hour), m = Math.round((v.hour - h) * 60);
      $("hud-clock").textContent = ("0" + h).slice(-2) + ":" + ("0" + m).slice(-2);
    }
    $("hud-zone").textContent = state.safeZone ? "SAFE ZONE" : "";
  }

  function renderMag(w) {
    var mag = $("hud-mag");
    // A pip per round up to 30; bigger magazines show as a percentage of the largest seen.
    var clip = w.clip || 0;
    hud.magMax = Math.max(hud.magMax || 0, clip);
    if (hud.weaponForm !== w.name) { hud.magMax = clip; hud.weaponForm = w.name; }
    var cap = Math.min(30, hud.magMax);
    var shown = hud.magMax <= 30 ? clip : Math.round((clip / hud.magMax) * 30);
    if (mag.children.length !== cap) {
      clear(mag);
      for (var i = 0; i < cap; i++) mag.appendChild(el("i"));
    }
    Array.prototype.forEach.call(mag.children, function (pip, i) { pip.classList.toggle("spent", i >= shown); });
  }

  function renderHud(v) {
    var box = $("hud");
    document.body.classList.toggle("hud-on", !!(v && v.visible));
    if (!v || !v.visible) {
      box.classList.remove("on");
      box.hidden = !hud.last;
      return;
    }
    box.hidden = false;
    box.classList.add("on");
    var hpPct = Math.max(0, Math.min(1, v.health / v.maxHealth));
    var radsPct = Math.max(0, Math.min(1, v.rads || 0));
    $("hud-hp-fill").style.width = (hpPct * 100).toFixed(1) + "%";
    $("hud-rads").style.width = (radsPct * 100).toFixed(1) + "%";
    $("hud-hp-num").textContent = String(v.health);
    $("hud-hp-max").textContent = "/ " + v.maxHealth;
    $("hud-armor").textContent = "DR " + (v.armor || 0);
    var radTag = $("hud-rad-tag");
    radTag.hidden = radsPct <= 0;
    radTag.textContent = "RAD " + Math.round(radsPct * 100) + "%";
    var hp = $("hud-hp");
    hp.classList.toggle("low", hpPct <= 0.35 && hpPct > 0.15);
    hp.classList.toggle("crit", hpPct <= 0.15);
    box.classList.toggle("crit", hpPct <= 0.15 && v.health > 0);
    // Damage: the lost chunk lingers white, then drains; the screen edge blooms and the plate jolts.
    var ghost = $("hud-hp-ghost");
    if (hud.hpShown >= 0 && v.health < hud.hpShown) {
      ghost.style.transition = "none";
      ghost.style.width = ((hud.hpShown / v.maxHealth) * 100).toFixed(1) + "%";
      void ghost.offsetWidth;
      if (hud.ghostTimer) clearTimeout(hud.ghostTimer);
      hud.ghostTimer = setTimeout(function () {
        ghost.style.transition = "";
        ghost.style.width = (hpPct * 100).toFixed(1) + "%";
      }, 420);
      box.classList.remove("hit");
      void box.offsetWidth;
      box.classList.add("hit");
    } else if (v.health >= hud.hpShown) {
      ghost.style.width = (hpPct * 100).toFixed(1) + "%";
    }
    hud.hpShown = v.health;
    var apPct = Math.max(0, Math.min(1, v.ap / v.apMax));
    $("hud-ap-fill").style.width = (apPct * 100).toFixed(1) + "%";
    $("hud-ap-text").textContent = String(v.ap);
    $("hud-ap").classList.toggle("draining", !!v.sprinting);
    var w = v.weapon;
    var wbox = $("hud-weapon");
    wbox.classList.toggle("on", !!(w && (w.drawn || v.aiming)));
    if (w) {
      $("hud-weapon-name").textContent = (w.name || (w.melee ? "MELEE" : "WEAPON")).toUpperCase();
      var ranged = !w.melee && w.clip !== null;
      var clipEl = $("hud-clip");
      if (ranged && hud.clipShown !== null && w.clip !== hud.clipShown) {
        clipEl.classList.remove("bump");
        void clipEl.offsetWidth;
        clipEl.classList.add("bump");
      }
      hud.clipShown = ranged ? w.clip : null;
      clipEl.textContent = ranged ? String(w.clip) : "";
      $("hud-reserve").textContent = ranged ? String(w.reserve) : "";
      $("hud-ammo-name").textContent = ranged ? (w.ammoName || "").toUpperCase() : "";
      wbox.classList.toggle("melee", !ranged);
      wbox.classList.toggle("empty", ranged && w.clip === 0);
      $("hud-reload").textContent = ranged && w.clip === 0 && w.reserve === 0 ? "NO AMMO" : "RELOAD [R]";
      wbox.classList.toggle("low", ranged && w.clip > 0 && w.reserve === 0);
      if (ranged) renderMag(w);
    }
    renderCompass(v);
    hud.last = v;
    renderHudChips();
  }

  function renderHudChips() {
    var chips = $("hud-chips");
    clear(chips);
    var p = state.profile;
    var v = hud.last || {};
    var add = function (text, cls) { chips.appendChild(el("span", { className: "hud-chip " + (cls || ""), text: text })); };
    if (p) add(Number(p.caps || 0).toLocaleString("en-US") + " CAPS", "caps");
    if (v.sneaking) add("SNEAKING", "stealth");
    if (state.safeZone) add("SAFE ZONE", "safe");
    if (!p) return;
    if (p.onDuty) add("ON DUTY", "duty");
    if (p.bounty > 0) add("WANTED " + Number(p.bounty).toLocaleString("en-US"), "wanted");
    if (p.cuffed) add("RESTRAINED", "warn");
    if (p.jailedForSeconds > 0) add("JAILED " + clock(p.jailedForSeconds * 1000), "warn");
  }

  // ------------------------------------------------------------------------------------------
  // Trade (hub vendors)
  // ------------------------------------------------------------------------------------------

  function myLevel() {
    return state.profile && state.profile.wasteland ? state.profile.wasteland.level : 1;
  }

  function lockedFor(o) {
    return (o.minLevel || 0) > myLevel();
  }

  function renderVendor() {
    var v = state.vendor;
    if (!v) return;
    $("vendor-none").hidden = true;
    $("vendor-body").hidden = false;
    $("vendor-name").textContent = "- " + v.name.toUpperCase();
    $("vendor-trade").textContent = v.trade.toUpperCase();
    $("vendor-hub").textContent = "  ·  " + v.hub.toUpperCase();
    $("vendor-purse").textContent = Number(v.purse).toLocaleString("en-US");
    $("vendor-restock").textContent = v.restockMinutes + " MIN";
    $("head-caps").textContent = caps(v.caps);
    var cats = ["ALL"];
    v.offers.forEach(function (o) { if (cats.indexOf(o.category) < 0) cats.push(o.category); });
    if (cats.indexOf(state.vendorCat) < 0) state.vendorCat = "ALL";
    var bar = $("vendor-cats");
    clear(bar);
    if (cats.length > 2) {
      cats.forEach(function (c) {
        bar.appendChild(el("button", {
          type: "button",
          className: "chip" + (c === state.vendorCat ? " on" : ""),
          text: c.toUpperCase(),
          onClick: function () { state.vendorCat = c; sfx("move"); renderVendor(); },
        }));
      });
    }
    var body = $("vendor-offers");
    clear(body);
    v.offers.forEach(function (o) {
      if (state.vendorCat !== "ALL" && o.category !== state.vendorCat) return;
      var input = el("input", { type: "number", attrs: { min: "1", max: String(v.maxPerDeal), step: "1", value: "1" } });
      var qty = function () {
        var n = Math.floor(Number(input.value));
        return isFinite(n) && n >= 1 ? Math.min(n, v.maxPerDeal) : 0;
      };
      var fillPct = Math.min(100, Math.round((o.stock / Math.max(1, o.max)) * 100));
      var basePct = Math.min(100, Math.round((o.baseline / Math.max(1, o.max)) * 100));
      body.appendChild(el("tr", { className: o.stock <= 0 ? "soldout" : "" }, [
        el("td", {}, [el("span", { text: o.name }), lockedFor(o) ? el("span", { className: "lvl-lock", text: "LV " + o.minLevel }) : null]),
        el("td", {}, [
          el("div", { className: "stock" + (o.stock < o.baseline ? " short" : "") }, [
            el("div", { className: "stock-bar" }, [
              el("i", { attrs: { style: "width:" + fillPct + "%" } }),
              el("b", { attrs: { style: "left:" + basePct + "%" } }),
            ]),
            el("span", { text: o.stock <= 0 ? "SOLD OUT" : String(o.stock) }),
          ]),
        ]),
        el("td", { className: "num", text: o.price + " c" }),
        el("td", { className: "num muted", text: o.buyPrice > 0 ? o.buyPrice + " c" : "-" }),
        el("td", { className: "num", text: String(o.owned) }),
        el("td", {}, [
          el("div", { className: "deal" }, [
            input,
            el("button", {
              type: "button", className: "btn small", text: lockedFor(o) ? "LV " + o.minLevel : "BUY", disabled: o.stock <= 0 || lockedFor(o),
              onClick: function () {
                var n = qty();
                if (!n) return footer("ENTER A QUANTITY");
                sfx("confirm");
                send("ui:vendor:buy", { key: o.key, count: n });
              },
            }),
            el("button", {
              type: "button", className: "btn small ghost", text: "SELL", disabled: o.owned <= 0 || o.buyPrice <= 0,
              onClick: function () {
                var n = qty();
                if (!n) return footer("ENTER A QUANTITY");
                sfx("confirm");
                send("ui:vendor:sell", { key: o.key, count: n });
              },
            }),
          ]),
        ]),
      ]));
    });
  }

  // ------------------------------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------------------------------

  var TABS = ["character", "interact", "bounties", "caravans", "fence", "chems", "career", "vendor", "jobs", "gang", "stash", "barter", "holo", "map", "guide", "admin", "police"];
  var state = {
    open: false,
    tab: "character",
    theme: "amber",
    profile: null,
    targets: [],
    selectedTargetId: null,
    pendingAction: null,
    caravanStatus: null,
    caravanStatusAt: 0,
    bleedout: null,
    bleedoutAt: 0,
    chems: null,
    chemsAt: 0,
    career: null,
    careerAt: 0,
    careerPick: null,
    careerConfirm: false,
    careerRecipe: null,
    jobs: null,
    jobsAt: 0,
    jobsCat: "ALL",
    guideSec: "welcome",
    gang: null,
    gangColor: "rust",
    gangArm: null,
  };

  // ------------------------------------------------------------------------------------------
  // Terminal open / close / tabs
  // ------------------------------------------------------------------------------------------

  function setTab(tab, notifyScript) {
    if (TABS.indexOf(tab) === -1) return;
    if (state.open && tab !== state.tab) sfx("tab");
    state.tab = tab;
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (button) {
      button.classList.toggle("active", button.getAttribute("data-tab") === tab);
    });
    Array.prototype.forEach.call(document.querySelectorAll(".page"), function (page) {
      page.classList.toggle("active", page.getAttribute("data-page") === tab);
    });
    if (notifyScript) send("ui:tab", { tab: tab });
    footer("PAGE " + tab.toUpperCase());
  }

  function openTerminal(tab) {
    if (!state.open) sfx("open");
    state.open = true;
    document.body.classList.add("term-open");
    $("terminal").hidden = false;
    setTab(tab || state.tab, false);
  }

  function closeTerminal() {
    if (state.open) sfx("close");
    state.open = false;
    document.body.classList.remove("term-open");
    $("terminal").hidden = true;
    hideInteractForm();
  }

  function requestClose() {
    closeTerminal();
    send("ui:close", null);
  }

  function applyTheme(theme) {
    state.theme = theme === "green" ? "green" : "amber";
    document.body.classList.toggle("theme-green", state.theme === "green");
    document.body.classList.toggle("theme-amber", state.theme === "amber");
  }

  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (button) {
    button.addEventListener("click", function () {
      setTab(button.getAttribute("data-tab"), true);
    });
  });

  $("close").addEventListener("click", requestClose);

  $("theme-toggle").addEventListener("click", function () {
    var next = state.theme === "amber" ? "green" : "amber";
    applyTheme(next);
    send("ui:theme", { theme: next });
  });

  window.addEventListener("keydown", function (event) {
    if (!state.open) return;
    var typing = event.target && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA");
    if (event.key === "Escape" || event.key === "F2") {
      event.preventDefault();
      requestClose();
    } else if (event.key === "Tab" && !typing) {
      event.preventDefault();
      var tabs = TABS.filter(function (t) { return (t !== "admin" || isStaff()) && (t !== "police" || policeVisible()); });
      var index = tabs.indexOf(state.tab);
      var next = tabs[(index + (event.shiftKey ? tabs.length - 1 : 1)) % tabs.length];
      setTab(next, true);
    }
  });

  // ------------------------------------------------------------------------------------------
  // Character / faction ID
  // ------------------------------------------------------------------------------------------

  function renderProfile() {
    var p = state.profile;
    if (!p) return;
    applyTheme(p.theme);
    $("head-caps").textContent = caps(p.caps);
    $("foot-caps").textContent = caps(p.caps);
    $("foot-career-text").textContent = p.careerTitle ? p.careerTitle.toUpperCase() : "NO CAREER CHOSEN";
    document.querySelector(".tab-admin").hidden = !p.isAdmin;
    if (!p.isAdmin && state.tab === "admin") setTab("character", false);
    document.querySelector(".tab-police").hidden = !policeVisible();
    if (!policeVisible() && state.tab === "police") setTab("character", false);
    var level = state.career && state.career.career ? state.career.career.level : 0;
    $("foot-career-fill").style.width = level + "%";
    var duty = $("head-duty");
    duty.textContent = p.side === "lawman" ? (p.onDuty ? "ON DUTY" : "OFF DUTY") : p.factionTag;
    duty.classList.toggle("on", p.side === "lawman" && p.onDuty);

    $("pf-name").textContent = p.characterName;
    $("pf-reg").textContent = "CW-" + p.accountTag;
    $("pf-id").textContent = "#" + p.serverId;
    $("pf-faction").textContent = p.factionName + " [" + p.factionTag + "]";
    $("pf-rank").textContent = p.rankTitle + (p.isAdmin ? "  (STAFF)" : "");
    var status = [];
    if (p.cuffed) status.push("IN CUSTODY");
    if (p.jailedForSeconds > 0) status.push("JAILED " + clock(p.jailedForSeconds * 1000));
    if (p.side === "lawman") status.push(p.onDuty ? "ON DUTY" : "OFF DUTY");
    $("pf-status").textContent = status.length ? status.join(" / ") : "FREE CITIZEN";
    $("pf-caps").textContent = caps(p.caps);
    var bounty = $("pf-bounty");
    bounty.textContent = p.bounty > 0 ? caps(p.bounty) + " - WANTED" : "NONE";
    bounty.className = p.bounty > 0 ? "danger" : "";
    $("pf-gang").textContent = p.gang ? p.gang.name + " [" + p.gang.tag + "] - " + p.gang.rankTitle : "NONE";
    renderLevel(p.wasteland);

    var dutyButton = $("duty-toggle");
    dutyButton.hidden = p.side !== "lawman";
    dutyButton.textContent = p.onDuty ? "CLOCK OFF" : "CLOCK ON";

    var stats = $("pf-stats");
    clear(stats);
    [
      ["ARRESTS MADE", p.stats.arrests],
      ["TIMES ARRESTED", p.stats.timesArrested],
      ["HEISTS", p.stats.heists],
      ["CARAVANS RUN", p.stats.caravans],
      ["CHEMS COOKED", p.stats.chemsCooked],
      ["LIVES SAVED", p.stats.revives],
    ].forEach(function (row) {
      stats.appendChild(el("dt", { text: row[0] }));
      stats.appendChild(el("dd", { text: row[1] }));
    });

    var radios = $("radio-list");
    clear(radios);
    radios.appendChild(
      el("button", {
        type: "button",
        className: "pill button-pill" + (p.radioChannel === null ? " on" : ""),
        text: "OFF",
        onClick: function () {
          send("ui:radio", { channel: null });
        },
      }),
    );
    p.radioChannels.forEach(function (channel) {
      radios.appendChild(
        el("button", {
          type: "button",
          className: "pill button-pill" + (p.radioChannel === channel.id ? " on" : ""),
          text: channel.label.toUpperCase(),
          title: channel.id,
          onClick: function () {
            send("ui:radio", { channel: channel.id });
          },
        }),
      );
    });
  }

  $("duty-toggle").addEventListener("click", function () {
    send("ui:duty", null);
  });

  // ------------------------------------------------------------------------------------------
  // Interaction wheel
  // ------------------------------------------------------------------------------------------

  var ACTION_LABELS = {
    introduce: "INTRODUCE",
    show_id: "SHOW ID",
    give_caps: "GIVE CAPS",
    gang_invite: "GANG INVITE",
    revive: "STIMPAK",
    cuff: "CUFF",
    uncuff: "UNCUFF",
    frisk: "FRISK",
    confiscate: "SEIZE",
    arrest: "ARREST",
    rob: "ROB",
    post_bounty: "BOUNTY",
  };
  var LAW_ACTIONS = ["cuff", "uncuff", "frisk", "confiscate", "arrest"];
  var CRIME_ACTIONS = ["rob"];

  function selectedTarget() {
    for (var i = 0; i < state.targets.length; i += 1) {
      if (state.targets[i].serverId === state.selectedTargetId) return state.targets[i];
    }
    return null;
  }

  function renderTargets() {
    var list = $("interact-targets");
    clear(list);
    $("interact-empty").hidden = state.targets.length > 0;
    if (!selectedTarget()) state.selectedTargetId = state.targets.length ? state.targets[0].serverId : null;
    state.targets.forEach(function (t) {
      var tags = [];
      if (t.downed) tags.push(el("span", { className: "tag danger", text: "DOWN" }));
      if (t.cuffed) tags.push(el("span", { className: "tag", text: "CUFFED" }));
      if (t.bounty > 0) tags.push(el("span", { className: "tag danger", text: "WANTED " + t.bounty }));
      var item = el("li", {
        className: t.serverId === state.selectedTargetId ? "selected" : "",
        onClick: function () {
          state.selectedTargetId = t.serverId;
          hideInteractForm();
          renderTargets();
        },
      }, [
        el("span", {}, [document.createTextNode("#" + t.serverId + " " + t.characterName)].concat(tags)),
        el("span", { className: "muted", text: Math.round(t.distance / 70) + "m" }),
      ]);
      list.appendChild(item);
    });
    renderWheel();
  }

  function renderWheel() {
    var wheel = $("wheel");
    Array.prototype.slice.call(wheel.querySelectorAll(".wheel-item")).forEach(function (node) {
      wheel.removeChild(node);
    });
    var target = selectedTarget();
    $("interact-name").textContent = target ? target.characterName : "";
    $("wheel-hub").textContent = target ? target.characterName : "SELECT TARGET";
    if (!target) return;
    var actions = target.actions;
    var radius = 128;
    actions.forEach(function (action, index) {
      var angle = (index / actions.length) * Math.PI * 2 - Math.PI / 2;
      var x = 170 + Math.cos(angle) * radius;
      var y = 170 + Math.sin(angle) * radius;
      var cls = "wheel-item";
      if (LAW_ACTIONS.indexOf(action) !== -1) cls += " law";
      if (CRIME_ACTIONS.indexOf(action) !== -1) cls += " crime";
      var button = el("button", {
        type: "button",
        className: cls,
        text: ACTION_LABELS[action] || action.toUpperCase(),
        onClick: function () {
          chooseAction(target, action);
        },
      });
      button.style.left = x + "px";
      button.style.top = y + "px";
      wheel.appendChild(button);
    });
  }

  function chooseAction(target, action) {
    if (action === "give_caps" || action === "post_bounty") {
      state.pendingAction = { targetId: target.serverId, action: action };
      var form = $("interact-form");
      form.hidden = false;
      $("interact-form-label").textContent = action === "give_caps" ? "CAPS TO GIVE" : "BOUNTY (CAPS)";
      $("interact-amount").min = action === "give_caps" ? "1" : "50";
      $("interact-amount").value = action === "give_caps" ? "10" : "100";
      $("interact-reason").hidden = action !== "post_bounty";
      $("interact-reason").value = "";
      $("interact-amount").focus();
      return;
    }
    hideInteractForm();
    send("ui:interact", { targetId: target.serverId, action: action });
    footer(ACTION_LABELS[action] + " -> " + target.characterName);
  }

  function hideInteractForm() {
    state.pendingAction = null;
    $("interact-form").hidden = true;
  }

  $("interact-form").addEventListener("submit", function (event) {
    event.preventDefault();
    var pending = state.pendingAction;
    if (!pending) return;
    var amount = Math.floor(Number($("interact-amount").value));
    if (!isFinite(amount) || amount <= 0) return footer("ENTER A VALID AMOUNT");
    var payload = { targetId: pending.targetId, action: pending.action, amount: amount };
    if (pending.action === "post_bounty") {
      var reason = $("interact-reason").value.trim();
      if (!reason) return footer("ENTER A REASON");
      payload.reason = reason.slice(0, 80);
    }
    send("ui:interact", payload);
    hideInteractForm();
  });

  $("interact-cancel").addEventListener("click", hideInteractForm);

  function renderFrisk(result) {
    var section = $("frisk");
    section.hidden = false;
    $("frisk-name").textContent = result.targetName;
    $("frisk-caps").textContent = "(" + caps(result.caps) + ")";
    var list = $("frisk-items");
    clear(list);
    if (!result.items.length) list.appendChild(el("li", { className: "muted", text: "Pockets empty." }));
    result.items.forEach(function (item) {
      list.appendChild(
        el("li", { className: item.contraband ? "contraband" : "" }, [
          el("span", { text: item.name + (item.contraband ? "  [CONTRABAND]" : "") }),
          el("span", { text: "x" + item.count }),
        ]),
      );
    });
  }

  // ------------------------------------------------------------------------------------------
  // Bounty board
  // ------------------------------------------------------------------------------------------

  function renderBounties(entries) {
    var body = $("bounty-rows");
    clear(body);
    $("bounty-empty").hidden = entries.length > 0;
    entries.forEach(function (b) {
      var row = el("tr", {}, [
        el("td", { text: b.targetName + (b.serverId !== null ? "  #" + b.serverId : "") }),
        el("td", { className: "num", text: caps(b.amount) }),
        el("td", { text: b.reasons.join("; ") }),
        el("td", { className: b.online ? "success" : "muted", text: b.online ? "IN THE COMMONWEALTH" : "GONE TO GROUND" }),
      ]);
      if (b.serverId !== null) {
        row.style.cursor = "pointer";
        row.addEventListener("click", function () {
          $("bounty-target").value = String(b.serverId);
          $("bounty-amount").focus();
        });
      }
      body.appendChild(row);
    });
  }

  $("bounty-form").addEventListener("submit", function (event) {
    event.preventDefault();
    var targetId = Math.floor(Number($("bounty-target").value));
    var amount = Math.floor(Number($("bounty-amount").value));
    var reason = $("bounty-reason").value.trim().slice(0, 80);
    if (!isFinite(targetId) || targetId < 0 || !isFinite(amount) || amount <= 0 || !reason) {
      footer("TARGET, AMOUNT AND REASON REQUIRED");
      return;
    }
    send("ui:bounty:post", { targetId: targetId, amount: amount, reason: reason });
    $("bounty-reason").value = "";
  });

  // ------------------------------------------------------------------------------------------
  // Caravans
  // ------------------------------------------------------------------------------------------

  function renderCaravanStatus() {
    var box = $("caravan-status");
    var s = state.caravanStatus;
    if (!s || !s.active) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    clear(box);
    var left = s.remainingSeconds * 1000 - (Date.now() - state.caravanStatusAt);
    box.appendChild(el("span", { text: "ACTIVE: " + s.routeName + " -> " + (s.destinationName || "?") + "  [" + clock(left) + "]" }));
    box.appendChild(
      el("button", {
        type: "button",
        className: "btn small ghost",
        text: "ABANDON",
        onClick: function () {
          send("ui:caravan:abandon", null);
        },
      }),
    );
  }

  function renderRoutes(routes) {
    var grid = $("caravan-routes");
    clear(grid);
    var busy = state.caravanStatus && state.caravanStatus.active;
    routes.forEach(function (r) {
      var available = r.inRange && r.cooldownSeconds === 0 && !busy;
      var reason = busy ? "CONTRACT IN PROGRESS" : !r.inRange ? "TAKE AT DISPATCH POST" : r.cooldownSeconds > 0 ? "COOLDOWN " + clock(r.cooldownSeconds * 1000) : "";
      grid.appendChild(
        el("div", { className: "card" + (available ? "" : " unavailable") }, [
          el("div", { className: "card-title", text: r.name }),
          el("div", { className: "card-meta" }, [
            el("span", { text: "PAY " + caps(r.payout) }),
            el("span", { text: "DEPOSIT " + caps(r.deposit) }),
            el("span", { text: "LIMIT " + r.timeLimitMinutes + " MIN" }),
          ]),
          el("div", { className: "card-body", text: r.description }),
          el("button", {
            type: "button",
            className: "btn",
            text: available ? "TAKE CONTRACT" : reason,
            disabled: !available,
            onClick: function () {
              send("ui:caravan:start", { routeId: r.id });
            },
          }),
        ]),
      );
    });
  }

  // ------------------------------------------------------------------------------------------
  // Job board
  // ------------------------------------------------------------------------------------------

  var JOB_KIND = { delivery: "DELIVERY", route: "ROUTE", hunt: "BOUNTY", collect: "BRING GOODS", hold: "SHIFT" };
  var CAREER_NAME = { salvaging: "Salvaging", woodworking: "Woodworking", gunsmithing: "Gunsmithing", chemistry: "Chemistry", cooking: "Cooking", tailoring: "Tailoring", hunting: "Hunting", mercenary: "Mercenary" };

  function renderJobActive() {
    var box = $("jobs-active");
    var j = state.jobs;
    var a = j && j.active;
    if (!a) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    clear(box);
    var left = a.remainingSeconds ? a.remainingSeconds * 1000 - (Date.now() - state.jobsAt) : 0;
    var bar = el("div", { className: "job-bar" }, [el("i", { attrs: { style: "width:" + Math.round(a.progress * 100) + "%" } })]);
    var buttons = [];
    if (a.canTurnIn) buttons.push(el("button", { type: "button", className: "btn small", text: "TURN IN", onClick: function () { send("ui:job:turnin", null); } }));
    buttons.push(el("button", { type: "button", className: "btn small ghost", text: "QUIT JOB", onClick: function () { send("ui:job:quit", null); } }));
    box.appendChild(el("div", { className: "job-active-head" }, [
      el("span", { className: "job-active-tag", text: "ACTIVE" }),
      el("b", { text: a.name }),
      el("span", { className: "job-active-clock" + (a.remainingSeconds && left < 60000 ? " warn" : ""), text: a.remainingSeconds ? clock(left) : "NO TIME LIMIT" }),
    ]));
    box.appendChild(el("div", { className: "job-active-line", text: a.progressText }));
    box.appendChild(bar);
    box.appendChild(el("div", { className: "job-active-actions" }, buttons));
  }

  function renderJobs() {
    var j = state.jobs;
    if (!j) return;
    $("jobs-board").textContent = j.board ? "/ " + j.board.toUpperCase() : "/ NOT AT A BOARD";
    var meter = $("jobs-meter");
    clear(meter);
    var pips = [];
    for (var i = 0; i < j.maxPerHour; i++) pips.push(el("i", { className: i < j.doneThisHour ? "on" : "" }));
    meter.appendChild(el("span", { className: "muted", text: "THIS HOUR" }));
    meter.appendChild(el("span", { className: "jobs-pips" }, pips));
    meter.appendChild(el("span", { text: j.doneThisHour + " / " + j.maxPerHour + (j.capResetSeconds > 0 ? "  (NEXT IN " + clock(j.capResetSeconds * 1000) + ")" : "") }));
    meter.appendChild(el("span", { className: "muted jobs-total", text: "JOBS DONE " + j.totalJobs }));
    renderJobActive();

    var cats = ["ALL", "HERE"];
    j.offers.forEach(function (o) { if (cats.indexOf(o.category) < 0) cats.push(o.category); });
    if (cats.indexOf(state.jobsCat) < 0) state.jobsCat = "ALL";
    var bar = $("jobs-cats");
    clear(bar);
    cats.forEach(function (c) {
      bar.appendChild(el("button", {
        type: "button",
        className: "chip" + (c === state.jobsCat ? " on" : ""),
        text: c.toUpperCase(),
        onClick: function () { state.jobsCat = c; sfx("move"); renderJobs(); },
      }));
    });

    var grid = $("jobs-list");
    clear(grid);
    var list = j.offers.filter(function (o) {
      if (state.jobsCat === "ALL") return true;
      if (state.jobsCat === "HERE") return o.here;
      return o.category === state.jobsCat;
    });
    list.sort(function (a, b) { return (b.here ? 1 : 0) - (a.here ? 1 : 0); });
    if (!list.length) grid.appendChild(el("p", { className: "muted", text: state.jobsCat === "HERE" ? "Nothing on this board for you. Try another tab or board." : "No jobs." }));
    list.forEach(function (o) {
      var available = o.here && !o.blocked;
      var reason = o.blocked || (o.here ? "" : "AT " + o.boards.join(" / ").toUpperCase());
      var meta = [
        el("span", { className: "job-pay", text: caps(o.pay) }),
        el("span", { text: JOB_KIND[o.kind] || o.kind }),
        el("span", { text: "~" + o.minutes + " MIN" }),
      ];
      if (o.timeLimitMinutes) meta.push(el("span", { text: "LIMIT " + o.timeLimitMinutes + " MIN" }));
      if (o.career) meta.push(el("span", { className: "job-xp", text: "+" + o.careerXp + " XP " + (CAREER_NAME[o.career] || o.career).toUpperCase() }));
      var goods = o.goods.length
        ? el("div", { className: "job-goods" }, o.goods.map(function (g) {
            return el("span", { className: g.have >= g.count ? "ok" : "", text: g.count + "x " + g.name + " (" + g.have + ")" });
          }))
        : null;
      grid.appendChild(
        el("div", { className: "card job-card" + (available ? "" : " unavailable") + (o.here ? " here" : "") }, [
          el("div", { className: "job-cat", text: o.category.toUpperCase() + (o.here ? "  •  ON THIS BOARD" : "") }),
          el("div", { className: "card-title", text: o.name }),
          el("div", { className: "card-meta" }, meta),
          el("div", { className: "card-body", text: o.description }),
          goods,
          el("button", {
            type: "button",
            className: "btn",
            text: available ? "TAKE JOB" : reason,
            disabled: !available,
            onClick: function () { send("ui:job:take", { jobId: o.id }); },
          }),
        ]),
      );
    });
  }

  // ------------------------------------------------------------------------------------------
  // Gang
  // ------------------------------------------------------------------------------------------

  function gangAct(action, extra) {
    var payload = { action: action };
    Object.keys(extra || {}).forEach(function (k) { payload[k] = extra[k]; });
    send("ui:gang:action", payload);
  }

  // ------------------------------------------------------------------------------------------
  // Admin panel. Buttons only name a staff command; the server checks rights and runs it.
  // ------------------------------------------------------------------------------------------

  function isStaff() {
    return !!(state.profile && state.profile.isAdmin);
  }

  function admRun(command, args) {
    sfx("confirm");
    send("ui:admin:run", { command: command, args: (args || []).map(String) });
    footer("/" + [command].concat(args || []).join(" ").toUpperCase().slice(0, 70));
  }

  function admBtn(label, command, args, className, armedId) {
    var title = "/" + command + (typeof args === "function" ? " ..." : args && args.length ? " " + args.join(" ") : "");
    if (armedId) {
      var isArmed = state.admArm && state.admArm.id === armedId && Date.now() < state.admArm.until;
      return el("button", {
        type: "button", title: title,
        className: "btn small " + (className || "ghost") + " danger-btn" + (isArmed ? " armed" : ""),
        text: isArmed ? "CONFIRM " + label + "?" : label,
        onClick: function () {
          if (state.admArm && state.admArm.id === armedId && Date.now() < state.admArm.until) {
            state.admArm = null;
            admRun(command, typeof args === "function" ? args() : args);
            renderAdmin();
          } else {
            state.admArm = { id: armedId, until: Date.now() + 4000 };
            sfx("warn");
            renderAdmin();
            setTimeout(renderAdmin, 4100);
          }
        },
      });
    }
    return el("button", {
      type: "button", title: title, className: "btn small " + (className || ""), text: label,
      onClick: function () { admRun(command, typeof args === "function" ? args() : args); },
    });
  }

  function admInput(id, placeholder, type, value) {
    var existing = state.admInputs && state.admInputs[id];
    var node = el("input", { attrs: { id: id, type: type || "text", placeholder: placeholder, maxlength: "120" } });
    node.value = existing !== undefined ? existing : value !== undefined ? String(value) : "";
    node.addEventListener("input", function () {
      state.admInputs = state.admInputs || {};
      state.admInputs[id] = node.value;
    });
    return node;
  }

  function admVal(id) {
    var n = $(id);
    return n ? n.value.trim() : "";
  }

  function renderAdmin() {
    var a = state.admin;
    if (!a) return;
    var filter = ($("adm-filter").value || "").trim().toLowerCase();
    var rows = a.players.filter(function (p) {
      return !filter || String(p.serverId) === filter || p.name.toLowerCase().indexOf(filter) >= 0 || p.nickname.toLowerCase().indexOf(filter) >= 0;
    });
    $("adm-count").textContent = "/ " + a.players.filter(function (p) { return p.inWorld; }).length + " IN THE WORLD, " + a.players.length + " ONLINE";
    if (!a.players.some(function (p) { return p.serverId === state.admSel; })) state.admSel = a.players.length ? a.players[0].serverId : null;
    var tbody = $("adm-players");
    clear(tbody);
    rows.forEach(function (p) {
      var flags = [];
      if (p.staff) flags.push(["STAFF", "f-staff"]);
      if (p.onDuty) flags.push(["DUTY", "f-duty"]);
      if (p.downed) flags.push(["DOWN", "f-bad"]);
      if (p.cuffed) flags.push(["CUFFED", "f-warn"]);
      if (p.jailed) flags.push(["JAIL", "f-warn"]);
      if (p.frozen) flags.push(["FROZEN", "f-cold"]);
      if (p.bounty > 0) flags.push(["WANTED " + p.bounty, "f-bad"]);
      if (!p.inWorld) flags.push(["LOBBY", "f-dim"]);
      var hpPct = p.maxHealth > 0 ? Math.round((p.health / p.maxHealth) * 100) : 0;
      tbody.appendChild(el("tr", {
        className: "adm-prow" + (p.serverId === state.admSel ? " sel" : "") + (p.inWorld ? "" : " dim"),
        onClick: function () { state.admSel = p.serverId; sfx("move"); renderAdmin(); },
      }, [
        el("td", { className: "num", text: p.serverId }),
        el("td", {}, [el("div", { text: p.name }), el("div", { className: "muted small", text: p.nickname + " · " + p.accountTag })]),
        el("td", { text: p.faction }),
        el("td", { className: "num", text: p.inWorld ? p.level : "-" }),
        el("td", { className: "num" }, [p.inWorld ? el("span", { className: "adm-hp" + (hpPct < 35 ? " low" : ""), text: p.health + "/" + p.maxHealth }) : null]),
        el("td", { className: "num", text: p.inWorld ? p.caps.toLocaleString("en-US") : "-" }),
        el("td", {}, flags.map(function (f) { return el("span", { className: "adm-flag " + f[1], text: f[0] }); })),
      ]));
    });
    if (!rows.length) tbody.appendChild(el("tr", {}, [el("td", { className: "muted", text: "Nobody matches.", attrs: { colspan: "7" } })]));

    // Selected player
    var box = $("adm-target");
    clear(box);
    var t = a.players.filter(function (p) { return p.serverId === state.admSel; })[0];
    if (!t) {
      box.appendChild(el("p", { className: "muted", text: "Pick a player." }));
    } else {
      var id = String(t.serverId);
      box.appendChild(el("h3", { text: "#" + id + " " + t.name.toUpperCase() }));
      if (t.inWorld) {
        box.appendChild(el("div", { className: "adm-row" }, [
          admBtn("GO TO", "goto", [id]), admBtn("BRING", "bring", [id]), admBtn("SPECTATE", "spectate", [id], "ghost"),
          admBtn("HEAL", "heal", [id]), admBtn("REVIVE", "arevive", [id]),
          admBtn(t.frozen ? "UNFREEZE" : "FREEZE", "freeze", [id, t.frozen ? "off" : "on"], t.frozen ? "" : "ghost"),
          t.bounty > 0 ? admBtn("CLEAR BOUNTY", "clearbounty", [id], "ghost") : null,
          admBtn("CAREER INFO", "acareer", [id, "info"], "ghost"), admBtn("LEVEL INFO", "alevel", [id, "info"], "ghost"),
        ]));
        var itemSel = el("select", { attrs: { id: "adm-item" } }, a.items.map(function (i) { return el("option", { text: i.name, attrs: { value: i.key } }); }));
        if (state.admItem) itemSel.value = state.admItem;
        itemSel.addEventListener("change", function () { state.admItem = itemSel.value; });
        box.appendChild(el("div", { className: "adm-row" }, [
          el("span", { className: "adm-lbl", text: "CAPS" }), admInput("adm-caps", "+/- AMOUNT", "number", 100),
          admBtn("GIVE", "givecaps", function () { return [id, admVal("adm-caps")]; }),
        ]));
        box.appendChild(el("div", { className: "adm-row" }, [
          el("span", { className: "adm-lbl", text: "ITEM" }), itemSel, admInput("adm-item-count", "COUNT", "number", 1),
          admBtn("GIVE", "giveitem", function () { return [id, $("adm-item").value, admVal("adm-item-count") || "1"]; }),
        ]));
        var facSel = el("select", { attrs: { id: "adm-faction" } }, a.factions.map(function (f) { return el("option", { text: f.name, attrs: { value: f.id } }); }));
        if (state.admFaction) facSel.value = state.admFaction;
        facSel.addEventListener("change", function () { state.admFaction = facSel.value; });
        box.appendChild(el("div", { className: "adm-row" }, [
          el("span", { className: "adm-lbl", text: "FACTION" }), facSel, admInput("adm-rank", "RANK", "number", 0),
          admBtn("SET", "setfaction", function () { return [id, $("adm-faction").value, admVal("adm-rank") || "0"]; }),
        ]));
        box.appendChild(el("div", { className: "adm-row" }, [
          el("span", { className: "adm-lbl", text: "LEVEL" }), admInput("adm-level", "1-50", "number", t.level),
          admBtn("SET", "alevel", function () { return [id, "set", admVal("adm-level")]; }),
          admInput("adm-xp", "+/- XP", "number", 500),
          admBtn("ADD XP", "alevel", function () { return [id, "add", admVal("adm-xp")]; }),
        ]));
        var needSel = el("select", { attrs: { id: "adm-need" } }, ["all", "hunger", "thirst", "energy"].map(function (k) { return el("option", { text: k.toUpperCase(), attrs: { value: k } }); }));
        box.appendChild(el("div", { className: "adm-row" }, [
          el("span", { className: "adm-lbl", text: "NEEDS" }),
          el("span", { className: "muted", text: t.needs ? "H " + t.needs.hunger + " · T " + t.needs.thirst + " · E " + t.needs.energy + (t.ailments && t.ailments.length ? " · " + t.ailments.join(", ").toUpperCase() : "") : "-" }),
          t.ailments && t.ailments.length ? admBtn("CURE", "ailment", [id, "clear"], "ghost") : null,
          admBtn("FILL ALL", "setneeds", [id, "all", "100"]),
          needSel, admInput("adm-need-val", "0-100", "number", 50),
          admBtn("SET", "setneeds", function () { return [id, $("adm-need").value, admVal("adm-need-val") || "100"]; }, "ghost"),
        ]));
      }
      box.appendChild(el("div", { className: "adm-row" }, [
        el("span", { className: "adm-lbl", text: "REASON" }), admInput("adm-reason", "KICK / BAN REASON"),
        admBtn("KICK", "kick", function () { return [id].concat((admVal("adm-reason") || "Kicked by staff").split(/\s+/)); }, "ghost", "kick:" + id),
        t.staff ? null : admBtn("BAN", "ban", function () { return [id].concat((admVal("adm-reason") || "Banned by staff").split(/\s+/)); }, "ghost", "ban:" + id),
        admBtn("RESET PIN", "resetpin", [id], "ghost", "pin:" + id),
      ]));
      box.appendChild(el("div", { className: "adm-row" }, [
        el("span", { className: "adm-lbl", text: "WARN" }), admInput("adm-warn", "REASON", "text", ""),
        admBtn("WARN", "warn", function () { return [id].concat((admVal("adm-warn") || "").split(/\s+/).filter(Boolean)); }, "", "warn:" + id),
        el("span", { className: "muted small", text: t.warnCount + " ON RECORD" }),
      ]));
      if (t.warnings && t.warnings.length) {
        box.appendChild(el("ul", { className: "adm-list adm-warns" }, t.warnings.map(function (w, i) {
          var n = t.warnCount - i;
          return el("li", {}, [
            el("span", { text: new Date(w.at).toISOString().slice(0, 10) + " · " + w.by + ": " + w.reason }),
            el("span", { className: "small " + (w.ackAt ? "muted" : "accent"), text: w.ackAt ? "ACCEPTED " + new Date(w.ackAt).toLocaleString() : "NOT YET ACCEPTED" }),
            el("span", { className: "adm-li-btns" }, [admBtn("REMOVE", "delwarn", [id, String(n)], "tiny ghost", "delwarn:" + id + ":" + n)]),
          ]);
        })));
      }
    }

    // Reports
    var tl = $("adm-tickets");
    clear(tl);
    var tk = a.tickets || [];
    $("adm-tickets-count").textContent = tk.length ? tk.filter(function (t) { return t.status === "open"; }).length + " OPEN" : "";
    if (!tk.length) tl.appendChild(el("li", { className: "muted", text: "No open reports." }));
    tk.forEach(function (t) {
      var mins = Math.max(0, Math.round((Date.now() - t.at) / 60000));
      tl.appendChild(el("li", { className: "adm-ticket " + t.status }, [
        el("div", { className: "adm-ticket-head" }, [
          el("b", { text: "#" + t.id }),
          el("span", { text: t.fromName + (t.fromServerId !== null ? " (#" + t.fromServerId + ")" : " (offline)") + (t.aboutName ? " → " + t.aboutName : "") }),
          el("span", { className: "muted small", text: (mins < 60 ? mins + "m" : Math.round(mins / 60) + "h") + " ago" + (t.claimedBy ? " · " + t.claimedBy : "") }),
        ]),
        el("div", { className: "adm-ticket-text", text: t.text }),
        el("span", { className: "adm-li-btns" }, [
          t.status === "open" ? admBtn("CLAIM", "claim", [String(t.id)], "tiny") : null,
          t.fromServerId !== null ? admBtn("GO TO", "goto", [String(t.fromServerId)], "tiny ghost") : null,
          t.fromServerId !== null ? el("button", { type: "button", className: "btn small tiny ghost", text: "SELECT", onClick: function () { state.admSel = t.fromServerId; sfx("move"); renderAdmin(); } }) : null,
          admBtn("CLOSE", "closeticket", [String(t.id)], "tiny ghost", "close:" + t.id),
        ]),
      ]));
    });

    // You
    var self = $("adm-self");
    clear(self);
    var speed = $("adm-speed").value;
    self.appendChild(admBtn(a.you.noclip ? "NOCLIP: ON" : "NOCLIP: OFF", "noclip", [a.you.noclip ? "off" : "on"], a.you.noclip ? "lit" : "ghost"));
    self.appendChild(admBtn(a.you.god ? "GOD: ON" : "GOD: OFF", "god", [a.you.god ? "off" : "on"], a.you.god ? "lit" : "ghost"));
    if (a.you.spectating) self.appendChild(admBtn("STOP SPECTATING", "spectate", ["off"], "lit"));
    self.appendChild(admBtn("TP TO MARKER", "tpm", []));
    self.appendChild(admBtn("HEAL ME", "heal", []));
    self.appendChild(admBtn("MY POSITION", "pos", [], "ghost"));
    self.appendChild(admBtn("SAVE ALL", "save", [], "ghost"));
    $("adm-speed-val").textContent = speed;

    // World
    $("adm-hour").textContent = a.hour === null ? "" : "NOW " + String(Math.floor(a.hour)).padStart(2, "0") + ":" + String(Math.round((a.hour % 1) * 60)).padStart(2, "0");
    var quick = $("adm-time-quick");
    clear(quick);
    [["DAWN", 6], ["NOON", 12], ["DUSK", 19], ["NIGHT", 23]].forEach(function (q) { quick.appendChild(admBtn(q[0], "settime", [q[1]], "ghost")); });
    var wx = $("adm-weather");
    clear(wx);
    wx.appendChild(el("span", { className: "adm-lbl", text: "WEATHER" }));
    a.weathers.forEach(function (w) { wx.appendChild(admBtn(w.label.toUpperCase(), "setweather", [w.id], "ghost")); });

    // Locations
    var lf = ($("adm-loc-filter").value || "").trim().toLowerCase();
    var ul = $("adm-locs");
    clear(ul);
    a.locations.filter(function (l) { return !lf || l.key.indexOf(lf) >= 0; }).slice(0, 80).forEach(function (l) {
      ul.appendChild(el("li", {}, [
        el("span", { className: l.calibrated ? "" : "muted", text: l.key + (l.calibrated ? "" : " *") }),
        el("span", { className: "adm-li-btns" }, [admBtn("TP", "tploc", [l.key], "tiny"), admBtn("SET HERE", "setloc", [l.key], "tiny ghost", "setloc:" + l.key)]),
      ]));
    });

    // Placements
    var ps = $("adm-place-preset");
    if (ps.options.length !== (a.presets || []).length) {
      clear(ps);
      (a.presets || []).forEach(function (p) { ps.appendChild(el("option", { attrs: { value: p.id }, text: p.label.toUpperCase() })); });
    }
    renderPlaceRoles();
    var pl = $("adm-placements");
    clear(pl);
    var near = (a.placements || []);
    if (!near.length) pl.appendChild(el("li", { className: "muted", text: "Nothing placed yet." }));
    near.forEach(function (p) {
      var where = p.distance === null ? "elsewhere" : p.distance + "u";
      pl.appendChild(el("li", { className: p.ok ? "" : "bad", attrs: { title: p.error || p.form } }, [
        el("span", { text: p.id + " " + p.kind.toUpperCase() + " " + (p.label || p.form) + (p.role ? " [" + p.role + "]" : "") + " · " + where + (p.ok ? "" : " · FAILED") }),
        el("span", { className: "adm-li-btns" }, [
          admBtn("EDIT", "editplace", [p.id], "tiny"),
          admBtn("MOVE HERE", "moveplace", [p.id], "tiny ghost"),
          admBtn("⟲45", "rotplace", [p.id, "-45"], "tiny ghost"),
          admBtn("⟳45", "rotplace", [p.id, "45"], "tiny ghost"),
          admBtn(p.image ? "PIC ✓" : "PIC", "billboard", function () {
            var url = admVal("adm-bb-url");
            if (!url) return [p.id];
            var a = [p.id, url];
            if (admVal("adm-bb-w") && admVal("adm-bb-h")) a.push(admVal("adm-bb-w"), admVal("adm-bb-h"));
            return a;
          }, "tiny ghost"),
          admBtn("DELETE", "delplace", [p.id], "tiny ghost", "delplace:" + p.id),
        ]),
      ]));
    });

    // Gangs and traders
    var gl = $("adm-gangs");
    clear(gl);
    if (!a.gangs.length) gl.appendChild(el("li", { className: "muted", text: "No gangs yet." }));
    a.gangs.forEach(function (g) {
      gl.appendChild(el("li", {}, [
        el("span", { text: "[" + g.tag + "] " + g.name + " · " + g.members + " · " + g.bank + "c" }),
        el("span", { className: "adm-li-btns" }, [admBtn("INFO", "agang", [g.tag, "info"], "tiny ghost"), admBtn("DISBAND", "agang", [g.tag, "disband"], "tiny ghost", "disband:" + g.tag)]),
      ]));
    });
    var vl = $("adm-vendors");
    clear(vl);
    a.vendors.forEach(function (v) {
      vl.appendChild(el("li", {}, [
        el("span", { text: v.name }),
        el("span", { className: "adm-li-btns" }, [admBtn("INFO", "avendor", [v.id, "info"], "tiny ghost"), admBtn("RESPAWN", "avendor", [v.id, "respawn"], "tiny ghost")]),
      ]));
    });
  }

  function renderPlaceRoles() {
    var a = state.admin;
    if (!a) return;
    var preset = (a.presets || []).filter(function (p) { return p.id === $("adm-place-preset").value; })[0];
    var rs = $("adm-place-role");
    var keep = rs.value;
    var fits = function (k) { return !!preset && preset.roles.some(function (r) { return k.indexOf(r) === 0; }); };
    var all = a.locations.map(function (l) { return l.key; });
    var keys = all.filter(fits).concat(all.filter(function (k) { return !fits(k); }));
    var sig = (preset ? preset.id : "") + "|" + keys.length;
    if (rs.getAttribute("data-sig") === sig) return;
    rs.setAttribute("data-sig", sig);
    clear(rs);
    rs.appendChild(el("option", { attrs: { value: "" }, text: "NO ROLE (DECOR)" }));
    keys.forEach(function (k) { rs.appendChild(el("option", { attrs: { value: k }, text: k })); });
    if (keys.indexOf(keep) >= 0) rs.value = keep;
  }
  $("adm-place-preset").addEventListener("change", renderPlaceRoles);
  $("adm-place-go").addEventListener("click", function () {
    var args = [$("adm-place-preset").value];
    if (!args[0]) return;
    if ($("adm-place-role").value) args.push($("adm-place-role").value);
    var label = admVal("adm-place-label");
    if (label) args = args.concat(label.split(/\s+/));
    admRun("place", args.concat(picArgs()));
  });
  $("adm-place-preview").addEventListener("click", function () {
    var args = [$("adm-place-preset").value];
    if (!args[0]) return;
    if ($("adm-place-role").value) args.push($("adm-place-role").value);
    var label = admVal("adm-place-label");
    if (label) args = args.concat(label.split(/\s+/));
    admRun("placeghost", args.concat(picArgs()));
    requestClose();
  });
  function propSearch() {
    var q = admVal("adm-prop-q");
    if (q) admRun("propsearch", q.split(/\s+/));
  }
  $("adm-prop-go").addEventListener("click", propSearch);
  $("adm-prop-q").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); propSearch(); } });
  listen("cfrp:admin:propsearch", function (r) {
    var box = $("adm-prop-results");
    clear(box);
    if (!r || !Array.isArray(r.results)) return;
    box.hidden = false;
    if (r.results.length === 0) { box.appendChild(el("li", { className: "muted", text: "Nothing matches \"" + r.query + "\"." })); return; }
    r.results.forEach(function (h) {
      box.appendChild(el("li", {}, [
        el("span", { title: h.model, text: h.form + "  " + h.edid }),
        el("span", { className: "adm-li-btns" }, [
          el("button", { type: "button", className: "btn small tiny ghost", text: "PREVIEW", title: "/placeghost prop " + h.form, onClick: function () {
            var label = admVal("adm-place-label");
            admRun("placeghost", ["prop", h.form].concat(label ? label.split(/\s+/) : [], picArgs()));
            requestClose();
          } }),
          el("button", { type: "button", className: "btn small tiny", text: "PLACE", title: "/place prop " + h.form, onClick: function () {
            var label = admVal("adm-place-label");
            admRun("place", ["prop", h.form].concat(label ? label.split(/\s+/) : [], picArgs()));
          } }),
        ]),
      ]));
    });
  });
  // The picture fields (link, W, H) go with every place button: the placement gets the picture at once.
  function picArgs() {
    var url = admVal("adm-bb-url");
    if (!url) return [];
    var w = admVal("adm-bb-w"), h = admVal("adm-bb-h");
    return [url].concat(w && h ? [w, h] : []);
  }
  $("adm-place-sign").addEventListener("click", function () {
    var label = admVal("adm-place-label");
    var pic = picArgs();
    if (!pic.length) toast({ text: "No picture link in the box: placing a bare sign. Paste an Imgur link and press PIC on it to hang one.", kind: "info" });
    admRun("place", ["sign"].concat(pic, label ? label.split(/\s+/) : []));
  });
  $("adm-place-custom").addEventListener("click", function () {
    var form = admVal("adm-place-form");
    if (!form) return;
    var args = [$("adm-place-kind").value, form];
    if ($("adm-place-role").value) args.push($("adm-place-role").value);
    var label = admVal("adm-place-label");
    if (label) args = args.concat(label.split(/\s+/));
    admRun("place", args);
  });
  $("adm-filter").addEventListener("input", function () { renderAdmin(); });
  $("adm-loc-filter").addEventListener("input", function () { renderAdmin(); });
  $("adm-refresh").addEventListener("click", function () { sfx("select"); send("ui:tab", { tab: "admin" }); });
  $("adm-speed").addEventListener("change", function () { admRun("noclip", ["speed", $("adm-speed").value]); $("adm-speed-val").textContent = $("adm-speed").value; });
  $("adm-speed").addEventListener("input", function () { $("adm-speed-val").textContent = $("adm-speed").value; });
  $("adm-time-set").addEventListener("click", function () { admRun("settime", [$("adm-time").value]); });
  $("adm-restock").addEventListener("click", function () { admRun("avendor", ["restock"]); });
  $("adm-announce-send").addEventListener("click", function () {
    var text = $("adm-announce").value.trim();
    if (!text) return footer("TYPE AN ANNOUNCEMENT");
    admRun("announce", text.split(/\s+/));
    $("adm-announce").value = "";
  });

  /** Buttons that need a second click within 4 s (kick, hand over, leave). */
  function armed(id, label, onFire, className) {
    var isArmed = state.gangArm && state.gangArm.id === id && Date.now() < state.gangArm.until;
    return el("button", {
      type: "button",
      className: "btn small " + (className || "ghost") + (isArmed ? " armed" : ""),
      text: isArmed ? "CONFIRM?" : label,
      onClick: function () {
        if (state.gangArm && state.gangArm.id === id && Date.now() < state.gangArm.until) {
          state.gangArm = null;
          onFire();
        } else {
          state.gangArm = { id: id, until: Date.now() + 4000 };
          sfx("move");
          renderGang();
          setTimeout(renderGang, 4100);
        }
      },
    });
  }

  function tagChip(tag, css) {
    return el("span", { className: "gang-tag", text: tag, attrs: { style: "color:" + css + ";border-color:" + css } });
  }

  function renderGangNone(g) {
    var inv = $("gang-invites");
    clear(inv);
    g.invites.forEach(function (i) {
      inv.appendChild(el("div", { className: "gang-invite" }, [
        tagChip(i.tag, i.colorCss),
        el("span", { text: i.from + " invites you to " }),
        el("b", { text: i.name }),
        el("span", { className: "muted", text: "  " + clock(i.expiresInSeconds * 1000) }),
        el("button", { type: "button", className: "btn small", text: "JOIN", onClick: function () { gangAct("accept", { gangId: i.gangId }); } }),
        el("button", { type: "button", className: "btn small ghost", text: "DECLINE", onClick: function () { gangAct("decline"); } }),
      ]));
    });
    var colors = $("gang-create-colors");
    clear(colors);
    g.colors.forEach(function (c) {
      colors.appendChild(el("button", {
        type: "button",
        className: "gang-swatch" + (state.gangColor === c.id ? " on" : ""),
        title: c.label,
        attrs: { style: "background:" + c.css, "aria-label": c.label },
        onClick: function () { state.gangColor = c.id; sfx("move"); renderGang(); },
      }));
    });
    renderGangPreview();
    var blocked = g.createBlocked;
    $("gang-create-btn").disabled = !!blocked;
    $("gang-create-btn").textContent = blocked ? "UNAVAILABLE" : "FOUND GANG (" + caps(g.createCost) + ")";
    $("gang-create-note").textContent = blocked || "Founding costs " + caps(g.createCost) + ". You become the Boss. Names and tags are unique and can't be changed later.";
    var dir = $("gang-directory");
    clear(dir);
    if (!g.directory.length) dir.appendChild(el("tr", {}, [el("td", { className: "muted", text: "No gangs yet. Be the first.", attrs: { colspan: "4" } })]));
    g.directory.forEach(function (d) {
      dir.appendChild(el("tr", {}, [el("td", {}, [tagChip(d.tag, d.colorCss)]), el("td", { text: d.name }), el("td", { className: "num", text: String(d.members) }), el("td", { className: "num", text: String(d.online) })]));
    });
  }

  function renderGangPreview() {
    var g = state.gang;
    if (!g) return;
    var color = g.colors.filter(function (c) { return c.id === state.gangColor; })[0] || g.colors[0];
    var tag = ($("gang-create-tag").value || "TAG").toUpperCase();
    var name = $("gang-create-name").value || "Your Gang";
    var me = state.profile ? state.profile.characterName : "You";
    var box = $("gang-create-preview");
    clear(box);
    box.appendChild(el("span", { className: "muted", text: "NAMETAG  " }));
    box.appendChild(el("span", { className: "gang-nametag", text: me + " [" + tag + "]" }));
    box.appendChild(el("span", { className: "muted", text: "   CHAT  " }));
    box.appendChild(el("span", { text: "[" + tag + "] " + name, attrs: { style: "color:" + color.css } }));
  }

  function renderGang() {
    var g = state.gang;
    if (!g) return;
    $("gang-none").hidden = !!g.gang;
    $("gang-body").hidden = !g.gang;
    if (!g.gang) return renderGangNone(g);
    var info = g.gang;
    var me = g.myRank;
    var officer = me >= g.officerRank;
    var boss = me === 3;
    var head = $("gang-head");
    clear(head);
    head.setAttribute("style", "--gang:" + info.colorCss);
    head.appendChild(el("div", { className: "gang-emblem", text: info.tag }));
    head.appendChild(el("div", { className: "gang-title" }, [
      el("div", { className: "gang-name", text: info.name }),
      el("div", { className: "gang-motto", text: info.motto ? "“" + info.motto + "”" : boss ? "No motto yet. Set one below." : "" }),
      el("div", { className: "muted small", text: "YOU: " + info.rankNames[me].toUpperCase() + "   •   FOUNDED " + new Date(info.createdAt).toISOString().slice(0, 10) + "   •   /g TO TALK   •   /radio gang" }),
    ]));
    $("gang-count").textContent = g.members.length + " / " + info.maxMembers + "  (" + g.members.filter(function (m) { return m.online; }).length + " ONLINE)";

    var roster = $("gang-roster");
    clear(roster);
    g.members.forEach(function (m) {
      var actions = [];
      var self = state.profile && m.serverId === state.profile.serverId;
      if (!self && officer && m.rank < me) {
        if (m.rank + 1 < me && m.rank + 1 < 3) actions.push(el("button", { type: "button", className: "btn tiny", text: "▲", title: "Promote", onClick: function () { gangAct("promote", { key: m.key }); } }));
        if (m.rank > 0) actions.push(el("button", { type: "button", className: "btn tiny ghost", text: "▼", title: "Demote", onClick: function () { gangAct("demote", { key: m.key }); } }));
        actions.push(armed("kick:" + m.key, "KICK", function () { gangAct("kick", { key: m.key }); }, "tiny ghost"));
      }
      if (!self && boss) actions.push(armed("boss:" + m.key, "MAKE BOSS", function () { gangAct("transfer", { key: m.key }); }, "tiny ghost"));
      roster.appendChild(el("tr", { className: m.online ? "online" : "offline" }, [
        el("td", {}, [el("i", { className: "dot" + (m.online ? " on" : "") })]),
        el("td", { text: m.name + (self ? " (YOU)" : "") }),
        el("td", { className: "gang-rank r" + m.rank, text: m.rankTitle.toUpperCase() }),
        el("td", { className: "gang-acts" }, actions),
      ]));
    });

    var recruit = $("gang-recruit");
    clear(recruit);
    if (officer) {
      recruit.appendChild(el("h3", { text: "RECRUIT NEARBY" }));
      if (!g.nearby.length) recruit.appendChild(el("p", { className: "muted small", text: "Nobody without a gang is close by. You can also invite with Y (interaction wheel) or /gang invite <id|name>." }));
      g.nearby.forEach(function (n) {
        recruit.appendChild(el("div", { className: "gang-near" }, [
          el("span", { text: n.name + "  #" + n.serverId }),
          el("button", { type: "button", className: "btn tiny", text: "INVITE", onClick: function () { gangAct("invite", { targetId: n.serverId }); } }),
        ]));
      });
    }

    $("gang-bank-total").textContent = caps(info.bank);
    $("gang-withdraw").disabled = !officer;
    $("gang-bank-note").textContent = boss
      ? "Anyone can deposit. You can withdraw freely; " + info.rankNames[g.officerRank] + "s up to " + caps(g.officerDailyWithdraw) + " a day."
      : officer
        ? "You can withdraw " + caps(Math.max(0, g.officerDailyWithdraw - g.withdrawnToday)) + " more today."
        : "Anyone can deposit. " + info.rankNames[g.officerRank] + "s and the " + info.rankNames[3] + " can withdraw.";

    var logList = $("gang-log");
    clear(logList);
    info.log.forEach(function (e) {
      var d = new Date(e.at);
      logList.appendChild(el("li", {}, [el("span", { className: "muted", text: d.toISOString().slice(5, 10) + " " + d.toISOString().slice(11, 16) + "  " }), el("span", { text: e.text })]));
    });

    var bossBox = $("gang-boss");
    clear(bossBox);
    if (boss) {
      var motto = el("input", { type: "text", attrs: { maxlength: "80", placeholder: "Gang motto", value: info.motto } });
      var sw = el("div", { className: "gang-colors" });
      g.colors.forEach(function (c) {
        sw.appendChild(el("button", { type: "button", className: "gang-swatch" + (info.color === c.id ? " on" : ""), title: c.label, attrs: { style: "background:" + c.css }, onClick: function () { gangAct("color", { color: c.id }); } }));
      });
      var rankSel = el("select", {}, info.rankNames.map(function (r, i) { return el("option", { text: r, attrs: { value: String(i) } }); }));
      var rankName = el("input", { type: "text", attrs: { maxlength: "16", placeholder: "New rank name" } });
      var disbandName = el("input", { type: "text", attrs: { placeholder: "Type “" + info.name + "” to disband" } });
      bossBox.appendChild(el("h3", { text: "BOSS DESK" }));
      bossBox.appendChild(el("div", { className: "gang-bank-row" }, [motto, el("button", { type: "button", className: "btn small", text: "SET MOTTO", onClick: function () { gangAct("motto", { text: motto.value }); } })]));
      bossBox.appendChild(sw);
      bossBox.appendChild(el("div", { className: "gang-bank-row" }, [rankSel, rankName, el("button", { type: "button", className: "btn small", text: "RENAME RANK", onClick: function () { gangAct("rankname", { rank: Number(rankSel.value), text: rankName.value }); } })]));
      bossBox.appendChild(el("div", { className: "gang-bank-row" }, [disbandName, el("button", { type: "button", className: "btn small danger", text: "DISBAND", onClick: function () { gangAct("disband", { name: disbandName.value }); } })]));
    }
    var leave = $("gang-leave");
    var leaveBox = leave.parentNode;
    clear(leaveBox);
    leaveBox.appendChild(armed("leave", boss && g.members.length > 1 ? "LEAVE (HAND OVER FIRST)" : "LEAVE GANG", function () { gangAct("leave"); }));
    leaveBox.lastChild.id = "gang-leave";
  }

  $("gang-create").addEventListener("submit", function (event) {
    event.preventDefault();
    gangAct("create", { name: $("gang-create-name").value, tag: $("gang-create-tag").value, color: state.gangColor });
  });
  $("gang-create-name").addEventListener("input", renderGangPreview);
  $("gang-create-tag").addEventListener("input", function () {
    $("gang-create-tag").value = $("gang-create-tag").value.toUpperCase().replace(/[^A-Z0-9]/g, "");
    renderGangPreview();
  });
  $("gang-deposit").addEventListener("click", function () { gangAct("deposit", { amount: Math.floor(Number($("gang-bank-amount").value)) }); });
  $("gang-withdraw").addEventListener("click", function () { gangAct("withdraw", { amount: Math.floor(Number($("gang-bank-amount").value)) }); });

  // ------------------------------------------------------------------------------------------
  // Guide
  // ------------------------------------------------------------------------------------------

  function setGuideSec(id) {
    state.guideSec = id;
    Array.prototype.forEach.call(document.querySelectorAll(".guide-sec"), function (sec) {
      sec.classList.toggle("active", sec.getAttribute("data-sec") === id);
    });
    Array.prototype.forEach.call(document.querySelectorAll(".guide-nav button"), function (b) {
      b.classList.toggle("on", b.getAttribute("data-sec") === id);
    });
    var body = $("guide-body");
    if (body) body.scrollTop = 0;
  }

  function buildGuide() {
    var nav = $("guide-nav");
    if (!nav) return;
    clear(nav);
    var secs = document.querySelectorAll(".guide-sec");
    var ids = Array.prototype.map.call(secs, function (sec) { return sec.getAttribute("data-sec"); });
    Array.prototype.forEach.call(secs, function (sec, i) {
      var id = sec.getAttribute("data-sec");
      var pager = el("div", { className: "guide-pager" }, [
        i > 0 ? el("button", { type: "button", className: "btn small ghost", text: "\u25C2 " + secs[i - 1].getAttribute("data-title"), onClick: function () { sfx("move"); setGuideSec(ids[i - 1]); } }) : el("span"),
        i < secs.length - 1 ? el("button", { type: "button", className: "btn small", text: "NEXT: " + secs[i + 1].getAttribute("data-title") + " \u25B8", onClick: function () { sfx("move"); setGuideSec(ids[i + 1]); } }) : el("span"),
      ]);
      sec.appendChild(pager);
      nav.appendChild(el("button", {
        type: "button",
        attrs: { "data-sec": id },
        text: (i < 9 ? "0" : "") + (i + 1) + "  " + sec.getAttribute("data-title"),
        onClick: function () { sfx("move"); setGuideSec(id); },
      }));
    });
    setGuideSec(state.guideSec);
    var done = $("guide-done");
    if (done) done.addEventListener("click", function () {
      send("ui:guide:seen", null);
      requestClose();
    });
  }
  buildGuide();

  // ------------------------------------------------------------------------------------------
  // Fence
  // ------------------------------------------------------------------------------------------

  function dealRow(offer, verb, eventName) {
    var input = el("input", { type: "number", attrs: { min: "1", max: String(offer.maxPerDeal), step: "1", value: "1" } });
    var disabled = verb === "SELL" ? offer.owned <= 0 : false;
    return el("tr", {}, [
      el("td", { text: offer.name }),
      el("td", { className: "num", text: offer.price + " c" }),
      el("td", { className: "num", text: offer.owned }),
      el("td", {}, [
        el("div", { className: "deal" }, [
          input,
          el("button", {
            type: "button",
            className: "btn small",
            text: verb,
            disabled: disabled,
            onClick: function () {
              var count = Math.floor(Number(input.value));
              if (!isFinite(count) || count < 1) return footer("ENTER A QUANTITY");
              send(eventName, { key: offer.key, count: Math.min(count, offer.maxPerDeal) });
            },
          }),
        ]),
      ]),
    ]);
  }

  function renderFence(fence) {
    $("fence-none").hidden = true;
    $("fence-body").hidden = false;
    $("fence-name").textContent = "- " + fence.fenceName.toUpperCase();
    $("head-caps").textContent = caps(fence.caps);
    var buys = $("fence-buys");
    var sells = $("fence-sells");
    clear(buys);
    clear(sells);
    fence.buys.forEach(function (offer) {
      buys.appendChild(dealRow(offer, "SELL", "ui:fence:sell"));
    });
    fence.sells.forEach(function (offer) {
      sells.appendChild(dealRow(offer, "BUY", "ui:fence:buy"));
    });
  }

  // ------------------------------------------------------------------------------------------
  // Chems
  // ------------------------------------------------------------------------------------------

  function renderChems() {
    var c = state.chems;
    if (!c) return;
    $("chem-lab").textContent = c.labName ? "- " + c.labName.toUpperCase() : "- NO LAB NEARBY";
    var cooking = $("chem-cooking");
    if (c.cooking) {
      cooking.hidden = false;
      clear(cooking);
      var left = c.cooking.remainingSeconds * 1000 - (Date.now() - state.chemsAt);
      var recipe = c.recipes.filter(function (r) {
        return r.id === c.cooking.recipeId;
      })[0];
      cooking.appendChild(el("span", { text: "COOKING " + (recipe ? recipe.name.toUpperCase() : "") + "  [" + clock(left) + "]" }));
      cooking.appendChild(
        el("button", {
          type: "button",
          className: "btn small ghost",
          text: "CANCEL",
          onClick: function () {
            send("ui:chem:cancel", null);
          },
        }),
      );
    } else {
      cooking.hidden = true;
    }
    var grid = $("chem-recipes");
    clear(grid);
    c.recipes.forEach(function (r) {
      var ingredients = el("ul", { className: "list compact" });
      r.ingredients.forEach(function (i) {
        ingredients.appendChild(
          el("li", { className: i.owned >= i.count ? "" : "danger" }, [el("span", { text: i.name }), el("span", { text: i.owned + "/" + i.count })]),
        );
      });
      grid.appendChild(
        el("div", { className: "card" + (r.craftable ? "" : " unavailable") }, [
          el("div", { className: "card-title", text: r.name }),
          el("div", { className: "card-meta" }, [el("span", { text: r.seconds + " SEC" })]),
          ingredients,
          el("button", {
            type: "button",
            className: "btn",
            text: r.craftable && !c.cooking ? "COOK" : c.labName ? "MISSING INGREDIENTS" : "NEED A LAB",
            disabled: !r.craftable || !!c.cooking,
            onClick: function () {
              send("ui:chem:cook", { recipeId: r.id });
            },
          }),
        ]),
      );
    });
  }


  // ------------------------------------------------------------------------------------------
  // Career
  // ------------------------------------------------------------------------------------------

  function careerChoice() {
    var c = state.career;
    if (!c) return null;
    var id = state.careerPick || (c.choices[0] && c.choices[0].id);
    return c.choices.filter(function (x) { return x.id === id; })[0] || null;
  }

  function renderCareerPick() {
    var c = state.career;
    var list = $("career-choices");
    clear(list);
    var picked = careerChoice();
    c.choices.forEach(function (choice) {
      list.appendChild(
        el("li", {
          className: picked && picked.id === choice.id ? "selected" : "",
          onClick: function () {
            state.careerPick = choice.id;
            state.careerConfirm = false;
            sfx("move");
            renderCareer();
          },
        }, [el("span", { text: choice.name.toUpperCase() })]),
      );
    });
    if (!picked) return;
    $("career-choice-name").textContent = picked.name.toUpperCase();
    $("career-choice-tagline").textContent = picked.tagline;
    $("career-choice-desc").textContent = picked.description;
    [["career-choice-highlights", picked.highlights], ["career-choice-perks", picked.perks]].forEach(function (pair) {
      var ul = $(pair[0]);
      clear(ul);
      pair[1].forEach(function (line) { ul.appendChild(el("li", { text: line })); });
    });
    renderThemed($("career-choice-themed"), picked.themedPerk);
    $("career-choice-themed-name").textContent = picked.themedPerk.name.toUpperCase();
    $("career-choice-master").textContent = picked.master.name.toUpperCase() + ": " + picked.master.text;
    var crafts = $("career-choice-crafts");
    clear(crafts);
    picked.crafts.forEach(function (r) {
      crafts.appendChild(el("li", {}, [el("span", { text: r.name }), el("span", { className: "muted", text: r.minLevel ? "LV " + r.minLevel : "START" })]));
    });
    var kit = $("career-choice-kit");
    clear(kit);
    (picked.starterKit.length ? picked.starterKit : ["Nothing: you start with your hands."]).forEach(function (line) { kit.appendChild(el("li", { text: line })); });
    $("career-choice-points").textContent =
      "Every " + c.points.every + " levels earns a career point: +1 S.P.E.C.I.A.L. (up to " + c.points.specialCap + ") or a perk point for the game's perk chart.";
    var lock = $("career-lock");
    lock.textContent = state.careerConfirm ? "CONFIRM " + picked.name.toUpperCase() + " (PERMANENT)" : "LOCK IN " + picked.name.toUpperCase();
    lock.classList.toggle("warn", !!state.careerConfirm);
    $("career-lock-note").textContent = state.careerConfirm ? "This cannot be undone. Only staff can change it." : "";
  }

  function renderThemed(ul, perk) {
    clear(ul);
    perk.ranks.forEach(function (r) {
      ul.appendChild(el("li", { className: r.unlocked ? "done" : "locked" }, [
        el("span", { className: "check", text: r.unlocked ? "\u25A0" : "\u25A1" }),
        el("span", { text: perk.name + " " + ["I", "II", "III", "IV", "V"][r.rank - 1] }),
        el("span", { className: "muted", text: "LV " + r.level }),
      ]));
    });
    ul.appendChild(el("li", { className: "muted note" }, [el("span", { text: perk.text + " Ranks are free while this path is active." })]));
  }

  function renderPoints(c) {
    var p = c.points;
    var free = $("career-points-free");
    free.textContent = p.available + " FREE";
    free.classList.toggle("lit", p.available > 0);
    $("career-points-note").textContent =
      p.earned + " earned (one per Wasteland level). Spend on S.P.E.C.I.A.L. or turn into a perk point.";
    var ul = $("career-special");
    clear(ul);
    p.special.forEach(function (row) {
      var maxed = row.value >= p.specialCap;
      ul.appendChild(el("li", { className: maxed ? "locked" : "" }, [
        el("span", { text: row.stat.toUpperCase() }),
        el("span", { className: "muted small", title: "Raised with career points", text: row.fromPoints ? "+" + row.fromPoints : "" }),
        el("span", { className: "stat-value", text: String(row.value) }),
        el("button", {
          type: "button",
          className: "btn tiny",
          text: "+",
          disabled: maxed || p.available < 1,
          onClick: function () {
            sfx("confirm");
            send("ui:career:point", { kind: "special", stat: row.stat });
          },
        }),
      ]));
    });
    $("career-perkpoint").disabled = p.available < 1;
    $("career-perkpoint").textContent = "TAKE A PERK" + (p.perkPoints ? "  (" + p.perkPoints + " TAKEN)" : "");
  }

  $("career-perkpoint").addEventListener("click", function () {
    if (!state.career || state.career.points.available < 1) return;
    sfx("confirm");
    send("ui:career:point", { kind: "perk" });
  });

  $("career-track").addEventListener("click", function () {
    if (state.career) send("ui:career:track", { on: !state.career.tracking });
  });

  $("career-lock").addEventListener("click", function () {
    var picked = careerChoice();
    if (!picked) return;
    if (!state.careerConfirm) {
      state.careerConfirm = true;
      sfx("warn");
      renderCareer();
      return;
    }
    state.careerConfirm = false;
    sfx("confirm");
    send("ui:career:choose", { career: picked.id });
  });

  function renderCareerWorking() {
    var c = state.career;
    var box = $("career-working");
    if (!c || !c.working) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    clear(box);
    var left = c.working.remainingSeconds * 1000 - (Date.now() - state.careerAt);
    box.appendChild(el("span", { text: c.working.label.toUpperCase() + "  [" + clock(left) + "]" }));
    box.appendChild(el("button", { type: "button", className: "btn small ghost", text: "STOP", onClick: function () { send("ui:career:cancel", null); } }));
  }

  function renderQuest(q) {
    var box = $("career-quest");
    clear(box);
    if (!q) {
      box.appendChild(el("p", { className: "accent", text: "EVERY QUEST COMPLETE. YOU ARE A MASTER OF YOUR TRADE." }));
      return;
    }
    box.appendChild(el("div", { className: "quest-title" + (q.milestone ? " milestone" : ""), text: q.title.toUpperCase() }));
    box.appendChild(el("p", { className: "muted", text: q.text }));
    box.appendChild(el("button", { type: "button", className: "btn small ghost", text: "TRACK NEAREST STEP", onClick: function () { sfx("confirm"); send("ui:track:set", { id: "quest" }); } }));
    var objectives = el("ul", { className: "objectives" });
    q.objectives.forEach(function (o) {
      var done = o.progress >= o.count;
      var row = el("li", { className: done ? "done" : "" }, [
        el("span", { className: "check", text: done ? "■" : "□" }),
        el("span", { className: "obj-label", text: o.label }),
        el("span", { className: "obj-count", text: o.progress + "/" + o.count }),
      ]);
      if (o.kind === "deliver" && !done) {
        row.appendChild(
          el("button", {
            type: "button",
            className: "btn small",
            text: "HAND IN (" + o.owned + ")",
            disabled: o.owned <= 0,
            onClick: function () { sfx("confirm"); send("ui:career:deliver", { key: o.deliverKey }); },
          }),
        );
      }
      objectives.appendChild(row);
    });
    box.appendChild(objectives);
    var reward = "REWARD: " + q.rewardCaps + " CAPS, " + q.rewardXp + " XP" + (q.rewardItems.length ? ", " + q.rewardItems.join(", ") : "");
    box.appendChild(el("div", { className: "muted small", text: reward }));
  }

  function renderRecipeDetail() {
    var c = state.career;
    var pane = $("career-recipe");
    clear(pane);
    var r = c.recipes.filter(function (x) { return x.id === state.careerRecipe; })[0] || c.recipes[0];
    if (!r) {
      pane.appendChild(el("p", { className: "muted", text: "This trade works in the field, not at a bench." }));
      return;
    }
    state.careerRecipe = r.id;
    pane.appendChild(el("div", { className: "detail-title small-title", text: r.name.toUpperCase() }));
    pane.appendChild(el("div", { className: "muted small", text: r.station.toUpperCase() + "  ·  " + r.seconds + " SEC" + (r.locked ? "  ·  UNLOCKS AT LEVEL " + r.minLevel : "") }));
    var needs = el("ul", { className: "list compact" });
    r.inputs.forEach(function (i) {
      needs.appendChild(el("li", { className: i.owned >= i.count ? "" : "danger" }, [el("span", { text: i.name + (i.material ? " *" : "") }), el("span", { text: i.owned + "/" + i.count })]));
    });
    pane.appendChild(needs);
    pane.appendChild(el("div", { className: "small", text: "MAKES: " + r.outputs.map(function (o) { return o.count + "x " + o.name; }).join(", ") }));
    var label = r.locked ? "LOCKED" : c.working ? "BUSY" : !c.station ? "FIND A " + r.station.toUpperCase() : r.craftable ? "CRAFT" : "MISSING MATERIALS";
    pane.appendChild(
      el("button", {
        type: "button",
        className: "btn",
        text: label,
        disabled: !r.craftable || !!c.working,
        onClick: function () { sfx("confirm"); send("ui:career:craft", { recipeId: r.id }); },
      }),
    );
  }

  function renderCareer() {
    var c = state.career;
    if (!c) return;
    $("career-pick").hidden = !!c.career;
    $("career-main").hidden = !c.career;
    if (!c.career) return renderCareerPick();
    var k = c.career;
    $("foot-career-fill").style.width = Math.round((k.level / k.maxLevel) * 100) + "%";
    $("career-title").textContent = k.title.toUpperCase();
    $("career-sub").textContent = k.name.toUpperCase() + "  ·  " + Number(k.xp).toLocaleString("en-US") + " CAREER XP" + (k.master ? "  ·  MASTER" : "");
    $("career-level-text").textContent = "LEVEL " + k.level + " / " + k.maxLevel;
    $("career-level-fill").style.width = Math.round((k.level / k.maxLevel) * 100) + "%";
    renderCareerWorking();
    renderQuest(c.quest);
    var track = $("career-track");
    track.textContent = c.tracking ? "\u25C9 TRACKING ON" : "\u25CB TRACKING OFF";
    track.classList.toggle("on", !!c.tracking);
    var log = $("career-log");
    clear(log);
    (c.questLog || []).forEach(function (q) {
      log.appendChild(el("li", { className: (q.done ? "done" : "") + (q.milestone ? " milestone" : "") }, [
        el("span", { className: "check", text: q.done ? "\u25A0" : "\u25A1" }),
        el("span", { className: "obj-label", text: q.title }),
      ]));
    });

    var nodes = $("career-nodes");
    clear(nodes);
    $("career-nodes-head").hidden = c.nodes.length === 0;
    nodes.hidden = c.nodes.length === 0;
    c.nodes.forEach(function (n) {
      var right = n.locked ? "LV " + n.minLevel : n.cooldownSeconds > 0 ? "READY IN " + clock(n.cooldownSeconds * 1000) : "READY";
      nodes.appendChild(el("li", { className: n.locked ? "locked" : "" }, [el("span", { text: n.name }), el("span", { className: "muted", text: n.tools.join(" / ") }), el("span", { text: right })]));
    });

    var mats = $("career-materials");
    clear(mats);
    if (!c.materials.length) mats.appendChild(el("li", { className: "muted" }, [el("span", { text: "Nothing yet." })]));
    c.materials.forEach(function (m) {
      mats.appendChild(el("li", { title: m.description }, [el("span", { text: m.name }), el("span", { text: String(m.count) })]));
    });

    $("career-station").textContent = c.station ? "AT " + c.station.toUpperCase() : "NO STATION NEARBY";
    var recipes = $("career-recipes");
    clear(recipes);
    c.recipes.forEach(function (r) {
      recipes.appendChild(
        el("li", {
          className: (r.id === state.careerRecipe ? "selected " : "") + (r.locked ? "locked" : r.craftable ? "ready" : ""),
          onClick: function () {
            state.careerRecipe = r.id;
            sfx("move");
            renderCareer();
          },
        }, [el("span", { text: r.name }), el("span", { className: "muted", text: r.locked ? "LV " + r.minLevel : r.craftable ? "▸" : "" })]),
      );
    });
    renderRecipeDetail();
    renderPoints(c);
    renderThemed($("career-themed"), k.themedPerk);
    $("career-themed-name").textContent = k.themedPerk.name.toUpperCase();
    $("career-master-state").textContent = k.masterBonus.active ? "ACTIVE" : "AT LEVEL 100";
    $("career-master-text").textContent = k.masterBonus.name.toUpperCase() + ": " + k.masterBonus.text;
    $("career-master-text").classList.toggle("lit", !!k.masterBonus.active);
  }

  // ------------------------------------------------------------------------------------------
  // Overlay: toasts, progress, bleedout, ID card, alerts
  // ------------------------------------------------------------------------------------------

  // ---- Notifications: typed, stacked, animated toasts (server/players.ts toast()/notify()) ----

  var NX_ICONS = {
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
    success: '<circle cx="12" cy="12" r="9"/><path d="M7.5 12.5l3 3 6-7"/>',
    warning: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>',
    danger: '<path d="M8 3h8l5 5v8l-5 5H8l-5-5V8z"/><path d="M9 9l6 6M15 9l-6 6"/>',
    money: '<path d="M12 2l2 2.6 3.2-.9.6 3.3 3.2 1-1.3 3 1.3 3-3.2 1-.6 3.3-3.2-.9L12 22l-2-2.6-3.2.9-.6-3.3-3.2-1 1.3-3-1.3-3 3.2-1 .6-3.3 3.2.9z"/><circle cx="12" cy="12" r="4"/>',
    xp: '<path d="M5 13l7-7 7 7M5 19l7-7 7 7"/>',
    level: '<path d="M12 2.5l2.9 6 6.6.8-4.9 4.6 1.3 6.6L12 17.2l-5.9 3.3 1.3-6.6L2.5 9.3l6.6-.8z"/>',
    job: '<rect x="5" y="4" width="14" height="17" rx="1"/><path d="M9 4V2.5h6V4M8.5 10h7M8.5 14h7M8.5 18h4"/>',
    gang: '<path d="M5 21V3M5 4h12l-2.5 4L17 12H5"/>',
    police: '<path d="M12 2l8 3v6c0 5-3.5 8.5-8 11-4.5-2.5-8-6-8-11V5z"/><path d="M12 7.5l1.4 2.9 3.1.4-2.3 2.1.6 3.1-2.8-1.5-2.8 1.5.6-3.1-2.3-2.1 3.1-.4z"/>',
    medical: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6z"/>',
    career: '<path d="M14.5 5.5a4 4 0 0 0-5 5L3 17l4 4 6.5-6.5a4 4 0 0 0 5-5l-2.5 2.5-2.5-.5-.5-2.5z"/>',
    admin: '<rect x="3" y="4" width="18" height="16" rx="1"/><path d="M7 9l3 3-3 3M12 15h5"/>',
    needs: '<path d="M7 3v7a2 2 0 0 0 4 0V3M9 10v11M16 3c-2 2-2 6 0 8v10"/>',
  };
  var NX_TITLES = {
    info: "NOTICE", success: "DONE", warning: "HEADS UP", danger: "ALERT", money: "CAPS", xp: "EXPERIENCE",
    level: "LEVEL", job: "JOB BOARD", gang: "GANG", police: "LAW", medical: "MEDICAL", career: "CAREER", needs: "SURVIVAL", admin: "STAFF",
  };
  var NX_SOUNDS = { danger: "error", warning: "warn", money: "coin", xp: "xp", level: "xp", police: "siren", success: "good" };
  var NX_MAX = 4;
  var nxQueue = [];
  var nxLive = {};

  function nxDuration(text, kind) {
    var ms = 4200 + Math.min(4800, String(text).length * 38);
    return kind === "danger" ? ms + 1500 : ms;
  }

  function nxRemove(node) {
    if (!node || node.dataset.leaving) return;
    node.dataset.leaving = "1";
    clearTimeout(node._nxTimer);
    delete nxLive[node.dataset.key];
    node.classList.add("out");
    setTimeout(function () {
      if (node.parentNode) node.parentNode.removeChild(node);
      nxPump();
    }, 380);
  }

  function nxArm(node, ms) {
    clearTimeout(node._nxTimer);
    var bar = node.querySelector(".nx-timer i");
    if (bar) {
      bar.style.transition = "none";
      bar.style.transform = "scaleX(1)";
      void bar.offsetWidth;
      bar.style.transition = "transform " + ms + "ms linear";
      bar.style.transform = "scaleX(0)";
    }
    node._nxTimer = setTimeout(function () { nxRemove(node); }, ms);
  }

  function nxShow(n) {
    var stack = $("toasts");
    var type = NX_ICONS[n.type] ? n.type : n.kind || "info";
    var kind = n.kind || "info";
    var title = (n.title || NX_TITLES[type] || "NOTICE").toUpperCase();
    var node = el("div", { className: "nx t-" + type + " k-" + kind }, [
      el("div", { className: "nx-icon" }),
      el("div", { className: "nx-body" }, [
        el("div", { className: "nx-head" }, [el("span", { className: "nx-title", text: title }), el("span", { className: "nx-count", text: "" })]),
        el("div", { className: "nx-text", text: n.text }),
      ]),
      el("div", { className: "nx-timer" }, [el("i")]),
    ]);
    node.querySelector(".nx-icon").innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + NX_ICONS[type] + "</svg>";
    node.dataset.key = n._key;
    node.dataset.count = "1";
    stack.insertBefore(node, stack.firstChild);
    nxLive[n._key] = node;
    nxArm(node, nxDuration(n.text, kind));
    sfx(NX_SOUNDS[type] || NX_SOUNDS[kind] || "notify");
  }

  function nxPump() {
    var live = $("toasts").querySelectorAll(".nx:not(.out)").length;
    while (nxQueue.length && live < NX_MAX) {
      nxShow(nxQueue.shift());
      live += 1;
    }
  }

  /** notice: { text, kind, type?, title? } from cfrp:notify, or (text, kind) from the page itself. */
  function toast(text, kind, type, title) {
    var n = typeof text === "object" ? text : { text: text, kind: kind, type: type, title: title };
    if (!n || typeof n.text !== "string" || !n.text) return;
    n.kind = n.kind || "info";
    n._key = (n.type || n.kind) + "|" + (n.title || "") + "|" + n.text;
    var same = nxLive[n._key];
    if (same) {
      // The same notice again: count it up and keep it on screen instead of stacking copies.
      var c = Number(same.dataset.count) + 1;
      same.dataset.count = String(c);
      same.querySelector(".nx-count").textContent = "×" + c;
      same.classList.remove("bump");
      void same.offsetWidth;
      same.classList.add("bump");
      nxArm(same, nxDuration(n.text, n.kind));
      return;
    }
    for (var i = 0; i < nxQueue.length; i++) if (nxQueue[i]._key === n._key) return;
    nxQueue.push(n);
    if (nxQueue.length > 12) nxQueue.shift();
    nxPump();
    footer(n.text.toUpperCase().slice(0, 80));
  }

  // ---- Level up: the big banner ----

  var luQueue = [];
  var luBusy = false;

  function levelUp(d) {
    luQueue.push(d);
    if (!luBusy) levelUpNext();
  }

  function levelUpNext() {
    var d = luQueue.shift();
    var box = $("levelup");
    if (!d) {
      luBusy = false;
      return;
    }
    luBusy = true;
    $("lu-level").textContent = String(d.level);
    $("lu-level2").textContent = String(d.level);
    $("lu-points").textContent = "+" + d.points + " LEVEL POINT" + (d.points === 1 ? "" : "S") + "  ·  SPEND IN CAREER";
    var ul = $("lu-unlocks");
    clear(ul);
    (d.unlocks || []).forEach(function (u, i) {
      ul.appendChild(el("li", { text: "UNLOCKED: " + String(u).toUpperCase(), attrs: { style: "animation-delay:" + (0.9 + i * 0.15) + "s" } }));
    });
    box.hidden = false;
    box.classList.remove("show", "hide");
    void box.offsetWidth;
    box.classList.add("show");
    sfx("level");
    setTimeout(function () {
      box.classList.add("hide");
      setTimeout(function () {
        box.hidden = true;
        box.classList.remove("show", "hide");
        levelUpNext();
      }, 600);
    }, 6200);
  }

  // ---- Wasteland level on the HUD and the STAT page ----

  function renderLevel(w) {
    if (!w) return;
    var pct = w.max ? 100 : Math.round((w.into / Math.max(1, w.needed)) * 100);
    $("hud-level").hidden = false;
    $("hud-lv").textContent = String(w.level);
    $("hud-xp-fill").style.width = pct + "%";
    $("hud-xp-text").textContent = w.max ? "MAX" : w.into + "/" + w.needed;
    $("pf-lv").textContent = String(w.level);
    $("pf-lv-fill").style.width = pct + "%";
    $("pf-lv-xp").textContent = w.max ? "MAX LEVEL" : w.into.toLocaleString("en-US") + " / " + w.needed.toLocaleString("en-US") + " XP";
    $("pf-lv-next").textContent = w.next ? "LV " + w.next.level + ": " + w.next.text.toUpperCase() : "";
  }

  var progressBars = {};

  function progress(p) {
    var stack = $("progress-stack");
    var bar = progressBars[p.id];
    if (p.progress < 0) {
      if (bar) {
        stack.removeChild(bar.node);
        delete progressBars[p.id];
      }
      return;
    }
    if (!bar) {
      var label = el("span");
      var pct = el("span");
      var fill = el("div", { className: "progress-fill" });
      var node = el("div", { className: "progress" }, [
        el("div", { className: "progress-label" }, [label, pct]),
        el("div", { className: "progress-track" }, [fill]),
      ]);
      stack.appendChild(node);
      bar = progressBars[p.id] = { node: node, label: label, pct: pct, fill: fill };
    }
    bar.label.textContent = p.label;
    bar.pct.textContent = Math.round(p.progress * 100) + "%";
    bar.fill.style.width = Math.round(p.progress * 100) + "%";
  }

  function renderBleedout() {
    var b = state.bleedout;
    var active = !!(b && b.active);
    $("bleedout").hidden = !active;
    $("vignette").hidden = !active;
    if (!active) return;
    var clinicPhase = b.phase === "clinic";
    var elapsed = Date.now() - state.bleedoutAt;
    var left = b.remainingMs - elapsed;
    var giveUpIn = b.giveUpAfterMs - elapsed;
    var box = $("bleedout");
    box.classList.toggle("clinic", clinicPhase);
    box.classList.toggle("urgent", !clinicPhase && left < 20000);
    $("bleedout-title").textContent = clinicPhase ? "STABILISING" : "CRITICAL CONDITION";
    $("bleedout-clock").textContent = clinicPhase ? "..." : clock(left);
    $("bleedout-fill").style.width = clinicPhase ? "100%" : Math.max(0, Math.min(100, (left / b.totalMs) * 100)) + "%";
    var medics = b.medicsNearby || 0;
    $("bleedout-hint").textContent = clinicPhase
      ? "You're being carried to " + (b.clinicName || "a clinic") + ". Nothing can hurt you now."
      : medics > 0
        ? medics + (medics === 1 ? " person" : " people") + " nearby carry a Stimpak. Call for help!"
        : "Nobody nearby has a Stimpak. Call out on the radio (hold B) or wait it out.";
    $("bo-medics").textContent = String(medics);
    $("bo-medics").parentNode.classList.toggle("good", medics > 0);
    $("bo-clinic").textContent = b.clinicName || "-";
    $("bo-fee").textContent = b.clinicFee === undefined ? "-" : b.clinicFee === 0 ? "FREE" : b.clinicFee + " caps";
    var g = $("bo-giveup");
    g.hidden = clinicPhase;
    var ready = giveUpIn <= 0;
    g.classList.toggle("ready", ready);
    if (!ready) {
      $("bo-giveup-text").textContent = "GIVE UP IN " + clock(giveUpIn);
      $("bo-giveup-fill").style.width = Math.max(0, Math.min(100, 100 - (giveUpIn / 30000) * 100)) + "%";
    } else {
      $("bo-giveup-text").textContent = "HOLD [H] OR /giveup TO WAKE AT THE CLINIC";
      $("bo-giveup-fill").style.width = Math.round((state.giveupHold || 0) * 100) + "%";
    }
    $("bleedout-attacker").textContent = b.attackerName ? "Downed by " + b.attackerName : "";
  }

  listen("bleedout:hold", function (p) {
    state.giveupHold = p && typeof p.progress === "number" ? p.progress : 0;
    renderBleedout();
  });

  // ----- Arrivals feed (top right) -----
  var FEED_MAX = 4, FEED_MS = 9000;
  listen("cfrp:feed", function (p) {
    if (!p || !Array.isArray(p.lines)) return;
    var box = $("feed");
    p.lines.forEach(function (l) {
      var tag = l.kind === "new" ? "NEW SETTLER" : l.kind === "join" ? "ARRIVED" : l.kind === "leave" ? "LEFT" : "";
      var text = l.kind === "more" ? "+" + l.name + " more comings and goings" : l.name || (l.kind === "new" ? "A new face" : "A settler");
      var li = el("li", { className: l.kind + " in" }, [
        tag ? el("span", { className: "fd-tag", text: tag }) : null,
        el("span", { text: text }),
        l.serverId !== null && l.serverId !== undefined ? el("span", { className: "fd-id", text: "#" + l.serverId }) : null,
      ].filter(Boolean));
      box.appendChild(li);
      setTimeout(function () { li.classList.remove("in"); }, 20);
      setTimeout(function () { li.classList.add("out"); setTimeout(function () { if (li.parentNode) li.parentNode.removeChild(li); }, 900); }, FEED_MS);
    });
    while (box.children.length > FEED_MAX) box.removeChild(box.firstChild);
  });

  // ----- Third eye (hold ALT; client/eye.ts) -----
  var eyeMenu = { token: null, pending: null };
  listen("eye:state", function (p) {
    if (!p) return;
    var box = $("eye");
    box.hidden = !p.visible;
    box.classList.toggle("lit", !!p.lit);
    $("eye-name").textContent = p.label || "";
    $("eye-what").textContent = p.what || "";
  });
  // While ALT is held the page holds the mouse (so the cursor shows) and reports where it points,
  // clicks and ALT's release; the game's own key bindings don't fire while the page has input.
  var eyeCur = { on: false, altDown: false, altSeen: false, x: 0.5, y: 0.5, lastSent: 0, timer: null };
  function eyePlace() {
    var root = document.documentElement;
    root.style.setProperty("--eye-x", (eyeCur.x * 100).toFixed(2) + "%");
    root.style.setProperty("--eye-y", (eyeCur.y * 100).toFixed(2) + "%");
    $("eye-menu").classList.toggle("flip", eyeCur.x > 0.62);
  }
  function eyeSendAim() {
    eyeCur.lastSent = Date.now();
    if (eyeCur.timer) { clearTimeout(eyeCur.timer); eyeCur.timer = null; }
    send("ui:eye:aim", { x: eyeCur.x, y: eyeCur.y });
  }
  function eyeRelease() {
    if (!eyeCur.on) return;
    eyeCur.on = false;
    eyeCur.altDown = false;
    send("ui:eye:release", null);
  }
  listen("eye:cursor", function (p) {
    var on = !!(p && p.on);
    if (on === eyeCur.on) return;
    eyeCur.on = on;
    eyeCur.altDown = on;
    eyeCur.altSeen = false;
    document.body.classList.toggle("eye-cursor", on);
    if (on) { eyeCur.x = 0.5; eyeCur.y = 0.5; eyePlace(); }
    if (!on && eyeCur.timer) { clearTimeout(eyeCur.timer); eyeCur.timer = null; }
  });
  function eyeTrackAlt(e) {
    // Some hosts never forward modifier state; trust e.altKey only once it has been seen true.
    if (e.altKey) eyeCur.altSeen = true;
    else if (eyeCur.altSeen) eyeCur.altDown = false;
  }
  window.addEventListener("mousemove", function (e) {
    if (!eyeCur.on) return;
    eyeTrackAlt(e);
    if (!eyeCur.altDown && $("eye-menu").hidden) return eyeRelease();
    if (!$("eye-menu").hidden) return; // the menu is up: the eye stays where it was clicked
    eyeCur.x = Math.min(1, Math.max(0, e.clientX / (window.innerWidth || 1)));
    eyeCur.y = Math.min(1, Math.max(0, e.clientY / (window.innerHeight || 1)));
    eyePlace();
    var wait = 50 - (Date.now() - eyeCur.lastSent);
    if (wait <= 0) eyeSendAim();
    else if (!eyeCur.timer) eyeCur.timer = setTimeout(eyeSendAim, wait);
  }, true);
  window.addEventListener("mousedown", function (e) {
    if (!eyeCur.on || !$("eye-menu").hidden) return;
    eyeTrackAlt(e);
    if (!eyeCur.altDown) return eyeRelease();
    if (e.button !== 0) return;
    e.preventDefault();
    eyeCur.x = Math.min(1, Math.max(0, e.clientX / (window.innerWidth || 1)));
    eyeCur.y = Math.min(1, Math.max(0, e.clientY / (window.innerHeight || 1)));
    eyePlace();
    eyeSendAim();
    send("ui:eye:click", null);
  }, true);
  window.addEventListener("keydown", function (e) {
    if (!eyeCur.on) return;
    if (e.key === "Alt" || e.keyCode === 18) { e.preventDefault(); eyeCur.altDown = true; return; }
    if (!$("eye-menu").hidden) return; // the menu's own keys
    if (e.key === "Escape") { e.preventDefault(); return eyeRelease(); }
    if ((e.key === "e" || e.key === "E") && !e.repeat) { e.preventDefault(); send("ui:eye:click", null); }
  }, true);
  window.addEventListener("keyup", function (e) {
    if (!eyeCur.on || !(e.key === "Alt" || e.keyCode === 18)) return;
    e.preventDefault();
    eyeCur.altDown = false;
    if ($("eye-menu").hidden) eyeRelease();
  });
  function eyeClose(tell) {
    if ($("eye-menu").hidden) return;
    $("eye-menu").hidden = true;
    $("eye").classList.remove("menu");
    eyeMenu.token = null;
    eyeMenu.pending = null;
    if (tell) send("ui:eye:close", null);
    // ALT was let go while an amount was being typed: the eye goes too.
    if (eyeCur.on && !eyeCur.altDown) setTimeout(eyeRelease, 0);
  }
  function eyeSend(opt, extra) {
    if (eyeMenu.token === null) return;
    var out = { token: eyeMenu.token, option: opt.id };
    if (extra) Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    eyeClose(false);
    send("ui:eye:pick", out);
  }
  function eyeAsk(opt) {
    eyeMenu.pending = opt;
    var needAmount = opt.input === "amount" || opt.input === "amount_reason";
    var needReason = opt.input === "reason" || opt.input === "amount_reason";
    $("eye-amount").hidden = !needAmount;
    $("eye-reason").hidden = !needReason;
    $("eye-amount").value = "";
    $("eye-reason").value = "";
    $("eye-input").hidden = false;
    $("eye-reason").placeholder = opt.placeholder && needReason ? opt.placeholder : opt.input === "reason" ? "Reason (required)" : "Reason";
    $("eye-amount").placeholder = opt.placeholder && needAmount && !needReason ? opt.placeholder : "Caps";
    (needAmount ? $("eye-amount") : $("eye-reason")).focus();
    Array.prototype.forEach.call($("eye-list").querySelectorAll("button"), function (b) {
      b.classList.toggle("sel", b.getAttribute("data-id") === opt.id);
    });
  }
  function eyeGo() {
    var opt = eyeMenu.pending;
    if (!opt) return;
    var extra = {};
    if (opt.input === "amount" || opt.input === "amount_reason") {
      var n = parseInt($("eye-amount").value, 10);
      if (!(n > 0)) { $("eye-amount").focus(); return; }
      extra.amount = n;
    }
    if (opt.input === "reason" || opt.input === "amount_reason") {
      var r = $("eye-reason").value.trim();
      if (!r && opt.input === "reason") { $("eye-reason").focus(); return; }
      if (r) extra.reason = r;
    }
    eyeSend(opt, extra);
  }
  function eyePick(opt) {
    if (opt.input) eyeAsk(opt);
    else eyeSend(opt, null);
  }
  listen("eye:menu", function (m) {
    if (!m || !Array.isArray(m.options)) return;
    eyeMenu.token = m.token;
    eyeMenu.pending = null;
    $("eye-title").textContent = m.title || "";
    $("eye-sub").textContent = m.subtitle || "";
    var list = $("eye-list");
    clear(list);
    m.options.forEach(function (opt, i) {
      var b = el("button", {
        type: "button",
        className: opt.tone === "danger" ? "danger" : opt.tone === "staff" ? "staff" : "",
        attrs: { "data-id": opt.id, role: "menuitem" },
        onClick: function (e) { e.stopPropagation(); eyePick(opt); },
      }, [el("span", { className: "em-n", text: i < 9 ? String(i + 1) : "" }), el("span", { text: opt.label + (opt.input ? " ..." : "") })]);
      list.appendChild(el("li", {}, [b]));
    });
    $("eye-input").hidden = true;
    $("eye-menu").hidden = false;
    $("eye").classList.add("menu");
    var first = list.querySelector("button");
    if (first) first.focus();
  });
  listen("eye:menuclose", function () { eyeClose(false); });
  $("eye-go").addEventListener("click", function (e) { e.stopPropagation(); eyeGo(); });
  $("eye-menu").addEventListener("mousedown", function (e) {
    if (!$("eye-menu").querySelector(".em-box").contains(e.target)) eyeClose(true);
  });
  window.addEventListener("keydown", function (e) {
    if ($("eye-menu").hidden) return;
    var typing = document.activeElement === $("eye-amount") || document.activeElement === $("eye-reason");
    if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); return eyeClose(true); }
    if (e.key === "Enter" && typing) { e.preventDefault(); return eyeGo(); }
    if (typing) return;
    if (/^[1-9]$/.test(e.key)) {
      var btns = $("eye-list").querySelectorAll("button");
      var b = btns[parseInt(e.key, 10) - 1];
      if (b) { e.preventDefault(); b.click(); }
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      var all = Array.prototype.slice.call($("eye-list").querySelectorAll("button"));
      var at = all.indexOf(document.activeElement);
      var next = all[(at + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length];
      if (next) { e.preventDefault(); next.focus(); }
    }
  }, true);
  // Letting go of ALT closes the menu (the page holds the keyboard while it's up).
  window.addEventListener("keyup", function (e) {
    if ($("eye-menu").hidden) return;
    if (e.key === "Alt" || e.keyCode === 18) {
      if (eyeMenu.pending) return; // typing an amount: keep it open until OK or Esc
      eyeClose(true);
    }
  }, true);

  // ----- Staff warning lock screen -----
  var wl = { id: null, unlockAt: 0, timer: null };
  function wlTick() {
    var btn = $("wl-accept");
    var left = wl.unlockAt - Date.now();
    if (left > 0) {
      btn.disabled = true;
      btn.textContent = "READ IT FIRST (" + Math.ceil(left / 1000) + ")";
    } else {
      btn.disabled = false;
      btn.textContent = "I UNDERSTAND - ACCEPT";
      if (wl.timer) { clearInterval(wl.timer); wl.timer = null; }
    }
  }
  listen("cfrp:warnlock", function (p) {
    if (!p) return;
    if (!p.active) {
      if (wl.timer) clearInterval(wl.timer);
      wl.timer = null;
      wl.id = null;
      $("warnlock").hidden = true;
      return;
    }
    var fresh = wl.id !== p.id;
    wl.id = p.id;
    if (fresh) wl.unlockAt = Date.now() + (p.acceptAfterMs || 0);
    $("wl-count").textContent = "WARNING " + p.count + " ON YOUR ACCOUNT";
    $("wl-reason").textContent = p.reason;
    $("wl-by").textContent = p.by;
    $("wl-at").textContent = new Date(p.at).toLocaleString();
    $("warnlock").hidden = false;
    if (wl.timer) clearInterval(wl.timer);
    wl.timer = setInterval(wlTick, 250);
    wlTick();
    $("wl-accept").focus();
  });
  $("wl-accept").addEventListener("click", function () {
    if (wl.id === null || Date.now() < wl.unlockAt) return;
    $("wl-accept").disabled = true;
    $("wl-accept").textContent = "...";
    send("ui:warnlock:ack", { id: wl.id });
  });
  // While it's up, nothing else gets a key: no Esc, no Tab out, no terminal shortcuts.
  window.addEventListener("keydown", function (e) {
    if ($("warnlock").hidden) return;
    if (e.key === "Enter" && document.activeElement === $("wl-accept")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);

  var idcardTimer = null;

  function showIdCard(card) {
    $("idcard-name").textContent = card.characterName;
    $("idcard-faction").textContent = card.factionName;
    $("idcard-rank").textContent = card.rankTitle;
    $("idcard-reg").textContent = "CW-" + card.accountTag + "  (#" + card.serverId + ")";
    $("idcard").hidden = false;
    if (idcardTimer) clearTimeout(idcardTimer);
    idcardTimer = setTimeout(function () {
      $("idcard").hidden = true;
    }, 7500);
  }

  var alertTimer = null;

  function showAlert(text) {
    $("alert-text").textContent = text;
    $("alert").hidden = false;
    if (alertTimer) clearTimeout(alertTimer);
    alertTimer = setTimeout(function () {
      $("alert").hidden = true;
    }, 6000);
  }

  // One clock for every local countdown.
  setInterval(function () {
    renderBleedout();
    if (state.open && state.tab === "caravans") renderCaravanStatus();
    if (state.open && state.tab === "jobs" && state.jobs && state.jobs.active) renderJobActive();
    if (state.open && state.tab === "chems" && state.chems && state.chems.cooking) renderChems();
    if (state.open && state.tab === "career" && state.career && state.career.working) renderCareerWorking();
  }, 1000);

  // ------------------------------------------------------------------------------------------
  // Incoming events
  // ------------------------------------------------------------------------------------------

  listen("ui:open", function (detail) {
    openTerminal(detail && detail.tab);
  });

  listen("ui:closed", function () {
    closeTerminal();
  });

  listen("cfrp:profile", function (profile) {
    state.profile = profile;
    renderProfile();
    renderHudChips();
  });

  listen("cfrp:notify", function (n) {
    if (n && typeof n.text === "string") toast(n);
  });

  listen("cfrp:levelup", function (d) {
    if (d && typeof d.level === "number") levelUp(d);
  });

  listen("cfrp:interaction:targets", function (targets) {
    state.targets = Array.isArray(targets) ? targets : [];
    if (state.targets.length && state.targets[0].serverId !== state.selectedTargetId) {
      // The server sorts the requested target first.
      state.selectedTargetId = state.targets[0].serverId;
    }
    renderTargets();
  });

  listen("cfrp:frisk", function (result) {
    if (result) renderFrisk(result);
  });

  listen("cfrp:bounties", function (entries) {
    renderBounties(Array.isArray(entries) ? entries : []);
  });

  listen("cfrp:caravan:routes", function (routes) {
    renderRoutes(Array.isArray(routes) ? routes : []);
  });

  listen("cfrp:caravan:status", function (status) {
    state.caravanStatus = status;
    state.caravanStatusAt = Date.now();
    renderCaravanStatus();
  });

  listen("cfrp:admin", function (a) {
    state.admin = a;
    renderAdmin();
  });

  listen("cfrp:gang", function (g) {
    state.gang = g;
    renderGang();
  });

  listen("cfrp:jobs", function (j) {
    state.jobs = j;
    state.jobsAt = Date.now();
    renderJobs();
  });

  listen("cfrp:vendor", function (v) {
    state.vendor = v;
    renderVendor();
  });

  function renderNeeds(n) {
    var box = $("hud-needs");
    if (!n || !n.enabled) { box.hidden = true; return; }
    box.hidden = false;
    ["hunger", "thirst", "energy"].forEach(function (k) {
      var el = $("hud-need-" + k);
      var v = Math.max(0, Math.min(100, Number(n[k]) || 0));
      el.querySelector("i").style.width = v + "%";
      el.classList.toggle("low", v <= 25 && v > 5);
      el.classList.toggle("empty", v <= 5);
      el.title = k.charAt(0).toUpperCase() + k.slice(1) + " " + Math.round(v) + "/100";
    });
    var ail = $("hud-ailments");
    clear(ail);
    (n.ailments || []).forEach(function (a) {
      ail.appendChild(el("span", { className: "hud-ailment" + (a.id === "rad_sickness" ? " rad" : ""), text: a.name.toUpperCase(), attrs: { title: a.text } }));
    });
  }

  // ---- Police terminal, armoury, uniform locker ----

  function policeVisible() {
    var p = state.profile;
    return !!(p && (p.side === "lawman" || p.isAdmin));
  }

  state.policeSec = "records";

  function shortDate(ms) {
    if (!ms) return "-";
    var d = new Date(ms);
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function policeAct(payload) {
    sfx("select");
    send("ui:police:action", payload);
  }

  function setPoliceSec(sec) {
    state.policeSec = sec;
    Array.prototype.forEach.call(document.querySelectorAll("#pol-sections .chip"), function (b) {
      b.classList.toggle("on", b.getAttribute("data-sec") === sec);
    });
    Array.prototype.forEach.call(document.querySelectorAll(".pol-sec"), function (s) {
      s.hidden = s.getAttribute("data-sec") !== sec;
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll("#pol-sections .chip"), function (b) {
    b.addEventListener("click", function () {
      sfx("tab");
      setPoliceSec(b.getAttribute("data-sec"));
    });
  });

  $("pol-search").addEventListener("submit", function (e) {
    e.preventDefault();
    var q = $("pol-query").value.trim();
    if (q) policeAct({ action: "search", query: q });
  });
  $("pol-rec-close").addEventListener("click", function () { policeAct({ action: "close" }); });
  $("pol-return-all").addEventListener("click", function () { policeAct({ action: "returnall" }); });
  $("pol-note").addEventListener("submit", function (e) {
    e.preventDefault();
    var st = state.police;
    var text = $("pol-note-text").value.trim();
    if (!st || !st.record || text.length < 3) return;
    policeAct({ action: "note", key: st.record.key, kind: $("pol-note-kind").value, text: text });
    $("pol-note-text").value = "";
  });

  function polHitRow(h) {
    var tags = [];
    if (h.bounty > 0) tags.push(h.bounty + " CAPS");
    if (h.bolo) tags.push("BOLO");
    var li = el("li", { className: "pol-hit" + (h.bounty > 0 || h.bolo ? " bad" : "") }, [
      el("span", { text: h.name + (h.online ? "  #" + h.serverId : "") }),
      el("span", { className: "muted small", text: [h.faction].concat(tags).filter(Boolean).join(" · ") }),
    ]);
    li.addEventListener("click", function () { policeAct({ action: "open", key: h.key }); });
    return li;
  }

  function polEmpty(list, text) {
    list.appendChild(el("li", { className: "muted", text: text }));
  }

  function renderPoliceRecord(r) {
    $("pol-record").hidden = !r;
    $("pol-record-empty").hidden = !!r;
    if (!r) return;
    $("pol-rec-name").textContent = r.name.toUpperCase() + (r.online ? "  #" + r.serverId : "");
    var meta = [r.faction + (r.rank ? " · " + r.rank : "")];
    if (r.sex || r.age) meta.push([r.sex, r.age ? r.age + " yrs" : ""].filter(Boolean).join(", "));
    if (r.origin) meta.push(r.origin);
    meta.push(r.online ? "ONLINE" : "LAST SEEN " + shortDate(r.lastSeen));
    if (r.jailedForSeconds > 0) meta.push("IN JAIL " + clock(r.jailedForSeconds * 1000));
    $("pol-rec-meta").textContent = meta.join("  ·  ");

    var w = $("pol-rec-warrant");
    clear(w);
    if (r.warrant) {
      w.className = "pol-warrant danger";
      w.appendChild(el("div", { className: "accent", text: "ACTIVE WARRANT: " + caps(r.warrant.amount) + (r.warrant.escrow ? " (" + r.warrant.escrow + " posted by citizens)" : "") }));
      r.warrant.reasons.slice().reverse().forEach(function (x) { w.appendChild(el("div", { className: "small", text: "- " + x })); });
    } else {
      w.className = "pol-warrant";
      w.appendChild(el("div", { className: "muted", text: "NO ACTIVE WARRANT" }));
    }

    $("pol-rec-arrests-n").textContent = r.arrests.length ? "(" + r.arrests.length + ")" : "";
    var a = $("pol-rec-arrests");
    clear(a);
    if (!r.arrests.length) polEmpty(a, "No arrests on file.");
    r.arrests.forEach(function (x) {
      a.appendChild(el("li", {}, [
        el("span", { text: shortDate(x.at) + "  " + x.minutes + " min, " + x.bounty + " caps" + (x.charges.length ? ": " + x.charges.join("; ") : "") }),
        el("span", { className: "muted small", text: x.officer }),
      ]));
    });

    var c = $("pol-rec-charges");
    clear(c);
    if (!r.charges.length) polEmpty(c, "No charges on file.");
    r.charges.forEach(function (x) {
      c.appendChild(el("li", {}, [
        el("span", { text: shortDate(x.at) + "  +" + x.amount + "  " + x.reason }),
        el("span", { className: "muted small", text: x.by }),
      ]));
    });

    var n = $("pol-rec-notes");
    clear(n);
    if (!r.notes.length) polEmpty(n, "No notes yet.");
    var canDelete = state.police && state.police.supervisor;
    r.notes.forEach(function (x) {
      var kind = x.kind === "bolo" ? "BOLO" : x.kind === "report" ? "REPORT" : "NOTE";
      var right = [el("span", { className: "muted small", text: x.author })];
      if (x.mine || canDelete) {
        right.push(el("button", { type: "button", className: "btn small tiny ghost", text: "X", title: "Remove", onClick: function () { policeAct({ action: "delnote", key: r.key, id: x.id }); } }));
      }
      n.appendChild(el("li", { className: "pol-note-row" + (x.kind === "bolo" ? " bad" : "") }, [
        el("span", { text: shortDate(x.at) + "  [" + kind + "]  " + x.text }),
        el("span", { className: "pol-note-right" }, right),
      ]));
    });
  }

  function renderPolice() {
    var st = state.police;
    if (!st) return;
    if (st.focus) setPoliceSec(st.focus);
    $("pol-who").textContent = st.isLawman ? "/ " + st.factionName.toUpperCase() + " · " + st.rankTitle.toUpperCase() + (st.onDuty ? " · ON DUTY" : " · OFF DUTY") : "/ STAFF ACCESS";
    $("pol-where").textContent = st.station ? "AT " + st.station.toUpperCase() : "";

    // Records
    $("pol-locked").hidden = st.terminal;
    $("pol-terminal").hidden = !st.terminal;
    if (st.terminal) {
      var hits = $("pol-hits");
      clear(hits);
      if (st.search) {
        $("pol-hits-title").textContent = "RESULTS FOR \"" + st.search.query.toUpperCase() + "\"";
        if (!st.search.hits.length) polEmpty(hits, "Nobody by that name.");
        st.search.hits.forEach(function (h) { hits.appendChild(polHitRow(h)); });
      } else {
        $("pol-hits-title").textContent = "WANTED";
        if (!st.wanted.length) polEmpty(hits, "No open warrants.");
        st.wanted.forEach(function (h) { hits.appendChild(polHitRow(h)); });
      }
      var bl = $("pol-bolos");
      clear(bl);
      if (!st.bolos.length) polEmpty(bl, "No BOLOs.");
      st.bolos.forEach(function (b) {
        var li = el("li", { className: "pol-hit bad" }, [el("span", { text: b.name + ": " + b.text }), el("span", { className: "muted small", text: shortDate(b.at) })]);
        li.addEventListener("click", function () { policeAct({ action: "open", key: b.key }); });
        bl.appendChild(li);
      });
      var cu = $("pol-custody");
      clear(cu);
      if (!st.custody.length) polEmpty(cu, "Nobody in jail.");
      st.custody.forEach(function (c) {
        cu.appendChild(el("li", {}, [el("span", { text: c.name + "  #" + c.serverId }), el("span", { className: "muted small", text: clock(c.secondsLeft * 1000) + " LEFT" })]));
      });
      renderPoliceRecord(st.record);
      $("pol-log-wrap").hidden = !st.armouryLog.length;
      var lg = $("pol-log");
      clear(lg);
      st.armouryLog.forEach(function (line) { lg.appendChild(el("li", { className: line.indexOf("did not return") >= 0 ? "bad" : "" }, [el("span", { text: line })])); });
    }

    // Armoury
    $("pol-arm-note").textContent = !st.isLawman ? "The armoury is for lawmen." : !st.onDuty ? "Clock on (/duty) to draw gear." : st.station ? "At " + st.station + "." : "Stand at a police station to draw or hand back gear.";
    var arm = $("pol-armoury");
    clear(arm);
    st.armoury.forEach(function (i) {
      var canDraw = i.allowed && st.onDuty && !!st.station && i.out < i.max;
      var deal = el("div", { className: "deal" }, [
        el("button", { type: "button", className: "btn small tiny", text: "DRAW" + (i.step > 1 ? " " + i.step : ""), disabled: !canDraw, onClick: function () { policeAct({ action: "draw", item: i.id }); } }),
        el("button", { type: "button", className: "btn small tiny ghost", text: "RETURN", disabled: !(i.out > 0 && st.station), onClick: function () { policeAct({ action: "return", item: i.id, count: -1 }); } }),
      ]);
      var tr = el("tr", { className: i.allowed ? "" : "soldout" }, [
        el("td", { text: i.label }),
        el("td", { className: "muted small", text: i.minRankTitle.toUpperCase() + "+" }),
        el("td", { className: "num", text: i.out + " / " + i.max }),
        el("td", {}, [deal]),
      ]);
      arm.appendChild(tr);
    });
    if (!st.armoury.length) arm.appendChild(el("tr", {}, [el("td", { className: "muted", text: "Your faction has no armoury." })]));

    // Uniforms
    var on = st.uniformOn;
    $("pol-uni-note").textContent = !st.isLawman ? "The uniform locker is for lawmen." : on ? "Wearing: " + ((st.uniforms.filter(function (u) { return u.id === on; })[0] || {}).label || on) + "." : st.onDuty ? "No uniform on." : "Your pick goes on when you clock on.";
    var ul = $("pol-uniforms");
    clear(ul);
    var picked = st.uniformChoice;
    function uniRow(id, label, note, allowed) {
      var chosen = picked === id || (id === "default" && picked === null);
      return el("li", { className: chosen ? "pol-uni on" : "pol-uni" }, [
        el("span", { text: (chosen ? "> " : "  ") + label }),
        el("span", { className: "pol-note-right" }, [
          el("span", { className: "muted small", text: note }),
          el("button", { type: "button", className: "btn small tiny", text: chosen ? "PICKED" : "WEAR", disabled: !allowed || chosen, onClick: function () { policeAct({ action: "uniform", id: id }); } }),
        ]),
      ]);
    }
    if (st.isLawman) {
      var def = st.uniforms.filter(function (u) { return u.id === st.uniformDefault; })[0];
      ul.appendChild(uniRow("default", "Rank default" + (def ? " (" + def.label + ")" : ""), "", true));
      st.uniforms.forEach(function (u) {
        ul.appendChild(uniRow(u.id, u.label, (u.powerArmor ? "POWER ARMOR · " : "") + u.minRankTitle.toUpperCase() + "+", u.allowed));
      });
      ul.appendChild(uniRow("none", "Plain clothes", "", true));
    }
  }

  // ---- Stash locker ----

  function stashRow(item, dir) {
    var verb = dir === "in" ? "STORE" : "TAKE";
    var btns = [];
    if (item.equipped) btns.push(el("span", { className: "muted small", text: "WORN" }));
    else {
      btns.push(el("button", { type: "button", className: "btn small tiny", text: verb + " 1", onClick: function () { sfx("select"); send("ui:stash:move", { key: item.key, dir: dir, count: 1 }); } }));
      if (item.count > 1) btns.push(el("button", { type: "button", className: "btn small tiny ghost", text: "ALL", onClick: function () { sfx("select"); send("ui:stash:move", { key: item.key, dir: dir, count: item.count }); } }));
    }
    return el("li", {}, [
      el("span", {}, [el("b", { text: item.name }), item.modded ? el("span", { className: "muted small", text: " · MODDED" }) : null]),
      el("span", { className: "stash-count num", text: "x" + item.count }),
      el("span", { className: "adm-li-btns" }, btns),
    ]);
  }

  function renderStash() {
    var st = state.stash;
    if (!st) return;
    $("stash-where").textContent = st.at ? "· " + st.at.toUpperCase() + " LOCKER" : "· NOT AT A LOCKER";
    $("stash-cap").textContent = st.stacks + "/" + st.maxStacks + " STACKS · " + st.items + "/" + st.maxItems + " ITEMS";
    var mine = $("stash-carried"), box = $("stash-box");
    clear(mine);
    clear(box);
    if (!st.at) mine.appendChild(el("li", { className: "muted", text: "Stand at a stash locker (Diamond City or Sanctuary) to store things." }));
    else if (!st.carried.length) mine.appendChild(el("li", { className: "muted", text: "You carry nothing you can store." }));
    st.carried.forEach(function (i) { mine.appendChild(stashRow(i, "in")); });
    if (!st.stash.length) box.appendChild(el("li", { className: "muted", text: "Your locker is empty." }));
    st.stash.forEach(function (i) {
      var row = stashRow(i, "out");
      if (!st.at) row.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
      box.appendChild(row);
    });
  }

  // ---- Barter (player to player) ----

  function tradeAct(action, extra) {
    var msg = { action: action };
    if (extra) for (var k in extra) msg[k] = extra[k];
    sfx("select");
    send("ui:trade:action", msg);
  }

  function renderTrade() {
    var t = state.trade;
    var tabBtn = document.querySelector('.tab[data-tab="barter"]');
    if (tabBtn) tabBtn.hidden = !t;
    var req = $("bt-request"), open = $("bt-open");
    if (!t) {
      $("bt-with").textContent = "";
      req.hidden = false;
      open.hidden = true;
      clear(req);
      req.appendChild(el("p", { className: "muted", text: "No trade going on. Type /trade <id> next to someone to offer one." }));
      return;
    }
    $("bt-with").textContent = "· " + t.other.name.toUpperCase() + " (#" + t.other.serverId + ")";
    if (t.state !== "open") {
      req.hidden = false;
      open.hidden = true;
      clear(req);
      if (t.state === "request-in") {
        req.appendChild(el("h3", { text: t.other.name.toUpperCase() + " WANTS TO TRADE" }));
        req.appendChild(el("div", { className: "adm-row" }, [
          el("button", { type: "button", className: "btn", text: "ACCEPT", onClick: function () { tradeAct("accept"); } }),
          el("button", { type: "button", className: "btn ghost", text: "DECLINE", onClick: function () { tradeAct("decline"); } }),
        ]));
      } else {
        req.appendChild(el("p", { className: "muted", text: "Waiting for " + t.other.name + " to accept your trade offer..." }));
      }
      return;
    }
    req.hidden = true;
    open.hidden = false;
    var mine = t.mine, theirs = t.theirs;
    var offered = {};
    mine.items.forEach(function (i) { offered[i.key] = i.count; });
    var c = $("bt-carried");
    clear(c);
    var any = false;
    t.carried.forEach(function (i) {
      var left = i.count - (offered[i.key] || 0);
      if (left <= 0) return;
      any = true;
      c.appendChild(el("li", {}, [
        el("span", {}, [el("b", { text: i.name }), i.modded ? el("span", { className: "muted small", text: " · MODDED" }) : null]),
        el("span", { className: "stash-count num", text: "x" + left }),
        el("span", { className: "adm-li-btns" }, [
          el("button", { type: "button", className: "btn small tiny", text: "GIVE 1", onClick: function () { tradeAct("offer", { key: i.key, count: 1 }); } }),
          left > 1 ? el("button", { type: "button", className: "btn small tiny ghost", text: "ALL", onClick: function () { tradeAct("offer", { key: i.key, count: left }); } }) : null,
        ]),
      ]));
    });
    if (!any) c.appendChild(el("li", { className: "muted", text: "Nothing more to offer." }));
    function offerList(node, side, removable) {
      clear(node);
      if (!side.items.length) node.appendChild(el("li", { className: "muted", text: "Nothing yet." }));
      side.items.forEach(function (i) {
        node.appendChild(el("li", {}, [
          el("span", {}, [el("b", { text: i.name }), i.modded ? el("span", { className: "muted small", text: " · MODDED" }) : null]),
          el("span", { className: "stash-count num", text: "x" + i.count }),
          removable ? el("span", { className: "adm-li-btns" }, [el("button", { type: "button", className: "btn small tiny ghost", text: "TAKE BACK", onClick: function () { tradeAct("unoffer", { key: i.key, count: i.count }); } })]) : null,
        ]));
      });
    }
    offerList($("bt-mine"), mine, true);
    offerList($("bt-theirs"), theirs, false);
    if (document.activeElement !== $("bt-caps")) $("bt-caps").value = String(mine.caps);
    $("bt-mycaps").textContent = "YOU HAVE " + t.myCaps.toLocaleString("en-US");
    $("bt-their-caps").textContent = theirs.caps > 0 ? "+ " + theirs.caps.toLocaleString("en-US") + " CAPS" : "";
    function flag(node, side) {
      node.textContent = side.confirmed ? "CONFIRMED" : side.ready ? "READY" : "";
      node.className = "bt-flag" + (side.confirmed ? " ok" : side.ready ? " rdy" : "");
    }
    flag($("bt-my-flag"), mine);
    flag($("bt-their-flag"), theirs);
    $("bt-ready").textContent = mine.ready ? "UNREADY" : "READY";
    $("bt-confirm").disabled = !(mine.ready && theirs.ready) || mine.confirmed;
    $("bt-hint").textContent = mine.confirmed ? "Waiting for " + t.other.name + " to confirm..." : mine.ready && theirs.ready ? "Both ready. Check their offer, then confirm." : mine.ready ? "Waiting for " + t.other.name + " to be ready." : "Any change un-readies you both.";
  }

  $("bt-ready").addEventListener("click", function () { tradeAct("ready"); });
  $("bt-confirm").addEventListener("click", function () { tradeAct("confirm"); });
  $("bt-cancel").addEventListener("click", function () { tradeAct("cancel"); });
  $("bt-caps-set").addEventListener("click", function () { tradeAct("caps", { caps: Math.max(0, Math.floor(Number($("bt-caps").value) || 0)) }); });

  // ---- Holotape ----

  function holoTime(at) {
    var d = new Date(at);
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }

  function holoOpen(code) {
    state.holoSel = code;
    $("holo-to").value = code ? "#" + code : "";
    send("ui:holo:action", { action: "read", code: code || "" });
    renderHolo();
  }

  function renderHolo() {
    var h = state.holo;
    if (!h) return;
    $("holo-code").textContent = "· YOUR CODE #" + h.code;
    $("holo-signal").textContent = h.signal ? "SIGNAL OK" : "NO SIGNAL";
    var tl = $("holo-threads");
    clear(tl);
    if (!h.threads.length) tl.appendChild(el("li", { className: "muted", text: "No messages yet. Give people your code." }));
    h.threads.forEach(function (t) {
      tl.appendChild(el("li", { className: "holo-thread" + (t.code === state.holoSel ? " sel" : "") + (t.unread ? " unread" : ""), onClick: function () { sfx("move"); holoOpen(t.code); } }, [
        el("span", {}, [el("b", { text: t.name }), t.name === "#" + t.code ? null : el("span", { className: "muted small", text: "  #" + t.code })]),
        el("span", { className: "muted small", text: (t.unread ? t.unread + " NEW · " : "") + holoTime(t.last) }),
      ]));
    });
    var cl = $("holo-contacts");
    clear(cl);
    if (!h.contacts.length) cl.appendChild(el("li", { className: "muted", text: "No contacts saved." }));
    h.contacts.forEach(function (c) {
      cl.appendChild(el("li", {}, [
        el("span", { text: c.name + "  #" + c.code }),
        el("span", { className: "adm-li-btns" }, [
          el("button", { type: "button", className: "btn small tiny", text: "MESSAGE", onClick: function () { holoOpen(c.code); $("holo-text").focus(); } }),
          el("button", { type: "button", className: "btn small tiny ghost", text: "DELETE", onClick: function () { send("ui:holo:action", { action: "uncontact", code: c.code, name: c.name }); } }),
        ]),
      ]));
    });
    var log = $("holo-log");
    clear(log);
    var th = h.threads.filter(function (t) { return t.code === state.holoSel; })[0];
    $("holo-title").textContent = th ? (th.name === "#" + th.code ? th.name : th.name.toUpperCase() + "  #" + th.code) : "NEW MESSAGE";
    if (!th) log.appendChild(el("p", { className: "muted", text: "Pick a conversation, or type a code or contact name below." }));
    else th.messages.forEach(function (m) {
      log.appendChild(el("div", { className: "holo-msg " + (m.out ? "out" : "in") }, [el("span", { className: "holo-at", text: holoTime(m.at) }), el("span", { text: m.text })]));
    });
    log.scrollTop = log.scrollHeight;
  }

  function holoSend() {
    var to = $("holo-to").value.trim(), text = $("holo-text").value.trim();
    if (!to || !text) return footer("TO AND MESSAGE, PLEASE");
    sfx("select");
    send("ui:holo:action", { action: "send", to: to, text: text });
    $("holo-text").value = "";
    var code = to.replace(/^#/, "");
    if (/^\d{5}$/.test(code)) state.holoSel = code;
  }

  $("holo-send").addEventListener("click", holoSend);
  $("holo-text").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); holoSend(); } });
  $("holo-c-add").addEventListener("click", function () {
    send("ui:holo:action", { action: "contact", name: $("holo-c-name").value.trim(), code: $("holo-c-code").value.trim().replace(/^#/, "") });
    $("holo-c-name").value = "";
    $("holo-c-code").value = "";
  });


  // ------------------------------------------------------------------------------------------
  // Waypoints: the MAP tab, and the guide trail drawn over the game (client/guide.ts).
  // ------------------------------------------------------------------------------------------

  function fmtDist(d) {
    if (d === null || d === undefined) return "";
    return d >= 1000 ? (d / 1000).toFixed(1) + "K" : String(d);
  }

  function renderMap() {
    var t = state.track;
    if (!t) return;
    $("map-tracking").textContent = t.tracking ? "TRACKING: " + t.tracking.label.toUpperCase() : "";
    $("map-stop").hidden = !t.tracking;
    var f = ($("map-filter").value || "").trim().toLowerCase();
    var box = $("map-groups");
    clear(box);
    t.groups.forEach(function (g) {
      var items = g.items.filter(function (i) { return !f || i.label.toLowerCase().indexOf(f) >= 0; });
      if (!items.length) return;
      var ul = el("ul", { className: "adm-list map-list" });
      items.forEach(function (i) {
        var on = t.tracking && t.tracking.id === i.id;
        ul.appendChild(el("li", { className: on ? "on" : "" }, [
          el("span", { text: i.label }),
          el("span", { className: "adm-li-btns" }, [
            el("span", { className: "muted small", text: i.distance !== null ? fmtDist(i.distance) + "u" : (i.area || "").toUpperCase() }),
            el("button", {
              type: "button", className: "btn tiny" + (on ? " lit" : ""), text: on ? "TRACKING" : "TRACK",
              onClick: function () { sfx("confirm"); send("ui:track:set", { id: on ? null : i.id }); },
            }),
          ]),
        ]));
      });
      box.appendChild(el("div", { className: "map-group" }, [el("h3", { text: g.name.toUpperCase() }), ul]));
    });
  }

  listen("cfrp:track", function (t) {
    state.track = t;
    renderMap();
  });
  $("map-filter").addEventListener("input", renderMap);
  $("map-stop").addEventListener("click", function () { sfx("select"); send("ui:track:set", { id: null }); });

  var SVGNS = "http://www.w3.org/2000/svg";
  function svgEl(name, attrs) {
    var n = document.createElementNS(SVGNS, name);
    Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    return n;
  }


  // ------------------------------------------------------------------------------------------
  // Custom chat (client/ui.ts): every line the game's chat would show, sorted into channels.
  // ------------------------------------------------------------------------------------------

  var CHAT_TABS = [
    { id: "all", label: "ALL" },
    { id: "local", label: "LOCAL" },
    { id: "ooc", label: "OOC" },
    { id: "radio", label: "RADIO" },
    { id: "gang", label: "GANG" },
    { id: "staff", label: "STAFF", staff: true },
    { id: "system", label: "SYSTEM" },
  ];
  // Mirrors CHAT_COLORS in shared/config.ts (0xRRGGBB, alpha dropped).
  var CHAT_CHANNEL_BY_COLOR = {
    0xf2f2f2: "local", 0xbdbdbd: "local", 0xffffff: "local", 0xc89bff: "local", 0x9bc4ff: "local",
    0x8a8a8a: "ooc", 0x6fe3ff: "radio", 0xff5ad2: "staff",
  };
  var chat = { on: false, open: false, tab: "all", lines: [], unread: {}, history: [], histPos: -1, commands: [], idleTimer: null, pick: -1 };
  var CHAT_MAX = 250;

  function chatChannel(m) {
    var a = (m.author || "").trim();
    if (a === "OOC" || a === "LOOC") return "ooc";
    if (/^\[[^\]]{1,8}\]$/.test(a)) return "gang";
    var rgb = (Number(m.color) >>> 8) & 0xffffff;
    return CHAT_CHANNEL_BY_COLOR[rgb] || "system";
  }

  function chatCss(color) {
    var rgb = (Number(color) >>> 8) & 0xffffff;
    return "#" + ("000000" + rgb.toString(16)).slice(-6);
  }

  function chatTime(at) {
    var d = new Date(at || Date.now());
    return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
  }

  function chatLineEl(m) {
    var row = el("div", { className: "chat-line ch-" + m.channel });
    row.appendChild(el("span", { className: "chat-ts", text: chatTime(m.at) }));
    if (m.author) row.appendChild(el("b", { className: "chat-author", text: m.author + " " }));
    var t = el("span", { className: "chat-text", text: m.text });
    t.style.color = chatCss(m.color);
    row.appendChild(t);
    return row;
  }

  function renderChatTabs() {
    var box = $("chat-tabs");
    clear(box);
    CHAT_TABS.forEach(function (t) {
      if (t.staff && !isStaff()) return;
      var n = chat.unread[t.id] || 0;
      box.appendChild(el("button", {
        type: "button", className: "chat-tab" + (chat.tab === t.id ? " on" : ""),
        text: t.label + (n && chat.tab !== t.id ? " " + (n > 99 ? "99+" : n) : ""),
        onClick: function () { chat.tab = t.id; chat.unread[t.id] = 0; renderChatTabs(); renderChatLog(); $("chat-input").focus(); },
      }));
    });
    if (chat.grip) box.appendChild(chat.grip);
  }

  function renderChatLog() {
    var log = $("chat-log");
    clear(log);
    chat.lines.filter(function (m) { return chat.tab === "all" || m.channel === chat.tab; }).forEach(function (m) { log.appendChild(chatLineEl(m)); });
    log.scrollTop = log.scrollHeight;
  }

  function chatWake() {
    var box = $("chatbox");
    box.classList.remove("idle");
    if (chat.idleTimer) clearTimeout(chat.idleTimer);
    chat.idleTimer = setTimeout(function () { if (!chat.open) box.classList.add("idle"); }, 12000);
  }

  listen("chat:enabled", function (p) {
    chat.on = !!(p && p.on);
    $("chatbox").hidden = !chat.on;
    if (chat.on) { renderChatTabs(); renderChatLog(); chatWake(); }
  });

  listen("chat:line", function (m) {
    if (!m || typeof m.text !== "string") return;
    m.channel = chatChannel(m);
    chat.lines.push(m);
    if (chat.lines.length > CHAT_MAX) chat.lines.splice(0, chat.lines.length - CHAT_MAX);
    var log = $("chat-log");
    var atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    if (chat.tab === "all" || chat.tab === m.channel) {
      log.appendChild(chatLineEl(m));
      while (log.children.length > CHAT_MAX) log.removeChild(log.firstChild);
      if (atBottom || !chat.open) log.scrollTop = log.scrollHeight;
    } else {
      chat.unread[m.channel] = (chat.unread[m.channel] || 0) + 1;
      renderChatTabs();
    }
    chatWake();
  });

  listen("cfrp:commands", function (list) {
    chat.commands = Array.isArray(list) ? list : [];
  });

  // What a line typed into a tab means: the tab picks the command when none is typed.
  var CHAT_TAB_PREFIX = { ooc: "/ooc ", radio: "", gang: "/g ", staff: "" };
  function chatChannelLabel() {
    var v = $("chat-input").value;
    if (v.charAt(0) === "/") return "CMD";
    if (chat.tab === "ooc") return "OOC";
    if (chat.tab === "gang") return "GANG";
    return "SAY";
  }

  function chatSuggest() {
    var box = $("chat-suggest");
    var v = $("chat-input").value;
    $("chat-channel").textContent = chatChannelLabel();
    var m = /^\/(\S*)$/.exec(v);
    if (!m) { box.hidden = true; chat.pick = -1; return []; }
    var q = m[1].toLowerCase();
    var hits = chat.commands.filter(function (c) {
      return c.name.indexOf(q) === 0 || c.aliases.some(function (a) { return a.indexOf(q) === 0; });
    }).slice(0, 7);
    clear(box);
    hits.forEach(function (c, i) {
      box.appendChild(el("div", { className: "chat-sug" + (i === chat.pick ? " on" : ""), onClick: function () { $("chat-input").value = "/" + c.name + " "; chatSuggest(); $("chat-input").focus(); } }, [
        el("b", { text: c.usage }), el("span", { className: "muted", text: "  " + c.description }),
      ]));
    });
    box.hidden = hits.length === 0;
    return hits;
  }

  function chatClose() {
    if (!chat.open) return;
    chat.open = false;
    $("chatbox").classList.remove("open");
    $("chat-input-row").hidden = true;
    $("chat-suggest").hidden = true;
    $("chat-input").blur();
    chatWake();
    send("ui:chat:close", null);
    $("chat-log").scrollTop = 0;
  }

  listen("chat:open", function (p) {
    if (!chat.on) return;
    chat.open = true;
    var box = $("chatbox");
    box.hidden = false;
    box.classList.add("open");
    box.classList.remove("idle");
    $("chat-input-row").hidden = false;
    var input = $("chat-input");
    input.value = (p && p.prefix) || "";
    chat.histPos = -1;
    renderChatTabs();
    chatSuggest();
    setTimeout(function () { input.focus(); }, 0);
    $("chat-log").scrollTop = $("chat-log").scrollHeight;
  });

  listen("chat:closed", function () {
    if (chat.open) { chat.open = false; $("chatbox").classList.remove("open"); $("chat-input-row").hidden = true; $("chat-suggest").hidden = true; chatWake(); }
  });


  listen("chat:refocus", function () { if (chat.open) $("chat-input").focus(); });

  // While the chat is open it owns the keyboard, wherever the page focus went: Esc always closes it,
  // a click anywhere inside it hands focus back to the input, and a click outside it closes it.
  window.addEventListener("keydown", function (e) {
    if (!chat.open || e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    chatClose();
  }, true);
  window.addEventListener("mousedown", function (e) {
    if (!chat.open) return;
    var box = $("chatbox");
    if (box.contains(e.target)) return;
    chatClose();
  }, true);
  $("chatbox").addEventListener("mouseup", function (e) {
    if (!chat.open) return;
    var sel = window.getSelection && window.getSelection();
    if (sel && String(sel).length) return; // let people copy a line
    setTimeout(function () { if (chat.open) $("chat-input").focus(); }, 0);
  });
  $("chat-input").addEventListener("blur", function () {
    // Focus wandered off (tab strip, scrollbar...): pull it back unless the chat is closing.
    setTimeout(function () { if (chat.open && document.activeElement !== $("chat-input") && !String(window.getSelection ? window.getSelection() : "").length) $("chat-input").focus(); }, 50);
  });

  // Drag the chat by its MOVE grip while it's open; the spot is kept (as a share of the screen, so it
  // fits any resolution) in this game's page storage. Double-click the grip to put it back.
  var CHAT_POS_KEY = "cfrp.chatPos";
  function chatApplyPos() {
    var box = $("chatbox"), pos = null;
    try { pos = JSON.parse(localStorage.getItem(CHAT_POS_KEY) || "null"); } catch (e) { pos = null; }
    if (!pos || typeof pos.l !== "number" || typeof pos.b !== "number") { box.style.left = ""; box.style.bottom = ""; return; }
    var W = window.innerWidth, H = window.innerHeight;
    var l = Math.max(0, Math.min(W - box.offsetWidth, pos.l * W)), b = Math.max(0, Math.min(H - 80, pos.b * H));
    box.style.left = l + "px";
    box.style.bottom = b + "px";
  }
  (function () {
    var grip = el("span", { className: "chat-grip", text: "⠿ MOVE", attrs: { title: "Drag to move the chat. Double-click to reset." } });
    var drag = null;
    grip.addEventListener("mousedown", function (e) {
      if (!chat.open) return;
      e.preventDefault();
      var r = $("chatbox").getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: window.innerHeight - e.clientY - (window.innerHeight - r.bottom) };
      $("chatbox").classList.add("dragging");
    });
    window.addEventListener("mousemove", function (e) {
      if (!drag) return;
      var box = $("chatbox"), W = window.innerWidth, H = window.innerHeight;
      var l = Math.max(0, Math.min(W - box.offsetWidth, e.clientX - drag.dx));
      var b = Math.max(0, Math.min(H - 80, H - e.clientY - drag.dy));
      box.style.left = l + "px";
      box.style.bottom = b + "px";
    });
    window.addEventListener("mouseup", function () {
      if (!drag) return;
      drag = null;
      var box = $("chatbox");
      box.classList.remove("dragging");
      try { localStorage.setItem(CHAT_POS_KEY, JSON.stringify({ l: parseFloat(box.style.left) / window.innerWidth, b: parseFloat(box.style.bottom) / window.innerHeight })); } catch (err) { /* no storage */ }
      $("chat-input").focus();
    });
    grip.addEventListener("dblclick", function () {
      try { localStorage.removeItem(CHAT_POS_KEY); } catch (err) { /* no storage */ }
      chatApplyPos();
      $("chat-input").focus();
    });
    chat.grip = grip;
    window.addEventListener("resize", chatApplyPos);
    chatApplyPos();
  })();

  $("chat-input").addEventListener("input", function () { chat.pick = -1; chatSuggest(); });
  $("chat-input").addEventListener("keydown", function (e) {
    var input = $("chat-input");
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); chatClose(); return; }
    if (e.key === "Enter") {
      e.preventDefault();
      var hits = $("chat-suggest").hidden ? [] : chatSuggest();
      if (chat.pick >= 0 && hits[chat.pick]) { input.value = "/" + hits[chat.pick].name + " "; chat.pick = -1; chatSuggest(); return; }
      var text = input.value.trim();
      if (text) {
        var out = text.charAt(0) === "/" ? text : (CHAT_TAB_PREFIX[chat.tab] || "") + text;
        send("ui:chat:send", { text: out });
        chat.history.unshift(text);
        if (chat.history.length > 50) chat.history.pop();
      }
      input.value = "";
      chatClose();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      var list = chatSuggest();
      if (list.length) { input.value = "/" + list[Math.max(0, chat.pick)].name + " "; chat.pick = -1; chatSuggest(); }
      return;
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      var sug = $("chat-suggest").hidden ? [] : chatSuggest();
      if (sug.length) {
        var down = e.key === "ArrowDown";
        chat.pick = chat.pick < 0 ? (down ? 0 : sug.length - 1) : (chat.pick + (down ? 1 : -1) + sug.length) % sug.length;
        chatSuggest();
        return;
      }
      if (!chat.history.length) return;
      chat.histPos = Math.max(-1, Math.min(chat.history.length - 1, chat.histPos + (e.key === "ArrowUp" ? 1 : -1)));
      input.value = chat.histPos < 0 ? "" : chat.history[chat.histPos];
      chatSuggest();
    }
    if (e.key === "PageUp" || e.key === "PageDown") {
      e.preventDefault();
      $("chat-log").scrollTop += (e.key === "PageUp" ? -1 : 1) * 140;
    }
  });


  // Billboards (client/billboards.ts): a picture warped onto four projected corners with matrix3d.
  var bbImages = {};
  var bbNodes = {};

  // The 3x3 homography taking the unit-free rectangle (0,0) (w,0) (w,h) (0,h) to four screen points.
  function bbHomography(w, h, p) {
    // Solve for the projective map from the unit square, then scale the square to w x h.
    var x0 = p[0], y0 = p[1], x1 = p[2], y1 = p[3], x2 = p[4], y2 = p[5], x3 = p[6], y3 = p[7];
    var dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
    var sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
    var g = 0, hh = 0, den = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(den) < 1e-9) return null;
    g = (sx * dy2 - dx2 * sy) / den;
    hh = (dx1 * sy - sx * dy1) / den;
    var a = x1 - x0 + g * x1, b = x3 - x0 + hh * x3, c = x0;
    var d = y1 - y0 + g * y1, e = y3 - y0 + hh * y3, f = y0;
    // Map from (u,v) in [0,1]^2; fold in 1/w and 1/h for pixel coordinates of the image.
    return [a / w, b / h, c, d / w, e / h, f, g / w, hh / h, 1];
  }

  var bbParts = {};
  listen("cfrp:billboard:image", function (m) {
    if (!m || typeof m.part !== "string" || typeof m.hash !== "string" || !/^image\/(png|jpeg|gif|webp)$/.test(m.mime)) return;
    var n = Math.max(1, Math.min(64, m.n | 0)), i = m.i | 0;
    if (i < 0 || i >= n) return;
    var slot = bbParts[m.hash];
    if (!slot || slot.n !== n) slot = bbParts[m.hash] = { n: n, parts: [], got: 0 };
    if (slot.parts[i] === undefined) { slot.parts[i] = m.part; slot.got++; }
    if (slot.got < n) return;
    delete bbParts[m.hash];
    var src = "data:" + m.mime + ";base64," + slot.parts.join("");
    bbImages[m.hash] = src;
    Object.keys(bbNodes).forEach(function (id) { if (bbNodes[id].hash === m.hash) bbNodes[id].img.src = src; });
  });

  // Samples arrive from the game a few dozen times a second; the page draws every display frame
  // itself, carrying the camera forward from its last two samples, so the picture glides instead
  // of stepping. Our own projection is checked against the game's at every sample: what differs is
  // kept as a per-corner correction, and if the two disagree badly we just use the game's points.
  var bbS = { cur: null, at: 0, vel: null, raf: 0 };
  var BB_PREDICT_MAX = 0.04;
  function bbWrapYaw(d) { while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; }
  function bbBasis(cam) {
    var sp = Math.sin(cam[3]), cp = Math.cos(cam[3]), sy = Math.sin(cam[4]), cy = Math.cos(cam[4]);
    return {
      o: [cam[0], cam[1], cam[2]],
      f: [sy * cp, cy * cp, -sp],
      r: [cy, -sy, 0],
      u: [sy * sp, cy * sp, cp],
      th: Math.tan((cam[5] * Math.PI) / 360),
      tv: Math.tan((cam[6] * Math.PI) / 360),
    };
  }
  function bbProject(B, sw, sh, w) {
    var out = [];
    for (var i = 0; i < w.length; i += 3) {
      var dx = w[i] - B.o[0], dy = w[i + 1] - B.o[1], dz = w[i + 2] - B.o[2];
      var df = dx * B.f[0] + dy * B.f[1] + dz * B.f[2];
      if (df < 1) return null;
      var dr = dx * B.r[0] + dy * B.r[1] + dz * B.r[2];
      var du = dx * B.u[0] + dy * B.u[1] + dz * B.u[2];
      out.push(sw / 2 + (dr / df) * (sw / 2) / B.th, sh / 2 - (du / df) * (sh / 2) / B.tv);
    }
    return out;
  }
  function bbBoxCorners(b) {
    var w = [];
    for (var i = 0; i < 8; i++) w.push(i & 1 ? b[3] : b[0], i & 2 ? b[4] : b[1], i & 4 ? b[5] : b[2]);
    return w;
  }
  listen("cfrp:billboard:frame", function (f) {
    var now = performance.now();
    if (!f) {
      bbS.cur = null;
      bbS.vel = null;
      bbDraw();
      return;
    }
    var prev = bbS.cur;
    if (prev && prev.cam && f.cam) {
      var dt = (now - bbS.at) / 1000;
      if (dt > 0.004 && dt < 0.2) {
        var v = [];
        for (var i = 0; i < 5; i++) v.push((i === 4 ? bbWrapYaw(f.cam[i] - prev.cam[i]) : f.cam[i] - prev.cam[i]) / dt);
        if (bbS.vel) for (var j = 0; j < 5; j++) v[j] = bbS.vel[j] * 0.4 + v[j] * 0.6;
        bbS.vel = v;
      } else bbS.vel = null;
    } else bbS.vel = null;
    if (f.cam) {
      var B = bbBasis(f.cam);
      (f.boards || []).forEach(function (b) {
        b.err = null;
        if (!b.w) return;
        var own = bbProject(B, f.sw, f.sh, b.w);
        if (!own) return;
        var err = [], worst = 0;
        for (var k = 0; k < 8; k++) { err.push(b.pts[k] - own[k]); worst = Math.max(worst, Math.abs(err[k])); }
        if (worst < f.sw * 0.2) b.err = err;
      });
    }
    bbS.cur = f;
    bbS.at = now;
    if (!bbS.raf) bbS.raf = requestAnimationFrame(bbTick);
  });
  function bbTick() {
    bbS.raf = 0;
    bbDraw();
    if (bbS.cur && bbS.cur.boards && bbS.cur.boards.length) bbS.raf = requestAnimationFrame(bbTick);
  }
  function bbDraw() {
    var f = bbS.cur;
    var layer = $("billboard-layer");
    var seen = {};
    if (f) {
      var W = window.innerWidth, Hh = window.innerHeight;
      var kx = W / (f.sw || W), ky = Hh / (f.sh || Hh);
      var cam = null;
      if (f.cam) {
        cam = f.cam.slice();
        if (bbS.vel) {
          var dt = Math.min(BB_PREDICT_MAX, (performance.now() - bbS.at) / 1000);
          for (var i = 0; i < 5; i++) cam[i] += bbS.vel[i] * dt;
        }
      }
      var B = cam ? bbBasis(cam) : null;
      // Bodies in front of the pictures, as screen rectangles.
      var holes = [];
      if (B && f.bodies) {
        f.bodies.forEach(function (box) {
          var p = bbProject(B, f.sw, f.sh, bbBoxCorners(box));
          if (!p) return;
          var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (var i = 0; i < 16; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
          holes.push([x0 * kx - 4, y0 * ky - 4, x1 * kx + 4, y1 * ky + 4]);
        });
      }
      (f.boards || []).forEach(function (b) {
        var node = bbNodes[b.id];
        if (!node || node.hash !== b.hash) {
          if (node) layer.removeChild(node.wrap);
          var wrap = document.createElement("div");
          wrap.className = "bb-wrap";
          var img = document.createElement("img");
          img.className = "bb-img";
          img.alt = "";
          img.width = 1000; img.height = 1000;
          if (bbImages[b.hash]) img.src = bbImages[b.hash];
          wrap.appendChild(img);
          layer.appendChild(wrap);
          node = bbNodes[b.id] = { wrap: wrap, img: img, hash: b.hash, clip: "" };
        }
        seen[b.id] = true;
        var raw = null;
        if (B && b.err) {
          raw = bbProject(B, f.sw, f.sh, b.w);
          if (raw) for (var k = 0; k < 8; k++) raw[k] += b.err[k];
        }
        if (!raw) raw = b.pts;
        var pts = [];
        for (var i = 0; i < 8; i += 2) pts.push(raw[i] * kx, raw[i + 1] * ky);
        var H = bbHomography(1000, 1000, pts);
        if (!H || !node.img.src) { node.wrap.style.display = "none"; return; }
        node.wrap.style.display = "block";
        node.img.style.opacity = String(b.a);
        node.img.style.transform = "matrix3d(" + [H[0], H[3], 0, H[6], H[1], H[4], 0, H[7], 0, 0, 1, 0, H[2], H[5], 0, H[8]].map(function (n) { return n.toFixed(8); }).join(",") + ")";
        // Cut out whoever stands in front of it (only where they overlap the picture).
        var bx0 = Math.min(pts[0], pts[2], pts[4], pts[6]), bx1 = Math.max(pts[0], pts[2], pts[4], pts[6]);
        var by0 = Math.min(pts[1], pts[3], pts[5], pts[7]), by1 = Math.max(pts[1], pts[3], pts[5], pts[7]);
        var path = "";
        holes.forEach(function (h) {
          if (h[2] < bx0 || h[0] > bx1 || h[3] < by0 || h[1] > by1) return;
          path += " M" + h[0].toFixed(0) + " " + h[1].toFixed(0) + " H" + h[2].toFixed(0) + " V" + h[3].toFixed(0) + " H" + h[0].toFixed(0) + " Z";
        });
        var clip = path ? 'path(evenodd, "M0 0 H' + W + " V" + Hh + " H0 Z" + path + '")' : "";
        if (clip !== node.clip) { node.wrap.style.clipPath = clip || "none"; node.clip = clip; }
      });
    }
    Object.keys(bbNodes).forEach(function (id) {
      if (!seen[id]) { layer.removeChild(bbNodes[id].wrap); delete bbNodes[id]; }
    });
  }


  // Staff placement preview (client/placer.ts): outline, facing arrow, picture, and the key help.
  listen("cfrp:placer:frame", function (f) {
    var svg = $("placer-svg"), pic = $("placer-pic"), panel = $("placer-panel");
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (!f) { pic.hidden = true; panel.hidden = true; return; }
    var W = window.innerWidth, H = window.innerHeight, kx = W / (f.sw || W), ky = H / (f.sh || H);
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    var P = function (p) { return p ? [p[0] * kx, p[1] * ky] : null; };
    var line = function (a, b, cls) {
      a = P(a); b = P(b);
      if (!a || !b) return;
      svg.appendChild(svgEl("line", { x1: a[0].toFixed(1), y1: a[1].toFixed(1), x2: b[0].toFixed(1), y2: b[1].toFixed(1), "class": cls }));
    };
    var c = f.corners || [];
    if (c.length === 8) {
      for (var i = 0; i < 4; i++) {
        line(c[i], c[(i + 1) % 4], "placer-edge");
        line(c[4 + i], c[4 + (i + 1) % 4], "placer-edge");
        line(c[i], c[4 + i], "placer-edge");
      }
    }
    if (f.arrow) line(f.arrow[0], f.arrow[1], "placer-arrow");
    if (f.rect) for (var r = 0; r < 4; r++) line(f.rect[r], f.rect[(r + 1) % 4], "placer-edge");
    var base = P(f.base);
    if (base) svg.appendChild(svgEl("circle", { cx: base[0].toFixed(1), cy: base[1].toFixed(1), r: 5, "class": "placer-base" }));
    if (f.from && base) line(f.from, f.base, "placer-from");
    if (f.picture && bbImages[f.picture.hash]) {
      var pts = [];
      for (var k = 0; k < 8; k += 2) pts.push(f.picture.pts[k] * kx, f.picture.pts[k + 1] * ky);
      var Hm = bbHomography(1000, 1000, pts);
      if (pic.getAttribute("data-hash") !== f.picture.hash) { pic.src = bbImages[f.picture.hash]; pic.setAttribute("data-hash", f.picture.hash); }
      pic.hidden = !Hm;
      if (Hm) pic.style.transform = "matrix3d(" + [Hm[0], Hm[3], 0, Hm[6], Hm[1], Hm[4], 0, Hm[7], 0, 0, 1, 0, Hm[2], Hm[5], 0, Hm[8]].map(function (n) { return n.toFixed(8); }).join(",") + ")";
    } else pic.hidden = true;
    var n = f.info;
    clear(panel);
    panel.hidden = false;
    panel.appendChild(el("div", { className: "placer-title", text: (n.mode === "edit" ? "EDITING " + n.id : "PLACING") + ": " + n.what.toUpperCase() }));
    panel.appendChild(el("div", { className: "placer-vals", text: "FACING " + n.yaw + "°   RAISE " + n.raise + "   " + (n.pinned ? "PINNED" : "REACH " + n.reach) + (n.image ? "   PICTURE " + n.image.w + "×" + n.image.h + " UP " + n.image.up : "") + (n.ghost ? "" : "   (OUTLINE ONLY)") }));
    var keys = [["WHEEL / ← →", "turn 5° (SHIFT 1°)"], ["PGUP / PGDN", "raise / lower"], ["↑ ↓", n.pinned ? "nudge" : "further / closer"], ["M", n.pinned ? "follow crosshair" : "pin here"]];
    if (n.image) keys.push(["HOME / END", "picture size"], ["INS / DEL", "picture up / down"]);
    keys.push(["ENTER", n.mode === "edit" ? "save" : "place"], ["BACKSPACE", "cancel"]);
    var grid = el("div", { className: "placer-keys" });
    keys.forEach(function (kv) { grid.appendChild(el("kbd", { text: kv[0] })); grid.appendChild(el("span", { text: kv[1] })); });
    panel.appendChild(grid);
  });

  listen("cfrp:guide:frame", function (g) {
    var layer = $("guide-layer");
    var readout = $("guide-readout");
    while (layer.firstChild) layer.removeChild(layer.firstChild);
    if (!g) { readout.hidden = true; return; }
    var W = window.innerWidth, H = window.innerHeight;
    var kx = W / (g.sw || W), ky = H / (g.sh || H);
    layer.setAttribute("viewBox", "0 0 " + W + " " + H);
    g.crumbs.forEach(function (c, i) {
      var x = c[0] * kx, y = c[1] * ky, s = c[3], a = (c[2] * 180) / Math.PI;
      var fade = c[4] * (1 - (i / Math.max(1, g.crumbs.length)) * 0.55);
      var grp = svgEl("g", { transform: "translate(" + x.toFixed(1) + " " + y.toFixed(1) + ") rotate(" + a.toFixed(1) + ") scale(" + s + " " + (s * 0.55).toFixed(2) + ")", opacity: fade.toFixed(2), "class": "guide-chev" });
      grp.appendChild(svgEl("path", { d: "M -16 -22 L 10 0 L -16 22 L -6 0 Z" }));
      layer.appendChild(grp);
    });
    // The beacon over the place is drawn by the game now (server/worldtext.ts); the page keeps
    // the chevrons, the edge arrow and the readout.
    if (!g.beacon && g.edge !== null && g.edge !== undefined) {
      // Off-screen: an arrow on a ring around the crosshair, pointing the way to turn.
      var r = Math.min(W, H) * 0.32, ang = g.edge;
      var ex = W / 2 + Math.sin(ang) * r, ey = H / 2 - Math.cos(ang) * r;
      var arrow = svgEl("g", { transform: "translate(" + ex.toFixed(1) + " " + ey.toFixed(1) + ") rotate(" + ((ang * 180) / Math.PI).toFixed(1) + ")", "class": "guide-edge" });
      arrow.appendChild(svgEl("path", { d: "M 0 -26 L 18 8 L 0 0 L -18 8 Z" }));
      layer.appendChild(arrow);
    }
    readout.hidden = false;
    $("guide-label").textContent = (g.final ? "" : "VIA ") + g.label.toUpperCase();
    $("guide-dist").textContent = g.dist !== null ? fmtDist(g.dist) + "u" : "";
  });
  listen("cfrp:holo", function (h) {
    state.holo = h;
    renderHolo();
  });

  listen("cfrp:trade", function (t) {
    state.trade = t;
    renderTrade();
  });

  listen("cfrp:police", function (st) {
    state.police = st;
    renderPolice();
  });

  listen("cfrp:stash", function (st) {
    state.stash = st;
    renderStash();
  });

  listen("cfrp:needs", function (n) {
    state.needs = n;
    renderNeeds(n);
  });

  listen("cfrp:hudvitals", function (v) {
    renderHud(v);
  });

  listen("cfrp:fence", function (fence) {
    if (fence) renderFence(fence);
  });

  listen("cfrp:chems", function (chems) {
    state.chems = chems;
    state.chemsAt = Date.now();
    renderChems();
  });

  listen("cfrp:voicehud", function (v) {
    renderVoice(v);
    if (v) {
      var talking = !!v.talking, tier = v.tierName;
      hud.voice = { tierName: tier, talking: talking };
    }
  });

  listen("cfrp:career", function (career) {
    state.career = career;
    state.careerAt = Date.now();
    renderCareer();
  });

  listen("cfrp:bleedout", function (b) {
    state.bleedout = b;
    state.bleedoutAt = Date.now();
    renderBleedout();
  });

  listen("cfrp:progress", function (p) {
    if (p && typeof p.id === "string") progress(p);
  });

  listen("cfrp:idcard", function (card) {
    if (card) showIdCard(card);
  });

  listen("cfrp:heist:alert", function (alert) {
    if (alert) showAlert((alert.kind === "terminal" ? "TERMINAL INTRUSION: " : "SILENT ALARM: ") + alert.safeName);
  });

  listen("cfrp:safezone", function (zone) {
    state.safeZone = !!(zone && zone.inside);
    renderHudChips();
    if (zone && zone.inside) toast("SAFE ZONE: " + (zone.name || "").toUpperCase(), "success");
  });

  listen("cfrp:cuffed", function (c) {
    if (c) footer(c.cuffed ? "SUBJECT IN CUSTODY" : "RESTRAINTS REMOVED");
  });

  listen("cfrp:radio:talker", function (t) {
    if (t && t.active) footer("RADIO [" + String(t.channel).toUpperCase() + "] " + t.name);
  });

  // ------------------------------------------------------------------------------------------
  // Character screen: select, create (5 steps), appearance, entering
  // ------------------------------------------------------------------------------------------

  var SPECIAL = [
    { key: "Strength", letter: "S", blurb: "Raw physical power. Melee damage and how much you can carry." },
    { key: "Perception", letter: "P", blurb: "Environmental awareness. V.A.T.S. accuracy and spotting trouble first." },
    { key: "Endurance", letter: "E", blurb: "Stamina and toughness. Health, and how long you can sprint." },
    { key: "Charisma", letter: "C", blurb: "Charm and confidence. Better prices and persuasion." },
    { key: "Intelligence", letter: "I", blurb: "Wits and knowledge. Hacking, and experience gained." },
    { key: "Agility", letter: "A", blurb: "Nimbleness and reflexes. Action Points and sneaking." },
    { key: "Luck", letter: "L", blurb: "Fate's favour. Critical hits and what turns up in the loot." },
  ];
  var STEP_NAMES = ["IDENTITY", "BACKGROUND", "OUTFIT", "S.P.E.C.I.A.L.", "BACKSTORY", "REVIEW"];

  var cs = {
    open: false,
    data: null,
    view: "select",
    step: 0,
    maxStep: 0,
    deleting: null,
    form: null,
    focusStat: 0,
    submitted: false,
    spawn: {},
  };

  function rules() {
    return (cs.data && cs.data.rules) || {
      nameMin: 3, nameMax: 32, backstoryMin: 40, backstoryMax: 1200, ageMin: 16, ageMax: 90,
      specialMin: 1, specialMax: 10, specialTotal: 28, origins: [], factions: [], outfits: [],
    };
  }

  function blankForm() {
    var special = {};
    SPECIAL.forEach(function (s) { special[s.key] = 1; });
    return {
      name: "",
      age: 30,
      sex: null,
      origin: null,
      faction: null,
      outfit: null,
      backstory: "",
      special: special,
    };
  }

  function csFoot(text) {
    $("cs-foot").textContent = "> " + text + "_";
  }

  function csError(text) {
    var box = $("cs-error");
    box.hidden = !text;
    box.textContent = text || "";
  }

  function openCharScreen() {
    if (state.open) closeTerminal();
    cs.open = true;
    $("charscreen").hidden = false;
    $("charscreen").classList.remove("editing");
  }

  function closeCharScreen() {
    cs.open = false;
    cs.submitted = false;
    $("charscreen").hidden = true;
    $("charscreen").classList.remove("editing");
    csError(null);
  }

  function showView(view) {
    cs.view = view;
    ["auth", "select", "create", "appearance", "entering"].forEach(function (name) {
      $("cs-" + name).hidden = name !== view;
    });
  }

  // ----- SELECT -----

  function specialMini(special) {
    return el("div", { className: "cs-mini-special" }, SPECIAL.map(function (s) {
      return el("span", { title: s.key }, [s.letter, el("b", { text: special && special[s.key] != null ? special[s.key] : "-" })]);
    }));
  }

  function characterCard(c) {
    var tags = [];
    if (c.bounty > 0) tags.push(el("span", { className: "cs-tag danger", text: "WANTED " + caps(c.bounty) }));
    if (c.jailed) tags.push(el("span", { className: "cs-tag warning", text: "IN CUSTODY" }));
    if (!c.lastPlayedAt) tags.push(el("span", { className: "cs-tag", text: "NEW" }));

    var actions = el("div", { className: "cs-card-actions" });
    if (cs.deleting === c.id) {
      var input = el("input", { type: "text", attrs: { placeholder: "Type " + c.name, maxlength: "32", "aria-label": "Type the name to confirm" } });
      actions.appendChild(input);
      actions.appendChild(el("button", {
        type: "button", className: "btn small", text: "DELETE",
        onClick: function () {
          send("ui:char:delete", { id: c.id, confirmName: input.value });
          cs.deleting = null;
          csFoot("FILE ARCHIVE REQUESTED");
        },
      }));
      actions.appendChild(el("button", {
        type: "button", className: "btn small ghost", text: "KEEP",
        onClick: function () { cs.deleting = null; renderSelect(); },
      }));
      setTimeout(function () { input.focus(); }, 0);
    } else {
      // Where to appear: the Diamond City hub (default) or where this character last logged off.
      var hasLast = c.hasLastLocation === true;
      var spawn = cs.spawn[c.id] || (c.spawnPreference === "last" && hasLast ? "last" : "hub");
      if (spawn === "last" && !hasLast) spawn = "hub";
      var spawnRow = el("div", { className: "cs-spawn", attrs: { role: "radiogroup", "aria-label": "Spawn location" } }, [
        el("span", { className: "cs-spawn-label", text: "SPAWN:" }),
        el("button", {
          type: "button", className: "btn small" + (spawn === "hub" ? "" : " ghost"), text: "DIAMOND CITY",
          attrs: { "aria-pressed": spawn === "hub" ? "true" : "false" },
          onClick: function () { cs.spawn[c.id] = "hub"; renderSelect(); },
        }),
        el("button", {
          type: "button", className: "btn small" + (spawn === "last" ? "" : " ghost"), text: "LAST LOCATION",
          disabled: !hasLast,
          attrs: { "aria-pressed": spawn === "last" ? "true" : "false", title: hasLast ? "Where you last logged off" : "No saved location yet" },
          onClick: function () { if (hasLast) { cs.spawn[c.id] = "last"; renderSelect(); } },
        }),
      ]);
      actions.appendChild(spawnRow);
      actions.appendChild(el("button", {
        type: "button", className: "btn", text: "ENTER >",
        disabled: cs.submitted,
        onClick: function () {
          if (cs.submitted) return;
          cs.submitted = true;
          csError(null);
          send("ui:char:select", { id: c.id, spawn: spawn });
          csFoot("LOADING " + c.name.toUpperCase());
        },
      }));
      actions.appendChild(el("button", {
        type: "button", className: "btn small ghost", text: "DELETE",
        onClick: function () { cs.deleting = c.id; renderSelect(); },
      }));
    }

    return el("article", { className: "cs-card" }, [
      el("div", { className: "cs-card-name", text: c.name.toUpperCase() }),
      el("div", { className: "cs-card-meta" }, [
        el("span", { text: c.age + " YRS" }),
        el("span", { text: c.sex === "female" ? "FEMININE" : "MASCULINE" }),
        el("span", { text: c.origin.toUpperCase() }),
      ]),
      el("div", { className: "cs-card-meta" }, [
        el("span", { text: c.factionName.toUpperCase() + " / " + c.rankTitle.toUpperCase() }),
        el("span", { text: "LVL " + c.level }),
        el("span", { text: caps(c.caps) }),
      ]),
      tags.length ? el("div", { className: "cs-tags" }, tags) : null,
      specialMini(c.special),
      el("p", { className: "cs-card-story", text: c.backstoryPreview || "No backstory on file." }),
      actions,
    ]);
  }

  function renderSelect() {
    var box = $("cs-cards");
    clear(box);
    var data = cs.data;
    if (!data) return;
    data.characters.forEach(function (c) { box.appendChild(characterCard(c)); });
    for (var i = data.characters.length; i < data.maxCharacters; i += 1) {
      var slot = el("button", {
        type: "button",
        className: "cs-card cs-empty",
        onClick: function () { startCreate(); },
      }, [el("div", { className: "cs-big", text: "+" }), el("div", { text: "NEW RESIDENT FILE" })]);
      box.appendChild(slot);
    }
    csFoot(data.characters.length ? "SELECT A FILE" : "NO FILES ON RECORD. CREATE YOUR FIRST CHARACTER");
  }

  // ----- CREATE -----

  function startCreate() {
    if (!cs.form) cs.form = blankForm();
    cs.step = 0;
    cs.maxStep = 0;
    csError(null);
    showView("create");
    renderCreate();
    setTimeout(function () { $("cs-name").focus(); }, 0);
  }

  function specialSpent() {
    var total = 0;
    SPECIAL.forEach(function (s) { total += cs.form.special[s.key]; });
    return total;
  }

  function cleanName(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  /** Same rules the server applies; returns an error string or null. */
  function stepError(step) {
    var f = cs.form;
    var r = rules();
    if (step === 0) {
      var name = cleanName(f.name);
      if (name.length < r.nameMin || name.length > r.nameMax || !/^[A-Za-z][A-Za-z .'-]*[A-Za-z.]$/.test(name) || name.indexOf(" ") === -1) {
        return "Give a first and last name, " + r.nameMin + "-" + r.nameMax + " letters (spaces, ' - . allowed).";
      }
      if (!(f.age >= r.ageMin && f.age <= r.ageMax && Math.floor(f.age) === f.age)) return "Age must be " + r.ageMin + "-" + r.ageMax + ".";
      if (!f.sex) return "Pick a body type.";
    } else if (step === 1) {
      if (!f.origin) return "Pick an origin.";
      if (!f.faction) return "Pick a starting allegiance.";
    } else if (step === 2) {
      if (!f.outfit || availableOutfits().every(function (o) { return o.id !== f.outfit; })) return "Pick a starting outfit.";
    } else if (step === 3) {
      var left = r.specialTotal - specialSpent();
      if (left !== 0) return left > 0 ? "Spend " + left + " more point" + (left === 1 ? "" : "s") + "." : "You are " + -left + " point(s) over.";
    } else if (step === 4) {
      var story = f.backstory.trim();
      if (story.length < r.backstoryMin) return "Write at least " + r.backstoryMin + " characters (" + story.length + " so far).";
      if (story.length > r.backstoryMax) return "Keep it under " + r.backstoryMax + " characters.";
    }
    return null;
  }

  function renderSteps() {
    Array.prototype.forEach.call(document.querySelectorAll(".cs-step"), function (button) {
      var step = Number(button.getAttribute("data-step"));
      button.classList.toggle("active", step === cs.step);
      button.classList.toggle("done", step < cs.step || step <= cs.maxStep);
      button.disabled = step > cs.maxStep;
    });
    Array.prototype.forEach.call(document.querySelectorAll(".cs-panel"), function (panel) {
      panel.hidden = Number(panel.getAttribute("data-panel")) !== cs.step;
    });
    $("cs-back").textContent = cs.step === 0 ? "< CANCEL" : "< BACK";
    $("cs-next").textContent = cs.step === STEP_NAMES.length - 1 ? "REGISTER >" : "NEXT >";
    $("cs-next").disabled = cs.submitted;
    $("cs-step-msg").textContent = "STEP " + (cs.step + 1) + " OF " + STEP_NAMES.length + ": " + STEP_NAMES[cs.step];
  }

  function renderIdentity() {
    var f = cs.form;
    var r = rules();
    if ($("cs-name").value !== f.name) $("cs-name").value = f.name;
    $("cs-age").min = r.ageMin;
    $("cs-age").max = r.ageMax;
    if (Number($("cs-age").value) !== f.age) $("cs-age").value = f.age;
    Array.prototype.forEach.call(document.querySelectorAll("#cs-sex .cs-choice"), function (b) {
      b.classList.toggle("selected", b.getAttribute("data-sex") === f.sex);
    });
  }

  function optionList(container, options, selected, onPick) {
    clear(container);
    options.forEach(function (o) {
      var button = el("button", {
        type: "button",
        className: "cs-option" + (o.id === selected ? " selected" : ""),
        onClick: function () { onPick(o.id); },
      }, [el("span", { className: "accent", text: o.label.toUpperCase() }), el("span", { className: "muted", text: o.blurb })]);
      container.appendChild(button);
    });
  }

  function renderBackground() {
    var r = rules();
    optionList($("cs-origins"), r.origins, cs.form.origin, function (id) { cs.form.origin = id; renderBackground(); });
    optionList($("cs-factions"), r.factions, cs.form.faction, function (id) { cs.form.faction = id; renderBackground(); });
  }

  /** Outfits that fit the chosen origin and allegiance (the server checks the same). */
  function availableOutfits() {
    var f = cs.form;
    return (rules().outfits || []).filter(function (o) {
      return o.origins.indexOf(f.origin) !== -1 && (!o.factions || o.factions.indexOf(f.faction) !== -1);
    });
  }

  function renderOutfits() {
    var list = availableOutfits();
    if (cs.form.outfit && list.every(function (o) { return o.id !== cs.form.outfit; })) cs.form.outfit = null;
    if (!cs.form.outfit && list.length) cs.form.outfit = list[0].id;
    optionList($("cs-outfits"), list, cs.form.outfit, function (id) { cs.form.outfit = id; sfx("select"); renderOutfits(); });
  }

  function adjustStat(index, delta) {
    var r = rules();
    var stat = SPECIAL[index].key;
    var next = cs.form.special[stat] + delta;
    if (next < r.specialMin || next > r.specialMax) return;
    if (delta > 0 && specialSpent() >= r.specialTotal) return;
    cs.form.special[stat] = next;
    cs.focusStat = index;
    renderSpecial();
  }

  function renderSpecial() {
    var r = rules();
    var box = $("cs-special");
    clear(box);
    var left = r.specialTotal - specialSpent();
    SPECIAL.forEach(function (s, index) {
      var value = cs.form.special[s.key];
      var pips = el("div", { className: "cs-pips" });
      for (var i = 1; i <= r.specialMax; i += 1) pips.appendChild(el("i", { className: i <= value ? "on" : "" }));
      var row = el("div", { className: "cs-special-row" + (index === cs.focusStat ? " focus" : "") }, [
        el("span", { className: "cs-stat-letter", text: s.letter }),
        el("span", { className: "cs-stat-label", text: s.key.toUpperCase() }),
        el("span", { className: "cs-stat-value", text: value }),
        pips,
        el("button", { type: "button", className: "btn small", text: "-", disabled: value <= r.specialMin, attrs: { "aria-label": "Lower " + s.key },
          onClick: function () { adjustStat(index, -1); } }),
        el("button", { type: "button", className: "btn small", text: "+", disabled: value >= r.specialMax || left <= 0, attrs: { "aria-label": "Raise " + s.key },
          onClick: function () { adjustStat(index, 1); } }),
      ]);
      row.addEventListener("mouseenter", function () {
        cs.focusStat = index;
        $("cs-stat-name").textContent = s.key.toUpperCase();
        $("cs-stat-blurb").textContent = s.blurb;
      });
      box.appendChild(row);
    });
    var focus = SPECIAL[cs.focusStat];
    $("cs-stat-name").textContent = focus.key.toUpperCase();
    $("cs-stat-blurb").textContent = focus.blurb;
    $("cs-points").textContent = left + " POINT" + (left === 1 ? "" : "S") + " LEFT";
  }

  function renderStory() {
    var r = rules();
    var story = $("cs-story");
    story.maxLength = r.backstoryMax;
    if (story.value !== cs.form.backstory) story.value = cs.form.backstory;
    var n = cs.form.backstory.trim().length;
    $("cs-story-count").textContent = n + " / " + r.backstoryMin + "-" + r.backstoryMax;
  }

  function labelOf(list, id) {
    for (var i = 0; i < list.length; i += 1) if (list[i].id === id) return list[i].label;
    return "-";
  }

  function renderReview() {
    var f = cs.form;
    var r = rules();
    var box = $("cs-review");
    clear(box);
    var rows = [
      ["NAME", cleanName(f.name)],
      ["AGE", String(f.age)],
      ["BODY", f.sex === "female" ? "Feminine" : "Masculine"],
      ["ORIGIN", labelOf(r.origins, f.origin)],
      ["ALLEGIANCE", labelOf(r.factions, f.faction)],
      ["OUTFIT", labelOf(r.outfits || [], f.outfit)],
      ["S.P.E.C.I.A.L.", SPECIAL.map(function (s) { return s.letter + " " + f.special[s.key]; }).join("  ")],
      ["BACKSTORY", f.backstory.trim()],
    ];
    rows.forEach(function (row) {
      box.appendChild(el("dt", { text: row[0] }));
      box.appendChild(el("dd", { text: row[1] }));
    });
  }

  function renderCreate() {
    renderSteps();
    if (cs.step === 0) renderIdentity();
    else if (cs.step === 1) renderBackground();
    else if (cs.step === 2) renderOutfits();
    else if (cs.step === 3) renderSpecial();
    else if (cs.step === 4) renderStory();
    else renderReview();
  }

  function gotoStep(step) {
    if (step < 0 || step >= STEP_NAMES.length || step > cs.maxStep) return;
    cs.step = step;
    csError(null);
    renderCreate();
  }

  function nextStep() {
    if (cs.submitted) return;
    var error = stepError(cs.step);
    if (error) return csError(error);
    csError(null);
    if (cs.step < STEP_NAMES.length - 1) {
      cs.step += 1;
      cs.maxStep = Math.max(cs.maxStep, cs.step);
      renderCreate();
      if (cs.step === 4) setTimeout(function () { $("cs-story").focus(); }, 0);
      return;
    }
    for (var s = 0; s < STEP_NAMES.length - 1; s += 1) {
      var again = stepError(s);
      if (again) {
        cs.step = s;
        renderCreate();
        return csError(again);
      }
    }
    cs.submitted = true;
    renderSteps();
    var f = cs.form;
    send("ui:char:create", {
      name: cleanName(f.name),
      age: f.age,
      sex: f.sex,
      origin: f.origin,
      faction: f.faction,
      outfit: f.outfit,
      backstory: f.backstory.trim(),
      special: f.special,
    });
    csFoot("FILING REGISTRATION");
  }

  function prevStep() {
    if (cs.step === 0) {
      csError(null);
      showView("select");
      renderSelect();
      return;
    }
    gotoStep(cs.step - 1);
  }

  $("cs-name").addEventListener("input", function () { cs.form.name = $("cs-name").value; });
  $("cs-age").addEventListener("input", function () { cs.form.age = Number($("cs-age").value); });
  Array.prototype.forEach.call(document.querySelectorAll("#cs-sex .cs-choice"), function (b) {
    b.addEventListener("click", function () {
      cs.form.sex = b.getAttribute("data-sex");
      renderIdentity();
    });
  });
  $("cs-story").addEventListener("input", function () {
    cs.form.backstory = $("cs-story").value;
    renderStory();
  });
  Array.prototype.forEach.call(document.querySelectorAll(".cs-step"), function (b) {
    b.addEventListener("click", function () { gotoStep(Number(b.getAttribute("data-step"))); });
  });
  $("cs-next").addEventListener("click", nextStep);
  $("cs-back").addEventListener("click", prevStep);
  $("cs-form").addEventListener("submit", function (event) {
    event.preventDefault();
    nextStep();
  });
  $("cs-theme").addEventListener("click", function () {
    applyTheme(state.theme === "amber" ? "green" : "amber");
  });

  // Keyboard SPECIAL: arrows pick and adjust while that step is up (and nothing is being typed in).
  window.addEventListener("keydown", function (event) {
    if (!cs.open || cs.view !== "create" || cs.step !== 2) return;
    var typing = event.target && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA");
    if (typing) return;
    if (event.key === "ArrowUp") cs.focusStat = (cs.focusStat + SPECIAL.length - 1) % SPECIAL.length;
    else if (event.key === "ArrowDown") cs.focusStat = (cs.focusStat + 1) % SPECIAL.length;
    else if (event.key === "ArrowLeft") return adjustStat(cs.focusStat, -1);
    else if (event.key === "ArrowRight") return adjustStat(cs.focusStat, 1);
    else return;
    event.preventDefault();
    renderSpecial();
  });

  // ----- APPEARANCE / ENTERING -----

  function showAppearance(message) {
    showView("appearance");
    var data = cs.data;
    var name = "";
    if (data && data.appearanceFor) {
      data.characters.forEach(function (c) { if (c.id === data.appearanceFor) name = c.name; });
    }
    $("cs-app-name").textContent = (name || cleanName(cs.form && cs.form.name) || "").toUpperCase();
    if (message) $("cs-app-msg").textContent = message;
    $("cs-enter").disabled = false;
    $("cs-open-editor").disabled = false;
    csFoot("APPEARANCE");
  }

  $("cs-open-editor").addEventListener("click", function () {
    send("ui:char:look", null);
    csFoot("OPENING LOOK EDITOR");
  });
  $("cs-enter").addEventListener("click", function () {
    $("cs-enter").disabled = true;
    $("cs-open-editor").disabled = true;
    send("ui:char:lookdone", null);
  });

  // ----- LOGIN / REGISTER -----

  var auth = { data: null, busy: false, lockTimer: null };

  function digitsOnly(input) {
    input.addEventListener("input", function () {
      var clean = input.value.replace(/\D/g, "").slice(0, 4);
      if (clean !== input.value) input.value = clean;
    });
  }
  digitsOnly($("auth-pin"));
  digitsOnly($("auth-pin2"));

  function renderAuth() {
    var d = auth.data;
    if (!d) return;
    var register = d.mode !== "login";
    $("auth-title").textContent = d.mode === "login" ? "> RESIDENT LOGIN" : d.mode === "setpin" ? "> CHOOSE A NEW PIN" : "> NEW RESIDENT REGISTRATION";
    $("auth-intro").textContent = d.mode === "login"
      ? "Account " + d.accountTag + ". Enter your username and PIN."
      : d.mode === "setpin"
        ? "Staff cleared your PIN. Pick a new one."
        : "First time here. Pick a username (" + d.rules.usernameMin + "-" + d.rules.usernameMax + " letters, numbers or _) and a " + d.rules.pinLength + "-digit PIN. You will need both every time you join.";
    $("auth-username").hidden = d.mode === "setpin";
    $("auth-username-fixed").hidden = d.mode !== "setpin";
    $("auth-username-fixed").textContent = d.username || "";
    $("auth-pin2").hidden = !register;
    $("auth-pin2-label").hidden = !register;
    $("auth-submit").textContent = register ? "REGISTER >" : "LOG IN >";
    var status = $("auth-status");
    status.classList.toggle("danger", !!d.error);
    var text = d.error || "";
    if (d.attemptsLeft !== null && d.attemptsLeft !== undefined) text += " " + d.attemptsLeft + " tr" + (d.attemptsLeft === 1 ? "y" : "ies") + " left.";
    if (d.lockedForSeconds > 0) text = "Locked after too many wrong tries. Try again in " + clock(d.lockedForSeconds * 1000) + ".";
    status.textContent = text.trim();
    $("auth-submit").disabled = auth.busy || d.lockedForSeconds > 0;
  }

  function submitAuth(event) {
    event.preventDefault();
    var d = auth.data;
    if (!d || auth.busy || d.lockedForSeconds > 0) return;
    var username = $("auth-username").value.trim();
    var pin = $("auth-pin").value;
    var pin2 = $("auth-pin2").value;
    var status = $("auth-status");
    var fail = function (text) { status.textContent = text; status.classList.add("danger"); };
    if (d.mode !== "setpin" && !new RegExp("^[A-Za-z][A-Za-z0-9_]{" + (d.rules.usernameMin - 1) + "," + (d.rules.usernameMax - 1) + "}$").test(username)) {
      return fail("Usernames are " + d.rules.usernameMin + "-" + d.rules.usernameMax + " letters, numbers or _, starting with a letter.");
    }
    if (!new RegExp("^\\d{" + d.rules.pinLength + "}$").test(pin)) return fail("Your PIN is " + d.rules.pinLength + " digits.");
    if (d.mode !== "login" && pin !== pin2) return fail("The two PINs do not match.");
    auth.busy = true;
    $("auth-submit").disabled = true;
    status.classList.remove("danger");
    status.textContent = "CHECKING...";
    if (d.mode === "login") send("ui:auth:login", { username: username, pin: pin });
    else send("ui:auth:register", { username: username, pin: pin, pinConfirm: pin2 });
    $("auth-pin").value = "";
    $("auth-pin2").value = "";
  }
  $("auth-form").addEventListener("submit", submitAuth);

  listen("cfrp:auth", function (data) {
    if (!data || typeof data.mode !== "string") return;
    auth.data = data;
    auth.data.receivedAt = Date.now();
    auth.busy = false;
    openCharScreen();
    csError(null);
    showView("auth");
    $("cs-account").textContent = "ACCOUNT " + data.accountTag;
    $("auth-username").maxLength = data.rules.usernameMax;
    renderAuth();
    if (auth.lockTimer) clearInterval(auth.lockTimer);
    auth.lockTimer = null;
    if (data.lockedForSeconds > 0) {
      var until = Date.now() + data.lockedForSeconds * 1000;
      auth.lockTimer = setInterval(function () {
        auth.data.lockedForSeconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
        renderAuth();
        if (auth.data.lockedForSeconds <= 0) { clearInterval(auth.lockTimer); auth.lockTimer = null; }
      }, 1000);
    }
    var focus = data.mode === "setpin" || $("auth-username").value ? $("auth-pin") : $("auth-username");
    setTimeout(function () { focus.focus(); }, 0);
    csFoot(data.mode === "login" ? "AUTHENTICATION REQUIRED" : "REGISTRATION");
  });

  listen("cfrp:charselect", function (data) {
    if (!data || !Array.isArray(data.characters)) return;
    cs.data = data;
    cs.submitted = false;
    openCharScreen();
    $("cs-account").textContent = "ACCOUNT " + data.accountTag;
    $("cs-age").min = data.rules.ageMin;
    $("cs-age").max = data.rules.ageMax;
    $("cs-name").maxLength = data.rules.nameMax;
    csError(data.error);
    if (data.appearanceFor) {
      cs.form = null;
      showAppearance(null);
      return;
    }
    if (cs.view === "create" && cs.form) {
      // A refused registration (or a resend): stay on the form so nothing typed is lost.
      renderCreate();
      return;
    }
    if (!data.characters.length) {
      startCreate();
      csError(data.error);
      return;
    }
    showView("select");
    renderSelect();
  });

  listen("cfrp:charstage", function (stage) {
    if (!stage) return;
    if (stage.stage === "closed") return closeCharScreen();
    openCharScreen();
    if (stage.stage === "editing") {
      $("charscreen").classList.add("editing");
      csFoot("LOOK EDITOR OPEN");
    } else if (stage.stage === "appearance") {
      showAppearance(stage.message);
    } else if (stage.stage === "entering") {
      showView("entering");
      $("cs-enter-msg").textContent = (stage.message || "ENTERING THE COMMONWEALTH").toUpperCase();
    } else if (stage.stage === "select" && cs.view === "entering") {
      showView("select");
      renderSelect();
    }
  });

  // Announce ourselves: the client script flushes anything it queued and asks the server for state.
  setTab("character", false);
  send("ui:ready", null);
})();
