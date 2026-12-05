const SERVER_URL = "https://nvmso-backend.onrender.com";
const ADMIN_TOKEN_KEY = "nvmso_admin_token";

let cachedQuestionsList = [];
let cachedOrganizers = [];
let cachedStudents = [];
let configuredExamQuestionCount = 30;
let autoFetchTimer = null;
let latestAllocatedStudents = [];

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeJsSingle(str) {
  return String(str ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/"/g, "&quot;")
    .replace(/\n/g, " ");
}

function getStoredAdminToken() {
  return (
    sessionStorage.getItem(ADMIN_TOKEN_KEY) ||
    localStorage.getItem(ADMIN_TOKEN_KEY) ||
    ""
  ).trim();
}

function saveAdminTokenEverywhere(token) {
  const clean = String(token || "").trim();
  if (!clean) return;
  sessionStorage.setItem(ADMIN_TOKEN_KEY, clean);
  sessionStorage.setItem("nvmso_admin_logged", "true");
  localStorage.setItem(ADMIN_TOKEN_KEY, clean);
  localStorage.setItem("nvmso_admin_logged", "true");
}

function clearAdminTokenEverywhere() {
  sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  sessionStorage.removeItem("nvmso_admin_logged");
  localStorage.removeItem(ADMIN_TOKEN_KEY);
  localStorage.removeItem("nvmso_admin_logged");
}

function setSyncStatus(text, color = "#94a3b8") {
  const el = document.getElementById("server-sync-status");
  if (!el) return;
  el.textContent = text ? `• ${text}` : "";
  el.style.color = color;
}

function setStudentCountDisplay(count) {
  const el = document.getElementById("batch-student-count-display");
  if (!el) return;
  const safeCount = Math.max(0, parseInt(count, 10) || 0);
  el.value = String(safeCount);
}

function getSelectedBatchCode() {
  return (document.getElementById("batch-code-select")?.value || "").trim().toUpperCase();
}

function getSelectedPrintClass() {
  return String(document.getElementById("print-class-select")?.value || "1").trim();
}

function getAdminHeaders(includeJson = true) {
  const token = getStoredAdminToken();
  const headers = {};
  if (includeJson) headers["Content-Type"] = "application/json";
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
    headers["X-Admin-Token"] = token;
  }
  return headers;
}

function handleUnauthorizedAdmin() {
  clearAdminTokenEverywhere();
  setSyncStatus("Admin login required", "#f87171");
  const container = document.getElementById("saved-questions-container");
  if (container) {
    container.innerHTML = `
      <div style="text-align:center; padding:16px; color:#fca5a5; font-size:13px;">
        🔒 Admin login required. Please login from <a href="central.html" style="color:#38bdf8; font-weight:700;">central.html</a> first.
      </div>
    `;
  }
}

window.applyManualAdminToken = async function () {
  const inputEl = document.getElementById("manual-admin-token-input");
  const rawTok = String(inputEl?.value || "").trim();
  if (!rawTok) {
    alert("⚠️ Please paste admin token first.");
    return;
  }
  saveAdminTokenEverywhere(rawTok);
  if (inputEl) inputEl.value = "";
  await loadSavedQuestions();
  await refreshLiveOfflineStudentsPreview();
};

async function fetchWithRetry(url, options = {}, retries = 2, delayMs = 2500) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 35000);
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timeoutId);
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        setSyncStatus("Waking backend server, retrying...", "#facc15");
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

function getSubjectsForClassAndStream(classVal, streamVal = "biology") {
  const num = parseInt(classVal, 10);
  if (num >= 1 && num <= 5) {
    return ["Maths", "General Science", "Reasoning", "GK"];
  }
  if (num >= 6 && num <= 10) {
    return ["Maths", "Science", "Reasoning"];
  }
  if (num === 11 || num === 12) {
    const st = String(streamVal || "").toLowerCase();
    if (st === "maths") {
      return ["Maths", "Physics", "Chemistry"];
    }
    return ["Botany", "Zoology", "Chemistry"];
  }
  return [
    "Maths",
    "General Science",
    "Science",
    "Reasoning",
    "GK",
    "Botany",
    "Zoology",
    "Physics",
    "Chemistry"
  ];
}

function inferStreamFromSubject(classVal, subjectVal, explicitStream = "") {
  const num = parseInt(classVal, 10);
  if (num === 11 || num === 12) {
    if (explicitStream) return String(explicitStream).toLowerCase();
    const subLow = String(subjectVal || "").toLowerCase();
    if (["botany", "zoology", "biology"].some(s => subLow.includes(s))) {
      return "biology";
    }
    if (["maths", "physics"].some(s => subLow.includes(s))) {
      return "maths";
    }
    return "biology";
  }
  return "general";
}

window.syncSubjectDropdown = function (
  classSelectId,
  streamSelectId,
  subjectSelectId,
  includeAllOption = false
) {
  const clsEl = document.getElementById(classSelectId);
  const streamEl = streamSelectId ? document.getElementById(streamSelectId) : null;
  const subEl = document.getElementById(subjectSelectId);
  if (!clsEl || !subEl) return;

  const classVal = clsEl.value;
  const streamVal = streamEl ? streamEl.value : "biology";

  const subjects =
    classVal === "ALL"
      ? [
          "Maths",
          "General Science",
          "Science",
          "Reasoning",
          "GK",
          "Botany",
          "Zoology",
          "Physics",
          "Chemistry"
        ]
      : getSubjectsForClassAndStream(classVal, streamVal);

  let html = includeAllOption ? `<option value="ALL">All Subjects</option>` : "";
  html += subjects.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("");
  subEl.innerHTML = html;
};

