(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const SETTINGS_KEY = "eduplanner.settings.v1";
  const SUBJECTS = ["vr", "nvr", "maths", "english", "creativeWriting"];
  const SUBJECT_LABEL = { vr: "VR", nvr: "NVR", maths: "Maths", english: "English", creativeWriting: "Creative Writing" };
  const RECENT_N = 5;
  const DIFFICULTY_LABEL = { easy: "Easy", medium: "Medium", hard: "Hard" };
  const DIFFICULTY_ORDER = { easy: 1, medium: 2, hard: 3 };
  function difficultyOrdinal(d) { return DIFFICULTY_ORDER[d] || null; }
  function normDifficulty(d) { return DIFFICULTY_ORDER[d] ? d : ""; }

  let activeSubject = "vr";
  let coachAudience = "parent";
  let coachCloudOn = false;
  let objectURLs = [];

  // ---- settings (localStorage) ----
  function loadSettings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; }
    catch (_) { return {}; }
  }
  function saveSettings(patch) {
    const next = Object.assign(loadSettings(), patch);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  }

  function revokeURLs() {
    objectURLs.forEach((u) => URL.revokeObjectURL(u));
    objectURLs = [];
  }
  function trackURL(u) { objectURLs.push(u); return u; }

  // ---- geocoding + distance (postcodes.io, no API key) ----
  const GEO_CACHE_PREFIX = "geo.";
  function normPostcode(pc) { return String(pc || "").toUpperCase().replace(/\s+/g, ""); }

  // Resolve a postcode to { lat, lon }. Cached in IndexedDB meta so the network
  // is hit at most once per postcode; returns null offline / when not found.
  async function geocode(postcode) {
    const key = normPostcode(postcode);
    if (!key) return null;
    const cached = await EduStore.getMeta(GEO_CACHE_PREFIX + key);
    if (cached) return cached;
    try {
      const res = await fetch("https://api.postcodes.io/postcodes/" + encodeURIComponent(key));
      if (!res.ok) return null;
      const data = await res.json();
      const r = data && data.result;
      if (!r || r.latitude == null || r.longitude == null) return null;
      const coord = { lat: r.latitude, lon: r.longitude };
      await EduStore.setMeta(GEO_CACHE_PREFIX + key, coord);
      return coord;
    } catch (_) { return null; }
  }

  // Great-circle distance in miles (Haversine).
  function haversineMiles(a, b) {
    const R = 3958.8;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
    const s = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
  }

  function todayISO() { return new Date().toISOString().slice(0, 10); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  // Compact label for the Rank chip: pull the leading rank (e.g. "National 5")
  // out of the long seeded sentence when it starts with a rank; otherwise keep
  // the user's text (possibly clipped by CSS). Full text is the chip's tooltip.
  function shortRank(text) {
    const s = String(text || "").trim();
    const m = s.match(/^(?:national\s+|no\.?\s*|#)?(\d+)\b/i);
    return m ? "National " + m[1] : s;
  }

  // ---- view switching ----
  const VIEW_KEYS = [
    "dashboard", "schools", "log", "homework", "reading",
    "mocks", "playcreate", "curiosity", "analyzer", "practice", "progress", "gaptarget", "coach", "calendar", "settings",
  ];
  const VIEW_RENDER = {
    dashboard: () => renderDashboard(),
    log: () => renderEntries(),
    homework: () => renderHomework(),
    reading: () => renderReading(),
    mocks: () => renderMocks(),
    playcreate: () => renderPlayCreate(),
    curiosity: () => renderCuriosity(),
    analyzer: () => renderAnalyzer(),
    practice: () => renderPractice(),
    progress: () => renderProgress(),
    gaptarget: () => renderGapToTarget(),
    coach: () => prepareCoach(),
    calendar: () => renderCalendar(),
    settings: () => renderSettings(),
  };
  let currentView = "dashboard";
  function showView(name) {
    if (VIEW_KEYS.indexOf(name) < 0) name = "dashboard";
    currentView = name;
    VIEW_KEYS.forEach((v) => {
      const el = $("view-" + v);
      if (el) el.classList.toggle("hidden", v !== name);
    });
    document.querySelectorAll(".nav-item, .tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.view === name);
    });
    closeDrawer();
    if (VIEW_RENDER[name]) VIEW_RENDER[name]();
  }

  // ---- drawer ----
  function openDrawer() {
    $("drawer").classList.add("open");
    $("drawer").setAttribute("aria-hidden", "false");
    $("drawer-backdrop").classList.remove("hidden");
    $("menu-btn").setAttribute("aria-expanded", "true");
    const first = document.querySelector(".nav-item");
    if (first) first.focus();
  }
  function closeDrawer() {
    const d = $("drawer");
    if (!d) return;
    d.classList.remove("open");
    d.setAttribute("aria-hidden", "true");
    $("drawer-backdrop").classList.add("hidden");
    $("menu-btn").setAttribute("aria-expanded", "false");
  }
  function toggleDrawer() {
    if ($("drawer").classList.contains("open")) { closeDrawer(); $("menu-btn").focus(); }
    else openDrawer();
  }

  // ============ SCHOOLS ============
  // Straight-line miles from the home postcode to a school's postcode.
  // Computed live (no manual value) — blank until a home postcode is set and
  // both postcodes geocode successfully.
  async function distanceMiles(school, homeCoord) {
    if (homeCoord && school.postcode) {
      const c = await geocode(school.postcode);
      if (c) return haversineMiles(homeCoord, c);
    }
    return null;
  }

  async function renderSchools() {
    const list = $("schools-list");
    const schools = await EduStore.getSchools();
    if (!schools.length) {
      list.innerHTML = '<p class="empty">No schools yet. Tap “+ Add school”.</p>';
      return;
    }
    const homeCoord = await geocode(loadSettings().homePostcode);
    // Compute each school's distance once, then order nearest-first. Schools
    // with no computable distance (no home postcode set, or offline/geocode
    // failed) sort to the end, keeping alphabetical order among ties.
    const items = [];
    for (const s of schools) {
      const mi = await distanceMiles(s, homeCoord);
      items.push({ school: s, miles: mi });
    }
    items.sort((a, b) => {
      const am = a.miles == null ? Infinity : a.miles;
      const bm = b.miles == null ? Infinity : b.miles;
      if (am !== bm) return am - bm;
      return (a.school.name || "").localeCompare(b.school.name || "");
    });
    list.innerHTML = "";
    for (const it of items) {
      const s = it.school;
      const cut = latestCutoff(s);
      const tested = testedSubjects(s).map((k) => SUBJECT_LABEL[k]).join(", ") || "—";
      const dist = it.miles == null ? "" : it.miles.toFixed(1) + " mi";
      const card = document.createElement("div");
      card.className = "school-card";
      // Exam/results are exact per-cycle dates the user confirms; show "TBC"
      // (to be confirmed) when blank rather than hiding the row.
      const examVal = s.examDate ? esc(s.examDate) : "TBC";
      const resultsVal = s.resultsDate ? esc(s.resultsDate) : "TBC";
      card.innerHTML =
        "<h3>" + esc(s.name) + "</h3>" +
        '<div class="school-meta">' +
        (dist ? "<span><b>Distance:</b> " + esc(dist) + "</span>" : "") +
        (s.nationalRanking ? '<span title="' + esc(s.nationalRanking) + '"><b>Rank:</b> ' + esc(shortRank(s.nationalRanking)) + "</span>" : "") +
        (s.examBoard ? "<span><b>Board:</b> " + esc(s.examBoard) + "</span>" : "") +
        "<span><b>Exam:</b> " + examVal + "</span>" +
        "<span><b>Results:</b> " + resultsVal + "</span>" +
        (cut != null ? "<span><b>Cut-off:</b> " + cut + "%</span>" : "") +
        "<span><b>Tests:</b> " + esc(tested) + "</span>" +
        (s.targetDifficulty ? "<span><b>Level:</b> " + esc(DIFFICULTY_LABEL[s.targetDifficulty] || s.targetDifficulty) + "</span>" : "") +
        "</div>";
      card.addEventListener("click", () => openSchoolForm(s));
      // One-tap link to the school's official site to re-check dates. Stop the
      // click bubbling so it opens the site rather than the edit form.
      if (s.website) {
        const link = document.createElement("a");
        link.className = "school-link";
        link.href = s.website;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "Check school site ↗";
        link.addEventListener("click", (ev) => ev.stopPropagation());
        card.appendChild(link);
      }
      list.appendChild(card);
    }
  }

  function testedSubjects(s) {
    const t = s.testsSubjects || {};
    return SUBJECTS.filter((k) => t[k]);
  }
  function latestCutoff(s) {
    const cuts = (s.historicCutoffs || []).filter((c) => c && c.score !== "" && c.score != null);
    if (!cuts.length) return null;
    cuts.sort((a, b) => String(b.year).localeCompare(String(a.year)));
    const v = Number(cuts[0].score);
    return isNaN(v) ? null : v;
  }

  function addCutoffRow(year, score) {
    const wrap = $("cutoffs-list");
    const row = document.createElement("div");
    row.className = "cutoff-row";
    row.innerHTML =
      '<input class="cutoff-year" placeholder="Year e.g. 2025" value="' + esc(year || "") + '" />' +
      '<input class="cutoff-score" type="number" min="0" max="100" placeholder="Score %" value="' + esc(score == null ? "" : score) + '" />' +
      '<button type="button" class="remove-cutoff" aria-label="Remove">✕</button>';
    row.querySelector(".remove-cutoff").addEventListener("click", () => row.remove());
    wrap.appendChild(row);
  }

  function openSchoolForm(school) {
    const wrap = $("school-form-wrap");
    wrap.classList.remove("hidden");
    $("school-form-title").textContent = school ? "Edit school" : "Add school";
    $("school-id").value = school ? school.id : "";
    $("f-name").value = school ? school.name || "" : "";
    $("f-postcode").value = school ? school.postcode || "" : "";
    $("f-ranking").value = school ? school.nationalRanking || "" : "";
    $("f-pan").value = school ? school.pan || "" : "";
    $("f-examboard").value = school ? school.examBoard || "" : "";
    $("f-registration").value = school ? school.registration || "" : "";
    $("f-exam").value = school ? school.examDate || "" : "";
    $("f-results").value = school ? school.resultsDate || "" : "";
    $("f-subjects").value = school ? school.subjectsSummary || "" : "";
    const t = (school && school.testsSubjects) || {};
    $("f-vr").checked = !!t.vr; $("f-nvr").checked = !!t.nvr;
    $("f-maths").checked = !!t.maths; $("f-english").checked = !!t.english;
    $("f-creative").checked = !!t.creativeWriting;
    $("f-difficulty").value = (school && school.targetDifficulty) || "";
    $("f-catchment").value = school ? school.catchment || "" : "";
    $("f-admissions").value = school ? school.admissionNumbers || "" : "";
    $("f-openday").value = school ? school.openDay || "" : "";
    $("f-website").value = school ? school.website || "" : "";
    $("f-notes").value = school ? school.notes || "" : "";
    $("cutoffs-list").innerHTML = "";
    const cuts = (school && school.historicCutoffs) || [];
    if (cuts.length) cuts.forEach((c) => addCutoffRow(c.year, c.score));
    else addCutoffRow("", "");
    $("delete-school").classList.toggle("hidden", !school);
    wrap.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function closeSchoolForm() {
    $("school-form").reset();
    $("school-form-wrap").classList.add("hidden");
  }

  async function submitSchool(e) {
    e.preventDefault();
    const cutoffs = [];
    document.querySelectorAll("#cutoffs-list .cutoff-row").forEach((row) => {
      const year = row.querySelector(".cutoff-year").value.trim();
      const score = row.querySelector(".cutoff-score").value.trim();
      if (year || score) cutoffs.push({ year: year, score: score === "" ? "" : Number(score) });
    });
    const school = {
      id: $("school-id").value || undefined,
      name: $("f-name").value.trim(),
      postcode: $("f-postcode").value.trim(),
      nationalRanking: $("f-ranking").value.trim(),
      pan: $("f-pan").value.trim(),
      examBoard: $("f-examboard").value,
      registration: $("f-registration").value.trim(),
      examDate: $("f-exam").value,
      resultsDate: $("f-results").value,
      subjectsSummary: $("f-subjects").value.trim(),
      testsSubjects: {
        vr: $("f-vr").checked, nvr: $("f-nvr").checked, maths: $("f-maths").checked,
        english: $("f-english").checked, creativeWriting: $("f-creative").checked,
      },
      targetDifficulty: $("f-difficulty").value || "",
      catchment: $("f-catchment").value.trim(),
      admissionNumbers: $("f-admissions").value.trim(),
      historicCutoffs: cutoffs,
      openDay: $("f-openday").value.trim(),
      website: $("f-website").value.trim(),
      notes: $("f-notes").value.trim(),
    };
    if (!school.name) return;
    await EduStore.saveSchool(school);
    closeSchoolForm();
    renderSchools();
  }

  async function removeSchool() {
    const id = $("school-id").value;
    if (!id) return;
    if (!confirm("Delete this school?")) return;
    await EduStore.deleteSchool(id);
    closeSchoolForm();
    renderSchools();
  }

  // ============ DAILY LOG ============
  function derivedPct() {
    const raw = Number($("e-raw").value);
    const max = Number($("e-max").value);
    if (!max || max <= 0 || isNaN(raw)) return null;
    return Math.round((raw / max) * 100);
  }
  function updatePctPreview() {
    const pct = derivedPct();
    $("e-pct").textContent = pct == null ? "—" : pct + "%";
  }

  // Compress an image to keep on-device storage small. Never lose an entry:
  // on any failure fall back to the original file.
  function compressImage(file, maxDim, quality) {
    maxDim = maxDim || 1600;
    quality = quality || 0.7;
    return new Promise((resolve) => {
      const done = (blob) => resolve(blob || file);
      const draw = (bmp, w, h) => {
        try {
          const scale = Math.min(1, maxDim / Math.max(w, h));
          const cw = Math.round(w * scale), ch = Math.round(h * scale);
          const canvas = document.createElement("canvas");
          canvas.width = cw; canvas.height = ch;
          canvas.getContext("2d").drawImage(bmp, 0, 0, cw, ch);
          canvas.toBlob((b) => done(b), "image/jpeg", quality);
        } catch (_) { done(file); }
      };
      if (window.createImageBitmap) {
        createImageBitmap(file).then((bmp) => draw(bmp, bmp.width, bmp.height)).catch(() => done(file));
      } else {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { draw(img, img.naturalWidth, img.naturalHeight); URL.revokeObjectURL(url); };
        img.onerror = () => { URL.revokeObjectURL(url); done(file); };
        img.src = url;
      }
    });
  }

  async function submitEntry(e) {
    e.preventDefault();
    const pct = derivedPct();
    const subject = $("e-subject").value;
    const difficulty = normDifficulty($("e-difficulty").value);
    const entry = {
      date: $("e-date").value || todayISO(),
      subject: subject,
      topic: $("e-topic").value.trim(),
      difficulty: difficulty,
      scoreRaw: $("e-raw").value === "" ? null : Number($("e-raw").value),
      scoreMax: $("e-max").value === "" ? null : Number($("e-max").value),
      scorePct: pct,
      note: $("e-note").value.trim(),
      blobId: null,
    };
    const file = $("e-image").files[0];
    if (file) {
      const blob = await compressImage(file);
      entry.blobId = await EduStore.putBlob(blob, "image/jpeg");
    }
    await EduStore.addEntry(entry);
    saveSettings({ lastSubject: subject, lastDifficulty: difficulty });
    $("entry-form").reset();
    $("e-date").value = todayISO();
    $("e-subject").value = subject;
    $("e-difficulty").value = difficulty;
    updatePctPreview();
    renderEntries();
  }

  async function renderEntries() {
    revokeURLs();
    const list = $("entries-list");
    const entries = (await EduStore.getEntries()).slice().reverse();
    if (!entries.length) {
      list.innerHTML = '<p class="empty">No entries yet. Log her first piece of work above.</p>';
      return;
    }
    list.innerHTML = "";
    for (const en of entries) {
      const row = document.createElement("div");
      row.className = "entry-row";
      let thumb = '<div class="thumb"></div>';
      if (en.blobId) {
        const b = await EduStore.getBlob(en.blobId);
        if (b && b.blob) thumb = '<img class="thumb" src="' + trackURL(URL.createObjectURL(b.blob)) + '" alt="work" />';
      }
      const badge = en.scorePct == null ? "" :
        '<span class="score-badge">' + (en.scoreRaw != null && en.scoreMax != null ? en.scoreRaw + "/" + en.scoreMax + " · " : "") + en.scorePct + "%</span>";
      const diffChip = en.difficulty ?
        '<span class="entry-diff diff-' + esc(en.difficulty) + '">' + esc(DIFFICULTY_LABEL[en.difficulty] || en.difficulty) + "</span>" : "";
      const topicChip = en.topic ? '<p class="entry-topic">' + esc(en.topic) + "</p>" : "";
      row.innerHTML =
        thumb +
        '<div class="entry-body"><div class="entry-top">' +
        '<span class="entry-subj">' + esc(SUBJECT_LABEL[en.subject] || en.subject) + "</span>" +
        '<span class="entry-date">' + esc(en.date) + "</span>" + badge + diffChip + "</div>" +
        topicChip +
        (en.note ? '<p class="entry-note">' + esc(en.note) + "</p>" : "") +
        "</div>" +
        '<button class="entry-del" aria-label="Delete">🗑</button>';
      row.querySelector(".entry-del").addEventListener("click", async () => {
        if (!confirm("Delete this entry?")) return;
        await EduStore.deleteEntry(en.id);
        renderEntries();
      });
      list.appendChild(row);
    }
  }

  // ============ PROGRESS ============
  function renderSubjectChips() {
    const wrap = $("subject-chips");
    wrap.innerHTML = "";
    SUBJECTS.forEach((s) => {
      const chip = document.createElement("button");
      chip.className = "chip" + (s === activeSubject ? " active" : "");
      chip.textContent = SUBJECT_LABEL[s];
      chip.addEventListener("click", () => { activeSubject = s; renderProgress(); });
      wrap.appendChild(chip);
    });
  }

  async function renderProgress() {
    renderSubjectChips();
    const entries = await EduStore.getEntries({ subject: activeSubject });
    const points = entries.filter((e) => e.scorePct != null).map((e) => ({ date: e.date, pct: e.scorePct }));
    drawLineChart($("chart"), points);
    await renderReadiness();
  }

  function drawLineChart(canvas, points) {
    const ctx = canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth || 640, cssH = 260;
    canvas.width = cssW * dpr; canvas.height = cssH * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const css = getComputedStyle(document.documentElement);
    const border = css.getPropertyValue("--border").trim() || "#e6ecf5";
    const muted = css.getPropertyValue("--muted").trim() || "#7b8aa6";
    const accent = css.getPropertyValue("--accent").trim() || "#ffb020";
    const pad = 32, plotW = cssW - pad * 2, plotH = cssH - pad * 2;
    ctx.font = "11px -apple-system, sans-serif";
    ctx.textBaseline = "middle";
    [0, 25, 50, 75, 100].forEach((g) => {
      const y = pad + plotH - (g / 100) * plotH;
      ctx.strokeStyle = border; ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(pad + plotW, y); ctx.stroke();
      ctx.fillStyle = muted; ctx.textAlign = "right"; ctx.fillText(g + "%", pad - 6, y);
    });
    if (!points.length) {
      ctx.fillStyle = muted; ctx.textAlign = "center";
      ctx.fillText("No entries yet", cssW / 2, cssH / 2);
      return;
    }
    const n = points.length;
    const x = (i) => n === 1 ? pad + plotW / 2 : pad + (i / (n - 1)) * plotW;
    const y = (pct) => pad + plotH - (pct / 100) * plotH;
    if (n > 1) {
      ctx.strokeStyle = accent; ctx.lineWidth = 2.5; ctx.beginPath();
      points.forEach((p, i) => { const px = x(i), py = y(p.pct); i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); });
      ctx.stroke();
    }
    ctx.fillStyle = accent;
    points.forEach((p, i) => { ctx.beginPath(); ctx.arc(x(i), y(p.pct), 4, 0, Math.PI * 2); ctx.fill(); });
    const last = points[n - 1];
    ctx.fillStyle = css.getPropertyValue("--text").trim() || "#1f2740";
    ctx.textAlign = "center";
    ctx.fillText(last.pct + "%", x(n - 1), y(last.pct) - 12);
  }

  // Accuracy (0..100, accent line + dots) with an optional faint complexity
  // series (cx 1..5 mapped to 0..100). points: [{t, pct, cx?}]. Mirrors
  // drawLineChart's canvas 2D style; dependency-free.
  function drawTrendChart(canvas, points, options) {
    options = options || {};
    points = points || [];
    const ctx = canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth || 640, cssH = 260;
    canvas.width = cssW * dpr; canvas.height = cssH * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const css = getComputedStyle(document.documentElement);
    const border = css.getPropertyValue("--border").trim() || "#e6ecf5";
    const muted = css.getPropertyValue("--muted").trim() || "#7b8aa6";
    const accent = css.getPropertyValue("--accent").trim() || "#ffb020";
    const text = css.getPropertyValue("--text").trim() || "#1f2740";
    const pad = 32, plotW = cssW - pad * 2, plotH = cssH - pad * 2;
    ctx.font = "11px -apple-system, sans-serif";
    ctx.textBaseline = "middle";
    [0, 25, 50, 75, 100].forEach((g) => {
      const gy = pad + plotH - (g / 100) * plotH;
      ctx.strokeStyle = border; ctx.beginPath(); ctx.moveTo(pad, gy); ctx.lineTo(pad + plotW, gy); ctx.stroke();
      ctx.fillStyle = muted; ctx.textAlign = "right"; ctx.fillText(g + "%", pad - 6, gy);
    });
    if (!points.length) {
      ctx.fillStyle = muted; ctx.textAlign = "center";
      ctx.fillText("Add more worksheets to see trends", cssW / 2, cssH / 2);
      return;
    }
    if (options.label) {
      ctx.fillStyle = muted; ctx.textAlign = "left";
      ctx.fillText(options.label, pad, pad / 2);
    }
    const n = points.length;
    const x = (i) => n === 1 ? pad + plotW / 2 : pad + (i / (n - 1)) * plotW;
    const y = (pct) => pad + plotH - (pct / 100) * plotH;
    // Faint complexity series first (cx 1..5 mapped onto the 0..100 axis).
    const cxPts = points.map((p, i) => ({ i: i, cx: p.cx })).filter((p) => p.cx != null);
    if (cxPts.length > 1) {
      ctx.strokeStyle = muted; ctx.lineWidth = 1.5; ctx.beginPath();
      cxPts.forEach((p, k) => { const px = x(p.i), py = pad + plotH - (p.cx / 5) * plotH; k ? ctx.lineTo(px, py) : ctx.moveTo(px, py); });
      ctx.stroke();
    }
    // Accuracy line + dots (skip null pct points).
    const accPts = points.map((p, i) => ({ i: i, pct: p.pct })).filter((p) => p.pct != null);
    if (accPts.length > 1) {
      ctx.strokeStyle = accent; ctx.lineWidth = 2.5; ctx.beginPath();
      accPts.forEach((p, k) => { const px = x(p.i), py = y(p.pct); k ? ctx.lineTo(px, py) : ctx.moveTo(px, py); });
      ctx.stroke();
    }
    ctx.fillStyle = accent;
    accPts.forEach((p) => { ctx.beginPath(); ctx.arc(x(p.i), y(p.pct), 4, 0, Math.PI * 2); ctx.fill(); });
    if (accPts.length) {
      const last = accPts[accPts.length - 1];
      ctx.fillStyle = text; ctx.textAlign = "center";
      ctx.fillText(last.pct + "%", x(last.i), y(last.pct) - 12);
    }
  }

  // Recent-average for a subject at (or above) a difficulty floor. Entries
  // whose tagged difficulty ordinal is >= floorOrd count; untagged entries
  // always count (backward-compatible) but are flagged so the UI can note the
  // average mixes levels. floorOrd 0/null means "any difficulty" (all count).
  // Returns { avg, usedUntagged } from the most recent RECENT_N matches, or
  // null when nothing matches.
  async function subjectRecentAvg(subject, floorOrd) {
    const scored = (await EduStore.getEntries({ subject: subject })).filter((e) => e.scorePct != null);
    if (!scored.length) return null;
    const floor = floorOrd || 0;
    const matched = scored.filter((e) => {
      const ord = difficultyOrdinal(e.difficulty);
      return ord == null ? true : ord >= floor;
    });
    if (!matched.length) return null;
    const recent = matched.slice(-RECENT_N);
    const usedUntagged = recent.some((e) => difficultyOrdinal(e.difficulty) == null);
    return { avg: recent.reduce((a, e) => a + e.scorePct, 0) / recent.length, usedUntagged: usedUntagged };
  }

  // Pure-ish readiness computation shared by Progress and Dashboard. Returns a
  // sorted array of { name, rag, label, detail, sortGap } (empty if no schools).
  async function computeReadiness() {
    const schools = await EduStore.getSchools();
    if (!schools.length) return [];
    // Memoise per (subject, difficulty-floor) so each band is computed once.
    const bandCache = {};
    async function bandAvg(subject, floorOrd) {
      const key = subject + "|" + (floorOrd || 0);
      if (!(key in bandCache)) bandCache[key] = await subjectRecentAvg(subject, floorOrd);
      return bandCache[key];
    }

    const rows = [];
    for (const s of schools) {
      const tested = testedSubjects(s);
      const cutoff = latestCutoff(s);
      // The school's target difficulty sets the floor: work must be at that
      // level (or harder) to demonstrate readiness. No target => any level.
      const floorOrd = difficultyOrdinal(s.targetDifficulty) || 0;
      let rag = "rag-none", label = "", detail = "", sortGap = -Infinity;
      if (!tested.length) { label = "No subjects set"; }
      else if (cutoff == null) { label = "No cut-off recorded"; }
      else {
        const results = [];
        for (const t of tested) {
          const r = await bandAvg(t, floorOrd);
          if (r != null) results.push(r);
        }
        if (!results.length) {
          label = floorOrd ? "No " + DIFFICULTY_LABEL[s.targetDifficulty] + "-level data yet" : "Not enough data yet";
        } else {
          const recentPct = results.reduce((a, r) => a + r.avg, 0) / results.length;
          const gap = recentPct - cutoff;
          sortGap = gap;
          const g = Math.abs(Math.round(gap));
          if (gap >= 0) { rag = "rag-green"; label = "On track (+" + Math.round(gap) + ")"; }
          else if (gap >= -10) { rag = "rag-amber"; label = "Close (" + g + " below)"; }
          else { rag = "rag-red"; label = "Needs work (" + g + " below)"; }
          const mixedLevels = floorOrd && results.some((r) => r.usedUntagged);
          detail = "Recent avg " + Math.round(recentPct) + "% vs cut-off " + cutoff + "%" +
            (floorOrd ? " · at " + DIFFICULTY_LABEL[s.targetDifficulty] + " level" : "") +
            (results.length < tested.length ? " · partial data" : "") +
            (mixedLevels ? " · mixed levels" : "");
        }
      }
      rows.push({ name: s.name, rag, label, detail, sortGap });
    }
    rows.sort((a, b) => b.sortGap - a.sortGap);
    return rows;
  }

  async function renderReadiness() {
    const list = $("readiness-list");
    const rows = await computeReadiness();
    if (!rows.length) {
      list.innerHTML = '<p class="empty">Add a school to see readiness.</p>';
      return;
    }
    list.innerHTML = "";
    rows.forEach((r) => {
      const div = document.createElement("div");
      div.className = "readiness-row";
      div.innerHTML =
        '<div class="readiness-body"><div class="readiness-name">' + esc(r.name) + "</div>" +
        (r.detail ? '<div class="readiness-detail">' + esc(r.detail) + "</div>" : "") + "</div>" +
        '<span class="rag ' + r.rag + '">' + esc(r.label) + "</span>";
      list.appendChild(div);
    });
  }

  // ============ BACKUP ============
  function showStorageQuota(err) {
    const msg = (err && (err.publicMessage || err.message)) ||
      (window.EduStore && EduStore.STORAGE_QUOTA_MESSAGE) ||
      "This device is out of space for Education Planner. Export a backup, then remove old worksheet photos you no longer need. Nothing already saved was deleted.";
    showView("settings");
    const el = $("storage-quota-message");
    if (el) {
      el.hidden = false;
      el.textContent = msg;
    }
    const btn = $("export-backup");
    if (btn) btn.focus();
  }

  async function exportBackup() {
    try {
      const payload = await EduStore.exportAll();
      const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "education-planner-backup-" + todayISO() + ".json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      if (window.EduStore && EduStore.isStorageQuotaError && EduStore.isStorageQuotaError(err)) showStorageQuota(err);
      else alert("Could not export: " + (err && err.message ? err.message : "Something went wrong."));
    }
  }

  function privacyCopy(kind) {
    const pack = window.EduPrivacy;
    if (kind === "ai") {
      return (pack && pack.aiDisclosure) || ["This explanation has not been checked by a lawyer."];
    }
    return (pack && pack.privacyNotice) || ["This notice has not been checked by a lawyer."];
  }

  function showPrivacyCopy(kind) {
    const panel = $("privacy-panel");
    if (!panel) return;
    panel.hidden = false;
    panel.innerHTML = "";
    privacyCopy(kind).forEach((text) => {
      const p = document.createElement("p");
      p.textContent = text;
      panel.appendChild(p);
    });
  }

  function accountStatus(message) {
    const el = $("account-status");
    if (el) el.textContent = message || "";
  }

  async function exportCloudAccount() {
    accountStatus("Preparing the cloud export…");
    try {
      const res = await fetch("/api/account-export", {
        method: "POST",
        headers: await aiAuthHeaders(),
        body: "{}",
      });
      let data = null;
      try { data = await res.json(); } catch (_) { data = null; }
      if (!res.ok) throw new Error((data && data.error) || "Could not export the cloud account.");
      const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "education-planner-cloud-export-" + todayISO() + ".json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      accountStatus("Cloud export downloaded. The on-device backup is separate.");
    } catch (err) {
      accountStatus((err && err.code === "auth") ? err.message : "Could not export the cloud account. Please try again.");
    }
  }

  function openDeleteCloud() {
    const phrase = (window.EduPrivacy && EduPrivacy.DELETE_CONFIRMATION) || "DELETE MY CLOUD ACCOUNT";
    openModal("Delete cloud account",
      "<p>This permanently deletes the Family Sync copy of your data, worksheet photos stored in the cloud, and the sign-in. Data kept only on this device is not removed.</p>" +
      "<p class=\"hint\">Type " + esc(phrase) + " to confirm. This cannot be undone. This screen is not a legal approval.</p>" +
      "<input id=\"delete-confirm-text\" autocomplete=\"off\" />" +
      "<label class=\"an-consent\"><input type=\"checkbox\" id=\"delete-confirm-check\"> I understand this permanently deletes the cloud account.</label>" +
      "<p id=\"delete-confirm-status\" class=\"hint\"></p>" +
      "<div class=\"form-actions\">" +
      "<button type=\"button\" id=\"delete-confirm-go\" class=\"btn-primary\" disabled>Delete cloud account permanently</button>" +
      "<button type=\"button\" id=\"delete-confirm-cancel\" class=\"btn-secondary\">Cancel</button>" +
      "</div>");
    const input = $("delete-confirm-text");
    const check = $("delete-confirm-check");
    const go = $("delete-confirm-go");
    const status = $("delete-confirm-status");
    function syncGo() { go.disabled = !(input.value === phrase && check.checked === true); }
    input.addEventListener("input", syncGo);
    check.addEventListener("change", syncGo);
    $("delete-confirm-cancel").addEventListener("click", closeModal);
    go.addEventListener("click", async () => {
      if (input.value !== phrase || check.checked !== true) return;
      go.disabled = true;
      status.textContent = "Deleting the cloud account…";
      try {
        const res = await fetch("/api/account-delete", {
          method: "POST",
          headers: await aiAuthHeaders(),
          body: JSON.stringify({ confirm: phrase }),
        });
        let data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        if (!res.ok || !data || data.deleted !== true) {
          throw new Error((data && data.error) || "Could not delete the cloud account.");
        }
        closeModal();
        try { if (window.EduSync) await EduSync.signOut(); } catch (_) {}
        accountStatus("The cloud account has been deleted. Data on this device is still here.");
      } catch (err) {
        status.textContent = (err && err.code === "auth") ? err.message : "Could not delete the cloud account. Please try again.";
        syncGo();
      }
    });
    if (input) input.focus();
  }
  function importBackup(file) {
    if (!file) return;
    if (!confirm("Importing replaces ALL current data. Continue?")) { $("import-backup").value = ""; return; }
    const fr = new FileReader();
    fr.onload = async () => {
      try {
        await EduStore.importAll(JSON.parse(fr.result));
        alert("Backup restored.");
        renderSchools(); renderEntries(); renderProgress();
        renderHomework(); renderReading(); renderMocks();
        renderCalendar(); renderDashboard();
        renderSettings();
      } catch (err) {
        if (window.EduStore && EduStore.isStorageQuotaError && EduStore.isStorageQuotaError(err)) showStorageQuota(err);
        else alert("Could not import: " + (err && err.message ? err.message : "Invalid backup file"));
      }
      $("import-backup").value = "";
    };
    fr.readAsText(file);
  }

  // ---- home postcode ----
  async function saveHomePostcode() {
    const pc = $("f-home-postcode").value.trim();
    saveSettings({ homePostcode: pc });
    const hint = $("postcode-hint");
    if (!pc) { hint.textContent = "Cleared. Distances will show your typed values only."; renderSchools(); return; }
    hint.textContent = "Looking up…";
    const coord = await geocode(pc);
    hint.textContent = coord
      ? "Saved. Distances updated below."
      : "Saved, but couldn't look up that postcode (check it, or you may be offline).";
    renderSchools();
  }

  // ---- reset schools to the built-in presets ----
  async function resetToSeed() {
    if (!window.SchoolsSeed) return;
    if (!confirm("Replace the current school list with the preset schools? Your daily log and photos are kept.")) return;
    const hint = $("reseed-hint");
    hint.textContent = "Resetting…";
    try {
      await window.SchoolsSeed.reseed();
      hint.textContent = "Done — school list reset to presets.";
    } catch (_) {
      hint.textContent = "Couldn't reset the school list.";
    }
    renderSchools();
  }

  // ============ DASHBOARD ============
  function daysBetween(fromISO, toISO) {
    const a = new Date(fromISO + "T00:00:00");
    const b = new Date(toISO + "T00:00:00");
    return Math.round((b - a) / 86400000);
  }
  async function renderDashboard() {
    const today = todayISO();
    const g = $("dash-greeting");
    if (g) {
      const h = new Date().getHours();
      const part = h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
      const who = resolveActiveStudent(await EduStore.getStudents(), await EduStore.getActiveStudentId());
      const nm = who && who.name ? ", " + who.name : "";
      g.textContent = part + nm + "! Ready to learn today? 🌟";
    }
    // Next-exam countdown from the soonest future school exam date.
    const schools = await EduStore.getSchools();
    const upcoming = schools
      .filter((s) => s.examDate && s.examDate >= today)
      .sort((a, b) => (a.examDate < b.examDate ? -1 : 1));
    const cd = $("dash-countdown");
    if (upcoming.length) {
      const n = daysBetween(today, upcoming[0].examDate);
      cd.innerHTML = '<div class="stat-num">' + n + '</div><div class="stat-label">days to ' +
        esc(upcoming[0].name) + " exam</div>";
    } else {
      cd.innerHTML = '<div class="stat-num">—</div><div class="stat-label">no upcoming exam date set</div>';
    }

    // Study streak: consecutive days ending today with ≥1 logged entry.
    const entries = await EduStore.getEntries();
    const dates = new Set(entries.map((e) => e.date));
    let streak = 0;
    let cur = new Date(today + "T00:00:00");
    while (dates.has(cur.toISOString().slice(0, 10))) {
      streak++;
      cur.setDate(cur.getDate() - 1);
    }
    $("dash-streak").innerHTML = '<div class="stat-num">' + streak +
      '</div><div class="stat-label">day streak</div>';

    // RAG snapshot.
    const rows = await computeReadiness();
    const rag = $("dash-rag");
    if (!rows.length) {
      rag.innerHTML = '<p class="empty">Add a school to see readiness.</p>';
    } else {
      const counts = { "rag-green": 0, "rag-amber": 0, "rag-red": 0, "rag-none": 0 };
      rows.forEach((r) => { counts[r.rag] = (counts[r.rag] || 0) + 1; });
      rag.innerHTML =
        '<div class="rag-summary">' +
        '<span class="rag rag-green">' + counts["rag-green"] + " on track</span>" +
        '<span class="rag rag-amber">' + counts["rag-amber"] + " close</span>" +
        '<span class="rag rag-red">' + counts["rag-red"] + " needs work</span>" +
        "</div>";
    }

    // Homework due today (not done).
    const hw = (await EduStore.getHomework({ done: 0 })).filter((h) => h.dueDate === today);
    const hwEl = $("dash-homework");
    if (!hw.length) {
      hwEl.innerHTML = '<p class="empty">Nothing due today. 🎉</p>';
    } else {
      hwEl.innerHTML = hw.map((h) =>
        '<div class="dash-line">' + esc(h.title) +
        (h.subject ? ' <span class="chip">' + esc(SUBJECT_LABEL[h.subject] || h.subject) + "</span>" : "") +
        "</div>").join("");
    }

    // Recent reading + mocks (last 3 each).
    const reading = (await EduStore.getReading()).slice(0, 3);
    const mocks = (await EduStore.getMocks()).slice(0, 3);
    const rec = $("dash-recent");
    let html = "";
    if (reading.length) {
      html += '<div class="dash-subhead">📚 Reading</div>' + reading.map((r) =>
        '<div class="dash-line">' + esc(r.title) + " · " + esc(r.date) + "</div>").join("");
    }
    if (mocks.length) {
      html += '<div class="dash-subhead">📝 Mocks</div>' + mocks.map((m) =>
        '<div class="dash-line">' + esc(SUBJECT_LABEL[m.subject] || m.subject) +
        (m.scorePct != null ? " · " + m.scorePct + "%" : "") + " · " + esc(m.date) + "</div>").join("");
    }
    rec.innerHTML = html || '<p class="empty">No reading or mocks logged yet.</p>';
  }

  // ============ HOMEWORK ============
  async function submitHomework(e) {
    e.preventDefault();
    const title = $("h-title").value.trim();
    if (!title) return;
    await EduStore.addHomework({
      title: title,
      subject: $("h-subject").value,
      dueDate: $("h-due").value || "",
      difficulty: normDifficulty($("h-difficulty").value),
      notes: $("h-notes").value.trim(),
    });
    $("homework-form").reset();
    renderHomework();
  }
  function hwRowHTML(h) {
    const subj = h.subject ? '<span class="chip">' + esc(SUBJECT_LABEL[h.subject] || h.subject) + "</span>" : "";
    const diff = h.difficulty ? '<span class="entry-diff diff-' + esc(h.difficulty) + '">' + esc(DIFFICULTY_LABEL[h.difficulty] || h.difficulty) + "</span>" : "";
    const due = h.dueDate ? '<span class="entry-date">due ' + esc(h.dueDate) + "</span>" : "";
    return '<div class="hw-body"><label class="hw-check"><input type="checkbox"' + (h.done ? " checked" : "") + " /></label>" +
      '<div class="hw-main"><div class="hw-top' + (h.done ? " hw-done" : "") + '">' + esc(h.title) + "</div>" +
      '<div class="hw-meta">' + due + subj + diff + "</div>" +
      (h.notes ? '<p class="entry-note">' + esc(h.notes) + "</p>" : "") + "</div>" +
      '<button class="entry-del" aria-label="Delete">🗑</button></div>';
  }
  function makeHwRow(h) {
    const row = document.createElement("div");
    row.className = "hw-row" + (h.done ? " hw-row-done" : "");
    row.innerHTML = hwRowHTML(h);
    row.querySelector('input[type="checkbox"]').addEventListener("change", async (ev) => {
      const done = ev.target.checked ? 1 : 0;
      await EduStore.updateHomework(h.id, { done: done, doneAt: done ? Date.now() : null });
      renderHomework();
    });
    row.querySelector(".entry-del").addEventListener("click", async () => {
      if (!confirm("Delete this homework?")) return;
      await EduStore.deleteHomework(h.id);
      renderHomework();
    });
    return row;
  }
  async function renderHomework() {
    const list = $("homework-list");
    const all = await EduStore.getHomework();
    if (!all.length) {
      list.innerHTML = '<p class="empty">No homework yet. Add a task above.</p>';
      return;
    }
    const today = todayISO();
    const overdue = all.filter((h) => !h.done && h.dueDate && h.dueDate < today);
    const due = all.filter((h) => !h.done && (!h.dueDate || h.dueDate >= today));
    const done = all.filter((h) => h.done);
    list.innerHTML = "";
    const section = (label, rows, cls) => {
      if (!rows.length) return;
      const head = document.createElement("h2");
      head.className = "section-heading" + (cls ? " " + cls : "");
      head.textContent = label + " (" + rows.length + ")";
      list.appendChild(head);
      rows.forEach((h) => list.appendChild(makeHwRow(h)));
    };
    section("Overdue", overdue, "hw-overdue");
    section("To do", due);
    section("Done", done);
  }

  // ============ READING ============
  async function submitReading(e) {
    e.preventDefault();
    const title = $("r-title").value.trim();
    if (!title) return;
    await EduStore.addReading({
      title: title,
      author: $("r-author").value.trim(),
      date: $("r-date").value || todayISO(),
      minutes: $("r-minutes").value === "" ? null : Number($("r-minutes").value),
      pages: $("r-pages").value === "" ? null : Number($("r-pages").value),
      note: $("r-note").value.trim(),
    });
    $("reading-form").reset();
    $("r-date").value = todayISO();
    renderReading();
  }
  async function renderReading() {
    const totals = $("reading-totals");
    const list = $("reading-list");
    const all = await EduStore.getReading();
    // This-week minutes (last 7 days) + distinct book count.
    const weekAgo = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
    const weekMin = all.filter((r) => r.date >= weekAgo)
      .reduce((a, r) => a + (r.minutes || 0), 0);
    const books = new Set(all.map((r) => (r.title || "").toLowerCase())).size;
    totals.innerHTML =
      '<div class="totals"><div class="stat-tile"><div class="stat-num">' + weekMin +
      '</div><div class="stat-label">minutes this week</div></div>' +
      '<div class="stat-tile"><div class="stat-num">' + books +
      '</div><div class="stat-label">books logged</div></div></div>';
    if (!all.length) {
      list.innerHTML = '<p class="empty">No reading logged yet.</p>';
      return;
    }
    list.innerHTML = "";
    all.forEach((r) => {
      const row = document.createElement("div");
      row.className = "entry-row";
      const meta = [
        r.author ? esc(r.author) : "",
        r.minutes != null ? r.minutes + " min" : "",
        r.pages != null ? r.pages + " pp" : "",
      ].filter(Boolean).join(" · ");
      row.innerHTML =
        '<div class="entry-body"><div class="entry-top">' +
        '<span class="entry-subj">' + esc(r.title) + "</span>" +
        '<span class="entry-date">' + esc(r.date) + "</span></div>" +
        (meta ? '<p class="entry-topic">' + meta + "</p>" : "") +
        (r.note ? '<p class="entry-note">' + esc(r.note) + "</p>" : "") + "</div>" +
        '<button class="entry-del" aria-label="Delete">🗑</button>';
      row.querySelector(".entry-del").addEventListener("click", async () => {
        if (!confirm("Delete this reading entry?")) return;
        await EduStore.deleteReading(r.id);
        renderReading();
      });
      list.appendChild(row);
    });
  }

  // ============ MOCK PAPERS ============
  function updateMockPct() {
    const raw = $("m-raw").value, max = $("m-max").value;
    const pct = raw !== "" && max !== "" && Number(max) > 0
      ? Math.round((Number(raw) / Number(max)) * 100) : null;
    $("mock-pct").textContent = pct == null ? "—" : pct + "%";
  }
  async function submitMock(e) {
    e.preventDefault();
    const raw = $("m-raw").value, max = $("m-max").value;
    const pct = raw !== "" && max !== "" && Number(max) > 0
      ? Math.round((Number(raw) / Number(max)) * 100) : null;
    let blobId = null;
    const file = $("m-image").files[0];
    if (file) {
      try { blobId = await EduStore.putBlob(await compressImage(file), "image/jpeg"); }
      catch (_) { blobId = null; }
    }
    await EduStore.addMocks({
      subject: $("m-subject").value,
      date: $("m-date").value || todayISO(),
      paperName: $("m-paper").value.trim(),
      source: $("m-source").value.trim(),
      scoreRaw: raw === "" ? null : Number(raw),
      scoreMax: max === "" ? null : Number(max),
      scorePct: pct,
      minutes: $("m-minutes").value === "" ? null : Number($("m-minutes").value),
      difficulty: normDifficulty($("m-difficulty").value),
      schoolId: $("m-school").value || null,
      blobId: blobId,
      note: $("m-note").value.trim(),
    });
    $("mock-form").reset();
    $("m-date").value = todayISO();
    updateMockPct();
    renderMocks();
  }
  async function renderMocks() {
    revokeURLs();
    // Populate the "Target school" picker (for tagging a mock to a school).
    const schoolSel = $("m-school");
    if (schoolSel) {
      const schools = await EduStore.getSchools();
      const cur = schoolSel.value;
      schoolSel.innerHTML = '<option value="">— none —</option>' +
        schools.map((s) => '<option value="' + esc(s.id) + '">' + esc(s.name) + "</option>").join("");
      schoolSel.value = cur;
    }
    const list = $("mock-list");
    const all = await EduStore.getMocks();
    if (!all.length) {
      list.innerHTML = '<p class="empty">No mock papers logged yet.</p>';
      return;
    }
    list.innerHTML = "";
    for (const m of all) {
      const row = document.createElement("div");
      row.className = "entry-row";
      let thumb = '<div class="thumb"></div>';
      if (m.blobId) {
        const b = await EduStore.getBlob(m.blobId);
        if (b && b.blob) thumb = '<img class="thumb" src="' + trackURL(URL.createObjectURL(b.blob)) + '" alt="mock" />';
      }
      const badge = m.scorePct == null ? "" :
        '<span class="score-badge">' + (m.scoreRaw != null && m.scoreMax != null ? m.scoreRaw + "/" + m.scoreMax + " · " : "") + m.scorePct + "%</span>";
      const diffChip = m.difficulty ?
        '<span class="entry-diff diff-' + esc(m.difficulty) + '">' + esc(DIFFICULTY_LABEL[m.difficulty] || m.difficulty) + "</span>" : "";
      const paper = [m.paperName, m.source].filter(Boolean).map(esc).join(" · ");
      const mins = m.minutes != null ? '<p class="entry-note">' + m.minutes + " min taken</p>" : "";
      row.innerHTML =
        thumb +
        '<div class="entry-body"><div class="entry-top">' +
        '<span class="entry-subj">' + esc(SUBJECT_LABEL[m.subject] || m.subject) + "</span>" +
        '<span class="entry-date">' + esc(m.date) + "</span>" + badge + diffChip + "</div>" +
        (paper ? '<p class="entry-topic">' + paper + "</p>" : "") +
        mins +
        (m.note ? '<p class="entry-note">' + esc(m.note) + "</p>" : "") + "</div>" +
        '<button class="entry-del" aria-label="Delete">🗑</button>';
      row.querySelector(".entry-del").addEventListener("click", async () => {
        if (!confirm("Delete this mock?")) return;
        await EduStore.deleteMocks(m.id);
        renderMocks();
      });
      list.appendChild(row);
    }
  }

  // ============ GAP TO TARGET ============
  // Map a neutral gap status onto an existing RAG colour + a display label.
  function gapStatusMeta(status) {
    const map = {
      building: { cls: "rag-amber", text: "Building" },
      "getting there": { cls: "rag-amber", text: "Getting there" },
      meeting: { cls: "rag-green", text: "Meeting" },
      exceeding: { cls: "rag-green", text: "Exceeding" },
    };
    return map[status] || { cls: "rag-none", text: "—" };
  }
  function gapChip(status) {
    const m = gapStatusMeta(status);
    return '<span class="gap-status ' + m.cls + '">' + m.text + "</span>";
  }
  // Recent score-improvement rate per week, used to project pacing to the exam.
  function gapDeltaPerWeek(hwRows) {
    const withScore = accuracyComplexityTrend(hwRows).filter((p) => p.scorePct != null);
    if (withScore.length < 2) return 0;
    const first = withScore[0], last = withScore[withScore.length - 1];
    const weeks = Math.max(1 / 7, ((last.t || 0) - (first.t || 0)) / (7 * 86400000));
    return (last.scorePct - first.scorePct) / weeks;
  }

  async function renderGapToTarget() {
    const today = todayISO();
    const schools = await EduStore.getSchools();
    // One shared countdown: soonest future exam date across all schools.
    const upcoming = schools
      .filter((s) => s.examDate && s.examDate >= today)
      .sort((a, b) => (a.examDate < b.examDate ? -1 : 1));
    const cd = $("gap-countdown");
    let daysRemaining = null;
    if (cd) {
      if (upcoming.length) {
        daysRemaining = daysBetween(today, upcoming[0].examDate);
        cd.innerHTML = '<div class="stat-num">' + daysRemaining + '</div><div class="stat-label">days to ' +
          esc(upcoming[0].name) + " exam</div>";
      } else {
        cd.innerHTML = '<div class="stat-num">—</div><div class="stat-label">no upcoming exam date set</div>';
      }
    }
    const wrap = $("gap-cards");
    if (!wrap) return;
    if (!schools.length) {
      wrap.innerHTML = '<p class="empty">Add a school first, then upload its mock papers to set a target. 🌱</p>';
      return;
    }
    const hwRows = await EduStore.getAnalyses({ source: "worksheet" });
    const deltaPerWeek = gapDeltaPerWeek(hwRows);
    const parts = [];
    for (const s of schools) {
      const mockRows = await EduStore.getAnalyses({ source: "mock", schoolId: s.id });
      const profile = mockTargetProfile(mockRows);
      let body;
      if (!profile) {
        body = '<p class="empty">Upload this school\'s mock paper to set its target. 🌱</p>';
      } else {
        // Prefer a parent-set pass mark, then the mock average, then the cut-off.
        const passMark = (s.gapPassMark != null && s.gapPassMark !== "") ? Number(s.gapPassMark)
          : (profile.passMark != null ? profile.passMark : latestCutoff(s));
        const prof = Object.assign({}, profile, { passMark: passMark });
        const gap = gapToTarget(hwRows, prof, {});
        const mockBySubj = groupBySubject(mockRows);
        const hwBySubj = groupBySubject(hwRows);
        const bySubject = {};
        Object.keys(mockBySubj).forEach((subj) => {
          const sp = mockTargetProfile(mockBySubj[subj]);
          if (!sp) return;
          const pm = (s.gapPassMark != null && s.gapPassMark !== "") ? Number(s.gapPassMark)
            : (sp.passMark != null ? sp.passMark : latestCutoff(s));
          bySubject[subj] = { profile: Object.assign({}, sp, { passMark: pm }), homeworkRows: hwBySubj[subj] || [] };
        });
        const breakdown = schoolLevelBreakdown(bySubject);
        body = renderLevelHeader(breakdown) + renderGapBody(gap, prof, s, daysRemaining, deltaPerWeek);
      }
      parts.push(
        '<div class="card gap-card"><div class="gap-card-head"><h3>' + esc(s.name) + "</h3></div>" +
        body + "</div>"
      );
    }
    wrap.innerHTML = parts.join("");
  }

  // ---- Levels (0–10) header — DOM string builders over schoolLevelBreakdown ----
  function levelPct(n) { return n == null ? 0 : Math.max(0, Math.min(100, (n / 10) * 100)); }
  function levelMeter(current, target) {
    return '<div class="lvl-meter"><div class="lvl-meter-fill" style="width:' + levelPct(current) + '%"></div>' +
      (target != null ? '<div class="lvl-meter-target" style="left:' + levelPct(target) + '%"></div>' : "") + "</div>";
  }
  function renderLevelHeader(breakdown) {
    if (!breakdown || !breakdown.subjects.length) return "";
    const o = breakdown.overall;
    const cur = o.current == null ? "—" : o.current;
    const tgt = o.target == null ? "—" : o.target;
    const chip = (o.enoughData && o.status) ? gapChip(o.status) : "";
    const note = o.enoughData ? "" : '<div class="lvl-note">Scan a few worksheets per subject to see levels build. 🌱</div>';
    const head = '<div class="lvl-head"><div class="lvl-head-top"><span class="lvl-head-title">Level ' + cur +
      ' <span class="lvl-arrow">→</span> target ' + tgt + "</span>" + chip + "</div>" + levelMeter(o.current, o.target) + note + "</div>";
    const rows = breakdown.subjects.map((r) => {
      const rc = r.current == null ? "—" : r.current, rt = r.target == null ? "—" : r.target;
      const rchip = (r.enoughData && r.status) ? gapChip(r.status) : "";
      return '<div class="lvl-row"><div class="lvl-row-head"><span class="lvl-row-subject">' + esc(r.subject) +
        '</span><span class="lvl-row-val">' + rc + " → " + rt + "</span>" + rchip + "</div>" + levelMeter(r.current, r.target) + "</div>";
    }).join("");
    return '<div class="lvl-block">' + head + '<div class="lvl-rows">' + rows + "</div></div>";
  }

  // Build the inner blocks for one school's gap card.
  function renderGapBody(gap, prof, school, daysRemaining, deltaPerWeek) {
    if (!gap) return '<p class="empty">Upload this school\'s mock paper to set its target. 🌱</p>';
    if (!gap.enoughData) {
      return '<p class="empty">Scan a few more worksheets to see the gap build. 🌱</p>';
    }
    const cx = gap.complexity, acc = gap.accuracy, tp = gap.topics;
    const overall = gap.overallStatus
      ? '<div class="gap-overall">Overall: ' + gapChip(gap.overallStatus) + "</div>" : "";
    // Complexity block.
    const cxLine = '<div class="gap-dim"><span class="gap-dim-label">Complexity</span>' +
      '<span class="gap-dim-val">recent ' + (cx.recent == null ? "—" : cx.recent) +
      " vs target " + prof.complexityBand.mid + "</span>" + (cx.status ? gapChip(cx.status) : "") + "</div>";
    // Topics block.
    const topicBits = [];
    if (tp.met.length) topicBits.push("on target: " + tp.met.map(esc).join(", "));
    if (tp.weak.length) topicBits.push("building: " + tp.weak.map(esc).join(", "));
    if (tp.missing.length) topicBits.push("not yet seen: " + tp.missing.map(esc).join(", "));
    const topicLine = '<div class="gap-dim"><span class="gap-dim-label">Topics</span>' +
      '<span class="gap-dim-val">' + (topicBits.length ? topicBits.join(" · ") : "—") + "</span></div>";
    // Accuracy block.
    const accLine = '<div class="gap-dim"><span class="gap-dim-label">Accuracy</span>' +
      '<span class="gap-dim-val">recent ' + (acc.recent == null ? "—" : acc.recent + "%") +
      " vs pass " + (acc.passMark == null ? "—" : acc.passMark + "%") + "</span>" +
      (acc.status ? gapChip(acc.status) : "") + "</div>";
    // Pacing line (only when there's an exam date to pace towards).
    let pacingLine = "";
    if (daysRemaining != null && school.examDate) {
      const remaining = (acc.gap != null && acc.gap < 0) ? -acc.gap : 0;
      const pace = pacingStatus({ gap: remaining, daysRemaining: daysRemaining, deltaPerWeek: deltaPerWeek });
      pacingLine = '<div class="gap-pacing"><span class="gap-status ' +
        (pace.onPace ? "rag-green" : "rag-amber") + '">' + esc(pace.label) + "</span>" +
        '<span class="gap-pacing-detail">' + esc(pace.detail) + "</span></div>";
    }
    return overall + cxLine + topicLine + accLine + pacingLine;
  }

  // ============ CALENDAR ============
  const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"];
  let calYear = new Date().getFullYear();
  let calMonth = new Date().getMonth(); // 0-11
  let calSelected = null;

  // 42-cell grid (6 weeks, Mon-first). Leading/trailing blanks are null.
  function buildMonthGrid(y, m) {
    const first = new Date(y, m, 1);
    const lead = (first.getDay() + 6) % 7; // convert Sun-first(0) to Mon-first(0)
    const daysIn = new Date(y, m + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < lead; i++) cells.push(null);
    for (let d = 1; d <= daysIn; d++) cells.push(d);
    while (cells.length < 42) cells.push(null);
    return cells;
  }

  // Merge all dated items for a given month into { "yyyy-mm-dd": [ {type,label} ] }.
  async function collectCalendarItems(y, m) {
    const mm = String(m + 1).padStart(2, "0");
    const prefix = y + "-" + mm;
    const map = {};
    const add = (date, type, label) => {
      if (!date || date.slice(0, 7) !== prefix) return;
      (map[date] = map[date] || []).push({ type, label });
    };
    (await EduStore.getSchools()).forEach((s) => {
      add(s.examDate, "exam", s.name + " exam");
      add(s.resultsDate, "results", s.name + " results");
    });
    (await EduStore.getHomework()).forEach((h) => add(h.dueDate, "homework", h.title));
    (await EduStore.getMocks()).forEach((m2) => add(m2.date, "mock", (SUBJECT_LABEL[m2.subject] || m2.subject) + " mock"));
    (await EduStore.getEvents()).forEach((ev) => add(ev.date, ev.type || "custom", ev.title));
    return map;
  }

  async function renderCalendar() {
    $("cal-title").textContent = MONTH_NAMES[calMonth] + " " + calYear;
    const cells = buildMonthGrid(calYear, calMonth);
    const items = await collectCalendarItems(calYear, calMonth);
    const today = todayISO();
    const mm = String(calMonth + 1).padStart(2, "0");
    const grid = $("cal-grid");
    grid.innerHTML = "";
    ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].forEach((d) => {
      const h = document.createElement("div");
      h.className = "cal-dow";
      h.textContent = d;
      grid.appendChild(h);
    });
    cells.forEach((d) => {
      const cell = document.createElement("div");
      if (d == null) { cell.className = "cal-cell cal-empty"; grid.appendChild(cell); return; }
      const date = calYear + "-" + mm + "-" + String(d).padStart(2, "0");
      cell.className = "cal-cell";
      if (date === today) cell.classList.add("cal-today");
      if (date === calSelected) cell.classList.add("cal-selected");
      const dayItems = items[date] || [];
      const dots = dayItems.slice(0, 4).map((it) =>
        '<span class="cal-dot cal-dot-' + esc(it.type) + '"></span>').join("");
      cell.innerHTML = '<span class="cal-num">' + d + "</span><span class=\"cal-dots\">" + dots + "</span>";
      cell.addEventListener("click", () => { calSelected = date; renderCalendar(); });
      grid.appendChild(cell);
    });

    const detail = $("cal-day-detail");
    if (!calSelected || calSelected.slice(0, 7) !== calYear + "-" + mm) {
      detail.innerHTML = '<p class="hint">Tap a day to see what\'s on.</p>';
    } else {
      const list = items[calSelected] || [];
      detail.innerHTML = "<h2>" + esc(calSelected) + "</h2>" +
        (list.length
          ? list.map((it) => '<div class="dash-line"><span class="cal-dot cal-dot-' + esc(it.type) +
              '"></span> ' + esc(it.label) + "</div>").join("")
          : '<p class="empty">Nothing on this day.</p>');
    }
  }
  function calShift(delta) {
    calMonth += delta;
    if (calMonth < 0) { calMonth = 11; calYear--; }
    else if (calMonth > 11) { calMonth = 0; calYear++; }
    renderCalendar();
  }

  // ============ AI COACH ============
  function enhancedAiEnabled(value) {
    return value === true || value === "true";
  }
  async function prepareCoach() {
    var saved = await EduStore.getMeta("coach.audience");
    coachAudience = (saved === "child") ? "child" : "parent";
    coachCloudOn = enhancedAiEnabled(await EduStore.getMeta("analyzer.enhancedAi.enabled"));
    var box = $("coach-consent");
    if (box) box.checked = false;
    applyCoachMode();
    if (coachAudience === "child") await renderKidCoachTips();
  }
  function applyCoachMode() {
    var kid = coachAudience === "child";
    document.querySelectorAll("#coach-mode button").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-aud") === coachAudience);
    });
    var tips = $("coach-kid-tips");
    if (tips) tips.hidden = !kid;
    var hint = $("coach-hint");
    if (hint) hint.textContent = kid
      ? "Your friendly coach with fun next steps. The games work offline. A cheer needs Enhanced AI and a tick each time."
      : "Study advice from recent progress. Enhanced AI must be on, and you tick a box each time a summary is sent.";
    var row = $("coach-consent-row");
    if (row) row.classList.toggle("hidden", !coachCloudOn);
    var box = $("coach-consent");
    var run = $("coach-run");
    if (run) {
      run.textContent = kid ? "✨ Get a cheer" : "Get advice";
      run.disabled = !coachCloudOn || !(box && box.checked === true);
    }
    var status = $("coach-status");
    if (!status) return;
    if (!coachCloudOn) {
      status.textContent = "Cloud AI is off. Turn on Enhanced AI in Settings to send a progress summary. On-device tips stay on this device.";
      return;
    }
    if (!navigator.onLine && !kid) status.textContent = "You're offline — connect to the internet to get advice.";
    else status.textContent = "";
  }
  async function renderKidCoachTips() {
    var box = $("coach-kid-tips");
    if (!box) return;
    var vocab = await loadVocabMastery();
    var ninja = await loadNinjaMastery();
    var spell = await loadSpellMastery();
    var focus = await focusSubject();
    var summary = kidMasterySummary(vocab.map, ninja.map, spell.map,
      { vocab: VOCAB_MASTER_AT, ninja: NINJA_MASTER_AT, spell: SPELL_MASTER_AT });
    // Cross-signal: link the child's curiosity + recent reading into the tips.
    var topicLabels = Object.fromEntries(CUR_TOPICS.map(function (t) { return [t.key, t.label]; }));
    var interests = kidInterests(await EduStore.getCuriosity(), topicLabels, SUBJECT_LABEL);
    var recentBook = (await EduStore.getReading())[0];
    var bookTitle = (recentBook && recentBook.title) || "";
    var steps = kidNextSteps(focus, summary, PLAY_GAMES, 3, interests.topSubject);
    box.innerHTML = "";
    // A friendly spark line connecting a real interest/book, when one exists.
    var spark = kidSparkLine(interests.topTopics[0] || "", bookTitle);
    if (spark) {
      var sparkEl = document.createElement("div");
      sparkEl.className = "coach-kid-spark";
      sparkEl.textContent = spark;
      box.appendChild(sparkEl);
    }
    var head = document.createElement("div");
    head.className = "coach-kid-head";
    head.textContent = focus ? focusPhrase(focus.label) : "🌟 Your next adventures";
    box.appendChild(head);
    steps.forEach(function (s) {
      var g = PLAY_GAMES.find(function (x) { return x.title === s.gameTitle; });
      var card = document.createElement("div");
      card.className = "coach-kid-card";
      card.innerHTML =
        '<div class="ck-ico">' + s.icon + "</div>" +
        '<div class="ck-line">' + esc(s.line) + "</div>";
      var btn = document.createElement("button");
      btn.className = "btn-primary";
      btn.textContent = "▶ Play";
      var launcher = GAME_LAUNCHERS[s.gameTitle];
      btn.addEventListener("click", function () {
        return launcher ? launcher(g) :
          openModal(s.gameTitle,
            "<p>" + esc((g && g.skillsText) || "") + "</p>" +
            '<p class="hint">This game will be available soon. Check back after the next update!</p>');
      });
      card.appendChild(btn);
      box.appendChild(card);
    });
  }
  async function buildCoachSnapshot() {
    // Per-subject recent averages (any level) + best-available band.
    const subjects = [];
    for (const s of SUBJECTS) {
      const r = await subjectRecentAvg(s, 0);
      if (r != null) subjects.push({ subject: SUBJECT_LABEL[s], recentAvg: Math.round(r.avg) });
    }
    // Per-school readiness rows (already derived, no raw data).
    const rows = await computeReadiness();
    const schools = rows.map((r) => ({ name: r.name, status: r.label, detail: r.detail }));
    // Reading + mock summaries.
    const reading = await EduStore.getReading();
    const weekAgo = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
    const weekMinutes = reading.filter((r) => r.date >= weekAgo).reduce((a, r) => a + (r.minutes || 0), 0);
    const books = new Set(reading.map((r) => (r.title || "").toLowerCase())).size;
    const mocks = (await EduStore.getMocks()).slice(0, 5).map((m) => ({
      subject: SUBJECT_LABEL[m.subject] || m.subject, pct: m.scorePct, date: m.date,
    }));
    // Whole-child signals: curiosity interests, project reflections, game mastery.
    // Only derived/taxonomy labels leave the device — no raw spark text or notes.
    const topicLabels = Object.fromEntries(CUR_TOPICS.map((t) => [t.key, t.label]));
    const curiosityRows = await EduStore.getCuriosity();
    const ints = kidInterests(curiosityRows, topicLabels, SUBJECT_LABEL);
    const interests = {
      topics: ints.topTopics,
      favouriteSubject: ints.topSubject ? (SUBJECT_LABEL[ints.topSubject] || ints.topSubject) : null,
      favouriteKind: ints.favouriteKind,
      total: ints.total,
    };
    const projSummary = kidProjectsSummary(await EduStore.getProjects());
    const projects = {
      recentCount: projSummary.recentCount,
      topSkills: projSummary.topSkills,
      avgEnjoyment: projSummary.avgEnjoyment,
      latest: projSummary.latest,
    };
    const mSummary = kidMasterySummary(
      (await loadVocabMastery()).map, (await loadNinjaMastery()).map, (await loadSpellMastery()).map,
      { vocab: VOCAB_MASTER_AT, ninja: NINJA_MASTER_AT, spell: SPELL_MASTER_AT });
    const games = {
      vocabMastered: mSummary.vocab.mastered, vocabPractising: mSummary.vocab.practising,
      mathsMastered: mSummary.ninja.mastered, mathsPractising: mSummary.ninja.practising,
      spellingMastered: mSummary.spell.mastered, spellingPractising: mSummary.spell.practising,
    };
    return { subjects, schools, reading: { weekMinutes, books }, mocks, interests, projects, games };
  }
  const AI_SIGN_IN_ERROR = "Sign in is required. Open Settings, use Family Sync to sign in, then try again.";

  async function aiAuthHeaders() {
    let token = null;
    try {
      if (window.EduSync && typeof EduSync.getAccessToken === "function") {
        token = await EduSync.getAccessToken();
      }
    } catch (_) { token = null; }
    if (!token) {
      const err = new Error(AI_SIGN_IN_ERROR);
      err.code = "auth";
      throw err;
    }
    return { "Content-Type": "application/json", Authorization: "Bearer " + token };
  }

  async function runCoach() {
    const status = $("coach-status");
    const out = $("coach-output");
    const enabled = await EduStore.getMeta("analyzer.enhancedAi.enabled");
    if (!enhancedAiEnabled(enabled)) {
      status.textContent = "Enhanced AI is turned off. You can turn it on in Settings.";
      return;
    }
    const consent = $("coach-consent");
    if (!consent || consent.checked !== true) {
      status.textContent = "Please confirm the consent box to use the AI coach.";
      return;
    }
    if (!navigator.onLine) {
      status.textContent = "You're offline — connect to the internet to get advice.";
      return;
    }
    status.innerHTML = '<span class="spinner"></span> Thinking…';
    out.innerHTML = "";
    $("coach-run").disabled = true;
    try {
      const snapshot = await buildCoachSnapshot();
      const payload = (coachAudience === "child")
        ? { snapshot: snapshot, audience: "child" }
        : { snapshot: snapshot };
      const res = await fetch("/api/coach", {
        method: "POST",
        headers: await aiAuthHeaders(),
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
      status.textContent = "";
      out.textContent = (coachAudience === "child")
        ? softenSummary(data.advice || "") || "You're doing great — keep playing and practising! 🌟"
        : (data.advice || "No advice returned.");
    } catch (err) {
      status.textContent = (err && err.code === "auth") ? err.message : ("Couldn't get advice: " + err.message);
    } finally {
      const held = status.textContent;
      if (consent) consent.checked = false;
      applyCoachMode();
      if (held) status.textContent = held;
    }
  }

  // __COACHKID_START__
  // Pure, DOM/storage-free helpers for the child coach. Callers pass plain data
  // (mastery maps already loaded, focus already resolved, games list) so this
  // block can be sliced out and unit-tested standalone. NO EduStore/DOM access.
  // Positive-only phrasing; MUST NOT emit any deficit/ability word.
  var KID_CHEERS = [
    "You're doing brilliantly — keep it up! 🌟",
    "Every round makes your brain stronger! 💪",
    "Look how far you've come — amazing! 🚀",
  ];
  // Per-game count of mastered vs still-practising items from a { [k]:{seen,correct} }
  // map and a master-at threshold. masterAts = { vocab, ninja, spell }.
  function kidMasterySummary(vocabMap, ninjaMap, spellMap, masterAts) {
    masterAts = masterAts || {};
    function tally(map, at) {
      map = map || {}; at = at || 1;
      var mastered = 0, practising = 0;
      for (var k in map) {
        if (!Object.prototype.hasOwnProperty.call(map, k)) continue;
        var c = (map[k] && map[k].correct) || 0;
        if (c >= at) mastered++; else practising++;
      }
      return { mastered: mastered, practising: practising };
    }
    return {
      vocab: tally(vocabMap, masterAts.vocab),
      ninja: tally(ninjaMap, masterAts.ninja),
      spell: tally(spellMap, masterAts.spell),
    };
  }
  // Map a game's skillSubject → the mastery bucket key it draws from.
  function kidGameBucket(skillSubject) {
    if (skillSubject === "vr") return "vocab";      // Vocabulary Quest
    if (skillSubject === "maths") return "ninja";   // Number Ninja
    if (skillSubject === "english") return "spell"; // Spelling Wizard
    return null;                                     // no mastery signal yet
  }
  // Summarise a child's curiosity signals into interests. rows are curiosity
  // records ({ author, kind, topic, subject }); topicLabels maps a topic key →
  // display label, subjectLabels maps an 11+ subject key → display label. Only
  // the child's own sparks count. Returns:
  //   { topTopics: [label], topSubject: subjectKey|null, favouriteKind, total }
  // topSubject is the RAW 11+ subject key so it can match game.skillSubject.
  function kidInterests(rows, topicLabels, subjectLabels) {
    topicLabels = topicLabels || {}; subjectLabels = subjectLabels || {};
    var child = (rows || []).filter(function (r) { return (r.author || "child") !== "parent"; });
    var topicCounts = {}, subjectCounts = {}, kindCounts = {};
    child.forEach(function (r) {
      if (r.topic) topicCounts[r.topic] = (topicCounts[r.topic] || 0) + 1;
      if (r.subject) subjectCounts[r.subject] = (subjectCounts[r.subject] || 0) + 1;
      if (r.kind) kindCounts[r.kind] = (kindCounts[r.kind] || 0) + 1;
    });
    function topKeys(counts) {
      return Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
    }
    var topTopics = topKeys(topicCounts).slice(0, 3)
      .map(function (k) { return topicLabels[k] || k; });
    var subjKeys = topKeys(subjectCounts);
    var favKind = topKeys(kindCounts)[0] || null;
    return {
      topTopics: topTopics,
      topSubject: subjKeys[0] || null,
      favouriteKind: favKind,
      total: child.length,
    };
  }
  // Summarise Play & Create projects. nowMs lets callers keep this pure/testable.
  // Returns { recentCount, topSkills:[str], avgEnjoyment:number|null, latest:[{name,category}] }.
  function kidProjectsSummary(projects, nowMs) {
    projects = projects || [];
    nowMs = nowMs || Date.now();
    var cutoff = nowMs - 30 * 86400000;
    var recentCount = 0, skillCounts = {}, enjSum = 0, enjN = 0;
    projects.forEach(function (p) {
      if ((p.createdAt || 0) >= cutoff) recentCount++;
      (p.skills || []).forEach(function (s) { if (s) skillCounts[s] = (skillCounts[s] || 0) + 1; });
      if (typeof p.enjoyment === "number") { enjSum += p.enjoyment; enjN++; }
    });
    var topSkills = Object.keys(skillCounts)
      .sort(function (a, b) { return skillCounts[b] - skillCounts[a]; }).slice(0, 3);
    var latest = projects.slice(0, 2).map(function (p) {
      return { name: p.name, category: p.category };
    });
    return {
      recentCount: recentCount,
      topSkills: topSkills,
      avgEnjoyment: enjN ? Math.round(enjSum / enjN) : null,
      latest: latest,
    };
  }
  // Ordered, positive, game-linked suggestions. Prioritise the focus subject's
  // game, then a game matching the child's top interest subject, then games with
  // the most "practising" items. cap defaults to 3. focus = { subject } | null.
  // interestSubject = raw 11+ subject key from kidInterests().topSubject | null.
  // Returns [{ gameTitle, icon, line }].
  function kidNextSteps(focus, summary, games, cap, interestSubject) {
    cap = cap || 3;
    summary = summary || {};
    var scored = (games || []).map(function (g) {
      var bucket = kidGameBucket(g.skillSubject);
      var practising = bucket && summary[bucket] ? summary[bucket].practising : 0;
      var isFocus = !!(focus && g.skillSubject === focus.subject);
      var isInterest = !isFocus && !!(interestSubject && g.skillSubject === interestSubject);
      var score = (isFocus ? 1000 : 0) + (isInterest ? 500 : 0) + practising;
      return { g: g, score: score, isFocus: isFocus, isInterest: isInterest };
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    var out = [];
    for (var i = 0; i < scored.length && out.length < cap; i++) {
      var g = scored[i].g;
      var line;
      if (scored[i].isFocus) line = "Time for an adventure — try a round of " + g.title + " " + g.icon;
      else if (scored[i].isInterest) line = "This one matches what you love — try a round of " + g.title + " " + g.icon;
      else line = "Try a round of " + g.title + " " + g.icon;
      out.push({ gameTitle: g.title, icon: g.icon, line: line });
    }
    return out;
  }
  // Friendly opening that links a spark back to the child. topicLabel comes from a
  // FIXED taxonomy (safe); bookTitle is free text and MUST be escaped by the caller
  // before it reaches the DOM. Returns "" when there is nothing to connect.
  function kidSparkLine(topicLabel, bookTitle) {
    if (topicLabel && bookTitle)
      return "You've been wondering about " + topicLabel + " and reading “" + bookTitle + "” — here's an adventure! 🌟";
    if (topicLabel)
      return "You've been wondering about " + topicLabel + " — here's an adventure! 🌟";
    if (bookTitle)
      return "Loved reading “" + bookTitle + "”? Here's your next adventure! 🌟";
    return "";
  }
  function kidCheer(rng) {
    rng = rng || Math.random;
    return KID_CHEERS[Math.floor(rng() * KID_CHEERS.length)];
  }
  // __COACHKID_END__

  // ============ PLAY & CREATE ============
  const PLAY_GAMES = [
    { title: "Vocabulary Quest",      icon: "📖", difficulty: "Easy",   minutes: 10, skillSubject: "vr",             skillsText: "Builds the vocabulary that powers verbal reasoning." },
    { title: "Number Ninja",          icon: "🥷", difficulty: "Medium", minutes: 8,  skillSubject: "maths",          skillsText: "Mental maths across +, −, ×, ÷, BODMAS and negatives." },
    { title: "Pattern Detective",     icon: "🧩", difficulty: "Medium", minutes: 12, skillSubject: "nvr",            skillsText: "Spot sequences and shapes — core non-verbal reasoning." },
    { title: "Spelling Wizard",       icon: "🔤", difficulty: "Easy",   minutes: 8,  skillSubject: "english",        skillsText: "Tricky spellings, one spell at a time." },
    { title: "Reading Treasure Hunt", icon: "🗺️", difficulty: "Hard",   minutes: 15, skillSubject: "english",        skillsText: "Comprehension clues hidden in a story." },
    { title: "Grammar Challenge",     icon: "✍️", difficulty: "Medium", minutes: 10, skillSubject: "creativeWriting", skillsText: "Punctuation and sentence power-ups for great writing." },
  ];
  const CREATE_CATEGORIES = [
    { title: "Roblox Studio",       icon: "🟥", description: "Design your own game world.",     tool: "Roblox Studio" },
    { title: "Scratch",            icon: "🐱", description: "Snap blocks together to code.",   tool: "Scratch" },
    { title: "Coding Projects",     icon: "💻", description: "Build an app or website idea.",   tool: "Code" },
    { title: "Story Writing",       icon: "📚", description: "Write and illustrate a story.",   tool: "Writing" },
    { title: "Art & Crafts",        icon: "🎨", description: "Make something with your hands.",  tool: "Art" },
    { title: "Science Experiments", icon: "🔬", description: "Try a safe home experiment.",     tool: "Science" },
  ];

  // Vocabulary Quest word bank (11+ level). A word's own definition is the correct
  // answer; distractors are drawn from OTHER words' definitions, so every option is
  // a real, plausible meaning. Definitions are unique so a distractor never matches
  // the answer. Self-contained for easy extraction/testing.
  const VOCAB_WORDS = [
    { word: "abundant",     definition: "existing in very large quantities; plentiful" },
    { word: "brisk",        definition: "quick, active and energetic" },
    { word: "candid",       definition: "honest and direct in what you say" },
    { word: "diligent",     definition: "showing careful and steady hard work" },
    { word: "elated",       definition: "extremely happy and excited" },
    { word: "feeble",       definition: "lacking strength; weak" },
    { word: "gracious",     definition: "kind, polite and pleasant to others" },
    { word: "hostile",      definition: "unfriendly and ready to argue or fight" },
    { word: "immense",      definition: "extremely large in size or amount" },
    { word: "jovial",       definition: "cheerful and full of good humour" },
    { word: "keen",         definition: "very eager or enthusiastic" },
    { word: "lenient",      definition: "gentle and not strict when punishing" },
    { word: "meagre",       definition: "very small in amount; not enough" },
    { word: "novel",        definition: "new, original and different" },
    { word: "obscure",      definition: "not well known or hard to understand" },
    { word: "placid",       definition: "calm and peaceful, not easily upset" },
    { word: "quaint",       definition: "attractively old-fashioned or unusual" },
    { word: "reluctant",    definition: "unwilling and hesitant to do something" },
    { word: "scarce",       definition: "hard to find because there is very little" },
    { word: "timid",        definition: "shy and easily frightened" },
    { word: "utter",        definition: "complete or total, without exception" },
    { word: "vivid",        definition: "very bright, clear and lifelike" },
    { word: "wary",         definition: "careful and cautious about danger" },
    { word: "zealous",      definition: "showing great energy and passion for a cause" },
    // Harder 11+ words — stretch vocabulary for stronger readers.
    { word: "benevolent",   definition: "kind and wanting to help other people" },
    { word: "cascade",      definition: "a small waterfall, or something falling in stages" },
    { word: "conspicuous",  definition: "very easy to see or notice; standing out" },
    { word: "deteriorate",  definition: "to become gradually worse in quality" },
    { word: "eloquent",     definition: "able to speak or write clearly and persuasively" },
    { word: "formidable",   definition: "very powerful and causing fear or respect" },
    { word: "gregarious",   definition: "enjoying the company of other people; sociable" },
    { word: "impeccable",   definition: "perfect, with no faults or mistakes" },
    { word: "meticulous",   definition: "very careful about every small detail" },
    { word: "nonchalant",   definition: "calm and relaxed, not showing worry" },
    { word: "obstinate",    definition: "stubborn and refusing to change your mind" },
    { word: "perpetual",    definition: "never ending; continuing all the time" },
    { word: "resilient",    definition: "able to recover quickly after difficulty" },
    { word: "scrupulous",   definition: "very honest and careful to do what is right" },
    { word: "tenacious",    definition: "holding on firmly and not giving up" },
    { word: "venerable",    definition: "respected because of great age or wisdom" },
    { word: "voracious",    definition: "wanting large amounts of food or something else" },
  ];

  // Spelling Wizard word bank (11+ level). `word` is the target spelling (the child
  // rebuilds it from shuffled letter tiles); `hint` is a short meaning shown as a
  // clue and read aloud. Words are chosen for commonly-misspelled or tricky patterns
  // (silent letters, double letters, -ough/-tion/-ei-). Self-contained for testing.
  const SPELL_WORDS = [
    { word: "necessary",    hint: "needed; something you must have" },
    { word: "separate",     hint: "to keep or move apart" },
    { word: "definitely",   hint: "without any doubt; for certain" },
    { word: "beautiful",    hint: "very pleasing to look at" },
    { word: "rhythm",       hint: "a regular repeated pattern of sound or movement" },
    { word: "occasion",     hint: "a special or particular event" },
    { word: "embarrass",    hint: "to make someone feel awkward or ashamed" },
    { word: "government",   hint: "the group of people who run a country" },
    { word: "privilege",    hint: "a special right given to a person or group" },
    { word: "conscience",   hint: "your inner sense of right and wrong" },
    { word: "mischievous",  hint: "playfully causing trouble" },
    { word: "possession",   hint: "something that you own" },
    { word: "definite",     hint: "clear and certain, with no doubt" },
    { word: "acquire",      hint: "to get or gain something" },
    { word: "immediately",  hint: "at once, without any delay" },
    { word: "parliament",   hint: "the group that makes a country's laws" },
    { word: "vegetable",    hint: "a plant grown to be eaten, like a carrot" },
    { word: "temperature",  hint: "how hot or cold something is" },
    { word: "environment",  hint: "the natural world around us" },
    { word: "committee",    hint: "a small group chosen to make decisions" },
    { word: "restaurant",   hint: "a place where you buy and eat meals" },
    { word: "guarantee",    hint: "a firm promise that something will happen" },
    { word: "knowledge",    hint: "the facts and information you have learned" },
    { word: "neighbour",    hint: "a person who lives next to or near you" },
    { word: "surprise",     hint: "an unexpected event or feeling" },
    { word: "believe",      hint: "to think that something is true" },
    { word: "friend",       hint: "a person you like and trust" },
    { word: "island",       hint: "land with water all around it" },
    { word: "science",      hint: "the study of the natural world through tests" },
    { word: "weird",        hint: "strange or unusual" },
  ];

  // Each real game maps its PLAY_GAMES title to a launcher; others fall back to the
  // "coming soon" placeholder. Function declarations are hoisted, so order is fine.
  const GAME_LAUNCHERS = { "Vocabulary Quest": openVocabQuest, "Spelling Wizard": openSpellWizard, "Number Ninja": openNumberNinja };

  // ---- focus quest (encouraging framing — NEVER "weakest subject") ----
  // Internally we still find the lowest recent average (reusing subjectRecentAvg,
  // the same pipeline as Progress/Readiness), but the CHILD only ever sees
  // adventurous, positive phrasing. Returns { subject, label } or null when there
  // is no scored data yet.
  async function focusSubject() {
    let worst = null;
    for (const s of SUBJECTS) {
      const r = await subjectRecentAvg(s, 0);
      if (r == null) continue;
      if (worst == null || r.avg < worst.avg) {
        worst = { subject: s, label: SUBJECT_LABEL[s] };
      }
    }
    return worst;
  }

  // Encouraging, kid-safe phrases. `{s}` is replaced with the subject label.
  // NOTE: no negative words ("weak", "worst", "bad") anywhere.
  const FOCUS_PHRASES = [
    "🎯 Your focus this week",
    "🚀 Ready to strengthen {s}?",
    "🗺️ Your next skill quest",
    "✨ {s} could use a little boost",
    "🌟 Recommended adventure",
  ];
  // Session-stable pick: the phrase index is chosen once per page load and cached
  // on window, so re-renders within a session don't reshuffle the wording.
  function focusPhrase(subjectLabel) {
    if (window.__focusPhraseIdx == null) {
      window.__focusPhraseIdx = Math.floor(Math.random() * FOCUS_PHRASES.length);
    }
    return FOCUS_PHRASES[window.__focusPhraseIdx].replace("{s}", subjectLabel || "this skill");
  }

  async function renderPlayCreate() {
    // ---- PLAY ----
    const focus = await focusSubject();
    const focusText = focus ? focusPhrase(focus.label) : "";
    const playGrid = $("pc-play-grid");
    playGrid.innerHTML = "";
    PLAY_GAMES.forEach((g) => {
      const isFocus = focus && g.skillSubject === focus.subject;
      const skillLabel = SUBJECT_LABEL[g.skillSubject] || g.skillSubject;
      const card = document.createElement("div");
      card.className = "pc-card";
      card.innerHTML =
        '<div class="pc-ico">' + g.icon + "</div>" +
        '<div class="pc-title">' + esc(g.title) + "</div>" +
        '<div class="pc-meta">' + esc(g.difficulty) + " · " + g.minutes + " min</div>" +
        '<div class="pc-tags">' +
        (isFocus
          ? '<span class="chip pc-focus">' + esc(focusText) + "</span>"
          : '<span class="chip">' + esc(skillLabel) + "</span>") +
        "</div>";
      const btn = document.createElement("button");
      btn.className = "btn-primary";
      btn.textContent = "▶ Play";
      const launcher = GAME_LAUNCHERS[g.title];
      btn.addEventListener("click", () =>
        launcher ? launcher(g) :
        openModal(g.title,
          "<p>" + esc(g.skillsText) + "</p>" +
          '<p class="hint">This game will be available soon. Check back after the next update!</p>'));
      card.appendChild(btn);
      playGrid.appendChild(card);
    });

    // ---- CREATE ----
    const createGrid = $("pc-create-grid");
    createGrid.innerHTML = "";
    CREATE_CATEGORIES.forEach((c) => {
      const card = document.createElement("div");
      card.className = "pc-card";
      card.innerHTML =
        '<div class="pc-ico">' + c.icon + "</div>" +
        '<div class="pc-title">' + esc(c.title) + "</div>" +
        '<div class="pc-meta">' + esc(c.description) + "</div>";
      const btn = document.createElement("button");
      btn.className = "btn-primary";
      btn.textContent = "✎ Start a project";
      btn.addEventListener("click", () => openStartProject(c));
      card.appendChild(btn);
      createGrid.appendChild(card);
    });

    // ---- MY PROJECTS ----
    await renderProjects();
  }

  // CREATE "start" modal: a tiny form that creates a real in-app project.
  function openStartProject(category) {
    const html =
      '<form id="project-form">' +
      '<div class="field"><label for="p-name">Project name</label>' +
      '<input id="p-name" value="' + esc(category.title + " project") + '" /></div>' +
      '<div class="field"><label for="p-skills">Skills (comma separated, optional)</label>' +
      '<input id="p-skills" placeholder="e.g. coding, design" /></div>' +
      '<div class="form-actions"><button type="submit" class="btn-primary">Create</button></div>' +
      "</form>";
    openModal("Start: " + category.title, html);
    $("project-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = $("p-name").value.trim() || category.title + " project";
      const skills = $("p-skills").value.split(",").map((s) => s.trim()).filter(Boolean);
      const now = Date.now();
      await EduStore.addProject({
        name: name, category: category.title, tool: category.tool,
        status: "in_progress", skills: skills, note: "",
        // Reflection + self-ratings start empty; captured later via "Reflect".
        reflection: { proudOf: "", challenge: "", nextStep: "" },
        confidence: null, enjoyment: null,
        createdAt: now, updatedAt: now,
      });
      closeModal();
      renderPlayCreate();
    });
  }

  // My Projects list — mirrors renderReading's list+delete pattern exactly.
  async function renderProjects() {
    const list = $("pc-projects");
    const projects = await EduStore.getProjects(); // already sorted updatedAt desc
    if (!projects.length) {
      list.innerHTML = '<p class="empty">No projects yet — pick something in Create above and start building! 🚀</p>';
      return;
    }
    list.innerHTML = "";
    projects.forEach((r) => {
      const done = r.status === "completed";
      const statusCls = done ? "pc-status-done" : "pc-status-progress";
      const statusText = done ? "✓ Completed" : "● In Progress";
      const updated = new Date(r.updatedAt || r.createdAt || Date.now()).toISOString().slice(0, 10);
      const skills = (r.skills || []).map((s) => '<span class="chip">' + esc(s) + "</span>").join("");
      // Show a gentle indicator once the child has reflected on the project.
      const ref = r.reflection || {};
      const hasReflected = !!(ref.proudOf || ref.challenge || ref.nextStep) ||
        r.confidence != null || r.enjoyment != null;
      const reflectChip = hasReflected ? '<span class="chip pc-reflected">📝 Reflected</span>' : "";
      const row = document.createElement("div");
      row.className = "pc-card pc-project";
      row.innerHTML =
        '<div class="pc-title">' + esc(r.name) + "</div>" +
        '<div class="pc-meta">' + esc(r.category) + (r.tool ? " · " + esc(r.tool) : "") + "</div>" +
        '<div class="pc-tags"><span class="pc-status ' + statusCls + '">' + statusText + "</span>" + reflectChip + skills + "</div>" +
        '<div class="pc-meta">Updated ' + esc(updated) + "</div>";
      // Status chip toggles status in place.
      row.querySelector(".pc-status").addEventListener("click", async () => {
        await EduStore.updateProject(r.id, { status: done ? "in_progress" : "completed" });
        renderPlayCreate();
      });
      const actions = document.createElement("div");
      actions.className = "form-actions";
      const open = document.createElement("button");
      open.className = "btn-secondary";
      open.textContent = "Open";
      open.addEventListener("click", () => openProjectDetail(r));
      // Dedicated "Reflect" button (per the reflection requirement).
      const reflect = document.createElement("button");
      reflect.className = "btn-secondary";
      reflect.textContent = "📝 Reflect";
      reflect.addEventListener("click", () => openProjectReflect(r));
      const del = document.createElement("button");
      del.className = "entry-del";
      del.setAttribute("aria-label", "Delete");
      del.textContent = "🗑";
      del.addEventListener("click", async () => {
        if (!confirm("Delete this project?")) return;
        await EduStore.deleteProject(r.id);
        renderPlayCreate();
      });
      actions.appendChild(open);
      actions.appendChild(reflect);
      actions.appendChild(del);
      row.appendChild(actions);
      list.appendChild(row);
    });
  }

  // Project detail modal: mark complete/reopen + add a skill + view reflection.
  function openProjectDetail(r) {
    const done = r.status === "completed";
    const skills = (r.skills || []).map((s) => '<span class="chip">' + esc(s) + "</span>").join("")
      || '<span class="hint">No skills tagged yet.</span>';
    // Read-only summary of any captured reflection (edited via the Reflect button).
    const ref = r.reflection || {};
    const rating = (v) => (v == null ? "—" : "⭐".repeat(v));
    let reflectionBlock = "";
    if (ref.proudOf || ref.challenge || ref.nextStep || r.confidence != null || r.enjoyment != null) {
      reflectionBlock =
        '<div class="pc-reflect-summary">' +
        (ref.proudOf ? '<p><strong>Proud of:</strong> ' + esc(ref.proudOf) + "</p>" : "") +
        (ref.challenge ? '<p><strong>Was difficult:</strong> ' + esc(ref.challenge) + "</p>" : "") +
        (ref.nextStep ? '<p><strong>Will try next:</strong> ' + esc(ref.nextStep) + "</p>" : "") +
        '<p class="pc-meta">Confidence: ' + rating(r.confidence) + " · Enjoyment: " + rating(r.enjoyment) + "</p>" +
        "</div>";
    }
    const html =
      '<div class="pc-meta">' + esc(r.category) + (r.tool ? " · " + esc(r.tool) : "") + "</div>" +
      '<div class="pc-tags">' + skills + "</div>" +
      reflectionBlock +
      '<div class="field"><label for="p-add-skill">Add a skill</label>' +
      '<input id="p-add-skill" placeholder="e.g. animation" /></div>' +
      '<div class="form-actions">' +
      '<button type="button" id="p-toggle" class="btn-primary">' + (done ? "Reopen" : "Mark complete") + "</button>" +
      '<button type="button" id="p-reflect-btn" class="btn-secondary">📝 Reflect</button>' +
      '<button type="button" id="p-add-skill-btn" class="btn-secondary">Add skill</button>' +
      "</div>";
    openModal(r.name, html);
    $("p-toggle").addEventListener("click", async () => {
      await EduStore.updateProject(r.id, { status: done ? "in_progress" : "completed" });
      closeModal();
      renderPlayCreate();
    });
    $("p-reflect-btn").addEventListener("click", () => openProjectReflect(r));
    $("p-add-skill-btn").addEventListener("click", async () => {
      const v = $("p-add-skill").value.trim();
      if (!v) return;
      await EduStore.updateProject(r.id, { skills: (r.skills || []).concat([v]) });
      closeModal();
      renderPlayCreate();
    });
  }

  // Reflection modal (dedicated "Reflect" flow). Captures the three qualitative
  // prompts + two 1..5 self-ratings. All fields optional; kid-friendly wording.
  function openProjectReflect(r) {
    const ref = r.reflection || {};
    const sel = (v, n) => 'value="' + n + '"' + (v === n ? " selected" : "");
    const ratingSelect = (id, label, cur) =>
      '<div class="field"><label for="' + id + '">' + label + "</label>" +
      '<select id="' + id + '">' +
      '<option value="" ' + (cur == null ? "selected" : "") + ">—</option>" +
      "<option " + sel(cur, 1) + ">1</option><option " + sel(cur, 2) + ">2</option>" +
      "<option " + sel(cur, 3) + ">3</option><option " + sel(cur, 4) + ">4</option>" +
      "<option " + sel(cur, 5) + ">5</option></select></div>";
    const html =
      '<form id="reflect-form">' +
      '<div class="field"><label for="r-proud">What are you proud of? 🌟</label>' +
      '<textarea id="r-proud" rows="2">' + esc(ref.proudOf || "") + "</textarea></div>" +
      '<div class="field"><label for="r-challenge">What was difficult? 🤔</label>' +
      '<textarea id="r-challenge" rows="2">' + esc(ref.challenge || "") + "</textarea></div>" +
      '<div class="field"><label for="r-next">What will you try next? 🚀</label>' +
      '<textarea id="r-next" rows="2">' + esc(ref.nextStep || "") + "</textarea></div>" +
      ratingSelect("r-confidence", "How confident do you feel? (1–5)", r.confidence) +
      ratingSelect("r-enjoyment", "How much did you enjoy it? (1–5)", r.enjoyment) +
      '<div class="form-actions"><button type="submit" class="btn-primary">Save reflection</button></div>' +
      "</form>";
    openModal("Reflect: " + r.name, html);
    const numOrNull = (v) => (v === "" ? null : Number(v));
    $("reflect-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      await EduStore.updateProject(r.id, {
        reflection: {
          proudOf: $("r-proud").value.trim(),
          challenge: $("r-challenge").value.trim(),
          nextStep: $("r-next").value.trim(),
        },
        confidence: numOrNull($("r-confidence").value),
        enjoyment: numOrNull($("r-enjoyment").value),
      });
      closeModal();
      renderPlayCreate();
    });
  }

  // ---- reusable modal (no existing dialog component; mirrors drawer a11y) ----
  // opts.large opens a big, near-fullscreen dialog (used for games); default off.
  function openModal(title, bodyHTML, opts) {
    opts = opts || {};
    const m = $("modal");
    $("modal-title").textContent = title;
    $("modal-body").innerHTML = bodyHTML;
    m.classList.toggle("modal-game", !!opts.large);
    m.classList.remove("hidden");
    m.setAttribute("aria-hidden", "false");
    $("modal-close").focus();
  }
  function closeModal() {
    const m = $("modal");
    if (!m) return;
    m.classList.add("hidden");
    m.classList.remove("modal-game");
    m.setAttribute("aria-hidden", "true");
  }

  // ---- child profiles (picker + header pill) ----
  // Paint the header pill with the active child's initial, colour and name.
  async function renderProfileAffordance() {
    const students = await EduStore.getStudents();
    const activeId = await EduStore.getActiveStudentId();
    const s = resolveActiveStudent(students, activeId);
    const av = $("profile-avatar"), nm = $("profile-name");
    if (av) { av.textContent = studentInitial(s); av.style.background = studentColor(s || {}); }
    if (nm) nm.textContent = s ? s.name : "";
  }
  // Re-scope the whole UI to the newly-selected child.
  async function onStudentChanged() {
    await renderProfileAffordance();
    if (VIEW_RENDER[currentView]) VIEW_RENDER[currentView]();
  }
  // The "Who's practising?" modal: switch, add, rename, delete.
  async function openProfilePicker() {
    const students = sortStudents(await EduStore.getStudents());
    const activeId = await EduStore.getActiveStudentId();
    let rows = students.map((s) => {
      const active = s.id === activeId ? " profile-row-active" : "";
      return (
        '<div class="profile-row' + active + '" data-id="' + esc(s.id) + '">' +
          '<span class="profile-avatar" style="background:' + studentColor(s) + '">' + esc(studentInitial(s)) + '</span>' +
          '<button type="button" class="profile-row-pick" data-act="pick" data-id="' + esc(s.id) + '">' + esc(s.name) + '</button>' +
          '<button type="button" class="profile-row-btn" data-act="rename" data-id="' + esc(s.id) + '" aria-label="Rename">✏️</button>' +
          '<button type="button" class="profile-row-btn" data-act="delete" data-id="' + esc(s.id) + '" aria-label="Remove">✕</button>' +
        '</div>'
      );
    }).join("");
    const body =
      '<div id="profile-picker">' +
        '<div class="profile-list">' + rows + '</div>' +
        '<div class="profile-add">' +
          '<input type="text" id="profile-new-name" placeholder="New child\u2019s name" maxlength="40" />' +
          '<button type="button" class="btn-primary" data-act="add">+ Add child</button>' +
        '</div>' +
        '<p class="profile-msg" id="profile-msg" hidden></p>' +
      '</div>';
    openModal("Who\u2019s practising?", body);
    const msg = (t) => { const el = $("profile-msg"); if (el) { el.textContent = t; el.hidden = !t; } };
    $("profile-picker").addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-act]");
      if (!btn) return;
      const act = btn.getAttribute("data-act");
      const id = btn.getAttribute("data-id");
      if (act === "pick") {
        await EduStore.setActiveStudentId(id);
        closeModal();
        await onStudentChanged();
      } else if (act === "add") {
        const name = ($("profile-new-name").value || "").trim();
        if (!name) { msg("Type a name first."); return; }
        const rec = await EduStore.addStudent({ name: name });
        await EduStore.setActiveStudentId(rec.id);
        closeModal();
        await onStudentChanged();
        openProfilePicker();
      } else if (act === "rename") {
        const cur = students.find((s) => s.id === id);
        const next = window.prompt("Rename child", cur ? cur.name : "");
        if (next == null) return;
        const trimmed = next.trim();
        if (!trimmed) { msg("Name can\u2019t be empty."); return; }
        await EduStore.updateStudent(id, { name: trimmed });
        await renderProfileAffordance();
        openProfilePicker();
      } else if (act === "delete") {
        const cur = students.find((s) => s.id === id);
        if (!window.confirm("Remove " + (cur ? cur.name : "this child") + "? Their worksheets stay saved but hidden.")) return;
        try {
          await EduStore.deleteStudent(id);
          await onStudentChanged();
          openProfilePicker();
        } catch (err) { msg(err && err.message ? err.message : "Couldn\u2019t remove."); }
      }
    });
  }

  // ---- Vocabulary Quest game ----
  const VOCAB_QUIZ_LEN = 8;  // questions per round
  const VOCAB_MASTER_AT = 2; // correct answers before a word counts as "mastered"

  // Fisher–Yates shuffle returning a NEW array (pure given rng).
  function shuffleArr(arr, rng) {
    rng = rng || Math.random;
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  // Weight a word for selection from its mastery record { seen, correct }.
  // Unseen/struggling words get the highest weight; each correct answer lowers it,
  // and once mastered (VOCAB_MASTER_AT correct) the weight drops sharply but never
  // to zero, so mastered words still resurface occasionally for review. Weights are
  // deliberately far apart so a large pool of mastered words can't crowd out the
  // few un-mastered ones.
  function vocabWeight(rec) {
    const correct = (rec && rec.correct) || 0;
    if (correct >= VOCAB_MASTER_AT) return 0.15;   // mastered: rare review only
    return 12 - correct * 4;                        // 12 (new) → 8 (1 correct)
  }

  // Choose `count` words to quiz, favouring un-mastered words via weighted random
  // sampling without replacement. Pure given rng, so it's unit-testable. `mastery`
  // maps word → { seen, correct }; missing entries are treated as brand new.
  function pickVocabWords(words, mastery, count, rng) {
    rng = rng || Math.random;
    mastery = mastery || {};
    const pool = words.slice();
    const n = Math.min(Math.max(count, 0), pool.length);
    const chosen = [];
    for (let k = 0; k < n; k++) {
      let total = 0;
      for (const w of pool) total += vocabWeight(mastery[w.word]);
      let r = rng() * total;
      let idx = 0;
      for (let i = 0; i < pool.length; i++) {
        r -= vocabWeight(mastery[pool[i].word]);
        if (r <= 0) { idx = i; break; }
      }
      chosen.push(pool.splice(idx, 1)[0]);
    }
    return chosen;
  }

  // Build a shuffled quiz: `count` questions, each with the word, its correct
  // definition, and 3 distractor definitions from other words. When `mastery` is
  // given, words are chosen with mastery weighting; otherwise a plain shuffle is
  // used. Pure given rng, so it can be unit-tested deterministically.
  function buildVocabQuiz(words, count, rng, mastery) {
    rng = rng || Math.random;
    const pool = mastery
      ? pickVocabWords(words, mastery, count, rng)
      : shuffleArr(words, rng).slice(0, Math.min(count, words.length));
    const questions = [];
    for (let i = 0; i < pool.length; i++) {
      const w = pool[i];
      const distractors = shuffleArr(words.filter((x) => x.word !== w.word), rng)
        .slice(0, 3).map((x) => x.definition);
      questions.push({
        word: w.word,
        answer: w.definition,
        options: shuffleArr([w.definition].concat(distractors), rng),
      });
    }
    return questions;
  }

  // Per-student mastery lives in meta so it persists across rounds/devices via
  // backup. Shape: { [word]: { seen, correct } }. Missing = brand-new word.
  async function loadVocabMastery() {
    const sid = await EduStore.getActiveStudentId();
    const map = await EduStore.getMeta("vocabMastery." + sid);
    return { key: "vocabMastery." + sid, map: map || {} };
  }

  async function openVocabQuest(game) {
    const { key: masteryKey, map: mastery } = await loadVocabMastery();
    const quiz = buildVocabQuiz(VOCAB_WORDS, VOCAB_QUIZ_LEN, Math.random, mastery);
    let idx = 0, score = 0, answered = false;
    openModal(game.title, '<div id="vq"></div>', { large: true });
    renderQuestion();

    function renderQuestion() {
      answered = false;
      const q = quiz[idx];
      const optsHTML = q.options.map((opt, i) =>
        '<button type="button" class="vq-option" data-i="' + i + '">' + esc(opt) + "</button>").join("");
      $("vq").innerHTML =
        '<div class="vq-progress">Question ' + (idx + 1) + " of " + quiz.length + " · Score " + score + "</div>" +
        '<div class="vq-word" tabindex="-1">' + esc(q.word) + "</div>" +
        '<p class="hint">What does this word mean?</p>' +
        '<div class="vq-options">' + optsHTML + "</div>" +
        '<button type="button" id="vq-idk" class="vq-idk">🤔 I don\'t know</button>' +
        '<div class="vq-feedback" id="vq-feedback"></div>' +
        '<div class="form-actions"><button type="button" id="vq-next" class="btn-primary" disabled>Next</button></div>';
      $("vq").querySelectorAll(".vq-option").forEach((b) =>
        b.addEventListener("click", () => choose(parseInt(b.dataset.i, 10))));
      $("vq-idk").addEventListener("click", () => choose(-1));
      $("vq-next").addEventListener("click", next);
      // Park focus on the (non-interactive) prompt so re-rendering the next
      // question can't leave keyboard focus on an answer option, which would
      // highlight a row the user never hovered.
      $("vq").querySelector(".vq-word").focus();
    }

    // i is the chosen option index, or -1 for "I don't know".
    function choose(i) {
      if (answered) return;
      answered = true;
      const q = quiz[idx];
      const dontKnow = i === -1;
      const correct = !dontKnow && q.options[i] === q.answer;
      if (correct) score++;
      // Record this word's outcome so future rounds show mastered words less.
      // "I don't know" counts as seen-but-not-correct, same as a wrong answer.
      const rec = mastery[q.word] || { seen: 0, correct: 0 };
      rec.seen++;
      if (correct) rec.correct++;
      mastery[q.word] = rec;
      EduStore.setMeta(masteryKey, mastery);
      $("vq").querySelectorAll(".vq-option").forEach((b) => {
        const opt = q.options[parseInt(b.dataset.i, 10)];
        b.disabled = true;
        if (opt === q.answer) b.classList.add("vq-correct");
        else if (parseInt(b.dataset.i, 10) === i) b.classList.add("vq-wrong");
      });
      $("vq-idk").disabled = true;
      const fb = $("vq-feedback");
      fb.textContent = correct ? "✓ Correct!"
        : dontKnow ? "That's okay! It means: " + q.answer
        : "✗ It means: " + q.answer;
      fb.className = "vq-feedback " + (correct ? "vq-fb-ok" : "vq-fb-no");
      const nextBtn = $("vq-next");
      nextBtn.disabled = false;
      nextBtn.textContent = idx === quiz.length - 1 ? "See results" : "Next";
      if (correct) {
        // Auto-advance on a correct answer so the child keeps flowing, after a
        // brief pause to see the green feedback. Wrong answers still wait for a
        // tap so they can read the correct meaning. The idx guard makes the
        // timer a no-op if the question already changed (manual Next / closed).
        const at = idx;
        setTimeout(() => { if (at === idx && answered) next(); }, 800);
      } else {
        nextBtn.focus();
      }
    }

    function next() {
      if (idx < quiz.length - 1) { idx++; renderQuestion(); }
      else renderResults();
    }

    function renderResults() {
      const pct = Math.round((score / quiz.length) * 100);
      const msg = pct >= 80 ? "Amazing work! 🌟"
        : pct >= 50 ? "Great effort — keep going! 💪"
        : "Good try — practice makes perfect! 🌱";
      $("vq").innerHTML =
        '<div class="vq-result"><div class="vq-score">' + score + " / " + quiz.length + "</div>" +
        '<div class="vq-pct">' + pct + "%</div><p>" + msg + "</p></div>" +
        '<div class="form-actions">' +
        '<button type="button" id="vq-again" class="btn-primary">Play again</button>' +
        '<button type="button" id="vq-log" class="btn-secondary">Save to progress</button></div>';
      $("vq-again").addEventListener("click", () => openVocabQuest(game));
      $("vq-log").addEventListener("click", async () => {
        $("vq-log").disabled = true;
        await EduStore.addEntry({
          date: todayISO(), subject: "vr", topic: "Vocabulary Quest", difficulty: "",
          scoreRaw: score, scoreMax: quiz.length, scorePct: pct,
          note: "Played Vocabulary Quest", blobId: null,
        });
        // Close the dialog automatically once the round is saved.
        closeModal();
      });
    }
  }

  // ---- Number Ninja game (mental arithmetic, 11+ level) ----
  // Mixed-operation mental maths: addition, subtraction, multiplication (as
  // reasoning — e.g. 23 × 4 — NOT a times-tables drill), division, order of
  // operations (BODMAS) and negative numbers. Questions are GENERATED, not a
  // hand-authored bank, so there is endless variety. Mastery is tracked per
  // CATEGORY (not per question) so weak operations resurface more often. The
  // generator is pure given an rng, so it is unit-testable like Vocab Quest.
  const NINJA_ROUND_LEN = 10; // questions per round
  const NINJA_MASTER_AT = 6;  // correct-in-category before it counts as "mastered"

  // The six categories. `label` is shown on the results breakdown. Order is stable.
  const NINJA_CATS = ["add", "subtract", "multiply", "divide", "bodmas", "negatives"];
  const NINJA_CAT_LABEL = {
    add: "Addition", subtract: "Subtraction", multiply: "Multiplying",
    divide: "Division", bodmas: "Order of operations", negatives: "Negative numbers",
  };

  // Integer in [lo, hi] inclusive from the rng (pure given rng).
  function ninjaInt(rng, lo, hi) { return lo + Math.floor(rng() * (hi - lo + 1)); }

  // Weight a category from its mastery record { seen, correct }: brand-new /
  // struggling categories weigh most; each correct answer lowers it; once mastered
  // the weight drops sharply but never to zero (mirrors vocabWeight). Keeps weak
  // operations appearing more often without ever silencing mastered ones.
  function ninjaWeight(rec) {
    const correct = (rec && rec.correct) || 0;
    if (correct >= NINJA_MASTER_AT) return 0.4;
    return 10 - correct * 1.4; // 10 (new) → ~2.6 (5 correct)
  }

  // Weighted pick of a category key (pure given rng).
  function pickNinjaCat(mastery, rng) {
    mastery = mastery || {};
    let total = 0;
    for (const c of NINJA_CATS) total += ninjaWeight(mastery[c]);
    let r = rng() * total;
    for (const c of NINJA_CATS) { r -= ninjaWeight(mastery[c]); if (r <= 0) return c; }
    return NINJA_CATS[NINJA_CATS.length - 1];
  }

  // Build a single question for a category: { cat, prompt, answer, options[4] }.
  // Multiplication uses a 2-digit × 1-digit shape (reasoning, not table recall);
  // division is exact (whole-number answer); BODMAS covers × / + − precedence;
  // negatives cover subtraction that crosses zero. Distractors are near-misses so
  // options are plausible. Pure given rng.
  function buildNinjaQuestion(cat, rng) {
    let a, b, c, prompt, answer;
    switch (cat) {
      case "add":
        a = ninjaInt(rng, 25, 199); b = ninjaInt(rng, 25, 199);
        prompt = a + " + " + b; answer = a + b; break;
      case "subtract":
        a = ninjaInt(rng, 50, 199); b = ninjaInt(rng, 10, a);
        prompt = a + " − " + b; answer = a - b; break;
      case "multiply":
        a = ninjaInt(rng, 12, 39); b = ninjaInt(rng, 3, 9);
        prompt = a + " × " + b; answer = a * b; break;
      case "divide":
        b = ninjaInt(rng, 3, 12); answer = ninjaInt(rng, 3, 12); a = b * answer;
        prompt = a + " ÷ " + b; break;
      case "negatives":
        a = ninjaInt(rng, 2, 40); b = ninjaInt(rng, a + 1, a + 40);
        prompt = a + " − " + b; answer = a - b; break;
      case "bodmas":
      default:
        cat = "bodmas";
        a = ninjaInt(rng, 2, 12); b = ninjaInt(rng, 2, 9); c = ninjaInt(rng, 2, 20);
        prompt = c + " + " + a + " × " + b; answer = c + a * b; break;
    }
    return { cat: cat, prompt: prompt, answer: answer, options: ninjaOptions(answer, rng) };
  }

  // Four unique options including the answer, shuffled. Distractors are small
  // offsets around the answer (never negative-of-a-positive nonsense). Pure given rng.
  function ninjaOptions(answer, rng) {
    const set = new Set([answer]);
    const offsets = shuffleArr([-10, -2, -1, 1, 2, 3, 5, 10, 20], rng);
    let oi = 0;
    while (set.size < 4 && oi < offsets.length) { set.add(answer + offsets[oi]); oi++; }
    let extra = 1;
    while (set.size < 4) { set.add(answer + 100 + extra); extra++; }
    return shuffleArr(Array.from(set), rng);
  }

  // Build a round of `count` questions, choosing categories with mastery weighting
  // (when provided) so weak operations appear more often. Pure given rng.
  function buildNinjaRound(count, rng, mastery) {
    rng = rng || Math.random;
    const out = [];
    for (let i = 0; i < count; i++) {
      const cat = mastery ? pickNinjaCat(mastery, rng) : NINJA_CATS[ninjaInt(rng, 0, NINJA_CATS.length - 1)];
      out.push(buildNinjaQuestion(cat, rng));
    }
    return out;
  }

  // Per-student category mastery in meta (persists via backup/sync like the others).
  async function loadNinjaMastery() {
    const sid = await EduStore.getActiveStudentId();
    const map = await EduStore.getMeta("ninjaMastery." + sid);
    return { key: "ninjaMastery." + sid, map: map || {} };
  }

  async function openNumberNinja(game) {
    const { key: masteryKey, map: mastery } = await loadNinjaMastery();
    const round = buildNinjaRound(NINJA_ROUND_LEN, Math.random, mastery);
    let idx = 0, score = 0, answered = false;
    openModal(game.title, '<div id="vq"></div>', { large: true });
    renderQuestion();

    function renderQuestion() {
      answered = false;
      const q = round[idx];
      const optsHTML = q.options.map((opt, i) =>
        '<button type="button" class="vq-option" data-i="' + i + '">' + esc(String(opt)) + "</button>").join("");
      $("vq").innerHTML =
        '<div class="vq-progress">Question ' + (idx + 1) + " of " + round.length + " · Score " + score + "</div>" +
        '<div class="vq-word" tabindex="-1">' + esc(q.prompt) + "</div>" +
        '<p class="hint">' + esc(NINJA_CAT_LABEL[q.cat] || "Solve it") + " — pick the answer</p>" +
        '<div class="vq-options">' + optsHTML + "</div>" +
        '<button type="button" id="vq-idk" class="vq-idk">🤔 I don\'t know</button>' +
        '<div class="vq-feedback" id="vq-feedback"></div>' +
        '<div class="form-actions"><button type="button" id="vq-next" class="btn-primary" disabled>Next</button></div>';
      $("vq").querySelectorAll(".vq-option").forEach((b) =>
        b.addEventListener("click", () => choose(parseInt(b.dataset.i, 10))));
      $("vq-idk").addEventListener("click", () => choose(-1));
      $("vq-next").addEventListener("click", next);
      // Park focus on the (non-interactive) prompt so re-rendering the next
      // question can't leave keyboard focus on an answer option, which would
      // highlight a row the user never hovered.
      $("vq").querySelector(".vq-word").focus();
    }

    // i is the chosen option index, or -1 for "I don't know".
    function choose(i) {
      if (answered) return;
      answered = true;
      const q = round[idx];
      const dontKnow = i === -1;
      const correct = !dontKnow && q.options[i] === q.answer;
      if (correct) score++;
      // Record this category's outcome so weak operations resurface more often.
      const rec = mastery[q.cat] || { seen: 0, correct: 0 };
      rec.seen++;
      if (correct) rec.correct++;
      mastery[q.cat] = rec;
      EduStore.setMeta(masteryKey, mastery);
      $("vq").querySelectorAll(".vq-option").forEach((b) => {
        const opt = q.options[parseInt(b.dataset.i, 10)];
        b.disabled = true;
        if (opt === q.answer) b.classList.add("vq-correct");
        else if (parseInt(b.dataset.i, 10) === i) b.classList.add("vq-wrong");
      });
      $("vq-idk").disabled = true;
      const fb = $("vq-feedback");
      fb.textContent = correct ? "✓ Correct!"
        : dontKnow ? "That's okay! The answer is " + q.answer + "."
        : "✗ The answer is " + q.answer + ".";
      fb.className = "vq-feedback " + (correct ? "vq-fb-ok" : "vq-fb-no");
      const nextBtn = $("vq-next");
      nextBtn.disabled = false;
      nextBtn.textContent = idx === round.length - 1 ? "See results" : "Next";
      if (correct) {
        const at = idx;
        setTimeout(() => { if (at === idx && answered) next(); }, 800);
      } else {
        nextBtn.focus();
      }
    }

    function next() {
      if (idx < round.length - 1) { idx++; renderQuestion(); }
      else renderResults();
    }

    function renderResults() {
      const pct = Math.round((score / round.length) * 100);
      const msg = pct >= 80 ? "Amazing work! 🌟"
        : pct >= 50 ? "Great effort — keep going! 💪"
        : "Good try — practice makes perfect! 🌱";
      $("vq").innerHTML =
        '<div class="vq-result"><div class="vq-score">' + score + " / " + round.length + "</div>" +
        '<div class="vq-pct">' + pct + "%</div><p>" + msg + "</p></div>" +
        '<div class="form-actions">' +
        '<button type="button" id="vq-again" class="btn-primary">Play again</button>' +
        '<button type="button" id="vq-log" class="btn-secondary">Save to progress</button></div>';
      $("vq-again").addEventListener("click", () => openNumberNinja(game));
      $("vq-log").addEventListener("click", async () => {
        $("vq-log").disabled = true;
        await EduStore.addEntry({
          date: todayISO(), subject: "maths", topic: "Number Ninja", difficulty: "",
          scoreRaw: score, scoreMax: round.length, scorePct: pct,
          note: "Played Number Ninja", blobId: null,
        });
        closeModal();
      });
    }
  }

  // ---- Spelling Wizard game ----
  const SPELL_ROUND_LEN = 6;  // words per round
  const SPELL_MASTER_AT = 2;  // correct spellings before a word counts as "mastered"

  // Weight a word for selection from its mastery record { seen, correct }, mirroring
  // vocabWeight: new/struggling words weigh most; mastered words drop sharply but
  // never to zero so they still resurface occasionally for review.
  function spellWeight(rec) {
    const correct = (rec && rec.correct) || 0;
    if (correct >= SPELL_MASTER_AT) return 0.15;   // mastered: rare review only
    return 12 - correct * 4;                         // 12 (new) → 8 (1 correct)
  }

  // Choose `count` words to spell, favouring un-mastered words via weighted random
  // sampling without replacement. Pure given rng, so it's unit-testable. `mastery`
  // maps word → { seen, correct }; missing entries are treated as brand new.
  function pickSpellWords(words, mastery, count, rng) {
    rng = rng || Math.random;
    mastery = mastery || {};
    const pool = words.slice();
    const n = Math.min(Math.max(count, 0), pool.length);
    const chosen = [];
    for (let k = 0; k < n; k++) {
      let total = 0;
      for (const w of pool) total += spellWeight(mastery[w.word]);
      let r = rng() * total;
      let idx = 0;
      for (let i = 0; i < pool.length; i++) {
        r -= spellWeight(mastery[pool[i].word]);
        if (r <= 0) { idx = i; break; }
      }
      chosen.push(pool.splice(idx, 1)[0]);
    }
    return chosen;
  }

  // Build a round: `count` words, each with its hint and a shuffled set of letter
  // tiles (the word's own letters). When `mastery` is given, words are chosen with
  // mastery weighting; otherwise a plain shuffle is used. Pure given rng, so it can
  // be unit-tested deterministically.
  function buildSpellRound(words, count, rng, mastery) {
    rng = rng || Math.random;
    const pool = mastery
      ? pickSpellWords(words, mastery, count, rng)
      : shuffleArr(words, rng).slice(0, Math.min(count, words.length));
    return pool.map((w) => ({
      word: w.word,
      hint: w.hint,
      tiles: shuffleArr(w.word.split(""), rng),
    }));
  }

  // Per-student mastery lives in meta (same seam as vocab) so it persists across
  // rounds/devices via backup. Shape: { [word]: { seen, correct } }.
  async function loadSpellMastery() {
    const sid = await EduStore.getActiveStudentId();
    const map = await EduStore.getMeta("spellMastery." + sid);
    return { key: "spellMastery." + sid, map: map || {} };
  }

  // Speak a word aloud using the Web Speech API when available (a no-op otherwise,
  // so the game still works without audio). Kept tiny and self-contained.
  function speakWord(text) {
    try {
      if (!("speechSynthesis" in window)) return;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(String(text));
      u.rate = 0.85; u.lang = "en-GB";
      window.speechSynthesis.speak(u);
    } catch (e) { /* audio is a nice-to-have; ignore failures */ }
  }

  async function openSpellWizard(game) {
    const { key: masteryKey, map: mastery } = await loadSpellMastery();
    const round = buildSpellRound(SPELL_WORDS, SPELL_ROUND_LEN, Math.random, mastery);
    let idx = 0, score = 0, answered = false;
    let built = [];  // indices into the current question's tiles, in chosen order
    openModal(game.title, '<div id="sw"></div>', { large: true });
    renderQuestion();

    function renderQuestion() {
      answered = false;
      built = [];
      const q = round[idx];
      $("sw").innerHTML =
        '<div class="sw-progress">Word ' + (idx + 1) + " of " + round.length + " · Score " + score + "</div>" +
        '<p class="hint sw-hint" tabindex="-1">' + esc(q.hint) + "</p>" +
        '<button type="button" id="sw-hear" class="sw-hear">🔊 Hear the word</button>' +
        '<div class="sw-slots" id="sw-slots"></div>' +
        '<div class="sw-tiles" id="sw-tiles"></div>' +
        '<div class="sw-controls">' +
        '<button type="button" id="sw-back" class="btn-secondary">⌫ Undo</button>' +
        '<button type="button" id="sw-clear" class="btn-secondary">Clear</button>' +
        '<button type="button" id="sw-reveal" class="sw-reveal">Show answer</button>' +
        "</div>" +
        '<div class="sw-feedback" id="sw-feedback"></div>' +
        '<div class="form-actions"><button type="button" id="sw-next" class="btn-primary" disabled>Next</button></div>';
      $("sw-hear").addEventListener("click", () => speakWord(q.word));
      $("sw-back").addEventListener("click", undo);
      $("sw-clear").addEventListener("click", () => { built = []; if (!answered) renderTiles(); });
      $("sw-reveal").addEventListener("click", reveal);
      $("sw-next").addEventListener("click", next);
      renderTiles();
      // Park focus on the (non-interactive) hint so re-rendering the next word
      // can't leave keyboard focus on a letter tile, which would highlight a
      // tile the user never hovered.
      $("sw").querySelector(".sw-hint").focus();
      speakWord(q.word);  // say it once on load so the child hears the target
    }

    // Render the answer slots (letters placed so far) and the remaining tiles.
    function renderTiles() {
      const q = round[idx];
      const slotsEl = $("sw-slots");
      const usedByPos = built.slice();  // tile indices already placed
      slotsEl.innerHTML = q.word.split("").map((_, i) => {
        const ti = built[i];
        const ch = ti == null ? "" : q.tiles[ti];
        return '<span class="sw-slot' + (ch ? " sw-slot-filled" : "") + '">' + esc(ch) + "</span>";
      }).join("");
      $("sw-tiles").innerHTML = q.tiles.map((ch, i) => {
        const used = usedByPos.indexOf(i) >= 0;
        return '<button type="button" class="sw-tile" data-i="' + i + '"' +
          (used || answered ? " disabled" : "") + '>' + esc(ch) + "</button>";
      }).join("");
      $("sw-tiles").querySelectorAll(".sw-tile").forEach((b) =>
        b.addEventListener("click", () => place(parseInt(b.dataset.i, 10))));
      // Auto-check once every slot is filled.
      if (!answered && built.length === q.word.length) check();
    }

    function place(i) {
      if (answered) return;
      const q = round[idx];
      if (built.length >= q.word.length) return;
      if (built.indexOf(i) >= 0) return;  // tile already used
      built.push(i);
      renderTiles();
    }

    function undo() {
      if (answered) return;
      built.pop();
      renderTiles();
    }

    function spelled(q) { return built.map((ti) => q.tiles[ti]).join(""); }

    function check() {
      if (answered) return;
      answered = true;
      const q = round[idx];
      const correct = spelled(q) === q.word;
      score += correct ? 1 : 0;
      record(correct);
      finish(correct
        ? "✓ Correct!"
        : "✗ Not quite. It spells: " + q.word, correct);
      if (correct) {
        const at = idx;
        setTimeout(() => { if (at === idx && answered) next(); }, 900);
      }
    }

    // "Show answer" — reveals the spelling, counts as not-correct (seen but not
    // mastered), and waits for Next so the child can study the correct letters.
    function reveal() {
      if (answered) return;
      answered = true;
      const q = round[idx];
      built = [];
      // Fill slots with the correct spelling for study.
      $("sw-slots").innerHTML = q.word.split("").map((ch) =>
        '<span class="sw-slot sw-slot-filled sw-slot-shown">' + esc(ch) + "</span>").join("");
      record(false);
      finish("That's okay! It spells: " + q.word, false);
    }

    function record(correct) {
      const q = round[idx];
      const rec = mastery[q.word] || { seen: 0, correct: 0 };
      rec.seen++;
      if (correct) rec.correct++;
      mastery[q.word] = rec;
      EduStore.setMeta(masteryKey, mastery);
    }

    function finish(msg, correct) {
      $("sw-tiles").querySelectorAll(".sw-tile").forEach((b) => { b.disabled = true; });
      $("sw-slots").classList.add(correct ? "sw-slots-ok" : "sw-slots-no");
      $("sw-back").disabled = true;
      $("sw-clear").disabled = true;
      $("sw-reveal").disabled = true;
      const fb = $("sw-feedback");
      fb.textContent = msg;
      fb.className = "sw-feedback " + (correct ? "sw-fb-ok" : "sw-fb-no");
      const nextBtn = $("sw-next");
      nextBtn.disabled = false;
      nextBtn.textContent = idx === round.length - 1 ? "See results" : "Next";
      if (!correct) nextBtn.focus();
    }

    function next() {
      if (idx < round.length - 1) { idx++; renderQuestion(); }
      else renderResults();
    }

    function renderResults() {
      const pct = Math.round((score / round.length) * 100);
      const msg = pct >= 80 ? "Spelling star! 🌟"
        : pct >= 50 ? "Great effort — keep going! 💪"
        : "Good try — practice makes perfect! 🌱";
      $("sw").innerHTML =
        '<div class="vq-result"><div class="vq-score">' + score + " / " + round.length + "</div>" +
        '<div class="vq-pct">' + pct + "%</div><p>" + msg + "</p></div>" +
        '<div class="form-actions">' +
        '<button type="button" id="sw-again" class="btn-primary">Play again</button>' +
        '<button type="button" id="sw-log" class="btn-secondary">Save to progress</button></div>';
      $("sw-again").addEventListener("click", () => openSpellWizard(game));
      $("sw-log").addEventListener("click", async () => {
        $("sw-log").disabled = true;
        await EduStore.addEntry({
          date: todayISO(), subject: "english", topic: "Spelling Wizard", difficulty: "",
          scoreRaw: score, scoreMax: round.length, scorePct: pct,
          note: "Played Spelling Wizard", blobId: null,
        });
        closeModal();
      });
    }
  }

  // ========== END PLAY & CREATE ==========

  // ============ CURIOSITY ============
  // Self-contained block. Reaches out only to shared helpers ($, esc, openModal/
  // closeModal, SUBJECTS, SUBJECT_LABEL, EduStore) and exposes one entry point
  // wired in VIEW_RENDER: renderCuriosity(). Extract-later contract, mirrors P&C.
  const CUR_KINDS = [
    { key: "question",    label: "Question",    icon: "❓", prompt: "What are you wondering?" },
    { key: "observation", label: "Observation", icon: "🔎", prompt: "What did you notice?" },
    { key: "opinion",     label: "Opinion",     icon: "💭", prompt: "What do you think?" },
  ];
  const CUR_KIND_MAP = Object.fromEntries(CUR_KINDS.map((k) => [k.key, k]));
  // Broad topic taxonomy — NOT the 11+ subjects. Extensible.
  const CUR_TOPICS = [
    { key: "science",      label: "Science",       icon: "🔬" },
    { key: "nature",       label: "Nature",        icon: "🌿" },
    { key: "history",      label: "History",       icon: "🏛️" },
    { key: "geography",    label: "Geography",     icon: "🗺️" },
    { key: "technology",   label: "Technology",    icon: "💻" },
    { key: "books",        label: "Books",         icon: "📚" },
    { key: "society",      label: "Society",       icon: "🤝" },
    { key: "art",          label: "Art",           icon: "🎨" },
    { key: "religion",     label: "Religion",      icon: "🕊️" },
    { key: "space",        label: "Space",         icon: "🪐" },
    { key: "health",       label: "Health",        icon: "💪" },
    { key: "everydayLife", label: "Everyday life", icon: "🏡" },
  ];
  const CUR_TOPIC_MAP = Object.fromEntries(CUR_TOPICS.map((t) => [t.key, t]));
  const CUR_STATUS = { open: "🌱 Open", exploring: "🔭 Exploring", answered: "✅ Answered" };
  const CUR_STATUS_ORDER = ["open", "exploring", "answered"];
  const CUR_STATUS_CLS = { open: "cur-status-open", exploring: "cur-status-exploring", answered: "cur-status-answered" };
  const CUR_AUTHORS = { child: "🧒 L", parent: "👤 Parent" };
  let curFilter = {};   // { kind?, status?, topic?, subject?, author? } — session filter state

  function curAuthorChip(author) {
    const a = author === "parent" ? "parent" : "child";
    return '<span class="chip cur-author-' + a + '">' + CUR_AUTHORS[a] + "</span>";
  }

  async function renderCuriosity() {
    const addBtn = $("cur-add");
    if (addBtn && !addBtn.__wired) { addBtn.__wired = true; addBtn.addEventListener("click", () => openQuickCapture("child")); }
    const pBtn = $("cur-add-parent");
    if (pBtn && !pBtn.__wired) { pBtn.__wired = true; pBtn.addEventListener("click", () => openQuickCapture("parent")); }
    await renderCuriosityPatterns();
    renderCuriosityFilters();
    await renderCuriosityList();
  }

  // Lightweight capture: ONE textarea + a tiny kind picker. Nothing else — topic,
  // subject, tags, links, status all get enriched later on the detail screen, so
  // spontaneous capture is never blocked by a long form. Author is fixed by the
  // button that opened this (💡 = child, 👤 = parent) and shown, not editable here.
  function openQuickCapture(author) {
    const who = author === "parent" ? "parent" : "child";
    const kindBtns = CUR_KINDS.map((k, i) =>
      '<button type="button" class="cur-kind-btn' + (i === 0 ? " active" : "") + '" data-kind="' + k.key + '">' +
      k.icon + " " + esc(k.label) + "</button>").join("");
    const html =
      '<form id="cur-form">' +
      '<p class="hint">' + curAuthorChip(who) + " capturing a spark</p>" +
      '<div class="cur-kind-row" id="c-kind">' + kindBtns + "</div>" +
      '<div class="field"><label for="c-text">' + CUR_KIND_MAP.question.prompt + "</label>" +
      '<textarea id="c-text" rows="3" placeholder="' + esc(CUR_KIND_MAP.question.prompt) + '"></textarea></div>' +
      '<div class="form-actions"><button type="submit" class="btn-primary">Save spark 💡</button></div>' +
      "</form>";
    openModal(who === "parent" ? "Add an observation" : "I wonder…", html);
    let kind = "question";
    $("c-kind").querySelectorAll(".cur-kind-btn").forEach((b) =>
      b.addEventListener("click", () => {
        kind = b.dataset.kind;
        $("c-kind").querySelectorAll(".cur-kind-btn").forEach((x) => x.classList.toggle("active", x === b));
        const prompt = (CUR_KIND_MAP[kind] || CUR_KIND_MAP.question).prompt;
        $("c-text").setAttribute("placeholder", prompt);
      }));
    $("cur-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = $("c-text").value.trim();
      if (!text) return;
      await EduStore.addCuriosity({
        author: who, kind: kind, text: text,
        topic: "", subject: "", tags: [],
        thoughts: [], links: [], status: "open",
      });
      closeModal();
      renderCuriosity();
    });
  }

  // Session filter chips (kind / status / topic / author). Reuses .chip + active.
  function renderCuriosityFilters() {
    const wrap = $("cur-filters");
    if (!wrap) return;
    const chip = (dim, val, label) => {
      const active = curFilter[dim] === val;
      const b = document.createElement("button");
      b.className = "chip cur-filter" + (active ? " active" : "");
      b.textContent = label;
      b.addEventListener("click", () => {
        if (curFilter[dim] === val) delete curFilter[dim];
        else curFilter[dim] = val;
        renderCuriosity();
      });
      return b;
    };
    wrap.innerHTML = "";
    CUR_KINDS.forEach((k) => wrap.appendChild(chip("kind", k.key, k.icon + " " + k.label)));
    CUR_STATUS_ORDER.forEach((s) => wrap.appendChild(chip("status", s, CUR_STATUS[s])));
    wrap.appendChild(chip("author", "child", CUR_AUTHORS.child));
    wrap.appendChild(chip("author", "parent", CUR_AUTHORS.parent));
  }

  // ---- resilient links (decision #4) ----
  // Gather every attachable record with its CURRENT label.
  async function curiosityLinkCandidates() {
    const out = [];
    (await EduStore.getProjects()).forEach((p) => out.push({ type: "project", id: p.id, label: p.name }));
    (await EduStore.getReading()).forEach((r) => out.push({ type: "reading", id: r.id, label: r.title }));
    (await EduStore.getMocks()).forEach((m) => out.push({ type: "mock", id: m.id,
      label: (SUBJECT_LABEL[m.subject] || m.subject) + " mock · " + m.date }));
    (await EduStore.getEntries()).forEach((e) => out.push({ type: "entry", id: e.id,
      label: (SUBJECT_LABEL[e.subject] || e.subject) + " · " + e.date }));
    return out;
  }
  function curiosityCandidateIndex(candidates) {
    const map = {};
    (candidates || []).forEach((c) => { map[c.type + ":" + c.id] = c; });
    return map;
  }
  // Given a stored link + a live index, decide how to render it. Never throws.
  function resolveCuriosityLink(link, byId) {
    try {
      const live = byId[link.type + ":" + link.id];
      if (!live) return { label: link.label || "(unknown)", missing: true, stale: false };
      return { label: live.label, missing: false, stale: live.label !== link.label };
    } catch (_) {
      return { label: (link && link.label) || "(unknown)", missing: true, stale: false };
    }
  }
  function curiosityLinkChipHTML(resolved) {
    if (resolved.missing) {
      return '<span class="chip cur-link-missing">🔗 ' + esc(resolved.label) + " (removed)</span>";
    }
    return '<span class="chip cur-link">🔗 ' + esc(resolved.label) + "</span>";
  }

  async function renderCuriosityList() {
    const list = $("cur-list");
    if (!list) return;
    const rows = await EduStore.getCuriosity(curFilter);
    if (!rows.length) {
      list.innerHTML = '<p class="empty">No sparks yet — tap “💡 I wonder…” and capture your first one! ✨</p>';
      return;
    }
    const byId = curiosityCandidateIndex(await curiosityLinkCandidates());
    list.innerHTML = "";
    rows.forEach((r) => {
      const kind = CUR_KIND_MAP[r.kind] || CUR_KIND_MAP.question;
      const chips = [];
      chips.push(curAuthorChip(r.author));
      chips.push('<span class="chip ' + (CUR_STATUS_CLS[r.status] || "cur-status-open") + '">' +
        (CUR_STATUS[r.status] || CUR_STATUS.open) + "</span>");
      if (r.topic && CUR_TOPIC_MAP[r.topic]) {
        chips.push('<span class="chip">' + CUR_TOPIC_MAP[r.topic].icon + " " + esc(CUR_TOPIC_MAP[r.topic].label) + "</span>");
      }
      if (r.subject && SUBJECT_LABEL[r.subject]) {
        chips.push('<span class="chip">' + esc(SUBJECT_LABEL[r.subject]) + "</span>");
      }
      (r.tags || []).forEach((t) => chips.push('<span class="chip">' + esc(t) + "</span>"));
      const linkCount = (r.links || []).length;
      if (linkCount) chips.push('<span class="chip cur-link">🔗 ' + linkCount + "</span>");
      const thoughtCount = (r.thoughts || []).length;
      if (thoughtCount) chips.push('<span class="chip">💬 ' + thoughtCount + "</span>");
      const row = document.createElement("div");
      row.className = "pc-card cur-card";
      row.innerHTML =
        '<div class="cur-head"><span class="cur-kind-ico">' + kind.icon + "</span>" +
        '<span class="cur-text">' + esc(r.text) + "</span></div>" +
        '<div class="pc-tags">' + chips.join("") + "</div>";
      const actions = document.createElement("div");
      actions.className = "form-actions";
      const open = document.createElement("button");
      open.className = "btn-secondary";
      open.textContent = "Open";
      open.addEventListener("click", () => openCuriosityDetail(r));
      const del = document.createElement("button");
      del.className = "entry-del";
      del.setAttribute("aria-label", "Delete");
      del.textContent = "🗑";
      del.addEventListener("click", async () => {
        if (!confirm("Delete this spark?")) return;
        await EduStore.deleteCuriosity(r.id);
        renderCuriosity();
      });
      actions.appendChild(open);
      actions.appendChild(del);
      row.appendChild(actions);
      list.appendChild(row);
    });
    void byId; // byId is used by the detail modal; kept here for future inline chips
  }

  // Detail = enrichment + evolution. Set topic/subject/tags, cycle status, attach
  // links (resilient), and APPEND to the thoughts thread (existing thoughts are
  // read-only, so earlier thinking is never overwritten — decision #3).
  async function openCuriosityDetail(r) {
    const candidates = await curiosityLinkCandidates();
    const byId = curiosityCandidateIndex(candidates);
    const topicOpts = ['<option value="">— Topic —</option>'].concat(
      CUR_TOPICS.map((t) => '<option value="' + t.key + '"' + (r.topic === t.key ? " selected" : "") + ">" +
        t.icon + " " + esc(t.label) + "</option>")).join("");
    const subjOpts = ['<option value="">— 11+ subject (optional) —</option>'].concat(
      SUBJECTS.map((s) => '<option value="' + s + '"' + (r.subject === s ? " selected" : "") + ">" +
        esc(SUBJECT_LABEL[s]) + "</option>")).join("");
    const linkOpts = ['<option value="">— Link to your work —</option>'].concat(
      candidates.map((c) => '<option value="' + c.type + ":" + c.id + '">' + esc(c.label) + "</option>")).join("");
    // Existing links, live-resolved (renamed/deleted handled gracefully).
    const linksHTML = (r.links || []).length
      ? (r.links || []).map((lk, i) => {
          const res = resolveCuriosityLink(lk, byId);
          return '<span class="cur-link-item">' + curiosityLinkChipHTML(res) +
            '<button type="button" class="cur-link-detach" data-idx="' + i + '" aria-label="Detach">✕</button></span>';
        }).join("")
      : '<span class="hint">No links yet.</span>';
    // Thoughts thread, newest first, each read-only with author + timestamp.
    const thoughts = (r.thoughts || []).slice().sort((a, b) => (b.at || 0) - (a.at || 0));
    const thoughtsHTML = thoughts.length
      ? '<div class="cur-thoughts">' + thoughts.map((t) =>
          '<div class="cur-thought">' + curAuthorChip(t.author) +
          '<span class="cur-thought-when">' + new Date(t.at || Date.now()).toISOString().slice(0, 10) + "</span>" +
          '<div class="cur-thought-text">' + esc(t.text) + "</div></div>").join("") + "</div>"
      : '<p class="hint">No thoughts yet — add the first one below.</p>';
    const html =
      '<div class="pc-meta">' + curAuthorChip(r.author) + " · " + (CUR_KIND_MAP[r.kind] || CUR_KIND_MAP.question).label + "</div>" +
      '<div class="field"><label for="c-topic">Topic</label><select id="c-topic">' + topicOpts + "</select></div>" +
      '<div class="field"><label for="c-subject">Link to a school subject (optional)</label><select id="c-subject">' + subjOpts + "</select></div>" +
      '<div class="field"><label for="c-tags">Tags (comma separated)</label>' +
      '<input id="c-tags" value="' + esc((r.tags || []).join(", ")) + '" placeholder="e.g. space, rockets" /></div>' +
      '<div class="field"><label>Status</label><div class="form-actions">' +
      '<button type="button" id="c-status" class="btn-secondary">' + (CUR_STATUS[r.status] || CUR_STATUS.open) + "</button></div></div>" +
      '<div class="field"><label>Links to your work</label><div class="pc-tags" id="c-links">' + linksHTML + "</div>" +
      '<select id="c-link">' + linkOpts + "</select>" +
      '<div class="form-actions"><button type="button" id="c-link-add" class="btn-secondary">🔗 Attach</button></div></div>' +
      '<div class="field"><label>Thoughts so far</label>' + thoughtsHTML + "</div>" +
      '<div class="field"><label for="c-thought">Add a new thought</label>' +
      '<textarea id="c-thought" rows="2" placeholder="What are you thinking now?"></textarea>' +
      '<div class="form-actions"><button type="button" id="c-thought-add" class="btn-secondary">💬 Add thought</button></div></div>' +
      '<div class="form-actions"><button type="button" id="c-save" class="btn-primary">Save</button></div>';
    openModal(r.text, html);

    // Local working copies so multiple edits batch into one save.
    let status = r.status || "open";
    let links = (r.links || []).slice();
    const rerenderLinks = () => {
      const box = $("c-links");
      if (!links.length) { box.innerHTML = '<span class="hint">No links yet.</span>'; return; }
      box.innerHTML = links.map((lk, i) => {
        const res = resolveCuriosityLink(lk, byId);
        return '<span class="cur-link-item">' + curiosityLinkChipHTML(res) +
          '<button type="button" class="cur-link-detach" data-idx="' + i + '" aria-label="Detach">✕</button></span>';
      }).join("");
      box.querySelectorAll(".cur-link-detach").forEach((b) =>
        b.addEventListener("click", () => { links.splice(Number(b.dataset.idx), 1); rerenderLinks(); }));
    };
    $("c-links").querySelectorAll(".cur-link-detach").forEach((b) =>
      b.addEventListener("click", () => { links.splice(Number(b.dataset.idx), 1); rerenderLinks(); }));
    $("c-status").addEventListener("click", () => {
      const next = CUR_STATUS_ORDER[(CUR_STATUS_ORDER.indexOf(status) + 1) % CUR_STATUS_ORDER.length];
      status = next;
      $("c-status").textContent = CUR_STATUS[status];
    });
    $("c-link-add").addEventListener("click", () => {
      const val = $("c-link").value;
      if (!val) return;
      const live = byId[val];
      if (!live) return;
      if (links.some((l) => l.type === live.type && l.id === live.id)) return;
      links.push({ type: live.type, id: live.id, label: live.label });
      rerenderLinks();
    });
    $("c-thought-add").addEventListener("click", async () => {
      const text = $("c-thought").value.trim();
      if (!text) return;
      const thoughtsNext = (r.thoughts || []).concat([{ text: text, author: r.author || "child", at: Date.now() }]);
      const updated = await EduStore.updateCuriosity(r.id, { thoughts: thoughtsNext });
      closeModal();
      if (updated) openCuriosityDetail(updated);
      else renderCuriosity();
    });
    $("c-save").addEventListener("click", async () => {
      const tags = $("c-tags").value.split(",").map((s) => s.trim()).filter(Boolean);
      // Refresh snapshot labels on save so renamed links persist their new label.
      const linksToSave = links.map((lk) => {
        const res = resolveCuriosityLink(lk, byId);
        return res.missing ? lk : { type: lk.type, id: lk.id, label: res.label };
      });
      await EduStore.updateCuriosity(r.id, {
        topic: $("c-topic").value, subject: $("c-subject").value,
        tags: tags, status: status, links: linksToSave,
      });
      closeModal();
      renderCuriosity();
    });
  }

  // ---- local patterns (offline, evidence-only — decision #5) ----
  // Every string is count/time-bounded. NO identity/destiny/career/ability claims.
  // Values are interpolated into fixed templates; nothing free-form is emitted.
  const CUR_INSIGHT_PHRASES = {
    total: "You've captured {n} sparks so far 💡",
    recent: "{n} of them in the last 7 days ✨",
    streak: "You've wondered something {n} days in a row 🔥",
    topics: "You've explored {list} most this month 🌟",
    kind: "Lately you've been {activity} 🙂",
    subjectLinks: "{n} sparks are linked to your {subject} work 📎",
    open: "{n} questions are waiting for you to explore 🔭",
    parent: "A parent has added {n} observations 👤",
    empty: "Nothing here yet — your wonders and discoveries will show up here as you capture them. 🌱",
  };
  const CUR_KIND_ACTIVITY = {
    question: "asking lots of questions ❓",
    observation: "noticing lots of things 🔎",
    opinion: "sharing lots of ideas 💭",
  };

  function curDayKey(ts) { return new Date(ts).toISOString().slice(0, 10); }
  function curStreak(childRows) {
    const days = new Set(childRows.map((r) => curDayKey(r.createdAt || r.updatedAt || Date.now())));
    let streak = 0;
    const d = new Date();
    for (;;) {
      const key = d.toISOString().slice(0, 10);
      if (days.has(key)) { streak++; d.setDate(d.getDate() - 1); } else break;
    }
    return streak;
  }

  async function renderCuriosityPatterns() {
    const el = $("cur-patterns");
    if (!el) return;
    const rows = await EduStore.getCuriosity();  // active student
    if (!rows.length) {
      el.innerHTML = '<div class="card cur-patterns"><p class="hint">' + CUR_INSIGHT_PHRASES.empty + "</p></div>";
      return;
    }
    // Parent observations are counted separately and NEVER merged into L's numbers.
    const childRows = rows.filter((r) => (r.author || "child") === "child");
    const parentRows = rows.filter((r) => r.author === "parent");
    const now = Date.now();
    const weekAgo = now - 7 * 864e5;
    const monthAgo = now - 30 * 864e5;
    const lines = [];

    lines.push(CUR_INSIGHT_PHRASES.total.replace("{n}", childRows.length));
    const recent = childRows.filter((r) => (r.createdAt || r.updatedAt || 0) >= weekAgo).length;
    if (recent) lines.push(CUR_INSIGHT_PHRASES.recent.replace("{n}", recent));
    const streak = curStreak(childRows);
    if (streak >= 2) lines.push(CUR_INSIGHT_PHRASES.streak.replace("{n}", streak));

    // Top topics this month (topic, falling back to tags). Count/time-bounded.
    const topicCounts = {};
    childRows.filter((r) => (r.createdAt || r.updatedAt || 0) >= monthAgo).forEach((r) => {
      if (r.topic && CUR_TOPIC_MAP[r.topic]) {
        topicCounts[CUR_TOPIC_MAP[r.topic].label] = (topicCounts[CUR_TOPIC_MAP[r.topic].label] || 0) + 1;
      } else {
        (r.tags || []).forEach((t) => { const k = String(t).trim(); if (k) topicCounts[k] = (topicCounts[k] || 0) + 1; });
      }
    });
    const topTopics = Object.keys(topicCounts).sort((a, b) => topicCounts[b] - topicCounts[a]).slice(0, 3);
    if (topTopics.length) {
      const listStr = topTopics.map((t) => "<strong>" + esc(t) + "</strong>").join(", ");
      lines.push(CUR_INSIGHT_PHRASES.topics.replace("{list}", listStr));
    }

    // Favourite kind, phrased as an activity (not a trait).
    const kindCounts = {};
    childRows.forEach((r) => { kindCounts[r.kind] = (kindCounts[r.kind] || 0) + 1; });
    const topKind = Object.keys(kindCounts).sort((a, b) => kindCounts[b] - kindCounts[a])[0];
    if (topKind && CUR_KIND_ACTIVITY[topKind]) {
      lines.push(CUR_INSIGHT_PHRASES.kind.replace("{activity}", CUR_KIND_ACTIVITY[topKind]));
    }

    // Subject-link spread (evidence, not "most curious about X").
    const subjCounts = {};
    childRows.forEach((r) => { if (r.subject && SUBJECT_LABEL[r.subject]) subjCounts[r.subject] = (subjCounts[r.subject] || 0) + 1; });
    const topSubj = Object.keys(subjCounts).sort((a, b) => subjCounts[b] - subjCounts[a])[0];
    if (topSubj) {
      lines.push(CUR_INSIGHT_PHRASES.subjectLinks
        .replace("{n}", subjCounts[topSubj]).replace("{subject}", SUBJECT_LABEL[topSubj]));
    }

    const openCount = childRows.filter((r) => (r.status || "open") === "open").length;
    if (openCount) lines.push(CUR_INSIGHT_PHRASES.open.replace("{n}", openCount));

    let parentLine = "";
    if (parentRows.length) {
      parentLine = '<p class="cur-parent-note">' +
        CUR_INSIGHT_PHRASES.parent.replace("{n}", parentRows.length) + "</p>";
    }

    el.innerHTML = '<div class="card cur-patterns"><h2 class="section-heading">Your sparks 🌟</h2>' +
      "<ul>" + lines.map((l) => "<li>" + l + "</li>").join("") + "</ul>" + parentLine + "</div>";
  }
  // ========== END CURIOSITY ==========

  // ============ HOMEWORK ANALYZER ============
  // Self-contained block. Reaches out only to shared helpers ($, esc, openModal/
  // closeModal, SUBJECTS, SUBJECT_LABEL, compressImage, EduStore) plus a one-way
  // read of computeReadiness() for the school-evidence echo. Entry point wired in
  // VIEW_RENDER: renderAnalyzer(). Everything is LOCAL — no photo ever leaves the
  // device in this (Private Scan) mode. Enhanced AI (Mode B) is a guarded stub.

  const AN_ERROR_CATEGORIES = [
    { key: "concept",     label: "Concept" },
    { key: "calculation", label: "Calculation slip" },
    { key: "instruction", label: "Misread instruction" },
    { key: "incomplete",  label: "Incomplete" },
    { key: "time",        label: "Ran out of time" },
    { key: "skipped",     label: "Skipped" },
    { key: "other",       label: "Other" },
  ];
  const AN_SUPPORT_LEVELS = [
    { key: "independent", label: "On her own" },
    { key: "hint",        label: "With a hint" },
    { key: "guided",      label: "Guided together" },
  ];
  // Topic keyword map, Maths-first for the v1 pilot (extensible per subject).
  const AN_TOPIC_KEYWORDS = {
    maths: [
      { topic: "fractions",   words: ["fraction", "numerator", "denominator", "/"] },
      { topic: "decimals",    words: ["decimal", "point", "tenth", "hundredth"] },
      { topic: "percentages", words: ["percent", "percentage", "%"] },
      { topic: "arithmetic",  words: ["add", "sum", "subtract", "minus", "multiply", "times", "divide", "+", "−", "-", "×", "÷"] },
      { topic: "geometry",    words: ["angle", "triangle", "rectangle", "area", "perimeter", "shape", "degrees"] },
      { topic: "measures",    words: ["metre", "meter", "gram", "litre", "kg", "cm", "mm", "km"] },
      { topic: "time",        words: ["clock", "hour", "minute", "o'clock", "am", "pm"] },
      { topic: "money",       words: ["£", "$", "pence", "pound", "cost", "change", "price"] },
      { topic: "word-problem",words: ["altogether", "how many", "how much", "in total", "left", "share"] },
    ],
  };

  // Deterministic, transparent complexity ESTIMATE (1..5). Always editable by the
  // parent — this is a starting point, never a verdict. Same input → same output.
  function estimateComplexity(text, subject) {
    const t = String(text || "").toLowerCase();
    if (!t.trim()) return 2;
    let score = 1;
    const words = t.split(/\s+/).filter(Boolean).length;
    if (words > 8) score += 1;
    if (words > 20) score += 1;
    // Multi-step / reasoning signals (subject-agnostic).
    if (/(explain|why|because|show your working|justify|estimate)/.test(t)) score += 1;
    if (subject === "maths") {
      const numbers = (t.match(/\d+/g) || []).length;
      if (numbers >= 3) score += 1;
      // Chained operations suggest multi-step work.
      const ops = (t.match(/[+\-−×÷*/]/g) || []).length;
      if (ops >= 2) score += 1;
      if (/(altogether|in total|how many|how much|left over|share)/.test(t)) score += 1;
    }
    return Math.max(1, Math.min(5, score));
  }

  function guessTopic(text, subject) {
    const t = String(text || "").toLowerCase();
    const table = AN_TOPIC_KEYWORDS[subject] || [];
    for (const row of table) {
      if (row.words.some((w) => t.indexOf(w) >= 0)) return row.topic;
    }
    return "";
  }

  // ---- provider seam (§3a) ----
  // The review/save/render code depends ONLY on analyseWorksheet + the
  // WorksheetAnalysis/QuestionAttempt shapes, never on Tesseract directly, so a
  // future server-side provider slots in with no UI or storage change.
  // `image` may be a single Blob/File or an array of them (multi-page worksheet).
  async function analyseWorksheet(image, options) {
    options = options || {};
    const mode = options.mode || "local";
    const images = Array.isArray(image) ? image.filter(Boolean) : (image ? [image] : []);
    if (mode === "local") return localScanProvider(images, options);
    return enhancedAiProvider(images, options);
  }

  // Client-side language guard (defense-in-depth on top of the system prompt).
  // If any deficit / fixed-ability word slips through, replace the whole summary
  // with a neutral, encouraging fallback so it never reaches the parent.
  const AI_BANNED = [
    // deficit
    "weak", "weakest", "worst", "bad", "poor", "behind", "lazy", "failing", "fail",
    "stupid", "dumb", "slow",
    // identity / fixed-ability
    "genius", "gifted", "talented",
  ];
  function softenSummary(text) {
    if (!text) return "";
    const lower = String(text).toLowerCase();
    const hit = AI_BANNED.some((w) => new RegExp("\\b" + w + "\\b").test(lower));
    return hit ? "A good one to practise again together." : text;
  }

  // Map one AI-suggested attempt (§4 response) onto the existing QuestionAttempt
  // shape. Starts from makeAttempt (defaults + guessTopic + estimateComplexity),
  // then overlays AI fields. parentApproved ALWAYS starts false.
  function mapAiAttempt(ai, subject) {
    ai = ai || {};
    const a = makeAttempt(ai.questionText || "", subject);
    if (typeof ai.marksAwarded === "number" || typeof ai.marksAvailable === "number") {
      a.marksAwarded = typeof ai.marksAwarded === "number" ? ai.marksAwarded : null;
      a.marksAvailable = typeof ai.marksAvailable === "number" ? ai.marksAvailable : null;
    } else {
      switch (ai.correctness) {
        case "correct":   a.marksAwarded = 1; a.marksAvailable = 1; break;
        case "incorrect": a.marksAwarded = 0; a.marksAvailable = 1; break;
        case "partial":   /* leave null; parent enters */ break;
        default:          a.marksAwarded = null; a.marksAvailable = null; // unclear
      }
    }
    const knownErr = AN_ERROR_CATEGORIES.some((c) => c.key === ai.errorType);
    a.errorType = knownErr ? ai.errorType : "";
    if (ai.subskill) a.subskill = ai.subskill;
    if (ai.topic) a.topic = ai.topic; // else keep guessTopic default
    a.studentAnswer = ai.studentAnswer || "";
    a.expectedAnswer = ai.expectedAnswer || "";
    a.confidence = (typeof ai.confidence === "number") ? ai.confidence : null;
    a.needsReview = (ai.correctness === "unclear") ? true : (ai.needsReview !== false);
    a.reasoningSummary = softenSummary(ai.reasoningSummary || "");
    // Auto-approve only very-confident "correct" verdicts so the parent skips the
    // easy wins but still eyeballs everything riskier. We deliberately do NOT
    // auto-approve "incorrect" here: an "incorrect" mark depends on the AI both
    // reading the child's handwriting AND computing the expected answer right, and
    // a confidently-wrong "incorrect" is the most damaging error (it wrongly
    // penalises the child). Those — plus partial/unclear — always stay flagged for
    // the parent to confirm. Threshold raised to 0.85 to keep the bar high.
    const confident = ai.correctness === "correct" && a.needsReview === false && (a.confidence == null || a.confidence >= 0.85);
    a.parentApproved = confident;
    if (confident) a.needsReview = false;
    return a;
  }

  // Mode B — opt-in cloud Vision analysis (Anthropic via /api/analyse-homework).
  // Gated by the settings master switch AND per-capture consent. Never writes to
  // storage — capture/review/save own persistence, exactly like local mode.
  async function enhancedAiProvider(images, options) {
    options = options || {};
    const subject = options.subject || "maths";
    // Accept a single blob or an array of blobs (multi-page worksheet).
    const blobs = Array.isArray(images) ? images.filter(Boolean) : (images ? [images] : []);
    if (!blobs.length) throw new Error("Could not read the photo.");
    if (blobs.length > 8) throw new Error("Please choose at most 8 pages at a time.");
    // (a) consent gate: master switch ON + per-session consent
    const enabled = await EduStore.getMeta("analyzer.enhancedAi.enabled");
    if (enabled !== true && enabled !== "true") {
      throw new Error("Enhanced AI is turned off. You can turn it on in Settings.");
    }
    if (options.consent !== true) {
      throw new Error("Please confirm the consent box to use Enhanced AI.");
    }
    // (b) each Blob -> base64 (strip data: prefix); capture mediaType per page
    const payloadImages = [];
    for (const blob of blobs) {
      const mediaType = (blob && blob.type) || "image/jpeg";
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(new Error("Could not read the photo."));
        fr.readAsDataURL(blob);
      });
      const base64 = String(dataUrl).split(",")[1] || "";
      payloadImages.push({ mediaType: mediaType, data: base64 });
    }
    if (options.onProgress) options.onProgress(0.2);
    // (c) POST with an AbortController timeout that SCALES with the number of
    // pages. A single-image call finishes quickly, but a multi-page worksheet is
    // one big vision request that takes proportionally longer, so a fixed 60s cut
    // the multi-file case off before the server could ever answer. We give ~40s
    // per page over a 45s base, capped just under the server's maxDuration (300s,
    // see vercel.json) so the client waits for the server's real response/error
    // instead of pre-empting it.
    const clientTimeoutMs = Math.min(295000, 45000 + payloadImages.length * 40000);
    const headers = await aiAuthHeaders();
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, clientTimeoutMs);
    let resp;
    try {
      resp = await fetch("/api/analyse-homework", {
        method: "POST",
        headers: headers,
        body: JSON.stringify({ images: payloadImages, subject: subject }),
        signal: options.signal || ctrl.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      if (e && e.code === "auth") throw e;
      if (timedOut) {
        const many = payloadImages.length > 1
          ? " With several pages this can take a while — try again, or split it into fewer pages."
          : " Your photo is safe — try again, or review by hand.";
        throw new Error("The analysis took too long and timed out." + many);
      }
      throw new Error("We couldn't reach the analysis service. Your photo is safe — you can review by hand.");
    }
    clearTimeout(timer);
    if (options.onProgress) options.onProgress(0.8);
    // (d) non-OK -> surface the server's real reason so failures are diagnosable;
    // the caller keeps blobId and can still fall back to manual review.
    if (!resp.ok) {
      let detail = "";
      try { const errJson = await resp.json(); detail = (errJson && errJson.error) || ""; } catch (_) { /* no body */ }
      throw new Error(detail
        ? "Enhanced AI failed: " + detail
        : "The analysis didn't come back (HTTP " + resp.status + "). Your photo is safe — you can review by hand.");
    }
    const api = await resp.json();
    // (e) normalize into WorksheetAnalysis
    const attempts = (api.attempts || []).map((ai) => mapAiAttempt(ai, subject));
    if (options.onProgress) options.onProgress(1);
    return {
      source: options.source || "worksheet",
      mode: "enhanced",
      overall: {
        subject: subject,
        score: null,
        avgComplexity: null,
        reasoningSummary: (api.overall && softenSummary(api.overall.reasoningSummary || "")) || "",
        provider: "anthropic",
        aiConfidence: (api.overall && api.overall.confidence) != null ? api.overall.confidence : null,
      },
      attempts: attempts,
    };
  }

  // Lazy-load the vendored Tesseract engine only on first use (keeps the rest of
  // the app light). All asset paths are local so it works offline once cached.
  let __tesseractPromise = null;
  function ensureTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (__tesseractPromise) return __tesseractPromise;
    __tesseractPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "vendor/tesseract/tesseract.min.js";
      s.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new Error("Tesseract failed to load")));
      s.onerror = () => reject(new Error("Could not load the scanner engine"));
      document.head.appendChild(s);
    });
    return __tesseractPromise;
  }

  // Mode A — on-device OCR of PRINTED question text only. Correctness/marks always
  // come from the parent, never OCR. Returns a WorksheetAnalysis (unsaved).
  async function localScanProvider(images, options) {
    const onProgress = options.onProgress || function () {};
    const subject = options.subject || "maths";
    // Accept a single blob or an array of blobs (multi-page worksheet); OCR each
    // page in turn and merge the extracted questions into one attempts list.
    const blobs = Array.isArray(images) ? images.filter(Boolean) : (images ? [images] : []);
    const attempts = [];
    const PAGE_TIMEOUT_MS = 45000;
    try {
      const Tesseract = await ensureTesseract();
      onProgress(0.05);
      for (let p = 0; p < blobs.length; p++) {
        let text = "";
        let timer = null;
        try {
          const recognizePromise = Tesseract.recognize(blobs[p], "eng", {
            // Directory paths let the worker auto-pick the best vendored core
            // variant (simd / lstm) for the browser; all four are vendored locally.
            langPath: "vendor/tesseract/lang",
            corePath: "vendor/tesseract",
            workerPath: "vendor/tesseract/worker.min.js",
            // Map each page's 0..1 progress into its slice of the overall bar.
            logger: (m) => {
              if (m && m.status === "recognizing text" && typeof m.progress === "number") {
                onProgress((p + m.progress) / blobs.length);
              }
            },
          });
          const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error("On-device scanning timed out. Your photo is safe — try again, or review by hand.");
              err.code = "ocr_timeout";
              reject(err);
            }, PAGE_TIMEOUT_MS);
          });
          const result = await Promise.race([recognizePromise, timeoutPromise]);
          text = (result && result.data && result.data.text) || "";
        } catch (e) {
          if (e && e.code === "ocr_timeout") throw e;
          // Skip a page that fails; the review UI still offers manual entry.
          text = "";
        } finally {
          if (timer) clearTimeout(timer);
        }
        splitQuestions(text).forEach((qtext) => attempts.push(makeAttempt(qtext, subject)));
      }
    } catch (e) {
      if (e && e.code === "ocr_timeout") throw e;
      // Tesseract itself failed to load — fall through with no attempts.
    }
    onProgress(1);
    return {
      source: options.source || "worksheet",
      mode: "local",
      overall: { subject: subject, score: null, avgComplexity: null },
      attempts: attempts,
    };
  }

  // Regex for an explicit question marker at the start of a line: "1.", "2)",
  // "3]", "a.", "b)", or a bullet. Capturing group 1 is the marker text.
  const AN_Q_MARKER = /^\s*(\d{1,3}[\).\]]|[a-z][\).\]]|[-•*])\s+/i;
  // Lines that are worksheet furniture, not questions: name/date/class fields,
  // section/page headers, "Year 5", "Worksheet", a lone score like "8/10", or a
  // standalone number (page number). Deterministic and easy to extend.
  const AN_NOISE = [
    /^\s*(name|date|class|teacher|pupil|student|score|mark|marks|total|subject|topic|set)\s*[:\-]/i,
    /^\s*(section|part|page|unit|lesson|exercise|activity|worksheet|homework|sheet|paper)\b/i,
    /^\s*year\s*\d+\b/i,
    /^\s*\d+\s*\/\s*\d+\s*$/,           // bare "8/10" score
    /^\s*[\d\.\)\]\-–—]+\s*$/,          // just numbers/punctuation (page no., stray marks)
    /^\s*©/,
  ];
  // A line reads like a real question if it asks/instructs or carries maths.
  const AN_QUESTION_HINT = [
    /\?/,                                                     // ends with / contains a question
    /\b(what|why|how|which|when|where|who|whose|find|work out|calculate|solve|explain|write|complete|circle|draw|show|list|name|give|estimate|round|convert|simplify|add|subtract|multiply|divide|order|compare|fill in|choose|match|underline|tick)\b/i,
    /[+\-−×÷=]/,                                              // a maths operator / equation
    /\b\d+\s*(cm|mm|m|km|kg|g|ml|l|%|p|£|\$)\b/i,             // quantity with a unit
  ];

  // Decide whether a single cleaned line (marker already stripped) looks like a
  // real question rather than a heading or worksheet furniture.
  function looksLikeQuestion(line, hadMarker) {
    const t = line.trim();
    if (t.length < 3) return false;
    if (AN_NOISE.some((re) => re.test(t))) return false;
    // A numbered/bulleted item is almost always a question on a worksheet.
    if (hadMarker) return true;
    // Otherwise require a positive question signal to avoid capturing headings.
    if (AN_QUESTION_HINT.some((re) => re.test(t))) return true;
    // A short line with no question signal and Title/UPPER case is a heading.
    const words = t.split(/\s+/).filter(Boolean);
    const looksTitle = words.length <= 6 && !/[.?!]$/.test(t) &&
      words.every((w) => /^[A-Z0-9]/.test(w) || w.length <= 3);
    if (looksTitle) return false;
    // Fall back to keeping longer prose lines (likely a question without keywords).
    return words.length >= 5;
  }

  // Split OCR text into candidate questions. Numbered/bulleted items anchor a
  // question and absorb any following unnumbered "continuation" lines (wrapped
  // question text). Headings, name/date fields, page numbers and other furniture
  // are filtered out. Deterministic; same input → same output. When no explicit
  // numbering is found we fall back to per-line question detection.
  function splitQuestions(text) {
    const rawLines = String(text || "").split(/\r?\n/);
    const hasNumbering = rawLines.some((l) => AN_Q_MARKER.test(l));
    if (hasNumbering) {
      const items = [];
      let current = null;
      for (const raw of rawLines) {
        const line = raw.trim();
        if (!line) { current = null; continue; }
        const m = raw.match(AN_Q_MARKER);
        if (m) {
          const body = raw.slice(m[0].length).trim();
          current = { text: body, hadMarker: true };
          items.push(current);
        } else if (AN_NOISE.some((re) => re.test(line))) {
          // Furniture line (page number, header, score) — ends the current
          // question so it isn't absorbed as a continuation.
          current = null;
        } else if (current) {
          // Continuation of the current question (wrapped line).
          current.text = (current.text + " " + line).trim();
        } else {
          // Pre-amble prose before the first numbered item — keep if it reads
          // like a question, otherwise treat as a heading and drop.
          if (looksLikeQuestion(line, false)) items.push({ text: line, hadMarker: false });
        }
      }
      return items
        .filter((it) => looksLikeQuestion(it.text, it.hadMarker))
        .map((it) => it.text)
        .filter((t) => t.length >= 2);
    }
    // No explicit numbering: judge each non-empty line on its own merits.
    return rawLines
      .map((l) => {
        const m = l.match(AN_Q_MARKER);
        return { text: (m ? l.slice(m[0].length) : l).trim(), hadMarker: !!m };
      })
      .filter((it) => it.text.length >= 2 && looksLikeQuestion(it.text, it.hadMarker))
      .map((it) => it.text);
  }

  function makeAttempt(text, subject) {
    return {
      questionText: text,
      subject: subject,
      topic: guessTopic(text, subject),
      subskill: "",
      complexity: estimateComplexity(text, subject),
      studentAnswer: "",
      expectedAnswer: "",
      marksAwarded: null,
      marksAvailable: null,
      errorType: "",
      supportLevel: "",
      confidence: null,
      needsReview: true,
      parentApproved: false,
    };
  }

  // Derived correctness from marks: full → correct, zero → incorrect, else partial.
  function attemptOutcome(a) {
    const aw = a.marksAwarded, av = a.marksAvailable;
    if (aw == null || av == null || av <= 0) return "unmarked";
    if (aw >= av) return "correct";
    if (aw <= 0) return "incorrect";
    return "partial";
  }

  // __ANALYTICS_START__
  // Pure, DOM/storage-free analytics over an array of WorksheetAnalysis rows
  // (already fetched & student-scoped by the caller). Self-contained so tests
  // can slice this block and eval it standalone.
  function anOutcome(a) {            // local copy of attemptOutcome (keeps block self-contained)
    const aw = a.marksAwarded, av = a.marksAvailable;
    if (aw == null || av == null || av <= 0) return "unmarked";
    if (aw >= av) return "correct";
    if (aw <= 0) return "incorrect";
    return "partial";
  }
  // One item per attempt across all worksheets, carrying worksheet-level
  // createdAt/subject down onto each attempt.
  function flattenAttempts(rows) {
    const out = [];
    (rows || []).forEach((r) => {
      const createdAt = r.createdAt;
      const subject = r.overall && r.overall.subject;
      (r.attempts || []).forEach((a) => {
        out.push({
          createdAt: createdAt,
          subject: subject,
          topic: a.topic || "general",
          complexity: a.complexity,
          outcome: anOutcome(a),
          errorType: a.errorType,
          supportLevel: a.supportLevel,
          parentApproved: !!a.parentApproved,
          marksAwarded: a.marksAwarded,
          marksAvailable: a.marksAvailable,
          questionText: a.questionText || "",
          expectedAnswer: a.expectedAnswer,
          studentAnswer: a.studentAnswer,
        });
      });
    });
    return out;
  }
  // Per-topic mastery, marks-aware, with a per-worksheet pct series over time.
  function topicMasteryOverTime(rows, opts) {
    opts = opts || {};
    const topN = (opts.topN === undefined) ? 6 : opts.topN;
    const flat = flattenAttempts(rows);
    const groups = {};
    flat.forEach((a) => {
      (groups[a.topic] || (groups[a.topic] = { topic: a.topic, items: [] })).items.push(a);
    });
    const result = Object.keys(groups).map((topic) => {
      const items = groups[topic].items;
      let approved = 0, correct = 0, partial = 0, incorrect = 0, sumAw = 0, sumAv = 0;
      const buckets = {};
      items.forEach((a) => {
        if (a.parentApproved) approved++;
        if (a.outcome === "correct") correct++;
        else if (a.outcome === "partial") partial++;
        else if (a.outcome === "incorrect") incorrect++;
        if (a.marksAvailable > 0) {
          sumAw += a.marksAwarded || 0;
          sumAv += a.marksAvailable;
          const b = buckets[a.createdAt] || (buckets[a.createdAt] = { t: a.createdAt, aw: 0, av: 0 });
          b.aw += a.marksAwarded || 0;
          b.av += a.marksAvailable;
        }
      });
      const pct = sumAv > 0 ? Math.round((sumAw / sumAv) * 100) : null;
      const series = Object.keys(buckets)
        .map((k) => buckets[k])
        .filter((b) => b.av > 0)
        .sort((x, y) => (x.t || 0) - (y.t || 0))
        .map((b) => ({ t: b.t, pct: Math.round((b.aw / b.av) * 100) }));
      const firstPct = series.length ? series[0].pct : null;
      const lastPct = series.length ? series[series.length - 1].pct : null;
      const delta = series.length >= 2 ? lastPct - firstPct : null;
      return {
        topic: topic, total: items.length, approved: approved,
        correct: correct, partial: partial, incorrect: incorrect,
        pct: pct, firstPct: firstPct, lastPct: lastPct, delta: delta, series: series,
      };
    });
    result.sort((a, b) => b.total - a.total);
    return (typeof topN === "number" && topN > 0) ? result.slice(0, topN) : result;
  }
  // Overall accuracy + estimated complexity, one point per worksheet ascending.
  function accuracyComplexityTrend(rows) {
    const list = (rows || []).slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return list.map((r) => {
      const attempts = r.attempts || [];
      let scorePct = (r.overall && r.overall.score != null) ? r.overall.score : null;
      if (scorePct == null) {
        let aw = 0, av = 0;
        attempts.forEach((a) => { if (a.marksAvailable > 0) { aw += a.marksAwarded || 0; av += a.marksAvailable; } });
        scorePct = av > 0 ? Math.round((aw / av) * 100) : null;
      }
      let avgComplexity = (r.overall && r.overall.avgComplexity != null) ? r.overall.avgComplexity : null;
      if (avgComplexity == null) {
        const cx = attempts.map((a) => a.complexity).filter((c) => c);
        avgComplexity = cx.length ? cx.reduce((s, c) => s + c, 0) / cx.length : null;
      }
      let approved = 0;
      attempts.forEach((a) => { if (a.parentApproved) approved++; });
      return { t: r.createdAt, scorePct: scorePct, avgComplexity: avgComplexity, attempted: attempts.length, approved: approved };
    });
  }
  // Error-type evolution: earlier half vs recent half (by attempt index).
  function errorPatternEvolution(rows, opts) {
    const flat = flattenAttempts(rows)
      .filter((a) => (a.outcome === "incorrect" || a.outcome === "partial") && a.errorType)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (!flat.length) return [];
    const mid = Math.floor(flat.length / 2);
    const earlier = flat.slice(0, mid);
    const recent = flat.slice(mid);
    const groups = {};
    flat.forEach((a) => { (groups[a.errorType] || (groups[a.errorType] = { key: a.errorType, total: 0, earlierCount: 0, recentCount: 0 })).total++; });
    earlier.forEach((a) => { groups[a.errorType].earlierCount++; });
    recent.forEach((a) => { groups[a.errorType].recentCount++; });
    const result = Object.keys(groups).map((k) => {
      const g = groups[k];
      const trend = g.recentCount > g.earlierCount ? "rising" : g.recentCount < g.earlierCount ? "fading" : "steady";
      return { key: g.key, total: g.total, recentCount: g.recentCount, earlierCount: g.earlierCount, trend: trend };
    });
    result.sort((a, b) => b.total - a.total);
    return result;
  }
  // Growing independence: per-worksheet % of recorded support that was "on her own".
  function independenceTrend(rows) {
    const list = (rows || []).slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const series = [];
    list.forEach((r) => {
      const withSupport = (r.attempts || []).filter((a) => a.supportLevel);
      if (!withSupport.length) return;
      const indep = withSupport.filter((a) => a.supportLevel === "independent").length;
      series.push({ t: r.createdAt, independentPct: Math.round((indep / withSupport.length) * 100) });
    });
    const firstPct = series.length ? series[0].independentPct : null;
    const lastPct = series.length ? series[series.length - 1].independentPct : null;
    const delta = series.length >= 2 ? lastPct - firstPct : null;
    let direction = null;
    if (delta != null) direction = delta > 0 ? "rising" : delta < 0 ? "easing" : "steady";
    return { series: series, firstPct: firstPct, lastPct: lastPct, delta: delta, direction: direction };
  }
  // Approved vs unconfirmed attempt counts across all worksheets.
  function approvedVsUnconfirmed(rows) {
    const flat = flattenAttempts(rows);
    let approved = 0;
    flat.forEach((a) => { if (a.parentApproved) approved++; });
    return { approved: approved, unconfirmed: flat.length - approved, total: flat.length };
  }

  // Normalize a short answer for lenient comparison: trim, lowercase, collapse
  // inner whitespace, and strip trailing punctuation. Also reused as a stable
  // dedupe/mastery key for a question's text.
  function normalizeAnswer(s) {
    return String(s == null ? "" : s)
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/[\s.,;:!?]+$/g, "");
  }
  // Parse a short answer as a number when it is a plain integer/decimal or a
  // simple "a/b" fraction; otherwise null. Lets "1/2" match "0.5".
  function answerToNumber(s) {
    const t = String(s == null ? "" : s).trim();
    if (/^-?\d+(\.\d+)?$/.test(t)) return parseFloat(t);
    const m = t.match(/^(-?\d+)\s*\/\s*(-?\d+)$/);
    if (m) {
      const den = parseFloat(m[2]);
      if (den !== 0) return parseFloat(m[1]) / den;
    }
    return null;
  }
  // Lenient answer match: equal after normalization, or numerically equal when
  // both sides parse as a number/fraction. Callers must only auto-check when an
  // expected answer actually exists (two blank strings would otherwise match).
  function answersMatch(a, b) {
    if (normalizeAnswer(a) === normalizeAnswer(b)) return true;
    const na = answerToNumber(a), nb = answerToNumber(b);
    if (na != null && nb != null) return Math.abs(na - nb) < 1e-9;
    return false;
  }

  // Group wrong (incorrect/partial) worksheet questions into weak-area buckets
  // for re-practice. Bucket key is subject + topic + errorType (empty errorType
  // → "other"), matching how the parent categorised the mistake. Within a bucket
  // repeated question texts are deduped (most recent kept, carrying its expected
  // answer). Buckets are ordered most-frequent first, then most-recent. Pure over
  // the rows; the caller applies per-question mastery to hide graduated ones.
  function blindSpotGroups(rows, opts) {
    opts = opts || {};
    const flat = flattenAttempts(rows).filter((a) =>
      (a.outcome === "incorrect" || a.outcome === "partial") && (a.questionText || "").trim());
    const groups = {};
    flat.forEach((a) => {
      const subject = a.subject || "";
      const topic = a.topic || "general";
      const errorType = a.errorType || "other";
      const key = subject + "|" + topic + "|" + errorType;
      const g = groups[key] || (groups[key] = {
        key: key, subject: subject, topic: topic, errorType: errorType,
        count: 0, lastSeen: 0, byText: {},
      });
      g.count++;
      if ((a.createdAt || 0) > g.lastSeen) g.lastSeen = a.createdAt || 0;
      const qkey = normalizeAnswer(a.questionText);
      const prev = g.byText[qkey];
      if (!prev || (a.createdAt || 0) >= (prev.createdAt || 0)) {
        g.byText[qkey] = {
          qkey: qkey,
          questionText: a.questionText,
          expectedAnswer: a.expectedAnswer == null ? null : a.expectedAnswer,
          studentAnswer: a.studentAnswer == null ? null : a.studentAnswer,
          complexity: a.complexity || null,
          createdAt: a.createdAt || 0,
        };
      }
    });
    const result = Object.keys(groups).map((k) => {
      const g = groups[k];
      const questions = Object.keys(g.byText).map((t) => g.byText[t])
        .sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
      return {
        key: g.key, subject: g.subject, topic: g.topic, errorType: g.errorType,
        count: g.count, uniqueCount: questions.length, lastSeen: g.lastSeen,
        questions: questions,
      };
    });
    result.sort((a, b) => (b.count - a.count) || (b.lastSeen - a.lastSeen));
    return result;
  }

  // Map a blind-spot group to a Number Ninja generator category so we can offer
  // fresh, auto-checkable practice of the same skill (Phase 2, fully offline).
  // Only maths arithmetic maps: the Ninja engine generates pure +/−/×/÷/BODMAS/
  // negatives, so topics it can't faithfully reproduce (fractions, geometry,
  // measures, money, time, word-problems) return null and stay reveal-only. The
  // operator SNIFF looks across the group's stored question texts so an
  // "arithmetic"/"general" bucket resolves to the operation the child actually
  // met most. Returns a NINJA_CATS key or null. Pure (no DOM/storage).
  function mathsNinjaCatForGroup(group) {
    if (!group || group.subject !== "maths") return null;
    const topic = group.topic || "general";
    // Topics the Ninja engine cannot reproduce faithfully → reveal-only.
    const NON_GENERABLE = {
      fractions: 1, decimals: 1, percentages: 1, geometry: 1,
      measures: 1, time: 1, money: 1,
    };
    if (NON_GENERABLE[topic]) return null;
    // Tally operators across the group's question texts. Order matters only for
    // ties: a "−" that crosses zero is impossible to know here, so plain
    // subtraction wins and "negatives" is never auto-picked (it can still be
    // reached via the mixed default below when nothing else appears).
    const text = (group.questions || []).map((q) => q && q.questionText || "").join("  ");
    const tally = {
      multiply: (text.match(/[×x*]/g) || []).length,
      divide: (text.match(/[÷\/]/g) || []).length,
      add: (text.match(/\+/g) || []).length,
      subtract: (text.match(/[−-]/g) || []).length,
    };
    // BODMAS when a single question chains ≥2 different operators.
    const chained = (group.questions || []).some((q) => {
      const t = (q && q.questionText) || "";
      const kinds = ["+", "-", "−", "×", "x", "*", "÷", "/"].filter((s) => t.indexOf(s) >= 0);
      const distinct = {};
      kinds.forEach((s) => {
        const norm = (s === "x" || s === "*") ? "×" : (s === "−") ? "-" : (s === "/") ? "÷" : s;
        distinct[norm] = 1;
      });
      return Object.keys(distinct).length >= 2;
    });
    if (chained) return "bodmas";
    let best = null, bestN = 0;
    ["multiply", "divide", "add", "subtract"].forEach((c) => {
      if (tally[c] > bestN) { bestN = tally[c]; best = c; }
    });
    if (best) return best;
    // Arithmetic topic with no readable operator (e.g. worded) → mixed via add.
    if (topic === "arithmetic") return "add";
    return null;
  }

  // Expected complexity band (on the app's 1..5 estimate scale) for a UK school
  // year key. This is a gentle guide for the parent, NOT a curriculum standard or
  // a verdict — the app's complexity is a self-referential, parent-editable
  // wording estimate. Returns null for unknown/blank so callers can hide the line.
  // Bands (confirmed with the user): KS1 R-Y2 -> 1-2, Lower KS2 Y3-Y4 -> 2-3,
  // Upper KS2 Y5-Y6 -> 3-4, KS3 Y7-Y9 -> 3-4, KS4+ Y10-Y13 -> 4-5.
  function expectedComplexityForYear(year) {
    const key = String(year || "").trim().toLowerCase();
    const bands = {
      reception: [1, 2], y1: [1, 2], y2: [1, 2],
      y3: [2, 3], y4: [2, 3],
      y5: [3, 4], y6: [3, 4],
      y7: [3, 4], y8: [3, 4], y9: [3, 4],
      y10: [4, 5], y11: [4, 5], y12: [4, 5], y13: [4, 5],
    };
    const b = bands[key];
    if (!b) return null;
    return { min: b[0], max: b[1], mid: Math.round(((b[0] + b[1]) / 2) * 10) / 10 };
  }

  // Compare a child's RECENT recorded work against the expected band for their
  // year. Uses the last few worksheets' average complexity (self-referential,
  // from their own recorded work) and reports whether it sits below / within /
  // above the band. Deliberately free of deficit / ability / identity language:
  // "below" simply means the recorded questions were gentler than typical, which
  // is context, not judgement. Returns null when there's no year set or no
  // complexity recorded yet, so the caller can hide the line entirely.
  function standardComparison(rows, year, opts) {
    const band = expectedComplexityForYear(year);
    if (!band) return null;
    const recentN = (opts && opts.recentN) || 3;
    const list = (rows || []).slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const recent = list.slice(-recentN);
    const cx = [];
    recent.forEach((r) => {
      let avg = (r.overall && r.overall.avgComplexity != null) ? r.overall.avgComplexity : null;
      if (avg == null) {
        const vals = (r.attempts || []).map((a) => a.complexity).filter((c) => c);
        avg = vals.length ? vals.reduce((s, c) => s + c, 0) / vals.length : null;
      }
      if (avg != null) cx.push(avg);
    });
    if (!cx.length) return null;
    const recentAvg = Math.round((cx.reduce((s, c) => s + c, 0) / cx.length) * 10) / 10;
    let status;
    if (recentAvg < band.min) status = "below";
    else if (recentAvg > band.max) status = "above";
    else status = "within";
    return {
      status: status,
      recentAvg: recentAvg,
      band: band,
      worksheetsUsed: cx.length,
    };
  }

  // ---- Gap-to-Target engine (per-school) --------------------------------
  // A school's TARGET PROFILE is derived from its recorded MOCK PAPERS and the
  // child's recent HOMEWORK is compared against it. All copy uses a neutral,
  // growth-minded vocabulary ("building" → "getting there" → "meeting" →
  // "exceeding") — never deficit / ability / identity language.

  // Linear-interpolated percentile of an ascending numeric array.
  function gapPercentile(sorted, p) {
    if (!sorted.length) return null;
    if (sorted.length === 1) return sorted[0];
    const idx = p * (sorted.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  }
  // Where a recent complexity sits relative to the target band.
  function gapBandStatus(recent, band) {
    if (recent == null) return undefined;
    if (recent > band.max) return "exceeding";
    if (recent >= band.min) return "meeting";
    return (band.min - recent) <= 0.5 ? "getting there" : "building";
  }
  // Where a recent accuracy sits relative to the pass mark.
  function gapMarkStatus(recent, passMark) {
    if (recent == null || passMark == null) return undefined;
    const g = recent - passMark;
    if (g >= 5) return "exceeding";
    if (g >= 0) return "meeting";
    if (g >= -10) return "getting there";
    return "building";
  }
  // Ladder rank so "overall" can pick the gentlest (worst) of several statuses.
  function gapStatusRank(s) {
    return { building: 0, "getting there": 1, meeting: 2, exceeding: 3 }[s];
  }

  // Derive a school's target profile from its mock-paper analyses. Returns null
  // when there are no mocks or no complexity recorded yet (caller hides the card).
  function mockTargetProfile(mockRows) {
    if (!mockRows || !mockRows.length) return null;
    const flat = flattenAttempts(mockRows);
    const totalAttempts = flat.length;
    const cx = flat.map((a) => a.complexity).filter((c) => c).sort((a, b) => a - b);
    if (!cx.length) return null;
    let min, max;
    if (cx.length >= 5) {
      min = Math.round(gapPercentile(cx, 0.2));
      max = Math.round(gapPercentile(cx, 0.8));
    } else {
      min = cx[0];
      max = cx[cx.length - 1];
    }
    const mid = Math.round((cx.reduce((s, c) => s + c, 0) / cx.length) * 10) / 10;
    const topics = topicMasteryOverTime(mockRows, { topN: null }).map((t) => ({
      topic: t.topic,
      weight: totalAttempts > 0 ? Math.round((t.total / totalAttempts) * 100) / 100 : 0,
    }));
    const scores = mockRows.map((r) => r.overall && r.overall.score).filter((s) => s != null);
    const passMark = scores.length ? Math.round(scores.reduce((s, v) => s + v, 0) / scores.length) : null;
    return {
      complexityBand: { min: min, max: max, mid: mid },
      topics: topics,
      passMark: passMark,
      sampleCount: mockRows.length,
    };
  }

  // Compare recent homework against a school's target profile. Returns null with
  // no profile; a neutral, verdict-free shape when there isn't enough homework yet.
  function gapToTarget(homeworkRows, profile, opts) {
    if (!profile) return null;
    const recentN = (opts && opts.recentN) || 3;
    const band = profile.complexityBand;
    const list = (homeworkRows || []).slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (!list.length) {
      return {
        complexity: { recent: null, target: band.mid, gap: null },
        topics: { missing: profile.topics.map((t) => t.topic), weak: [], met: [] },
        accuracy: { recent: null, passMark: profile.passMark, gap: null },
        enoughData: false,
      };
    }
    // Recent complexity — average of the last few worksheets' avg complexity.
    const recent = list.slice(-recentN);
    const cxVals = [];
    recent.forEach((r) => {
      let avg = (r.overall && r.overall.avgComplexity != null) ? r.overall.avgComplexity : null;
      if (avg == null) {
        const vals = (r.attempts || []).map((a) => a.complexity).filter((c) => c);
        avg = vals.length ? vals.reduce((s, c) => s + c, 0) / vals.length : null;
      }
      if (avg != null) cxVals.push(avg);
    });
    const recentCx = cxVals.length ? Math.round((cxVals.reduce((s, c) => s + c, 0) / cxVals.length) * 10) / 10 : null;
    const cxGap = recentCx != null ? Math.round((recentCx - band.mid) * 10) / 10 : null;
    const cxStatus = gapBandStatus(recentCx, band);
    // Recent accuracy — average of the last few worksheets' overall score.
    const trend = accuracyComplexityTrend(list);
    const accVals = trend.slice(-recentN).map((p) => p.scorePct).filter((s) => s != null);
    const recentAcc = accVals.length ? Math.round(accVals.reduce((s, v) => s + v, 0) / accVals.length) : null;
    const accGap = (recentAcc != null && profile.passMark != null) ? recentAcc - profile.passMark : null;
    const accStatus = gapMarkStatus(recentAcc, profile.passMark);
    // Topic coverage — each profile topic against the child's homework topics.
    const hwTopics = topicMasteryOverTime(homeworkRows, { topN: null });
    const byTopic = {};
    hwTopics.forEach((t) => { byTopic[t.topic] = t; });
    const threshold = profile.passMark != null ? profile.passMark : 60;
    const missing = [], weak = [], met = [];
    profile.topics.forEach((pt) => {
      const h = byTopic[pt.topic];
      if (!h || h.total === 0) missing.push(pt.topic);
      else if (h.pct == null) weak.push(pt.topic);
      else if (h.pct >= threshold) met.push(pt.topic);
      else weak.push(pt.topic);
    });
    let topicStatus;
    if (missing.length) topicStatus = "building";
    else if (weak.length) topicStatus = "getting there";
    else if (met.length) topicStatus = "meeting";
    // Overall = the gentlest (worst) of the three defined dimension statuses.
    let overallStatus;
    [cxStatus, topicStatus, accStatus].forEach((s) => {
      if (s == null) return;
      if (overallStatus == null || gapStatusRank(s) < gapStatusRank(overallStatus)) overallStatus = s;
    });
    return {
      complexity: { recent: recentCx, target: band.mid, gap: cxGap, status: cxStatus },
      topics: { missing: missing, weak: weak, met: met },
      accuracy: { recent: recentAcc, passMark: profile.passMark, gap: accGap, status: accStatus },
      overallStatus: overallStatus,
      enoughData: true,
    };
  }

  // Pacing guidance for an exam countdown. gap is the remaining distance to close
  // (>=0); deltaPerWeek is the recent rate of closing it. Labels stay encouraging
  // — never "behind" / "failing".
  function pacingStatus(o) {
    o = o || {};
    const gap = o.gap || 0;
    const daysRemaining = o.daysRemaining || 0;
    const deltaPerWeek = o.deltaPerWeek || 0;
    const weeksLeft = daysRemaining / 7;
    const projectedClose = deltaPerWeek * weeksLeft;
    const onPace = projectedClose >= gap;
    let detail;
    if (onPace) {
      const weeksNeeded = deltaPerWeek > 0 ? gap / deltaPerWeek : 0;
      const spare = Math.max(0, Math.round(weeksLeft - weeksNeeded));
      detail = "At the recent rate, on track to close the gap with " + spare + " week" + (spare === 1 ? "" : "s") + " to spare.";
    } else {
      detail = "A steady bit more each week gets there.";
    }
    return {
      onPace: onPace,
      label: onPace ? "On pace 🌱" : "Building pace 💪",
      detail: detail,
    };
  }

  // ---- Levels (0–10) — composite progression layer over Gap-to-Target ----
  var LEVEL_WEIGHTS = { complexity: 0.4, accuracy: 0.35, coverage: 0.25 };
  function clamp010(n) { return Math.max(0, Math.min(10, n)); }
  function roundHalf(n) { return n == null ? null : Math.round(n * 2) / 2; }
  function cxToLevel(cx) { return cx == null ? null : clamp010(((cx - 1) / 4) * 10); }
  function accToLevel(pct) { return pct == null ? null : clamp010(pct / 10); }
  // Weighted blend, re-normalised over whichever components are present.
  function levelScore(parts) {
    var comps = [];
    if (parts.complexity != null) comps.push(["complexity", parts.complexity]);
    if (parts.accuracy != null) comps.push(["accuracy", parts.accuracy]);
    if (parts.coverage != null) comps.push(["coverage", parts.coverage]);
    if (!comps.length) return null;
    var wsum = 0, acc = 0;
    comps.forEach(function (c) { wsum += LEVEL_WEIGHTS[c[0]]; acc += LEVEL_WEIGHTS[c[0]] * c[1]; });
    return wsum > 0 ? clamp010(acc / wsum) : null;
  }
  // Neutral status for a level vs its target (reuses the Gap ladder vocabulary).
  function levelStatus(current, target) {
    if (current == null || target == null) return undefined;
    var g = current - target;
    if (g >= 0.5) return "exceeding";
    if (g >= 0) return "meeting";
    if (g >= -1) return "getting there";
    return "building";
  }
  // Current + target level for ONE subject's homework vs a target profile.
  function subjectLevel(homeworkRows, profile) {
    if (!profile) return null;
    var gap = gapToTarget(homeworkRows, profile, {});
    if (!gap) return null;
    var total = gap.topics.met.length + gap.topics.weak.length + gap.topics.missing.length;
    var target = levelScore({
      complexity: cxToLevel(profile.complexityBand.mid),
      accuracy: accToLevel(profile.passMark),
      coverage: total > 0 ? 10 : null,
    });
    if (!gap.enoughData) return { current: null, target: roundHalf(target), status: undefined, enoughData: false };
    var current = levelScore({
      complexity: cxToLevel(gap.complexity.recent),
      accuracy: accToLevel(gap.accuracy.recent),
      coverage: total > 0 ? clamp010((gap.topics.met.length / total) * 10) : null,
    });
    return { current: roundHalf(current), target: roundHalf(target), status: levelStatus(current, target), enoughData: true };
  }
  // Group analysis rows by overall.subject (pure helper for the breakdown).
  function groupBySubject(rows) {
    var out = {};
    (rows || []).forEach(function (r) {
      var subj = (r.overall && r.overall.subject) || "general";
      (out[subj] || (out[subj] = [])).push(r);
    });
    return out;
  }
  // Whole-school breakdown. bySubject = { subject: { homeworkRows, profile } }.
  function schoolLevelBreakdown(bySubject) {
    var rows = [];
    Object.keys(bySubject || {}).forEach(function (subj) {
      var e = bySubject[subj] || {};
      var lvl = subjectLevel(e.homeworkRows || [], e.profile);
      if (lvl) rows.push(Object.assign({ subject: subj }, lvl));
    });
    var mean = function (a) { return a.length ? a.reduce(function (s, v) { return s + v; }, 0) / a.length : null; };
    var cur = rows.filter(function (r) { return r.current != null; }).map(function (r) { return r.current; });
    var tgt = rows.filter(function (r) { return r.target != null; }).map(function (r) { return r.target; });
    var oCur = roundHalf(mean(cur)), oTgt = roundHalf(mean(tgt));
    return { overall: { current: oCur, target: oTgt, status: levelStatus(oCur, oTgt), enoughData: cur.length > 0 }, subjects: rows };
  }

  // ---- student profiles (pure display helpers) ----
  // Order children by their `order` field, then name — mirrors getStudents().
  function sortStudents(list) {
    return (list || []).slice().sort(function (a, b) {
      var d = (a.order || 0) - (b.order || 0);
      if (d) return d;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });
  }
  // The active child, or the first child as a fallback, or null when none exist.
  function resolveActiveStudent(students, activeId) {
    var sorted = sortStudents(students);
    if (!sorted.length) return null;
    var hit = sorted.find(function (s) { return s.id === activeId; });
    return hit || sorted[0];
  }
  // First visible character of the name, uppercased; "?" when there's nothing.
  function studentInitial(s) {
    var name = (s && s.name ? String(s.name) : "").trim();
    return name ? name.charAt(0).toUpperCase() : "?";
  }
  // Deterministic avatar colour from a fixed palette, keyed on id (or name).
  function studentColor(s) {
    var palette = ["#f97316", "#0ea5e9", "#22c55e", "#a855f7", "#ec4899", "#eab308", "#14b8a6", "#ef4444"];
    var key = String((s && (s.id || s.name)) || "");
    var sum = 0;
    for (var i = 0; i < key.length; i++) sum += key.charCodeAt(i);
    return palette[sum % palette.length];
  }
  // __ANALYTICS_END__

  // Working draft during a capture→review session (before it is saved).
  let anDraft = null;

  async function renderAnalyzer() {
    const addBtn = $("an-add");
    if (addBtn && !addBtn.__wired) {
      addBtn.__wired = true;
      addBtn.addEventListener("click", openAnalyzerCapture);
    }
    await renderAnalyzerInsights();
    await renderAnalyzerList();
  }

  // A few common tuition/worksheet providers to seed the "Where's this from?"
  // autocomplete on the very first scan, before the parent's own history exists.
  const AN_ORIGIN_SEEDS = ["AE", "Kumon", "Examberry", "School", "Bond", "CGP"];

  // Build the <option> list for the origin datalist: every distinct provider the
  // parent has used before (across all children, newest first) topped up with the
  // seeds, de-duplicated case-insensitively.
  async function buildOriginDatalist() {
    const rows = await EduStore.getAnalyses({ studentId: "*ALL*" });
    const seen = new Set();
    const vals = [];
    const add = (o) => {
      const v = (o || "").trim();
      if (!v || seen.has(v.toLowerCase())) return;
      seen.add(v.toLowerCase());
      vals.push(v);
    };
    rows.forEach((r) => add(r.origin));
    AN_ORIGIN_SEEDS.forEach(add);
    return vals.map((o) => '<option value="' + esc(o) + '">').join("");
  }

  // Capture: pick/scan a printed worksheet photo, confirm subject, run OCR (local)
  // or opt-in cloud Vision analysis (enhanced, only when the master switch is ON).
  async function openAnalyzerCapture(opts) {
    // opts lets a caller (e.g. the Mock Papers "Analyse with AI" button) reuse
    // this whole capture→review→save pipeline while tagging the saved record with
    // a different source and an optional target school. Defaults to a worksheet.
    opts = opts || {};
    const captureSource = opts.source || "worksheet";
    const captureSchoolId = opts.schoolId || null;
    const masterOn = (await EduStore.getMeta("analyzer.enhancedAi.enabled")) === true;
    const subjOpts = SUBJECTS.map((s) =>
      '<option value="' + s + '"' + (s === "maths" ? " selected" : "") + ">" + esc(SUBJECT_LABEL[s]) + "</option>").join("");
    // "Where's this from?" autocomplete: remember every provider the parent has
    // used before (across all children), then top up with a few common seeds so
    // the very first scan still has suggestions. Free text is allowed.
    const originOpts = await buildOriginDatalist();
    const enhancedBlock = masterOn
      ? '<label class="an-mode-pick"><input type="checkbox" id="an-enhanced"> ✨ Enhanced AI (beta)</label>' +
        '<label class="an-consent hidden" id="an-consent-row"><input type="checkbox" id="an-consent"> I understand this photo will be sent securely for analysis.</label>'
      : "";
    openModal("Scan a worksheet",
      '<form id="an-form" class="an-form">' +
      '<p class="hint">🔒 Private Scan reads the <b>printed questions</b> on the page. Your child\'s handwritten answers stay for you to mark with ✓ / part-marks / ✗ — the photo never leaves this device.</p>' +
      '<label>Subject<select id="an-subject">' + subjOpts + "</select></label>" +
      '<label>Where\'s this from?<input type="text" id="an-origin" list="an-origin-list" placeholder="e.g. AE, Kumon, Examberry, School" autocomplete="off"></label>' +
      '<datalist id="an-origin-list">' + originOpts + "</datalist>" +
      '<label>Worksheet photo(s)<input type="file" id="an-image" accept="image/*" multiple required>' +
      '<span class="hint an-file-hint">Take a photo or choose one or more from your library — add every page of the same worksheet.</span></label>' +
      enhancedBlock +
      '<div id="an-progress" class="an-progress hidden"><div class="an-bar"><span></span></div><span class="an-progress-txt">Reading the page…</span></div>' +
      '<div class="form-actions"><button type="submit" id="an-scan" class="btn-primary">Scan</button>' +
      '<button type="button" id="an-manual" class="btn-secondary">Enter by hand instead</button></div>' +
      "</form>");
    // Consent line is only meaningful when Enhanced AI is ticked. Scan stays
    // enabled for the local-only path (both boxes unticked); it is only blocked
    // when Enhanced AI is ticked but consent has not yet been given.
    if (masterOn) {
      const syncScan = () => {
        const enhancedOn = $("an-enhanced").checked === true;
        const consentOn = $("an-consent").checked === true;
        $("an-scan").disabled = enhancedOn && !consentOn;
      };
      $("an-enhanced").addEventListener("change", (e) => {
        $("an-consent-row").classList.toggle("hidden", !e.target.checked);
        if (!e.target.checked) $("an-consent").checked = false;
        syncScan();
      });
      $("an-consent").addEventListener("change", syncScan);
    }
    $("an-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const files = Array.from($("an-image").files || []);
      if (!files.length) return;
      const subject = $("an-subject").value;
      const origin = (($("an-origin") && $("an-origin").value) || "").trim();
      const useEnhanced = masterOn && $("an-enhanced") && $("an-enhanced").checked === true;
      const consent = !!(useEnhanced && $("an-consent") && $("an-consent").checked === true);
      const multi = files.length > 1;
      const prog = $("an-progress");
      const bar = prog.querySelector(".an-bar span");
      const txt = prog.querySelector(".an-progress-txt");
      // Block before any network call if Enhanced is on but consent is not given.
      if (useEnhanced && !consent) {
        prog.classList.remove("hidden");
        txt.textContent = "Please confirm the consent box to use Enhanced AI.";
        return;
      }
      prog.classList.remove("hidden");
      const pageWord = multi ? "pages" : "page";
      txt.textContent = useEnhanced ? ("Analysing the " + pageWord + "…") : ("Reading the " + pageWord + "…");
      // Compress → putBlob FIRST so every image survives any provider outcome.
      // blobIds keeps all pages; blobId keeps the first (legacy/thumbnail pointer).
      const blobIds = [];
      const blobs = [];
      for (const file of files) {
        let blob = file;
        try {
          blob = await compressImage(file, useEnhanced ? 1024 : 1600, useEnhanced ? 0.6 : 0.7);
          const id = await EduStore.putBlob(blob, "image/jpeg");
          if (id) blobIds.push(id);
        } catch (_) { /* keep the (uncompressed) blob for analysis regardless */ }
        blobs.push(blob);
      }
      const blobId = blobIds[0] || null;
      let analysis;
      try {
        analysis = await analyseWorksheet(blobs, {
          mode: useEnhanced ? "enhanced" : "local", subject: subject, consent: consent, source: captureSource,
          onProgress: (p) => { bar.style.width = Math.round((p || 0) * 100) + "%"; },
        });
      } catch (err) {
        // Show the real reason and stop here so the message is actually seen.
        // The photos are kept (blobIds); the parent can continue to manual review
        // with the button below rather than being dropped onto an empty screen.
        bar.style.width = "0%";
        txt.textContent = (err && err.message) || "The analysis didn't come back. Your photos are safe — you can review by hand.";
        const emptyDraft = {
          source: captureSource, schoolId: captureSchoolId, origin: origin, mode: useEnhanced ? "enhanced" : "local",
          overall: { subject: subject, score: null, avgComplexity: null }, attempts: [],
        };
        if (!$("an-review-anyway")) {
          const go = document.createElement("button");
          go.type = "button";
          go.id = "an-review-anyway";
          go.className = "btn-secondary";
          go.textContent = "Review by hand instead";
          go.addEventListener("click", () => {
            anDraft = Object.assign({ blobId: blobId, blobIds: blobIds }, emptyDraft);
            openAnalyzerReview();
          });
          prog.appendChild(go);
        }
        return;
      }
      anDraft = Object.assign({ blobId: blobId, blobIds: blobIds }, analysis, { source: captureSource, schoolId: captureSchoolId, origin: origin });
      openAnalyzerReview();
    });
    $("an-manual").addEventListener("click", () => {
      const subject = $("an-subject").value;
      const origin = (($("an-origin") && $("an-origin").value) || "").trim();
      anDraft = { blobId: null, blobIds: [], source: captureSource, schoolId: captureSchoolId, origin: origin, mode: "local", overall: { subject: subject, score: null, avgComplexity: null }, attempts: [] };
      openAnalyzerReview();
    });
  }

  // Thin wrapper: reuse the worksheet capture pipeline to analyse a school's mock
  // paper, tagging the saved analysis with source:"mock" + the chosen schoolId.
  function openMockAnalysisCapture(opts) {
    opts = opts || {};
    openAnalyzerCapture({ source: opts.source || "mock", schoolId: opts.schoolId || null });
  }

  // Page photos for the current draft as an array. Prefers the new blobIds[]
  // list but falls back to the legacy single blobId so old drafts still work.
  function anDraftBlobIds() {
    if (!anDraft) return [];
    if (Array.isArray(anDraft.blobIds) && anDraft.blobIds.length) return anDraft.blobIds.slice();
    return anDraft.blobId ? [anDraft.blobId] : [];
  }

  // Show a thumbnail for each page photo, with a 🗑 to drop a page the parent
  // doesn't want kept. Removing a thumbnail deletes that blob immediately.
  async function renderAnalyzerThumbs() {
    const wrap = $("an-thumbs");
    if (!wrap) return;
    const ids = anDraftBlobIds();
    if (ids.length < 1) { wrap.innerHTML = ""; return; }
    wrap.innerHTML = ids.map((id, i) =>
      '<div class="an-thumb" data-id="' + esc(id) + '">' +
      '<span class="an-thumb-label">Page ' + (i + 1) + "</span>" +
      (ids.length > 1 ? '<button type="button" class="an-thumb-del" aria-label="Remove this page" title="Remove page">🗑</button>' : "") +
      "</div>").join("");
    // Fill in each image asynchronously (getBlob is async).
    for (const el of wrap.querySelectorAll(".an-thumb")) {
      const id = el.dataset.id;
      const b = await EduStore.getBlob(id);
      if (b && b.blob) {
        const img = document.createElement("img");
        img.className = "an-thumb-img";
        img.alt = "worksheet page";
        img.src = trackURL(URL.createObjectURL(b.blob));
        el.insertBefore(img, el.firstChild);
      }
      const del = el.querySelector(".an-thumb-del");
      if (del) del.addEventListener("click", async () => {
        anDraft.blobIds = anDraftBlobIds().filter((x) => x !== id);
        if (anDraft.blobId === id) anDraft.blobId = anDraft.blobIds[0] || null;
        await EduStore.deleteBlob(id);
        renderAnalyzerThumbs();
      });
    }
  }

  // Review + tag: the parent confirms subject, edits/adds questions, records marks
  // (partial allowed), optional error category + support level, and approves.
  function openAnalyzerReview() {
    if (!anDraft) return;
    const subjOpts = SUBJECTS.map((s) =>
      '<option value="' + s + '"' + (s === anDraft.overall.subject ? " selected" : "") + ">" + esc(SUBJECT_LABEL[s]) + "</option>").join("");
    // Normalize page photos to an array (supports legacy single-blob records).
    const pageBlobIds = anDraftBlobIds();
    // Delete-after-approval only applies to the cloud (enhanced) path; local
    // photos are already on-device only, so they are kept and no option is shown.
    const isEnhanced = anDraft.mode === "enhanced" && pageBlobIds.length;
    const photoWord = pageBlobIds.length > 1 ? "photos" : "photo";
    const keepBlock = isEnhanced
      ? '<label class="an-keep"><input type="checkbox" id="an-keep-image"> Keep ' + photoWord + ' on device (otherwise ' + (pageBlobIds.length > 1 ? "they are" : "it is") + ' deleted after you approve).</label>'
      : "";
    const overallNote = (anDraft.overall && anDraft.overall.reasoningSummary)
      ? '<p class="an-ai-note">' + esc(anDraft.overall.reasoningSummary) + "</p>" : "";
    openModal("Review worksheet",
      '<div class="an-review">' +
      '<div class="an-intro">' +
      "<p><strong>Here's what the scan found.</strong> Quickly check it, then save — it takes about a minute.</p>" +
      "<ol>" +
      "<li><strong>Check the question text</strong> — fix any words the scan got wrong, and tap 🗑 to remove anything that isn't a question (like a title or your child's name).</li>" +
      "<li><strong>Mark it</strong> — tap ✓ if she got it right, ✗ if not, or type the marks (e.g. 2 out of 3).</li>" +
      '<li><strong>Save</strong> — that\'s it. Adding extra detail is optional.</li>' +
      "</ol>" +
      "</div>" +
      '<div id="an-thumbs" class="an-thumbs"></div>' +
      '<label>Subject<select id="an-r-subject">' + subjOpts + "</select></label>" +
      overallNote +
      '<div id="an-rows"></div>' +
      '<button type="button" id="an-add-q" class="btn-secondary">＋ Add a question</button>' +
      keepBlock +
      '<div class="form-actions"><button type="button" id="an-save" class="btn-primary">Save worksheet</button></div>' +
      "</div>");
    $("an-r-subject").addEventListener("change", () => { anDraft.overall.subject = $("an-r-subject").value; });
    renderAnalyzerThumbs();
    renderAnalyzerRows();
    $("an-add-q").addEventListener("click", () => {
      anDraft.attempts.push(makeAttempt("", anDraft.overall.subject));
      renderAnalyzerRows();
    });
    $("an-save").addEventListener("click", saveAnalysis);
  }

  function renderAnalyzerRows() {
    const wrap = $("an-rows");
    if (!wrap) return;
    if (!anDraft.attempts.length) {
      wrap.innerHTML = '<p class="empty">No questions found. Tap “＋ Add a question” to record them by hand.</p>';
      return;
    }
    const enhanced = anDraft.mode === "enhanced";
    wrap.innerHTML = anDraft.attempts.map((a, i) => {
      const outcome = attemptOutcome(a);
      const errOpts = ['<option value="">— what happened? (optional) —</option>'].concat(
        AN_ERROR_CATEGORIES.map((c) => '<option value="' + c.key + '"' + (a.errorType === c.key ? " selected" : "") + ">" + esc(c.label) + "</option>")).join("");
      const supOpts = ['<option value="">— support (optional) —</option>'].concat(
        AN_SUPPORT_LEVELS.map((c) => '<option value="' + c.key + '"' + (a.supportLevel === c.key ? " selected" : "") + ">" + esc(c.label) + "</option>")).join("");
      const showErr = outcome === "incorrect" || outcome === "partial";
      const needsFlag = a.needsReview === true || (a.confidence != null && a.confidence < 0.6);
      const badge = needsFlag ? '<span class="an-badge">Not sure — please check</span>' : "";
      // Show the AI's right/wrong judgement at a glance by highlighting the
      // matching button; the parent can still tap the other one to override.
      const tickActive = outcome === "correct" ? " active" : "";
      const crossActive = outcome === "incorrect" ? " active" : "";
      const aiNote = a.reasoningSummary ? '<p class="an-ai-note">' + esc(a.reasoningSummary) + "</p>" : "";
      const answers = enhanced
        ? '<div class="an-answers">' +
          '<label class="an-answer">Their answer <small class="an-answer-hint">(what your child wrote)</small><input class="an-q-sa" type="text" value="' + esc(a.studentAnswer || "") + '" /></label>' +
          '<label class="an-answer">Expected <small class="an-answer-hint">(the correct answer)</small><input class="an-q-ea" type="text" value="' + esc(a.expectedAnswer || "") + '" /></label>' +
          "</div>"
        : "";
      return '<div class="an-row' + (needsFlag ? " an-needs-review" : "") + '" data-idx="' + i + '">' +
        '<div class="an-q-head">' +
        '<label class="an-q-label">Question ' + (i + 1) +
        '<textarea class="an-q-text" rows="2" placeholder="Type the question here">' + esc(a.questionText) + "</textarea></label>" +
        badge +
        '<button type="button" class="an-q-del" aria-label="Remove this question" title="Remove">🗑</button>' +
        "</div>" +
        aiNote +
        answers +
        '<div class="an-q-controls">' +
        '<span class="an-mark-label">How did she do?</span>' +
        '<button type="button" class="an-tick' + tickActive + '" title="Got it right (full marks)">✓ Right</button>' +
        '<button type="button" class="an-cross' + crossActive + '" title="Got it wrong (no marks)">✗ Wrong</button>' +
        '<span class="an-marks">or marks: <input class="an-q-aw" type="number" min="0" step="0.5" placeholder="got" value="' + (a.marksAwarded == null ? "" : a.marksAwarded) + '" /> out of <input class="an-q-av" type="number" min="1" step="0.5" placeholder="max" value="' + (a.marksAvailable == null ? "" : a.marksAvailable) + '" /></span>' +
        "</div>" +
        '<details class="an-detail">' +
        "<summary>Add detail (optional)</summary>" +
        '<label class="an-detail-field an-q-err-wrap' + (showErr ? "" : " hidden") + '">What happened?' +
        '<select class="an-q-err">' + errOpts + "</select></label>" +
        '<label class="an-detail-field">How much help did she need?<select class="an-q-sup">' + supOpts + "</select></label>" +
        '<label class="an-detail-field an-cx">How tricky was it? (1 = easy, 5 = hard)<input class="an-q-cx" type="number" min="1" max="5" value="' + (a.complexity || 2) + '" /></label>' +
        "</details>" +
        '<label class="an-approve"><input type="checkbox" class="an-q-ok"' + (a.parentApproved ? " checked" : "") + "> I've checked this one</label>" +
        "</div>";
    }).join("");
    // Mark an AI-prefilled attempt as parent-corrected when the parent edits it.
    const markCorrected = (a) => { if (enhanced) a.parentCorrected = true; };
    // Wire each row. Values write straight back into anDraft.attempts.
    wrap.querySelectorAll(".an-row").forEach((row) => {
      const i = Number(row.dataset.idx);
      const a = anDraft.attempts[i];
      row.querySelector(".an-q-text").addEventListener("input", (e) => {
        a.questionText = e.target.value;
        a.topic = guessTopic(a.questionText, anDraft.overall.subject);
        markCorrected(a);
      });
      const sa = row.querySelector(".an-q-sa"), ea = row.querySelector(".an-q-ea");
      if (sa) sa.addEventListener("input", (e) => { a.studentAnswer = e.target.value; markCorrected(a); });
      if (ea) ea.addEventListener("input", (e) => { a.expectedAnswer = e.target.value; markCorrected(a); });
      const aw = row.querySelector(".an-q-aw"), av = row.querySelector(".an-q-av");
      const syncMarks = () => {
        a.marksAwarded = aw.value === "" ? null : Number(aw.value);
        a.marksAvailable = av.value === "" ? null : Number(av.value);
        markCorrected(a);
        renderAnalyzerRows();
      };
      aw.addEventListener("change", syncMarks);
      av.addEventListener("change", syncMarks);
      row.querySelector(".an-tick").addEventListener("click", () => {
        const max = a.marksAvailable || 1; a.marksAvailable = max; a.marksAwarded = max; markCorrected(a); renderAnalyzerRows();
      });
      row.querySelector(".an-cross").addEventListener("click", () => {
        a.marksAvailable = a.marksAvailable || 1; a.marksAwarded = 0; markCorrected(a); renderAnalyzerRows();
      });
      row.querySelector(".an-q-cx").addEventListener("change", (e) => { a.complexity = Math.max(1, Math.min(5, Number(e.target.value) || 2)); markCorrected(a); });
      row.querySelector(".an-q-err").addEventListener("change", (e) => { a.errorType = e.target.value; markCorrected(a); });
      row.querySelector(".an-q-sup").addEventListener("change", (e) => { a.supportLevel = e.target.value; markCorrected(a); });
      row.querySelector(".an-q-ok").addEventListener("change", (e) => { a.parentApproved = e.target.checked; a.needsReview = !e.target.checked; });
      row.querySelector(".an-q-del").addEventListener("click", () => { anDraft.attempts.splice(i, 1); renderAnalyzerRows(); });
    });
  }

  async function saveAnalysis() {
    if (!anDraft) return;
    const attempts = anDraft.attempts.filter((a) => (a.questionText || "").trim() || a.marksAwarded != null);
    // Compute overall from marked attempts only.
    const marked = attempts.filter((a) => a.marksAvailable != null && a.marksAvailable > 0);
    let score = null;
    if (marked.length) {
      const got = marked.reduce((s, a) => s + (a.marksAwarded || 0), 0);
      const max = marked.reduce((s, a) => s + (a.marksAvailable || 0), 0);
      score = max > 0 ? Math.round((got / max) * 100) : null;
    }
    const cx = attempts.filter((a) => a.complexity);
    const avgComplexity = cx.length ? Math.round((cx.reduce((s, a) => s + a.complexity, 0) / cx.length) * 10) / 10 : null;
    // AI metadata is additive. Enhanced captures may delete the on-device photo
    // after approval; local captures always keep the photo (no cloud copy exists).
    const enhanced = anDraft.mode === "enhanced";
    const keep = $("an-keep-image") ? $("an-keep-image").checked === true : !enhanced;
    const pageBlobIds = anDraftBlobIds();
    const record = {
      source: anDraft.source || "worksheet",
      schoolId: anDraft.schoolId || null,
      // "Where's this from?" provider label used to group the list (e.g. AE,
      // Kumon, Examberry). Empty means it lands in the "Unsorted" folder.
      origin: (anDraft.origin || "").trim(),
      // Worksheet-level progress: the parent flips this with an explicit "Mark
      // done" button on the card. Starts not-done.
      done: false,
      doneAt: null,
      mode: anDraft.mode || "local",
      provider: enhanced ? "anthropic" : null,
      aiConfidence: (anDraft.overall && anDraft.overall.aiConfidence) != null ? anDraft.overall.aiConfidence : null,
      imageDeletable: enhanced ? !keep : false,
      blobId: pageBlobIds[0] || null,
      blobIds: pageBlobIds.slice(),
      overall: {
        subject: anDraft.overall.subject,
        score: score,
        avgComplexity: avgComplexity,
        reasoningSummary: (anDraft.overall && anDraft.overall.reasoningSummary) || "",
      },
      attempts: attempts,
    };
    // Delete-after-approval ordering: save the record with the blob pointers
    // nulled FIRST, then delete the blobs, so a failed delete never leaves a
    // dangling pointer. Applies across all page photos.
    if (enhanced && !keep && pageBlobIds.length) {
      record.blobId = null;
      record.blobIds = [];
      await EduStore.addAnalysis(record);
      for (const id of pageBlobIds) await EduStore.deleteBlob(id);
    } else {
      await EduStore.addAnalysis(record);
    }
    anDraft = null;
    closeModal();
    renderAnalyzer();
  }

  async function renderAnalyzerList() {
    const list = $("an-list");
    if (!list) return;
    const rows = await EduStore.getAnalyses();
    if (!rows.length) {
      list.innerHTML = '<p class="empty">No worksheets yet — tap “📸 Scan a worksheet” to add the first one. 🌟</p>';
      return;
    }
    list.innerHTML = "";
    // Two-level folders: Subject → Provider ("Where's this from?"). Cards keep the
    // newest-first order getAnalyses already applied. Thumbnails are filled in a
    // second async pass so the whole tree renders synchronously first.
    const thumbJobs = [];
    const bySubject = new Map();
    for (const r of rows) {
      const subj = (r.overall && r.overall.subject) || "other";
      if (!bySubject.has(subj)) bySubject.set(subj, []);
      bySubject.get(subj).push(r);
    }
    // Known subjects first (in SUBJECTS order), then any unexpected ones.
    const subjOrder = SUBJECTS.filter((s) => bySubject.has(s))
      .concat(Array.from(bySubject.keys()).filter((s) => SUBJECTS.indexOf(s) === -1));
    for (const subj of subjOrder) {
      const subjRows = bySubject.get(subj);
      const subjLabel = SUBJECT_LABEL[subj] || subj;
      const subjDone = subjRows.filter((r) => r.done).length;
      const det = document.createElement("details");
      det.className = "an-folder";
      det.open = true;
      det.innerHTML = '<summary class="an-folder-head">' +
        '<span class="an-folder-name">' + esc(subjLabel) + "</span>" +
        '<span class="an-folder-meta">' + subjRows.length + " worksheet" + (subjRows.length === 1 ? "" : "s") +
        " · " + subjDone + " done</span></summary>";
      // Sub-group by provider; blank origin collapses into "Unsorted" (last).
      const byOrigin = new Map();
      for (const r of subjRows) {
        const o = (r.origin || "").trim() || "Unsorted";
        if (!byOrigin.has(o)) byOrigin.set(o, []);
        byOrigin.get(o).push(r);
      }
      const origins = Array.from(byOrigin.keys()).sort((a, b) =>
        a === "Unsorted" ? 1 : b === "Unsorted" ? -1 : a.localeCompare(b));
      for (const o of origins) {
        const oRows = byOrigin.get(o);
        const oDone = oRows.filter((r) => r.done).length;
        const grp = document.createElement("div");
        grp.className = "an-origin-group";
        grp.innerHTML = '<div class="an-origin-head">' +
          '<span class="an-origin-name">📁 ' + esc(o) + "</span>" +
          '<span class="an-origin-meta">' + oDone + "/" + oRows.length + " done</span></div>";
        for (const r of oRows) grp.appendChild(buildAnalysisCard(r, thumbJobs));
        det.appendChild(grp);
      }
      list.appendChild(det);
    }
    for (const job of thumbJobs) await job();
  }

  // Build one worksheet card (synchronous). Any thumbnail fetch is queued into
  // `thumbJobs` for the caller to await, so the folder tree can render at once.
  function buildAnalysisCard(r, thumbJobs) {
    const row = document.createElement("div");
    row.className = "an-card" + (r.done ? " an-done" : "");
    const subj = SUBJECT_LABEL[r.overall && r.overall.subject] || (r.overall && r.overall.subject) || "";
    const scoreChip = (r.overall && r.overall.score != null) ? '<span class="score-badge">' + r.overall.score + "%</span>" : "";
    const cxChip = (r.overall && r.overall.avgComplexity != null) ? '<span class="chip">~ complexity ' + r.overall.avgComplexity + "</span>" : "";
    const approved = (r.attempts || []).filter((a) => a.parentApproved).length;
    const okChip = approved ? '<span class="chip an-ok">✓ ' + approved + " approved</span>" : "";
    const statusChip = r.done
      ? '<span class="chip an-done-chip">✓ Done</span>'
      : '<span class="chip an-pending-chip">In progress</span>';
    const date = new Date(r.createdAt || Date.now()).toISOString().slice(0, 10);
    row.innerHTML =
      '<div class="thumb"></div>' +
      '<div class="entry-body"><div class="entry-top">' +
      '<span class="entry-subj">' + esc(subj) + "</span>" +
      '<span class="entry-date">' + esc(date) + "</span>" + scoreChip + "</div>" +
      '<div class="an-chips">' + statusChip + cxChip + okChip +
      '<span class="chip">' + (r.attempts || []).length + " questions</span></div>" +
      "</div>" +
      '<div class="an-card-actions">' +
      '<button type="button" class="an-done-btn' + (r.done ? " is-done" : "") + '">' + (r.done ? "Undo done" : "Mark done") + "</button>" +
      '<button type="button" class="entry-del" aria-label="Delete">🗑</button>' +
      "</div>";
    if (thumbJobs && r.blobId) {
      thumbJobs.push(async () => {
        const b = await EduStore.getBlob(r.blobId);
        if (b && b.blob) {
          const img = document.createElement("img");
          img.className = "thumb";
          img.alt = "worksheet";
          img.src = trackURL(URL.createObjectURL(b.blob));
          const ph = row.querySelector(".thumb");
          if (ph) ph.replaceWith(img);
        }
      });
    }
    row.querySelector(".entry-del").addEventListener("click", async () => {
      if (!confirm("Delete this worksheet?")) return;
      await EduStore.deleteAnalysis(r.id);
      renderAnalyzer();
    });
    row.querySelector(".an-done-btn").addEventListener("click", async () => {
      const next = !r.done;
      await EduStore.updateAnalysis(r.id, { done: next, doneAt: next ? Date.now() : null });
      renderAnalyzer();
    });
    return row;
  }

  // ---- local insights (offline, evidence-only; a summary of recorded results) ----
  // These are "your recorded results, summarised" — NOT AI analysis. Every string
  // is count/time-bounded and free of deficit / identity / destiny language.
  // Counts ALL attempted questions, clearly labelling approved vs unconfirmed.
  async function renderAnalyzerInsights() {
    const el = $("an-insights");
    if (!el) return;
    const rows = await EduStore.getAnalyses();
    const counts = approvedVsUnconfirmed(rows);
    if (!counts.total) {
      el.innerHTML = '<div class="card an-insights"><p class="hint">Once you scan a worksheet, a summary of your recorded results appears here. 🌱</p></div>';
      return;
    }
    const trend = accuracyComplexityTrend(rows);
    const yearGroup = (await EduStore.getMeta("student.yearGroup")) || "";
    const standard = standardComparison(rows, yearGroup);
    const allTopics = topicMasteryOverTime(rows, { topN: null });
    const topics = allTopics.slice(0, 6);
    const moreCount = allTopics.length - topics.length;
    const errs = errorPatternEvolution(rows);
    const indep = independenceTrend(rows);

    const parts = [];
    // 1. Banner — approved vs unconfirmed.
    const qWord = counts.total === 1 ? "question" : "questions";
    parts.push('<p class="an-banner">Based on ' + counts.total + " recorded " + qWord +
      " — " + counts.approved + " confirmed by you. 💛</p>");
    // 2. Progress over time (canvas injected here; drawn after innerHTML is set).
    parts.push("<h3>Progress over time</h3>");
    parts.push('<canvas id="an-trend" class="an-trend"></canvas>');
    if (trend.length < 2) parts.push('<p class="hint">Scan a few more worksheets to see the trend build. 🌱</p>');
    // 2b. Expected-level guide (only when a school year is set and complexity has
    // been recorded). A gentle, self-referential comparison — context, not a
    // verdict — kept free of deficit / ability / identity language.
    if (standard) {
      const b = standard.band;
      const bandTxt = b.min === b.max ? String(b.min) : (b.min + "–" + b.max);
      let line;
      if (standard.status === "within") {
        line = "Recent work is sitting right around the level typical for this school year (about " +
          standard.recentAvg + " on a 1–5 scale; typical is " + bandTxt + "). 🌟";
      } else if (standard.status === "above") {
        line = "Recent work has been reaching a little beyond the level typical for this school year (about " +
          standard.recentAvg + " on a 1–5 scale; typical is " + bandTxt + "). Lovely stretch. 🚀";
      } else {
        line = "Recent worksheets have been gentler than the level typical for this school year (about " +
          standard.recentAvg + " on a 1–5 scale; typical is " + bandTxt + "). A few more challenging questions could be a nice next step. 🌱";
      }
      parts.push('<h4>Compared with the school year</h4>');
      parts.push('<p class="hint">' + line + "</p>");
      parts.push('<p class="hint an-standard-note">This is a gentle guide from her own recorded work, not a formal school assessment.</p>');
    }
    // 3. Topic mastery — a chip per topic with a delta arrow + a warm narrative line.
    if (topics.length) {
      parts.push("<h4>Topic mastery</h4>");
      const chips = topics.map((tp) => {
        const label = tp.topic === "general" ? "these questions" : tp.topic;
        let arrow, cls;
        if (tp.delta != null && tp.delta > 0) { arrow = "▲"; cls = "an-delta-up"; }
        else if (tp.delta != null && tp.delta < 0) { arrow = "▼"; cls = "an-delta-down"; }
        else { arrow = "→"; cls = "an-delta-flat"; }
        const pctTxt = tp.pct == null ? "—" : tp.pct + "%";
        return '<span class="chip">' + esc(label) + " " + pctTxt +
          ' <span class="' + cls + '">' + arrow + "</span>" +
          '<span class="an-sub-count">(' + tp.total + " recorded · " + tp.approved + " confirmed)</span></span>";
      }).join("");
      parts.push('<div class="an-topic-row">' + chips + "</div>");
      if (moreCount > 0) parts.push('<p class="hint">…and ' + moreCount + " more topic" + (moreCount === 1 ? "" : "s") + " recorded.</p>");
      const narr = topics.filter((tp) => tp.pct != null).map((tp) => {
        const label = tp.topic === "general" ? "these questions" : tp.topic;
        const cap = label.charAt(0).toUpperCase() + label.slice(1);
        return tp.pct >= 80
          ? "<li>You're doing well on " + esc(label) + " — " + tp.pct + "% recorded. 🌟</li>"
          : "<li>" + esc(cap) + " is worth a little more practice (" + tp.pct + "% recorded). 💪</li>";
      }).join("");
      if (narr) parts.push("<ul>" + narr + "</ul>");
    }
    // 4. Common mistakes — recurring vs fading.
    if (errs.length) {
      parts.push("<h4>Common mistakes</h4>");
      const chips = errs.map((e) => {
        const lbl = (AN_ERROR_CATEGORIES.find((c) => c.key === e.key) || {}).label || e.key;
        const tag = e.trend === "fading" ? "↘ easing 🌱" : e.trend === "rising" ? "↗ recurring 💬" : "· steady";
        return '<span class="chip">' + esc(lbl) + " " + e.total + " " + tag + "</span>";
      }).join("");
      parts.push('<div class="an-topic-row">' + chips + "</div>");
    }
    // 5. Working independently.
    if (indep.series.length) {
      parts.push("<h4>Working independently</h4>");
      if (indep.delta != null && indep.delta > 0) {
        parts.push('<p class="hint">More on her own lately — ' + indep.firstPct + "% → " + indep.lastPct + "%. 🌟</p>");
      } else if (indep.delta != null && indep.delta < 0) {
        parts.push('<p class="hint">A little more support lately (' + indep.firstPct + "% → " + indep.lastPct + "%). That's fine — worth a chat. 💬</p>");
      } else {
        parts.push('<p class="hint">On her own about ' + indep.lastPct + "% of the time lately. 🌱</p>");
      }
    }
    el.innerHTML = '<div class="card an-insights">' + parts.join("") + "</div>";
    const cv = $("an-trend");
    if (cv) drawTrendChart(cv, trend.map((p) => ({ t: p.t, pct: p.scorePct, cx: p.avgComplexity })), { label: "Accuracy over time" });
  }
  // ========== END HOMEWORK ANALYZER ==========

  // ============ PRACTICE (weak-area re-attempts) ============
  // Re-practise questions the Analyzer marked incorrect/partial, grouped by
  // subject + topic + error type (via the pure blindSpotGroups). Per-question
  // mastery lives in meta (same seam as the games) so it persists across
  // devices via backup/sync. Shape: { [groupKey::qkey]: { seen, correct } }.
  const PRACTICE_MASTER_AT = 2; // correct answers before a question is cleared

  async function loadPracticeMastery() {
    const sid = await EduStore.getActiveStudentId();
    const map = await EduStore.getMeta("practiceMastery." + sid);
    return { key: "practiceMastery." + sid, map: map || {} };
  }
  function practiceQKey(group, q) { return group.key + "::" + q.qkey; }
  function practiceGroupLabel(group) {
    const subj = SUBJECT_LABEL[group.subject] || group.subject || "General";
    const bits = [subj];
    if (group.topic && group.topic !== "general") bits.push(group.topic);
    const err = (AN_ERROR_CATEGORIES.find((c) => c.key === group.errorType) || {}).label || "";
    return { label: bits.join(" · "), err: err };
  }

  async function renderPractice() {
    const el = $("practice-list");
    if (!el) return;
    const groups = blindSpotGroups(await EduStore.getAnalyses());
    const { map: mastery } = await loadPracticeMastery();
    // Enhanced-AI master switch gates the cloud "generate similar" affordance for
    // groups the offline Ninja engine can't reproduce (all non-maths, plus maths
    // topics like fractions/geometry). Consent is still asked per use before send.
    const aiOn = (await EduStore.getMeta("analyzer.enhancedAi.enabled")) === true;
    // Keep only groups with questions not yet cleared (correct < PRACTICE_MASTER_AT).
    const active = groups.map((g) => ({
      group: g,
      remaining: g.questions.filter((q) => {
        const rec = mastery[practiceQKey(g, q)];
        return !rec || (rec.correct || 0) < PRACTICE_MASTER_AT;
      }),
    })).filter((x) => x.remaining.length > 0);

    if (!active.length) {
      el.innerHTML = '<div class="card"><p class="empty">' + (groups.length
        ? "Every practice question has been mastered — brilliant work! 🌟 Scan more worksheets to keep the practice growing."
        : "No practice questions yet. When a scanned worksheet has a question that didn't go quite right, it'll appear here to try again. 🌱") + "</p></div>";
      return;
    }

    el.innerHTML = active.map((x, i) => {
      const info = practiceGroupLabel(x.group);
      const n = x.remaining.length;
      const errChip = info.err ? '<span class="chip">' + esc(info.err) + "</span>" : "";
      // Maths arithmetic groups can generate fresh, auto-checkable practice
      // offline via the Ninja engine. Everything else can be regenerated by the
      // cloud AI (opt-in) so the two buttons are mutually exclusive per group.
      const canNinja = !!mathsNinjaCatForGroup(x.group);
      const genBtn = canNinja
        ? '<button type="button" class="btn-secondary practice-generate" data-i="' + i + '">Generate more like these ✨</button>'
        : (aiOn
          ? '<button type="button" class="btn-secondary practice-ai" data-i="' + i + '">Generate similar (AI) ✨</button>'
          : "");
      return '<div class="card practice-group">' +
        '<div class="practice-head"><h3>' + esc(info.label) + "</h3>" + errChip + "</div>" +
        '<p class="hint">' + n + " " + (n === 1 ? "question" : "questions") + " to practise 🌱</p>" +
        '<div class="practice-actions">' +
        '<button type="button" class="btn-primary practice-start" data-i="' + i + '">Practise</button>' +
        genBtn + "</div></div>";
    }).join("");
    el.querySelectorAll(".practice-start").forEach((b) => {
      b.addEventListener("click", () => {
        const x = active[parseInt(b.dataset.i, 10)];
        openPracticeSession(x.group, x.remaining);
      });
    });
    el.querySelectorAll(".practice-generate").forEach((b) => {
      b.addEventListener("click", () => {
        const x = active[parseInt(b.dataset.i, 10)];
        const extra = buildGeneratedPracticeRound(x.group, 5);
        if (extra.length) openPracticeSession(x.group, extra, { generatedRound: true });
      });
    });
    el.querySelectorAll(".practice-ai").forEach((b) => {
      b.addEventListener("click", () => {
        const x = active[parseInt(b.dataset.i, 10)];
        startAiPractice(x.group, x.remaining);
      });
    });
  }

  // Number Ninja category this group can generate fresh practice for (or null).
  // Kept out of the pure block because it just reads the pure mapping; the games'
  // generator (buildNinjaQuestion) lives in the same IIFE scope.
  function practiceNinjaCat(group) { return mathsNinjaCatForGroup(group); }

  // Turn one generated Ninja question into the practice loop's question shape.
  // `generated:true` marks it ephemeral so it never writes practiceMastery (that
  // store graduates the STORED blind-spot list; generated rounds are bonus reps).
  function ninjaToPracticeQ(cat, rng) {
    const q = buildNinjaQuestion(cat, rng || Math.random);
    return {
      questionText: q.prompt + " = ?",
      expectedAnswer: String(q.answer),
      studentAnswer: null,
      qkey: "gen:" + q.prompt,
      generated: true,
    };
  }
  function buildGeneratedPracticeRound(group, count) {
    const cat = practiceNinjaCat(group);
    if (!cat) return [];
    const out = [];
    for (let i = 0; i < count; i++) out.push(ninjaToPracticeQ(cat, Math.random));
    return out;
  }

  // Cloud (opt-in) practice generation for groups the offline engine can't
  // reproduce. Sends ONLY derived wrong-question text + expected answers — never
  // photos, names, or notes. Gated on the master switch + being online; the
  // caller collects per-use consent first. Returns practice-shaped questions
  // marked generated:true (ephemeral — they never write practiceMastery).
  async function generatePracticeQuestions(group, count) {
    const enabled = await EduStore.getMeta("analyzer.enhancedAi.enabled");
    if (enabled !== true && enabled !== "true") {
      throw new Error("Enhanced AI is turned off. You can turn it on in Settings.");
    }
    if (!navigator.onLine) {
      throw new Error("You're offline — connect to the internet to generate practice.");
    }
    // Forward at most a handful of examples for skill/difficulty reference.
    const samples = (group.questions || [])
      .filter((q) => q && (q.questionText || "").trim())
      .slice(0, 6)
      .map((q) => ({
        questionText: String(q.questionText),
        expectedAnswer: q.expectedAnswer != null ? String(q.expectedAnswer) : "",
      }));
    if (!samples.length) throw new Error("There are no questions to base practice on.");
    const res = await fetch("/api/generate-practice", {
      method: "POST",
      headers: await aiAuthHeaders(),
      body: JSON.stringify({
        subject: group.subject || "",
        topic: group.topic || "",
        errorType: group.errorType || "",
        samples: samples,
        count: count || 5,
      }),
    });
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (!res.ok) throw new Error((data && data.error) || ("HTTP " + res.status));
    const arr = Array.isArray(data && data.questions) ? data.questions : [];
    const mapped = arr
      .map((q, i) => ({
        questionText: String((q && q.questionText) || "").trim(),
        expectedAnswer: String((q && q.expectedAnswer) || "").trim(),
        hint: String((q && q.hint) || "").trim(),
        studentAnswer: null,
        qkey: "ai:" + i + ":" + String((q && q.questionText) || ""),
        generated: true,
      }))
      .filter((q) => q.questionText && q.expectedAnswer);
    if (!mapped.length) throw new Error("No usable practice questions came back. Please try again.");
    return mapped;
  }

  // Per-use consent gate → generate → run the practice loop over the AI batch.
  // Consent is asked every time (nothing is remembered) since data leaves the
  // device; the child's stored blind-spot list is untouched (generated reps).
  function startAiPractice(group, remaining) {
    const info = practiceGroupLabel(group);
    openModal("Generate similar practice ✨",
      '<p class="hint">We\'ll send just the text of these ' + (info.label ? esc(info.label) + " " : "") +
      "questions (and their answers) securely to create fresh ones to practise. " +
      "No photos, names, or notes are sent.</p>" +
      '<label class="an-consent"><input type="checkbox" id="ai-practice-consent"> ' +
      "I understand this question text will be sent securely to generate practice.</label>" +
      '<div class="vq-feedback" id="ai-practice-status"></div>' +
      '<div class="form-actions">' +
      '<button type="button" id="ai-practice-go" class="btn-primary" disabled>Generate</button>' +
      '<button type="button" id="ai-practice-cancel" class="btn-secondary">Cancel</button>' +
      "</div>");
    const consent = $("ai-practice-consent");
    const go = $("ai-practice-go");
    const status = $("ai-practice-status");
    consent.addEventListener("change", () => { go.disabled = !consent.checked; });
    $("ai-practice-cancel").addEventListener("click", closeModal);
    go.addEventListener("click", async () => {
      if (!consent.checked) return;
      go.disabled = true;
      status.innerHTML = '<span class="spinner"></span> Creating fresh questions…';
      try {
        const questions = await generatePracticeQuestions(group, 5);
        closeModal();
        openPracticeSession(group, questions, { generatedRound: true });
      } catch (err) {
        status.className = "vq-feedback vq-fb-no";
        status.textContent = (err && err.code === "auth") ? err.message : ("Couldn't generate practice: " + err.message);
        go.disabled = false;
      }
    });
  }

  async function openPracticeSession(group, questions, opts) {
    opts = opts || {};
    const { key: masteryKey, map: mastery } = await loadPracticeMastery();
    const info = practiceGroupLabel(group);
    const round = (questions || []).slice();
    const canGenerate = !!practiceNinjaCat(group);
    let idx = 0, score = 0, answered = false;
    openModal(info.label, '<div id="pq"></div>', { large: true });
    renderQuestion();

    function recordOutcome(q, correct) {
      if (q.generated) return; // generated reps don't graduate the stored list
      const k = practiceQKey(group, q);
      const rec = mastery[k] || { seen: 0, correct: 0 };
      rec.seen++;
      if (correct) rec.correct++;
      mastery[k] = rec;
      EduStore.setMeta(masteryKey, mastery);
    }
    // Parent override: a wrong attempt already bumped seen (correct+0); now count
    // it as correct so it can still be cleared.
    function recordOverride(q) {
      if (q.generated) return;
      const k = practiceQKey(group, q);
      const rec = mastery[k] || { seen: 0, correct: 0 };
      rec.correct++;
      mastery[k] = rec;
      EduStore.setMeta(masteryKey, mastery);
    }

    function renderQuestion() {
      answered = false;
      const q = round[idx];
      const hasExpected = q.expectedAnswer != null && String(q.expectedAnswer).trim() !== "";
      const last = q.studentAnswer && String(q.studentAnswer).trim()
        ? '<p class="hint">Last time you wrote: ' + esc(q.studentAnswer) + "</p>" : "";
      $("pq").innerHTML =
        '<div class="vq-progress">Question ' + (idx + 1) + " of " + round.length + " · Score " + score + "</div>" +
        '<div class="pq-question" tabindex="-1">' + esc(q.questionText) + "</div>" + last +
        '<form id="pq-form" class="pq-form" autocomplete="off">' +
        '<input id="pq-input" class="pq-input" type="text" placeholder="Type your answer" />' +
        '<div class="form-actions">' +
        '<button type="submit" class="btn-primary">Check</button>' +
        '<button type="button" id="pq-reveal" class="btn-secondary">Show answer</button>' +
        "</div></form>" +
        '<div class="vq-feedback" id="pq-feedback"></div>' +
        '<div id="pq-next-wrap"></div>';
      const input = $("pq-input");
      if (input) input.focus();
      $("pq-form").addEventListener("submit", (e) => {
        e.preventDefault();
        if (answered) return;
        // With no expected answer to check against, "Check" acts as a reveal.
        if (!hasExpected) return finish(false, true);
        finish(answersMatch($("pq-input").value, q.expectedAnswer), false);
      });
      $("pq-reveal").addEventListener("click", () => { if (!answered) finish(false, true); });

      function finish(correct, revealed) {
        answered = true;
        if (correct) score++;
        recordOutcome(q, correct);
        if (input) input.disabled = true;
        const fb = $("pq-feedback");
        if (correct) {
          fb.className = "vq-feedback vq-fb-ok";
          fb.textContent = "Correct! 🌟";
        } else if (revealed) {
          fb.className = "vq-feedback";
          fb.innerHTML = hasExpected
            ? "The answer is: <strong>" + esc(q.expectedAnswer) + "</strong> — have a look and try to remember it. 🌱"
            : "Have a look at this one with a grown-up. 🌱";
        } else {
          fb.className = "vq-feedback vq-fb-no";
          fb.innerHTML = "Not quite." + (hasExpected ? " The answer is: <strong>" + esc(q.expectedAnswer) + "</strong>" : "");
        }
        // Parent override only when the child typed an answer that was marked wrong.
        const overrideBtn = (!correct && !revealed && hasExpected)
          ? '<button type="button" id="pq-override" class="btn-secondary">Mark it right anyway</button>' : "";
        $("pq-next-wrap").innerHTML = '<div class="form-actions">' + overrideBtn +
          '<button type="button" id="pq-next" class="btn-primary">' +
          (idx + 1 < round.length ? "Next" : "See results") + "</button></div>";
        if (overrideBtn) {
          $("pq-override").addEventListener("click", () => {
            recordOverride(q);
            score++;
            fb.className = "vq-feedback vq-fb-ok";
            fb.textContent = "Marked right. 🌟";
            $("pq-override").disabled = true;
          });
        }
        $("pq-next").addEventListener("click", () => {
          idx++;
          if (idx < round.length) renderQuestion(); else renderResults();
        });
      }
    }

    function renderResults() {
      const pct = Math.round((score / round.length) * 100);
      const msg = pct >= 80 ? "Amazing work! 🌟"
        : pct >= 50 ? "Great effort — keep going! 💪"
        : "Good try — practice makes perfect! 🌱";
      // For maths groups the Ninja engine can generate fresh, auto-checkable
      // reps of the same operation — offer more practice without leaving.
      const moreBtn = canGenerate
        ? '<button type="button" id="pq-more" class="btn-secondary">Generate more like these ✨</button>' : "";
      $("pq").innerHTML =
        '<div class="vq-result"><div class="vq-score">' + score + " / " + round.length + "</div>" +
        '<div class="vq-pct">' + pct + "%</div><p>" + msg + "</p></div>" +
        '<div class="form-actions">' + moreBtn +
        '<button type="button" id="pq-done" class="btn-primary">Done</button></div>';
      if (moreBtn) {
        // Start a fresh session over a newly generated batch so the progress
        // counter and score stay coherent (rather than appending mid-round).
        $("pq-more").addEventListener("click", () => {
          const extra = buildGeneratedPracticeRound(group, 5);
          if (!extra.length) return;
          openPracticeSession(group, extra, { generatedRound: true });
        });
      }
      $("pq-done").addEventListener("click", () => { closeModal(); renderPractice(); });
    }
  }
  // ========== END PRACTICE ==========

  // ============ SETTINGS ============
  // Reflects EduSync status into the Family Sync card. Additive: if EduSync is
  // absent the card just keeps its default "Sign in to sync" hint.
  // Sets the status pill's variant, label, and (for the syncing state) swaps the
  // dot for a spinner. Keeps all pill classes in one place.
  function setSyncPill(variant, label, spinning) {
    const pill = $("sync-pill");
    const txt = $("sync-pill-text");
    if (!pill || !txt) return;
    pill.className = "sync-pill sync-pill-" + variant;
    txt.textContent = label;
    const dot = pill.querySelector(".sync-dot, .spinner");
    if (dot) dot.className = spinning ? "spinner" : "sync-dot";
  }

  function renderSyncStatus() {
    if (!window.EduSync) return;
    const st = EduSync.getStatus();
    const statusEl = $("sync-status");
    const errEl = $("sync-error");
    const signin = $("sync-signin");
    const codeBlock = $("sync-code-block");
    const actions = $("sync-actions");
    const nowBtn = $("sync-now");
    const outBtn = $("sync-signout");
    if (!statusEl) return;
    if (errEl) { errEl.hidden = !st.error; errEl.textContent = st.error || ""; }
    if (!st.enabled) {
      setSyncPill("off", "Off", false);
      statusEl.textContent = "Sync is not set up on this device.";
      if (signin) signin.hidden = true;
      if (codeBlock) codeBlock.hidden = true;
      if (actions) actions.hidden = true;
      if (nowBtn) nowBtn.hidden = true;
      if (outBtn) outBtn.hidden = true;
      return;
    }
    if (st.signedIn) {
      if (st.syncing) setSyncPill("syncing", "Syncing…", true);
      else if (st.error) setSyncPill("error", "Error", false);
      else setSyncPill("synced", "Synced", false);
      let msg = "Signed in as " + (st.email || "family") + ".";
      if (st.syncing) msg += " Syncing…";
      else if (st.lastSyncedAt) msg += " Last synced " + new Date(st.lastSyncedAt).toLocaleTimeString() + ".";
      statusEl.textContent = msg;
      if (signin) signin.hidden = true;
      if (codeBlock) codeBlock.hidden = true;
      if (actions) actions.hidden = false;
      if (nowBtn) nowBtn.hidden = false;
      if (outBtn) outBtn.hidden = false;
    } else {
      setSyncPill("signout", "Not signed in", false);
      statusEl.textContent = "Sign in to sync across devices.";
      if (signin) signin.hidden = false;
      if (actions) actions.hidden = true;
      if (nowBtn) nowBtn.hidden = true;
      if (outBtn) outBtn.hidden = true;
    }
  }

  async function renderSettings() {
    const el = $("app-version");
    if (el) el.textContent = "Education Planner · offline-first PWA";
    renderSyncStatus();
    // Enhanced AI master switch (default OFF), persisted in EduStore meta.
    const toggle = $("set-enhanced-ai");
    if (toggle) {
      toggle.checked = (await EduStore.getMeta("analyzer.enhancedAi.enabled")) === true;
      if (!toggle.__wired) {
        toggle.__wired = true;
        toggle.addEventListener("change", async (e) => {
          await EduStore.setMeta("analyzer.enhancedAi.enabled", e.target.checked === true);
        });
      }
    }
    // School year (optional), persisted in EduStore meta. Drives the Analyzer's
    // gentle expected-level guide; blank = not set = guide hidden.
    const yearSel = $("set-year-group");
    if (yearSel) {
      yearSel.value = (await EduStore.getMeta("student.yearGroup")) || "";
      if (!yearSel.__wired) {
        yearSel.__wired = true;
        yearSel.addEventListener("change", async (e) => {
          await EduStore.setMeta("student.yearGroup", e.target.value || "");
        });
      }
    }
  }

  // ============ INIT ============
  async function init() {
    await EduStore.ready();
    window.addEventListener("unhandledrejection", (event) => {
      if (window.EduStore && EduStore.isStorageQuotaError && EduStore.isStorageQuotaError(event.reason)) {
        event.preventDefault();
        showStorageQuota(event.reason);
      }
    });
    // Public config is fetched for this host only. A missing endpoint, a refused
    // binding, or a network error leaves Family Sync off and the local app usable.
    if (window.EduPublicConfig && EduPublicConfig.apply) {
      try { await EduPublicConfig.apply(window); } catch (_) {}
    }
    if (window.EduClientReport && EduClientReport.install) {
      try { EduClientReport.install(window); } catch (_) {}
    }
    // Optional cloud sync (no-op unless supabase-js loaded + real config present).
    if (window.EduSync) EduSync.init(window.EDU_SYNC_CONFIG);
    if (window.SchoolsSeed) {
      try { await window.SchoolsSeed.seedIfEmpty(); } catch (_) {}
      // Non-destructively refresh preset schools' factual fields (ranking,
      // subjects, registration…) when the seed data has been updated. Keeps
      // the user's own edits, cut-offs, dates, log and photos.
      try { await window.SchoolsSeed.migrate(); } catch (_) {}
    }
    const settings = loadSettings();
    activeSubject = SUBJECTS.indexOf(settings.lastSubject) >= 0 ? settings.lastSubject : "vr";
    $("f-home-postcode").value = settings.homePostcode || "";

    document.querySelectorAll(".nav-item, .tab").forEach((t) =>
      t.addEventListener("click", () => showView(t.dataset.view)));
    document.querySelectorAll("[data-goto]").forEach((b) =>
      b.addEventListener("click", () => {
        showView(b.dataset.goto);
        // Optional one-tap hook: after switching view, click an in-view button
        // (e.g. open the lightweight capture modal straight from the dashboard).
        if (b.dataset.gotoThen) { const t = $(b.dataset.gotoThen); if (t) t.click(); }
      }));
    $("menu-btn").addEventListener("click", toggleDrawer);
    $("profile-btn").addEventListener("click", openProfilePicker);
    $("drawer-backdrop").addEventListener("click", closeDrawer);
    $("modal-close").addEventListener("click", closeModal);
    $("modal-backdrop").addEventListener("click", closeModal);
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if ($("modal") && !$("modal").classList.contains("hidden")) { closeModal(); return; }
      if ($("drawer").classList.contains("open")) { closeDrawer(); $("menu-btn").focus(); }
    });
    $("save-home-postcode").addEventListener("click", saveHomePostcode);
    $("reset-seed").addEventListener("click", resetToSeed);
    $("add-school").addEventListener("click", () => openSchoolForm(null));
    $("cancel-school").addEventListener("click", closeSchoolForm);
    $("delete-school").addEventListener("click", removeSchool);
    $("add-cutoff").addEventListener("click", () => addCutoffRow("", ""));
    $("school-form").addEventListener("submit", submitSchool);
    $("entry-form").addEventListener("submit", submitEntry);
    $("e-raw").addEventListener("input", updatePctPreview);
    $("e-max").addEventListener("input", updatePctPreview);
    $("homework-form").addEventListener("submit", submitHomework);
    $("reading-form").addEventListener("submit", submitReading);
    $("mock-form").addEventListener("submit", submitMock);
    $("m-analyse").addEventListener("click", () => openMockAnalysisCapture({ source: "mock", schoolId: $("m-school").value }));
    $("m-raw").addEventListener("input", updateMockPct);
    $("m-max").addEventListener("input", updateMockPct);
    $("cal-prev").addEventListener("click", () => calShift(-1));
    $("cal-next").addEventListener("click", () => calShift(1));
    $("coach-run").addEventListener("click", runCoach);
    $("coach-mode").addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-aud]");
      if (!btn) return;
      coachAudience = btn.getAttribute("data-aud") === "child" ? "child" : "parent";
      await EduStore.setMeta("coach.audience", coachAudience);
      var coachBox = $("coach-consent");
      if (coachBox) coachBox.checked = false;
      applyCoachMode();
      $("coach-output").textContent = "";
      $("coach-status").textContent = "";
      if (coachAudience === "child") await renderKidCoachTips();
    });
    $("export-backup").addEventListener("click", exportBackup);
    $("import-backup").addEventListener("change", (e) => importBackup(e.target.files[0]));
    $("coach-consent").addEventListener("change", () => applyCoachMode());
    $("open-privacy-notice").addEventListener("click", () => showPrivacyCopy("notice"));
    $("open-ai-disclosure").addEventListener("click", () => showPrivacyCopy("ai"));
    $("export-cloud").addEventListener("click", () => exportCloudAccount());
    $("delete-cloud").addEventListener("click", () => openDeleteCloud());

    // Family Sync (all guarded — the card is inert if EduSync isn't present).
    if (window.EduSync) {
      $("sync-password-signin").addEventListener("click", async () => {
        const email = $("sync-email").value.trim();
        const password = $("sync-password").value;
        const errEl = $("sync-error");
        const showErr = (m) => { if (errEl) { errEl.textContent = m; errEl.hidden = false; } };
        if (errEl) errEl.hidden = true;
        if (!email || !password) { showErr("Enter your family email and password."); return; }
        try {
          const res = await EduSync.signInWithPassword(email, password);
          if (res && res.error) showErr("Could not sign in: " + res.error.message);
          else $("sync-password").value = "";
        } catch (err) { showErr("Could not sign in: " + (err.message || err)); }
      });
      $("sync-send-link").addEventListener("click", async () => {
        const email = $("sync-email").value.trim();
        if (!email) return;
        const errEl = $("sync-error");
        const showErr = (m) => { if (errEl) { errEl.textContent = m; errEl.hidden = false; } };
        if (errEl) errEl.hidden = true;
        try {
          const res = await EduSync.signInWithEmail(email);
          if (res && res.error) showErr("Could not send email: " + res.error.message);
          else {
            $("sync-status").textContent = "Check your email, then enter the 6-digit code below.";
            const codeBlock = $("sync-code-block");
            if (codeBlock) codeBlock.hidden = false;
            const codeInput = $("sync-code");
            if (codeInput) codeInput.focus();
          }
        } catch (err) { showErr("Could not send email: " + (err.message || err)); }
      });
      $("sync-verify-code").addEventListener("click", async () => {
        const email = $("sync-email").value.trim();
        const code = $("sync-code").value.trim();
        const errEl = $("sync-error");
        const showErr = (m) => { if (errEl) { errEl.textContent = m; errEl.hidden = false; } };
        if (errEl) errEl.hidden = true;
        if (!email) { showErr("Enter your family email above first."); return; }
        if (!code) { showErr("Enter the 6-digit code from the email."); return; }
        try {
          const res = await EduSync.verifyOtpCode(email, code);
          if (res && res.error) showErr("Could not verify code: " + res.error.message);
        } catch (err) { showErr("Could not verify code: " + (err.message || err)); }
      });
      $("sync-now").addEventListener("click", () => EduSync.syncNow());
      $("sync-signout").addEventListener("click", () => EduSync.signOut());
      EduSync.onChange(renderSyncStatus);
    }

    $("e-date").value = todayISO();
    $("e-subject").value = activeSubject;
    $("e-difficulty").value = normDifficulty(settings.lastDifficulty);
    $("h-due").value = todayISO();
    $("r-date").value = todayISO();
    $("m-date").value = todayISO();
    renderSchools();
    await renderProfileAffordance();
    showView("dashboard");
  }

  document.addEventListener("DOMContentLoaded", init);

  window.__eduApp = { showView, renderSchools, openSchoolForm };
})();