window.handleAddClassChange = function () {
  const cls = parseInt(document.getElementById("q-class-select")?.value || "6", 10);
  const streamWrap = document.getElementById("q-stream-wrapper");
  if (streamWrap) {
    streamWrap.style.display = cls === 11 || cls === 12 ? "block" : "none";
  }
  syncSubjectDropdown("q-class-select", "q-stream-select", "q-subject-select", false);
};

window.handlePrintClassChange = function () {
  const cls = parseInt(document.getElementById("print-class-select")?.value || "1", 10);
  const streamWrap = document.getElementById("print-stream-wrapper");
  if (streamWrap) {
    streamWrap.style.display = cls === 11 || cls === 12 ? "block" : "none";
  }
};

window.handleFilterClassChange = function () {
  syncSubjectDropdown("filter-q-class", null, "filter-q-subject", true);
  window.renderFilteredQuestionsPreview();
};

function syncQuestionLimitLabels() {
  const limit = Math.max(1, parseInt(configuredExamQuestionCount, 10) || 30);
  configuredExamQuestionCount = limit;
  const badgeEl = document.getElementById("exam-q-limit-badge");
  const printBtnLabelEl = document.getElementById("print-q-limit-label");
  if (badgeEl) badgeEl.textContent = limit;
  if (printBtnLabelEl) printBtnLabelEl.textContent = limit;
}

async function fetchConfiguredQuestionLimit() {
  try {
    const res = await fetchWithRetry(`${SERVER_URL}/api/portal/config`, {}, 1, 2000);
    const data = await res.json().catch(() => ({}));
    if (data && data.status === "success" && data.config) {
      const cfgLimit = Number(data.config.totalQuestions || data.config.questionCount);
      if (cfgLimit > 0) {
        configuredExamQuestionCount = cfgLimit;
        syncQuestionLimitLabels();
      }
    }
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => {
  handleAddClassChange();
  handlePrintClassChange();
  syncSubjectDropdown("filter-q-class", null, "filter-q-subject", true);

  const searchInput = document.getElementById("search-q-keyword");
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      window.renderFilteredQuestionsPreview();
    });
  }

  const batchSelectEl = document.getElementById("batch-code-select");
  if (batchSelectEl) {
    batchSelectEl.addEventListener("pointerdown", async () => {
      if (!cachedOrganizers.length && !cachedStudents.length) {
        await syncOrganizersAndStudentsData();
        await refreshLiveOfflineStudentsPreview();
      }
    });
  }

  syncQuestionLimitLabels();

  if (!getStoredAdminToken()) {
    handleUnauthorizedAdmin();
    return;
  }

  loadSavedQuestions();
  scheduleAutoFetchOfflineStudents(50);
});

window.addNewQuestionToBank = async () => {
  if (!getStoredAdminToken()) {
    handleUnauthorizedAdmin();
    alert("❌ Admin login required. Please login from central.html first.");
    return;
  }

  const qText = document.getElementById("q-text")?.value.trim() || "";
  const optA = document.getElementById("q-opt-a")?.value.trim() || "";
  const optB = document.getElementById("q-opt-b")?.value.trim() || "";
  const optC = document.getElementById("q-opt-c")?.value.trim() || "";
  const optD = document.getElementById("q-opt-d")?.value.trim() || "";

  if (!qText || !optA || !optB || !optC || !optD) {
    alert("❌ Operation Blocked: Please fill out the question statement and all 4 options!");
    return;
  }

  const selectedClass = String(document.getElementById("q-class-select")?.value || "6").trim();
  const selectedSubject = String(
    document.getElementById("q-subject-select")?.value || "Maths"
  ).trim();
  const explicitStream =
    selectedClass === "11" || selectedClass === "12"
      ? document.getElementById("q-stream-select")?.value || "biology"
      : "general";
  const inferredStream = inferStreamFromSubject(selectedClass, selectedSubject, explicitStream);

  const rawPos = parseFloat(document.getElementById("q-positive-marking")?.value);
  const cleanPos = Number.isFinite(rawPos) && rawPos > 0 ? rawPos : 1;

  const rawNeg = parseFloat(document.getElementById("q-negative-marking")?.value);
  const cleanNeg = Number.isFinite(rawNeg) && rawNeg > 0 ? rawNeg : 0;

  const payload = {
    classRange: selectedClass,
    classGroup: selectedClass,
    targetClass: selectedClass,
    subject: selectedSubject,
    stream: inferredStream,
    positiveMarking: cleanPos,
    negativeMarking: cleanNeg,
    questionText: qText,
    question: qText,
    optionA: optA,
    optionB: optB,
    optionC: optC,
    optionD: optD,
    correctOption: document.getElementById("q-correct-opt")?.value || "A"
  };

  const submitBtn =
    document.getElementById("save-question-btn") ||
    document.querySelector(".control-box button[onclick='addNewQuestionToBank()']");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Syncing Question Element with Cloud Frame...";
  }

  try {
    const res = await fetchWithRetry(
      `${SERVER_URL}/api/admin/add_question`,
      {
        method: "POST",
        headers: getAdminHeaders(true),
        body: JSON.stringify(payload)
      },
      2,
      2500
    );

    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      handleUnauthorizedAdmin();
      alert("❌ Admin authentication required. Please open Central Panel (central.html) and login first.");
      return;
    }

    if (data && data.status === "success") {
      setSyncStatus("Connected", "#4ade80");
      alert("✅ Success: Question element securely published to the master database!");

      ["q-text", "q-opt-a", "q-opt-b", "q-opt-c", "q-opt-d"].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = "";
      });
      document.getElementById("q-text")?.focus();

      await loadSavedQuestions();
    } else {
      alert("❌ Operation Terminated: " + (data?.message || "Failed to save question"));
    }
  } catch (err) {
    setSyncStatus("Server unreachable", "#f87171");
    alert("❌ Network / Server Timeout: Backend server did not respond. Please wait 20 seconds and try again.");
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "➕ Save Question to Database Engine";
    }
  }
};

function normalizeClassKey(q) {
  const raw = String(
    q.studentClass ?? q.classGroup ?? q.classRange ?? q.targetClass ?? q.class ?? ""
  ).trim();
  const digits = raw.replace(/\D/g, "");
  return digits || raw;
}

function getFilteredQuestionsList() {
  const classFilterVal = String(document.getElementById("filter-q-class")?.value || "ALL").trim();
  const subjectFilterVal = String(document.getElementById("filter-q-subject")?.value || "ALL")
    .trim()
    .toLowerCase();
  const keywordVal = String(document.getElementById("search-q-keyword")?.value || "")
    .trim()
    .toLowerCase();

  return cachedQuestionsList.filter(q => {
    const qClassKey = normalizeClassKey(q);
    if (classFilterVal !== "ALL" && qClassKey !== classFilterVal) {
      return false;
    }

    const qSubject = String(q.subject || "").trim().toLowerCase();
    if (subjectFilterVal !== "all" && qSubject !== subjectFilterVal) {
      return false;
    }

    if (keywordVal) {
      const body = String(q.questionText || q.question || "").toLowerCase();
      const opts = [
        q.optionA ?? q.options?.A ?? "",
        q.optionB ?? q.options?.B ?? "",
        q.optionC ?? q.options?.C ?? "",
        q.optionD ?? q.options?.D ?? ""
      ]
        .join(" ")
        .toLowerCase();
      if (!body.includes(keywordVal) && !opts.includes(keywordVal) && !qSubject.includes(keywordVal)) {
        return false;
      }
    }

    return true;
  });
}

window.renderFilteredQuestionsPreview = function () {
  const container = document.getElementById("saved-questions-container");
  const countEl = document.getElementById("total-q-count");
  if (!container) return;

  const listToShow = getFilteredQuestionsList();
  if (countEl) countEl.textContent = listToShow.length;

  if (!listToShow.length) {
    container.innerHTML = `<p style="color: #64748b; font-size: 13px; text-align: center;">No questions found for this class/subject selection.</p>`;
    return;
  }

  container.innerHTML = "";
  listToShow.forEach((q, idx) => {
    const clsNum = normalizeClassKey(q);
    const clsLabel = clsNum ? `Class ${clsNum}` : "N/A";
    const streamBadge =
      (clsNum === "11" || clsNum === "12") && q.stream
        ? ` (${String(q.stream).toUpperCase()})`
        : "";
    const subLabel = q.subject || "General";
    const rawId = String(q.id || q.questionId || q._id || "");
    const safeJsId = escapeJsSingle(rawId);
    const qBody = q.questionText || q.question || "";
    const qAns = q.correctOption || q.answer || "A";
    const posMark = q.positiveMarking ?? 1;
    const negMark = q.negativeMarking ?? 0;
    const optA = q.optionA ?? q.options?.A ?? "";
    const optB = q.optionB ?? q.options?.B ?? "";
    const optC = q.optionC ?? q.options?.C ?? "";
    const optD = q.optionD ?? q.options?.D ?? "";

    container.innerHTML += `
      <div style="background:#020617; border:1px solid #1e293b; padding:12px; border-radius:8px; margin-bottom:10px; font-size:12px; position:relative;">
        <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:6px; color:#38bdf8; margin-bottom:4px;">
          <strong>#${idx + 1} | ${escapeHtml(clsLabel + streamBadge)} — ${escapeHtml(subLabel)}</strong>
          <div>
            <span style="color:#4ade80; margin-right:8px;">+${escapeHtml(posMark)}</span>
            <span style="color:#f87171; margin-right:10px;">Neg: -${escapeHtml(negMark)}</span>
            <span style="color:#facc15; font-weight:bold; margin-right:15px;">Correct: ${escapeHtml(qAns)}</span>
            <button type="button" onclick="deleteQuestion('${safeJsId}')" style="background:#dc2626; color:#fff; border:none; padding:3px 8px; font-size:10px; border-radius:4px; cursor:pointer; font-weight:bold;">🗑️ Delete</button>
          </div>
        </div>
        <p style="color:#fff; margin:4px 0 8px 0; font-weight:600;">${escapeHtml(qBody)}</p>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; color:#94a3b8;">
          <div>A) ${escapeHtml(optA)}</div>
          <div>B) ${escapeHtml(optB)}</div>
          <div>C) ${escapeHtml(optC)}</div>
          <div>D) ${escapeHtml(optD)}</div>
        </div>
      </div>
    `;
  });
};

window.closePrintPreviewOverlay = function () {
  const overlay = document.getElementById("print-preview-overlay");
  if (overlay) overlay.style.display = "none";
};

function buildDeterministicSetOrder(items, setCode) {
  const list = [...items];
  const n = list.length;
  if (n <= 1 || setCode === "N") {
    return list;
  }

  const primeSalt = setCode === "V" ? 7 : 13;
  const startOffset =
    setCode === "V" ? Math.max(1, Math.floor(n / 3)) : Math.max(1, Math.floor((2 * n) / 3));

  let step = primeSalt % n || 1;
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  while (gcd(step, n) !== 1) {
    step = (step + 1) % n || 1;
  }

  const ordered = [];
  for (let i = 0; i < n; i++) {
    const idx = (startOffset + i * step) % n;
    ordered.push(list[idx]);
  }
  return ordered;
}

function buildMasterSetPaper(classVal, streamVal, setCode) {
  const subjects = getSubjectsForClassAndStream(classVal, streamVal);
  const limit = Math.max(1, parseInt(configuredExamQuestionCount, 10) || 30);

  const classQuestions = cachedQuestionsList.filter(q => {
    if (normalizeClassKey(q) !== String(classVal)) return false;
    const subLower = String(q.subject || "").trim().toLowerCase();
    return subjects.some(s => s.toLowerCase() === subLower);
  });

  if (!classQuestions.length) {
    return { sections: [], flatQuestions: [] };
  }

  const perSubjectCap = Math.max(1, Math.ceil(limit / subjects.length));
  const sections = [];
  const flatQuestions = [];
  let globalQNo = 1;

  subjects.forEach(subName => {
    const subPool = classQuestions
      .filter(q => String(q.subject || "").trim().toLowerCase() === subName.toLowerCase())
      .slice(0, perSubjectCap);

    if (!subPool.length) return;

    const arrangedSubQuestions = buildDeterministicSetOrder(subPool, setCode);
    const numberedQuestions = [];

    arrangedSubQuestions.forEach(q => {
      if (flatQuestions.length >= limit) return;
      const item = {
        ...q,
        paperQNo: globalQNo++,
        resolvedSubject: subName
      };
      numberedQuestions.push(item);
      flatQuestions.push(item);
    });

    if (numberedQuestions.length) {
      sections.push({
        subject: subName,
        questions: numberedQuestions
      });
    }
  });

  return { sections, flatQuestions };
}

function getOrganizerCode(org) {
  return String(org?.code || org?.orgCode || "").trim().toUpperCase();
}

function getOrganizerMode(org) {
  if (!org || typeof org !== "object") return "online";
  const rawMode = String(
    org.examMode ?? org.mode ?? org.testMode ?? org.exam_type ?? org.examType ?? "online"
  )
    .trim()
    .toLowerCase();
  return rawMode === "offline" || rawMode.includes("offline") ? "offline" : "online";
}

function isPrintAllowedForSelection(batchCode, classVal) {
  const clsNum = parseInt(classVal, 10);
  if (clsNum === 1 || clsNum === 2) {
    return {
      allowed: true,
      mode: getOrganizerMode(
        cachedOrganizers.find(o => getOrganizerCode(o) === batchCode)
      ),
      reason: ""
    };
  }

  const orgObj = cachedOrganizers.find(o => getOrganizerCode(o) === batchCode);
  const mode = getOrganizerMode(orgObj);
  if (mode === "offline") {
    return { allowed: true, mode: "offline", reason: "" };
  }

  return {
    allowed: false,
    mode: "online",
    reason: `Class ${clsNum} ka print option sirf OFFLINE mode wale organizers ke liye hai. ${batchCode} ka mode ONLINE hai.`
  };
}

function updatePrintControlsState(batchCode, classVal) {
  const actionsWrap = document.getElementById("print-action-controls");
  const noticeEl = document.getElementById("print-eligibility-notice");
  const check = isPrintAllowedForSelection(batchCode, classVal);

  if (actionsWrap) {
    actionsWrap.style.display = check.allowed ? "flex" : "none";
  }

  if (noticeEl) {
    if (!batchCode) {
      noticeEl.innerHTML = `<span style="color:#94a3b8;">Center code select karein.</span>`;
      return;
    }
    const clsNum = parseInt(classVal, 10);
    if (clsNum === 1 || clsNum === 2) {
      noticeEl.innerHTML = `<span style="color:#4ade80;">✔ Class ${clsNum} print enabled (${check.mode.toUpperCase()} mode allowed for Class 1 &amp; 2).</span>`;
    } else if (check.allowed) {
      noticeEl.innerHTML = `<span style="color:#4ade80;">✔ Class ${clsNum} print enabled (Organizer mode: OFFLINE).</span>`;
    } else {
      noticeEl.innerHTML = `<span style="color:#f87171; font-weight:700;">⛔ ${escapeHtml(check.reason)}</span>`;
    }
  }
}

async function syncOrganizersAndStudentsData() {
  if (!getStoredAdminToken()) {
    handleUnauthorizedAdmin();
    return;
  }

  try {
    const res = await fetchWithRetry(
      `${SERVER_URL}/api/admin/all_data`,
      {
        method: "POST",
        headers: getAdminHeaders(true),
        body: JSON.stringify({})
      },
      1,
      2000
    );
    if (res.status === 401) {
      handleUnauthorizedAdmin();
      return;
    }
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data && data.status === "success") {
        if (Array.isArray(data.organizers)) cachedOrganizers = data.organizers;
        if (Array.isArray(data.students)) cachedStudents = data.students;
      }
    }
  } catch (_) {}

  populateCenterCodeDropdown();
}

function populateCenterCodeDropdown() {
  const selectEl = document.getElementById("batch-code-select");
  if (!selectEl) return;

  const prevVal = getSelectedBatchCode();
  const codeToLabel = new Map();

  cachedOrganizers.forEach(org => {
    const code = getOrganizerCode(org);
    if (!code) return;
    const modeUpper = getOrganizerMode(org).toUpperCase();
    const school = String(org.schoolName || "").trim();
    codeToLabel.set(code, school ? `${code} — ${school} (${modeUpper})` : `${code} (${modeUpper})`);
  });

  cachedStudents.forEach(st => {
    const code = String(st.orgCode || st.schoolCode || "").trim().toUpperCase();
    if (code && !codeToLabel.has(code)) {
      const stMode = String(st.examMode || st.paymentMode || "online").trim().toUpperCase();
      codeToLabel.set(code, `${code} (${stMode})`);
    }
  });

  const sortedCodes = Array.from(codeToLabel.keys()).sort();

  if (!sortedCodes.length) {
    selectEl.innerHTML = `<option value="">-- Select Center Code --</option>`;
    return;
  }

  const activeVal =
    prevVal && sortedCodes.includes(prevVal)
      ? prevVal
      : sortedCodes.includes("NVMS911")
      ? "NVMS911"
      : sortedCodes[0];

  selectEl.innerHTML =
    `<option value="">-- Select Center Code --</option>` +
    sortedCodes
      .map(
        code =>
          `<option value="${escapeHtml(code)}" ${code === activeVal ? "selected" : ""}>${escapeHtml(codeToLabel.get(code))}</option>`
      )
      .join("");
}

async function fetchClassStudentsForPrint(batchCode, classVal, streamVal) {
  await syncOrganizersAndStudentsData();

  const activeCode = getSelectedBatchCode() || batchCode;
  if (!activeCode) return [];

  const eligibility = isPrintAllowedForSelection(activeCode, classVal);
  if (!eligibility.allowed) {
    return [];
  }

  const clsNum = parseInt(classVal, 10);

  const filtered = cachedStudents.filter(st => {
    const stOrg = String(st.orgCode || st.schoolCode || "").trim().toUpperCase();
    if (stOrg !== activeCode) return false;

    const stClass = normalizeClassKey(st);
    if (stClass !== String(classVal)) return false;

    if (clsNum === 11 || clsNum === 12) {
      const sStream = String(st.stream || st.subjectStream || "").trim().toLowerCase();
      if (sStream) {
        if (streamVal === "maths") {
          return sStream.includes("math") || sStream.includes("pcm");
        }
        return sStream.includes("bio") || sStream.includes("pcb");
      }
    }
    return true;
  });

  const padWidth = Math.max(2, String(filtered.length).length);
  const setCycle = ["N", "V", "C"];

  return filtered.map((st, idx) => {
    const classStudentNo = idx + 1;
    const paddedNum = String(classStudentNo).padStart(padWidth, "0");
    const schoolCode = String(st.orgCode || st.schoolCode || activeCode)
      .trim()
      .toUpperCase();
    const rollNo = String(
      st.rollNumber || st.rollNo || st.roll || `${schoolCode}-${paddedNum}`
    ).trim();
    const mergedCode = `${activeCode}${paddedNum}`;
    const studentName = String(st.studentName || st.name || st.fullName || "").trim();
    const setCode = setCycle[idx % 3];

    return {
      classStudentNo,
      paddedNum,
      schoolCode,
      rollNo,
      mergedCode,
      studentName,
      setCode
    };
  });
}

function renderLiveStudentsBox(batchCode, classVal, students) {
  const box = document.getElementById("live-offline-students-box");
  if (!box) return;

  if (!getStoredAdminToken()) {
    box.innerHTML = `<div style="color:#f87171; font-size:12px;">🔒 Admin login required to load students.</div>`;
    return;
  }

  if (!batchCode) {
    box.innerHTML = `<div style="color:#94a3b8; font-size:12px;">Center code select karein...</div>`;
    return;
  }

  const eligibility = isPrintAllowedForSelection(batchCode, classVal);
  if (!eligibility.allowed) {
    box.innerHTML = `<div style="color:#f87171; font-size:12px;">${escapeHtml(eligibility.reason)} (Student Sankhya: <strong>0</strong>)</div>`;
    return;
  }

  if (!students.length) {
    box.innerHTML = `
      <div style="color:#f87171; font-size:12px;">
        <strong>${escapeHtml(batchCode)}</strong> — Class <strong>${escapeHtml(classVal)}</strong> ke liye koi student nahi mila (Student Sankhya: <strong>0</strong>).
      </div>
    `;
    return;
  }

  const counts = { N: 0, V: 0, C: 0 };
  students.forEach(s => {
    counts[s.setCode]++;
  });

  const chipsHtml = students
    .map(
      s => `
      <span style="display:inline-block; background:#0f172a; border:1px solid #334155; padding:4px 8px; border-radius:6px; font-size:11px; margin:2px;">
        <strong style="color:#38bdf8;">${escapeHtml(s.mergedCode)}</strong>
        <span style="color:#cbd5e1;">(School: ${escapeHtml(s.schoolCode)} • Roll: ${escapeHtml(s.rollNo)}${s.studentName ? " • " + escapeHtml(s.studentName) : ""})</span>
        → <strong style="color:#4ade80;">Set ${escapeHtml(s.setCode)}</strong>
      </span>
    `
    )
    .join("");

  box.innerHTML = `
    <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-bottom:8px; font-size:12px;">
      <div>
        School Code: <strong style="color:#facc15;">${escapeHtml(batchCode)}</strong> |
        Class: <strong style="color:#facc15;">${escapeHtml(classVal)}</strong> |
        Student Sankhya: <strong style="color:#4ade80;">${students.length}</strong> (Papers: <strong>${students.length}</strong>)
      </div>
      <div style="font-size:11px; color:#94a3b8;">
        Set N: <strong>${counts.N}</strong> | Set V: <strong>${counts.V}</strong> | Set C: <strong>${counts.C}</strong>
      </div>
    </div>
    <div style="max-height:140px; overflow-y:auto;">${chipsHtml}</div>
  `;
}

async function refreshLiveOfflineStudentsPreview() {
  if (!getStoredAdminToken()) {
    handleUnauthorizedAdmin();
    return;
  }

  const batchCode = getSelectedBatchCode();
  const classVal = getSelectedPrintClass();
  const streamVal =
    parseInt(classVal, 10) === 11 || parseInt(classVal, 10) === 12
      ? document.getElementById("print-stream-select")?.value || "biology"
      : "general";

  const box = document.getElementById("live-offline-students-box");
  if (!batchCode) {
    latestAllocatedStudents = [];
    setStudentCountDisplay(0);
    updatePrintControlsState("", classVal);
    renderLiveStudentsBox("", classVal, []);
    return;
  }

  if (box) {
    box.innerHTML = `<div style="color:#facc15; font-size:12px;">Loading student sankhya for <strong>${escapeHtml(batchCode)}</strong> (Class ${escapeHtml(classVal)})...</div>`;
  }

  const students = await fetchClassStudentsForPrint(batchCode, classVal, streamVal);
  const finalBatchCode = getSelectedBatchCode() || batchCode;
  latestAllocatedStudents = students;
  setStudentCountDisplay(students.length);
  updatePrintControlsState(finalBatchCode, classVal);
  renderLiveStudentsBox(finalBatchCode, classVal, students);
}

window.scheduleAutoFetchOfflineStudents = function (delayMs = 200) {
  if (autoFetchTimer) clearTimeout(autoFetchTimer);
  autoFetchTimer = setTimeout(() => {
    refreshLiveOfflineStudentsPreview();
  }, delayMs);
};

function renderSingleStudentPaperHtml({ studentMeta, classVal, streamVal, setCode, masterSetData }) {
  const clsNum = parseInt(classVal, 10);
  const streamLabel =
    clsNum === 11 || clsNum === 12
      ? ` (${streamVal === "maths" ? "Maths Stream" : "Biology Stream"})`
      : "";

  const sectionsHtml = masterSetData.sections
    .map(sec => {
      const qHtml = sec.questions
        .map(q => {
          const qBody = q.questionText || q.question || "";
          const optA = q.optionA ?? q.options?.A ?? "";
          const optB = q.optionB ?? q.options?.B ?? "";
          const optC = q.optionC ?? q.options?.C ?? "";
          const optD = q.optionD ?? q.options?.D ?? "";
          const pos = q.positiveMarking ?? 1;
          const neg = q.negativeMarking ?? 0;

          return `
            <div style="margin-bottom: 11px; page-break-inside: avoid;">
              <div style="font-weight: 700; font-size: 13px; margin-bottom: 3px;">
                Q${q.paperQNo}. ${escapeHtml(qBody)}
                <span style="font-weight: 500; font-size: 11px; color: #334155;">[+${escapeHtml(pos)} / -${escapeHtml(neg)}]</span>
              </div>
              <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 3px 14px; padding-left: 16px; font-size: 12.5px;">
                <div>(A) ${escapeHtml(optA)}</div>
                <div>(B) ${escapeHtml(optB)}</div>
                <div>(C) ${escapeHtml(optC)}</div>
                <div>(D) ${escapeHtml(optD)}</div>
              </div>
            </div>
          `;
        })
        .join("");

      return `
        <div style="margin-top: 10px; margin-bottom: 12px;">
          <div style="background: #f1f5f9; border-left: 4px solid #0f172a; padding: 4px 8px; font-weight: 700; font-size: 13px; margin-bottom: 8px; text-transform: uppercase;">
            Subject: ${escapeHtml(sec.subject)}
          </div>
          ${qHtml}
        </div>
      `;
    })
    .join("");

  return `
    <div class="nvmso-paper-page" style="border: 1.5px solid #000; padding: 14px; margin-bottom: 20px; background: #fff; color: #000;">
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #000; padding-bottom: 8px; margin-bottom: 10px;">
        <div>
          <h2 style="margin: 0; font-size: 17px;">Narmada Valley Maths &amp; Science Olympiad (NVMSO)</h2>
          <div style="font-size: 12px; margin-top: 2px;">
            School Code: <strong>${escapeHtml(studentMeta.schoolCode)}</strong> |
            Code + No: <strong>${escapeHtml(studentMeta.mergedCode)}</strong> |
            Class: <strong>${escapeHtml(classVal)}${escapeHtml(streamLabel)}</strong>
          </div>
        </div>
        <div style="border: 2px solid #000; padding: 6px 14px; text-align: center; font-weight: 800; font-size: 16px;">
          SET - ${escapeHtml(setCode)}
        </div>
      </div>

      <div style="display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; font-size: 12px; border-bottom: 1px dashed #64748b; padding-bottom: 8px; margin-bottom: 10px;">
        <div>School Code: <strong>${escapeHtml(studentMeta.schoolCode)}</strong></div>
        <div>Roll No: <strong>${escapeHtml(studentMeta.rollNo)}</strong></div>
        <div>Student Name: <strong>${escapeHtml(studentMeta.studentName || "___________________________")}</strong></div>
        <div>Signature: _______________</div>
      </div>

      ${sectionsHtml}
    </div>
  `;
}

function renderMasterAnswerKeyHtml(batchCode, classVal, streamVal, masterSetsMap) {
  const clsNum = parseInt(classVal, 10);
  const streamLabel =
    clsNum === 11 || clsNum === 12
      ? ` (${streamVal === "maths" ? "Maths Stream" : "Biology Stream"})`
      : "";

  const columnsHtml = ["N", "V", "C"]
    .map(setCode => {
      const list = masterSetsMap[setCode]?.flatQuestions || [];
      const rows = list
        .map(q => {
          const ans = q.correctOption || q.answer || "A";
          const pos = q.positiveMarking ?? 1;
          const neg = q.negativeMarking ?? 0;
          return `<div style="padding:2px 0; border-bottom:1px dotted #cbd5e1;">Q${q.paperQNo}: <strong>${escapeHtml(ans)}</strong> <span style="color:#475569; font-size:10px;">(${escapeHtml(q.resolvedSubject)} | +${escapeHtml(pos)}/-${escapeHtml(neg)})</span></div>`;
        })
        .join("");
      return `
        <div style="border: 1px solid #000; padding: 8px;">
          <div style="font-weight: 800; text-align: center; background: #e2e8f0; padding: 4px; margin-bottom: 6px;">SET ${setCode} KEY</div>
          <div style="font-size: 12px;">${rows}</div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="nvmso-paper-page" style="border: 2px solid #000; padding: 14px; margin-bottom: 20px; background: #fff; color: #000;">
      <h2 style="margin: 0 0 4px 0; font-size: 17px;">NVMSO — Master Answer Key (Sets N, V &amp; C)</h2>
      <div style="font-size: 12px; margin-bottom: 12px;">
        School Code: <strong>${escapeHtml(batchCode)}</strong> | Class: <strong>${escapeHtml(classVal)}${escapeHtml(streamLabel)}</strong>
      </div>
      <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px;">
        ${columnsHtml}
      </div>
    </div>
  `;
}

window.printBatchSetWisePapers = async function (triggerBrowserPrint = true) {
  if (!getStoredAdminToken()) {
    handleUnauthorizedAdmin();
    alert("❌ Admin login required. Please login from central.html first.");
    return;
  }

  const batchCode = getSelectedBatchCode();
  if (!batchCode) {
    alert("⚠️ Please select Center / School Code.");
    return;
  }

  const classVal = getSelectedPrintClass();
  const streamVal =
    parseInt(classVal, 10) === 11 || parseInt(classVal, 10) === 12
      ? document.getElementById("print-stream-select")?.value || "biology"
      : "general";
  const printMode = document.getElementById("print-mode-select")?.value || "student-copies";

  const eligibility = isPrintAllowedForSelection(batchCode, classVal);
  updatePrintControlsState(batchCode, classVal);
  if (!eligibility.allowed) {
    alert(`⛔ ${eligibility.reason}`);
    return;
  }

  const masterSetsMap = {
    N: buildMasterSetPaper(classVal, streamVal, "N"),
    V: buildMasterSetPaper(classVal, streamVal, "V"),
    C: buildMasterSetPaper(classVal, streamVal, "C")
  };

  if (!masterSetsMap.N.flatQuestions.length) {
    alert(`⚠️ Class ${classVal} ke liye abhi koi question saved nahi hai. Pehle questions add karein.`);
    return;
  }

  const summaryEl = document.getElementById("batch-allotment-summary");
  if (summaryEl) {
    summaryEl.innerHTML = `<span style="color:#facc15;">Fetching student sankhya for ${escapeHtml(batchCode)} (Class ${escapeHtml(classVal)})...</span>`;
  }

  const allocatedStudents = await fetchClassStudentsForPrint(batchCode, classVal, streamVal);
  latestAllocatedStudents = allocatedStudents;
  setStudentCountDisplay(allocatedStudents.length);
  renderLiveStudentsBox(batchCode, classVal, allocatedStudents);

  if (!allocatedStudents.length) {
    if (summaryEl) {
      summaryEl.innerHTML = `<span style="color:#f87171;">No students found for ${escapeHtml(batchCode)} in Class ${escapeHtml(classVal)}. Papers to print: 0.</span>`;
    }
    alert(`⚠️ ${batchCode} (Class ${classVal}) ke liye koi student nahi mila (Student Sankhya: 0).`);
    return;
  }

  const counts = { N: 0, V: 0, C: 0 };
  allocatedStudents.forEach(s => {
    counts[s.setCode]++;
  });

  if (summaryEl) {
    const samplePreview = allocatedStudents
      .slice(0, 6)
      .map(s => `${s.mergedCode} (Roll: ${s.rollNo}) → <strong>Set ${s.setCode}</strong>`)
      .join(" | ");
    summaryEl.innerHTML = `
      <div style="background:#020617; border:1px solid #1e293b; padding:10px; border-radius:8px;">
        <div><strong>School Code:</strong> ${escapeHtml(batchCode)} | <strong>Class:</strong> ${escapeHtml(classVal)} | <strong>Student Sankhya:</strong> ${allocatedStudents.length} (Exact ${allocatedStudents.length} papers)</div>
        <div style="margin-top:4px; color:#4ade80;">
          <strong>Papers Ready:</strong> Set N = ${counts.N} &nbsp;|&nbsp; Set V = ${counts.V} &nbsp;|&nbsp; Set C = ${counts.C}
        </div>
        <div style="margin-top:4px; color:#94a3b8;">
          ${samplePreview}${allocatedStudents.length > 6 ? " | ..." : ""}
        </div>
      </div>
    `;
  }

  let pagesHtml = "";
  if (printMode === "master-3-sets") {
    pagesHtml = ["N", "V", "C"]
      .map(setCode =>
        renderSingleStudentPaperHtml({
          studentMeta: {
            schoolCode: batchCode,
            mergedCode: `${batchCode}-MASTER-${setCode}`,
            rollNo: `MASTER ${setCode} (${counts[setCode]} Copies)`,
            studentName: ""
          },
          classVal,
          streamVal,
          setCode,
          masterSetData: masterSetsMap[setCode]
        })
      )
      .join("");
  } else if (printMode === "grouped-sets") {
    const grouped = [
      ...allocatedStudents.filter(s => s.setCode === "N"),
      ...allocatedStudents.filter(s => s.setCode === "V"),
      ...allocatedStudents.filter(s => s.setCode === "C")
    ];
    pagesHtml = grouped
      .map(st =>
        renderSingleStudentPaperHtml({
          studentMeta: st,
          classVal,
          streamVal,
          setCode: st.setCode,
          masterSetData: masterSetsMap[st.setCode]
        })
      )
      .join("");
  } else {
    pagesHtml = allocatedStudents
      .map(st =>
        renderSingleStudentPaperHtml({
          studentMeta: st,
          classVal,
          streamVal,
          setCode: st.setCode,
          masterSetData: masterSetsMap[st.setCode]
        })
      )
      .join("");
  }

  pagesHtml += renderMasterAnswerKeyHtml(batchCode, classVal, streamVal, masterSetsMap);

  const sheetEl = document.getElementById("printable-paper-sheet");
  const overlayEl = document.getElementById("print-preview-overlay");
  const previewBodyEl = document.getElementById("print-preview-body");

  if (sheetEl) sheetEl.innerHTML = pagesHtml;
  if (previewBodyEl) previewBodyEl.innerHTML = pagesHtml;
  if (overlayEl) overlayEl.style.display = "block";

  if (triggerBrowserPrint) {
    setTimeout(() => {
      try {
        window.print();
      } catch (_) {}
    }, 150);
  }
};

async function loadSavedQuestions() {
  if (!getStoredAdminToken()) {
    handleUnauthorizedAdmin();
    return;
  }

  setSyncStatus("Syncing...", "#facc15");
  await fetchConfiguredQuestionLimit();
  try {
    const res = await fetchWithRetry(
      `${SERVER_URL}/api/questions`,
      { headers: getAdminHeaders(false) },
      2,
      2500
    );
    if (res.status === 401) {
      handleUnauthorizedAdmin();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (data && data.status === "success" && Array.isArray(data.questions)) {
      cachedQuestionsList = data.questions;
      setSyncStatus("Connected", "#4ade80");
    } else {
      cachedQuestionsList = [];
      setSyncStatus("Connected", "#4ade80");
    }
    window.renderFilteredQuestionsPreview();
  } catch (_) {
    setSyncStatus("Offline / Waking up", "#f87171");
    const container = document.getElementById("saved-questions-container");
    if (container) {
      container.innerHTML = `<p style="color: #f87171; font-size: 13px; text-align: center;">Unable to load questions from server. Refresh after 15 seconds.</p>`;
    }
  }
}

window.deleteQuestion = async function (questionId) {
  if (!getStoredAdminToken()) {
    handleUnauthorizedAdmin();
    alert("❌ Admin login required. Please login from central.html first.");
    return;
  }

  if (!questionId) {
    alert("⚠️ Question ID missing.");
    return;
  }
  if (!confirm("Are you sure you want to delete this question?")) return;

  try {
    const res = await fetchWithRetry(
      `${SERVER_URL}/api/admin/delete_question`,
      {
        method: "POST",
        headers: getAdminHeaders(true),
        body: JSON.stringify({ questionId: questionId, id: questionId })
      },
      1,
      2000
    );
    if (res.status === 401) {
      handleUnauthorizedAdmin();
      alert("❌ Admin authentication required. Login in Central Panel first.");
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (data && data.status === "success") {
      alert("🗑️ Question deleted successfully!");
      await loadSavedQuestions();
    } else {
      alert("❌ Error deleting question: " + (data?.message || "Unknown error"));
    }
  } catch (err) {
    alert("❌ Network error while deleting question.");
  }
};
