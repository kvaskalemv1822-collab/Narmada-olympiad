const SERVER_URL = "https://nvmso-backend.onrender.com";
const ORG_TOKEN_KEY = "nvmso_org_token";

let orgToken = sessionStorage.getItem(ORG_TOKEN_KEY) || "";
let currentOrg = null;
let portalConfig = {};
let autoRefreshTimer = null;
let lastSeenChatMessageKey = "";
let unreadSupportCount = 0;
let userPrincipalOverride = null; // null | true | false

function getPrincipalManualStorageKey(codeKey = getOrgCodeUpper()) {
  const k = String(codeKey || "").trim().toUpperCase();
  return k ? `nvmso_org_principal_manual_${k}` : "";
}

function getManualPrincipalOverride(codeKey = getOrgCodeUpper()) {
  if (userPrincipalOverride !== null) return !!userPrincipalOverride;
  const key = getPrincipalManualStorageKey(codeKey);
  if (!key) return null;
  const raw = localStorage.getItem(key);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return null;
}

function setManualPrincipalOverride(val, codeKey = getOrgCodeUpper()) {
  const key = getPrincipalManualStorageKey(codeKey);
  if (val === null || val === undefined) {
    userPrincipalOverride = null;
    if (key) localStorage.removeItem(key);
    return;
  }
  const boolVal = !!val;
  userPrincipalOverride = boolVal;
  if (key) {
    localStorage.setItem(key, String(boolVal));
    localStorage.setItem(`nvmso_org_principal_${String(codeKey).trim().toUpperCase()}`, String(boolVal));
  }
}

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

function isSafeMediaUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-zA-Z0-9+/=]+$/i.test(raw)) return raw;
  return "";
}

function buildSafeUpiHref(upiId, payeeName, amount) {
  const cleanUpi = String(upiId || "").trim();
  const amt = Number(amount) || 0;
  if (!cleanUpi || !cleanUpi.includes("@") || amt <= 0) return "";
  const safeName = String(payeeName || "NVMSO Central Admin").replace(/[^\w\s.-]/g, "").trim() || "NVMSO Central Admin";
  return `upi://pay?pa=${encodeURIComponent(cleanUpi)}&pn=${encodeURIComponent(safeName)}&am=${encodeURIComponent(String(amt))}&cu=INR`;
}

function getOrgHeaders(includeJson = true) {
  const headers = {};
  if (includeJson) headers["Content-Type"] = "application/json";
  if (orgToken) {
    headers["Authorization"] = `Bearer ${orgToken}`;
    headers["X-Org-Token"] = orgToken;
  }
  return headers;
}

function normalizeMode(mode, fallbackMode = "") {
  const m = String(mode ?? "").trim().toLowerCase();
  if (m === "offline" || m === "online") return m;
  const fb = String(fallbackMode ?? "").trim().toLowerCase();
  return fb === "offline" || fb === "online" ? fb : "";
}

function parseBoolFlag(val, fallback = false) {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const low = val.trim().toLowerCase();
    if (["true", "1", "yes", "verified", "approved", "checked"].includes(low)) return true;
    if (["false", "0", "no", "unverified", "pending", "unchecked"].includes(low)) return false;
  }
  return fallback;
}

function toIsoDateOnly(val) {
  if (!val) return "";
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, "0");
    const d = String(val.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const str = String(val).trim();
  const isoMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, "0");
    const d = String(parsed.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return "";
}

function addDaysToIsoDate(baseDateInput, daysToAdd) {
  const baseStr = toIsoDateOnly(baseDateInput);
  let dt = new Date();
  if (baseStr) {
    const [y, m, d] = baseStr.split("-").map(Number);
    dt = new Date(y, m - 1, d);
  } else {
    dt = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
  }
  dt.setDate(dt.getDate() + Number(daysToAdd || 0));
  return toIsoDateOnly(dt);
}

function getMinimumAllowedExamDate(studentsList = []) {
  const todayIso = toIsoDateOnly(new Date());
  const minFromToday = addDaysToIsoDate(todayIso, 3);

  let latestRegIso = "";
  for (const s of studentsList || []) {
    const regCandidate = toIsoDateOnly(
      s?.registeredAt ||
      s?.createdAt ||
      s?.registrationDate ||
      s?.submittedAt ||
      s?.timestamp ||
      ""
    );
    if (regCandidate && (!latestRegIso || regCandidate > latestRegIso)) {
      latestRegIso = regCandidate;
    }
  }

  if (!latestRegIso) return minFromToday;
  const minFromLatestReg = addDaysToIsoDate(latestRegIso, 3);
  return minFromLatestReg > minFromToday ? minFromLatestReg : minFromToday;
}

function formatDateDisplay(isoDate) {
  const clean = toIsoDateOnly(isoDate);
  if (!clean) return "";
  const [y, m, d] = clean.split("-");
  return `${d}-${m}-${y}`;
}

function getOrgCodeUpper(orgObj = currentOrg) {
  return String(orgObj?.code || orgObj?.orgCode || localStorage.getItem("nvmso_org_code") || "")
    .trim()
    .toUpperCase();
}

function getSavedUpi(codeKey) {
  const k = String(codeKey || getOrgCodeUpper()).trim().toUpperCase();
  const fromPayoutInput = (document.getElementById("payout-upi-input")?.value || "").trim();
  const fromProfileInput = (document.getElementById("org-upi-input")?.value || "").trim();
  const fromObj = String(currentOrg?.upiId || currentOrg?.payoutUpi || "").trim();
  const fromLocal = k ? String(localStorage.getItem(`nvmso_org_upi_${k}`) || "").trim() : "";
  return fromPayoutInput || fromProfileInput || fromObj || fromLocal || "";
}

function persistUpiEverywhere(upiVal, codeKey = getOrgCodeUpper()) {
  const clean = String(upiVal || "").trim();
  const k = String(codeKey || "").trim().toUpperCase();
  if (!clean) return;

  if (k) {
    localStorage.setItem(`nvmso_org_upi_${k}`, clean);
  }
  if (!currentOrg) {
    currentOrg = { code: k, orgCode: k };
  }
  currentOrg.upiId = clean;
  currentOrg.payoutUpi = clean;
}

function syncUpiInputs(upiVal, forceOverwrite = false) {
  const clean = String(upiVal || "").trim();
  const profileInput = document.getElementById("org-upi-input");
  const payoutInput = document.getElementById("payout-upi-input");
  const statusEl = document.getElementById("org-upi-status-text");
  const activeNoteEl = document.getElementById("payout-active-upi-note");

  if (profileInput && (forceOverwrite || document.activeElement !== profileInput)) {
    profileInput.value = clean;
  }
  if (payoutInput && (forceOverwrite || document.activeElement !== payoutInput)) {
    payoutInput.value = clean;
  }
  if (statusEl) {
    statusEl.textContent = clean
      ? `Saved Payout UPI: ${clean}`
      : "No UPI saved yet. Enter & save your UPI ID to request payouts.";
    statusEl.style.color = clean ? "#4ade80" : "#94a3b8";
  }
  if (activeNoteEl) {
    activeNoteEl.textContent = clean ? `Active Saved UPI: ${clean}` : "Active Saved UPI: Not set";
    activeNoteEl.style.color = clean ? "#4ade80" : "#94a3b8";
  }
}

function syncPrincipalUi(approved) {
  const manualOverride = getManualPrincipalOverride();
  const effectiveFlag = manualOverride !== null ? !!manualOverride : !!approved;
  const permChk = document.getElementById("principal-perm-checkbox");
  const statusBadge = document.getElementById("principal-verification-status");

  if (permChk) {
    permChk.checked = effectiveFlag;
  }
  if (statusBadge) {
    statusBadge.textContent = effectiveFlag
      ? "✅ Principal Verified (Registration Allowed)"
      : "🔒 Unchecked (Registration Locked)";
    statusBadge.style.color = effectiveFlag ? "#4ade80" : "#f87171";
  }
}

function syncExamDateUi(examDateVal, studentsList = []) {
  const minDate = getMinimumAllowedExamDate(studentsList);
  const inputEl = document.getElementById("org-exam-date-input");
  const minHintEl = document.getElementById("exam-date-min-hint");
  const savedLabelEl = document.getElementById("org-saved-exam-date");

  const cleanSaved = toIsoDateOnly(examDateVal);
  if (inputEl) {
    inputEl.min = minDate;
    if (cleanSaved && document.activeElement !== inputEl) {
      inputEl.value = cleanSaved;
    }
  }
  if (minHintEl) {
    minHintEl.textContent = `Earliest allowed date (+3 days rule): ${formatDateDisplay(minDate)}`;
  }
  if (savedLabelEl) {
    savedLabelEl.textContent = cleanSaved
      ? `Scheduled Exam Date: ${formatDateDisplay(cleanSaved)}`
      : "Scheduled Exam Date: Not set yet (must be at least +3 days after registration)";
    savedLabelEl.style.color = cleanSaved ? "#4ade80" : "#facc15";
  }
}

function getConfiguredTotalMarks(student) {
  const fromStudent = Number(student?.totalMarks || student?.totalQuestions);
  if (fromStudent > 0) return fromStudent;
  const fromConfig = Number(portalConfig?.totalQuestions || portalConfig?.questionCount);
  if (fromConfig > 0) return fromConfig;
  return 30;
}

function getSubjectBadge(student) {
  const rawSub = String(
    student?.subject ||
    student?.examSubject ||
    student?.stream ||
    student?.selectedSubject ||
    ""
  )
    .trim()
    .toLowerCase();

  if (rawSub.startsWith("m") || rawSub.includes("math")) {
    return ` <span style="color:#38bdf8; font-weight:800;">(M)</span>`;
  }
  if (rawSub.startsWith("s") || rawSub.includes("sci")) {
    return ` <span style="color:#4ade80; font-weight:800;">(S)</span>`;
  }
  return "";
}

function removeTermsNearLogout() {
  const orgView = document.getElementById("org-view");
  if (!orgView) return;

  const isTermsText = txt => {
    const clean = String(txt || "").replace(/\s+/g, " ").trim().toLowerCase();
    return (
      clean === "terms and conditions" ||
      clean === "terms & conditions" ||
      clean === "terms" ||
      clean.startsWith("terms and conditions") ||
      clean.startsWith("terms & conditions")
    );
  };

  orgView.querySelectorAll("a, button, span, small, p, div").forEach(el => {
    if (el.id === "org-logout-btn" || el.closest("#org-logout-btn")) return;
    if (el.querySelector("button, input, select, textarea, table")) return;
    if (isTermsText(el.textContent)) {
      el.remove();
    }
  });

  const logoutBtn =
    document.getElementById("org-logout-btn") ||
    Array.from(orgView.querySelectorAll("button")).find(btn =>
      /log\s*out/i.test(btn.textContent || "")
    );

  if (logoutBtn && logoutBtn.parentElement) {
    Array.from(logoutBtn.parentElement.children).forEach(child => {
      if (child === logoutBtn) return;
      if (/terms/i.test(child.textContent || "")) {
        child.remove();
      }
    });
  }
}

function getLocalCycleState(codeKey) {
  if (!codeKey) return null;
  try {
    const raw = localStorage.getItem(`nvmso_org_cycle_${codeKey}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function setLocalCycleState(codeKey, stateObj) {
  if (!codeKey) return;
  try {
    localStorage.setItem(`nvmso_org_cycle_${codeKey}`, JSON.stringify(stateObj));
  } catch {}
}

function mergeServerOrgProfile(serverOrg, fallbackCode) {
  const codeKey = String(serverOrg?.code || serverOrg?.orgCode || fallbackCode || getOrgCodeUpper())
    .trim()
    .toUpperCase();
  const localUpi = codeKey ? (localStorage.getItem(`nvmso_org_upi_${codeKey}`) || "").trim() : "";
  const localMode = codeKey ? normalizeMode(localStorage.getItem(`nvmso_org_mode_${codeKey}`) || "") : "";
  const localPrincipalRaw = codeKey ? localStorage.getItem(`nvmso_org_principal_${codeKey}`) : null;
  const localExamDate = codeKey ? (localStorage.getItem(`nvmso_org_exam_date_${codeKey}`) || "").trim() : "";

  const resolvedMode = normalizeMode(
    serverOrg?.examMode ?? serverOrg?.exam_mode ?? serverOrg?.mode,
    currentOrg?.examMode || localMode || ""
  );

  const serverUpi = String(serverOrg?.upiId || serverOrg?.payoutUpi || "").trim();
  const currentUpi = String(currentOrg?.upiId || currentOrg?.payoutUpi || "").trim();
  const resolvedUpi = serverUpi || currentUpi || localUpi;

  const hasServerPrincipal =
    serverOrg &&
    (serverOrg.principalApproved !== undefined ||
      serverOrg.principal_approved !== undefined ||
      serverOrg.principalVerified !== undefined ||
      serverOrg.principal_verified !== undefined);

  const manualOverride = getManualPrincipalOverride(codeKey);

  let resolvedPrincipal = false;
  if (manualOverride !== null) {
    resolvedPrincipal = !!manualOverride;
  } else if (hasServerPrincipal) {
    resolvedPrincipal = parseBoolFlag(
      serverOrg.principalApproved ??
        serverOrg.principal_approved ??
        serverOrg.principalVerified ??
        serverOrg.principal_verified,
      false
    );
  } else if (currentOrg?.principalApproved !== undefined) {
    resolvedPrincipal = !!currentOrg.principalApproved;
  } else if (localPrincipalRaw !== null) {
    resolvedPrincipal = localPrincipalRaw === "true";
  }

  const resolvedExamDate = toIsoDateOnly(
    serverOrg?.examDate ||
      serverOrg?.exam_date ||
      serverOrg?.scheduledExamDate ||
      currentOrg?.examDate ||
      localExamDate
  );

  if (codeKey && resolvedUpi) {
    localStorage.setItem(`nvmso_org_upi_${codeKey}`, resolvedUpi);
  }
  if (codeKey) {
    localStorage.setItem(`nvmso_org_mode_${codeKey}`, resolvedMode);
    localStorage.setItem(`nvmso_org_principal_${codeKey}`, String(resolvedPrincipal));
  }
  if (codeKey && resolvedExamDate) {
    localStorage.setItem(`nvmso_org_exam_date_${codeKey}`, resolvedExamDate);
  }

  return {
    ...(currentOrg || {}),
    ...(serverOrg || {}),
    code: codeKey,
    orgCode: codeKey,
    examMode: resolvedMode,
    upiId: resolvedUpi,
    payoutUpi: resolvedUpi,
    principalApproved: resolvedPrincipal,
    examDate: resolvedExamDate
  };
}

function handleUnauthorizedSession() {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  orgToken = "";
  currentOrg = null;
  userPrincipalOverride = null;
  sessionStorage.removeItem(ORG_TOKEN_KEY);
  localStorage.removeItem("nvmso_org_code");
  localStorage.removeItem("nvmso_org_pass");
  alert("🔒 Session expired or invalid. Please login again.");
  location.reload();
}

function ensureChatSupportStyles() {
  if (document.getElementById("nvmso-org-chat-styles")) return;
  const style = document.createElement("style");
  style.id = "nvmso-org-chat-styles";
  style.textContent = `
    @keyframes nvmsoBlinkPulse {
      0%, 100% {
        box-shadow: 0 0 0 0 rgba(250, 204, 21, 0.85), 0 0 12px rgba(239, 68, 68, 0.85);
        transform: scale(1);
        background-color: #dc2626;
        color: #ffffff;
      }
      50% {
        box-shadow: 0 0 0 8px rgba(250, 204, 21, 0), 0 0 20px rgba(250, 204, 21, 1);
        transform: scale(1.05);
        background-color: #eab308;
        color: #020617;
      }
    }
    .org-chat-blink {
      animation: nvmsoBlinkPulse 1s infinite ease-in-out !important;
      border-color: #facc15 !important;
    }
    .wa-chat-container {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px;
      background: #0b141a;
      border-radius: 10px;
      border: 1px solid #1e293b;
      max-height: 320px;
      overflow-y: auto;
    }
    .wa-msg-row {
      display: flex;
      flex-direction: column;
      max-width: 82%;
    }
    .wa-msg-row.incoming {
      align-self: flex-start;
    }
    .wa-msg-row.outgoing {
      align-self: flex-end;
    }
    .wa-bubble {
      padding: 8px 12px;
      border-radius: 10px;
      font-size: 13px;
      line-height: 1.45;
      word-break: break-word;
    }
    .wa-msg-row.incoming .wa-bubble {
      background: #202c33;
      color: #e9edef;
      border-top-left-radius: 2px;
      border: 1px solid #334155;
    }
    .wa-msg-row.outgoing .wa-bubble {
      background: #005c4b;
      color: #f8fafc;
      border-top-right-radius: 2px;
    }
    .wa-sender {
      font-size: 11px;
      font-weight: 700;
      margin-bottom: 2px;
    }
    .wa-msg-row.incoming .wa-sender {
      color: #38bdf8;
    }
    .wa-msg-row.outgoing .wa-sender {
      color: #86efac;
    }
    .wa-time {
      font-size: 10px;
      color: #94a3b8;
      margin-top: 3px;
      text-align: right;
    }
  `;
  document.head.appendChild(style);
}

function getChatSupportTriggerElements() {
  const list = [];
  const byId = document.getElementById("org-header-chat-btn");
  if (byId) list.push(byId);
  document.querySelectorAll("[data-chat-support-btn], .chat-support-icon-btn").forEach(el => {
    if (!list.includes(el)) list.push(el);
  });
  return list;
}

function updateChatSupportBlinkState() {
  ensureChatSupportStyles();
  const triggers = getChatSupportTriggerElements();
  const shouldBlink = unreadSupportCount > 0;

  triggers.forEach(btn => {
    btn.classList.toggle("org-chat-blink", shouldBlink);
    let badge = btn.querySelector(".org-chat-unread-badge");
    if (shouldBlink) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "org-chat-unread-badge";
        badge.style.cssText =
          "margin-left:6px; background:#facc15; color:#020617; font-size:11px; font-weight:800; padding:1px 6px; border-radius:999px; display:inline-block;";
        btn.appendChild(badge);
      }
      badge.textContent = unreadSupportCount > 99 ? "99+" : String(unreadSupportCount);
    } else if (badge) {
      badge.remove();
    }
  });
}

function formatMessageTime(m) {
  const raw = m?.timestamp || m?.createdAt || m?.time || m?.sentAt || "";
  if (!raw) return "";
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return String(raw);
  return dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

document.addEventListener("DOMContentLoaded", () => {
  ensureChatSupportStyles();
  removeTermsNearLogout();
  localStorage.removeItem("nvmso_org_pass");
  fetchGlobalConfigAndNotice();

  const savedOrgCode = (localStorage.getItem("nvmso_org_code") || "").trim().toUpperCase();
  if (savedOrgCode) {
    const codeInput = document.getElementById("org-code-input");
    if (codeInput) codeInput.value = savedOrgCode;
    userPrincipalOverride = getManualPrincipalOverride(savedOrgCode);
  }

  if (savedOrgCode && orgToken) {
    currentOrg = mergeServerOrgProfile({}, savedOrgCode);
    loadDashboardView();
    fetchRegisteredStudentsList();
    fetchOrganizerChatMessages();
  }
});

function applyPortalFeeLabels() {
  const onlineFee = Number(portalConfig.onlineFee) || 100;
  const offlineFee = Number(portalConfig.offlineFee) || 120;

  const optOnline = document.getElementById("opt-online-fee");
  const optOffline = document.getElementById("opt-offline-fee");
  if (optOnline) {
    optOnline.textContent = `Online Mode (Smart Smartphone/PC - ₹${onlineFee} Fee)`;
  }
  if (optOffline) {
    optOffline.textContent = `Offline Desk Mode (OMR / Physical Sheet Paper - ₹${offlineFee} Fee)`;
  }

  const activeMode = normalizeMode(
    currentOrg?.examMode ||
    document.getElementById("org-exam-mode-select")?.value ||
    ""
  );
  const feeEl = document.getElementById("current-applicable-fee");
  const modeStatusEl = document.getElementById("org-mode-status-text");

  if (!activeMode) {
    if (feeEl) feeEl.textContent = "--";
    if (modeStatusEl) {
      modeStatusEl.textContent = "Mode not selected yet. Please choose Online or Offline mode.";
      modeStatusEl.style.color = "#facc15";
    }
  } else {
    if (feeEl) {
      feeEl.textContent = activeMode === "offline" ? offlineFee : onlineFee;
    }
    if (modeStatusEl) {
      modeStatusEl.textContent =
        activeMode === "offline"
          ? `Selected Mode: Offline Desk Mode (₹${offlineFee} / student)`
          : `Selected Mode: Online Mode (₹${onlineFee} / student)`;
      modeStatusEl.style.color = "#4ade80";
    }
  }

  const baseNote = document.getElementById("commission-base-note");
  if (baseNote) {
    baseNote.textContent = `(15% Direct & 5% Referral calculated on Online Fee ₹${onlineFee} base)`;
  }
}

function fetchGlobalConfigAndNotice() {
  fetch(`${SERVER_URL}/api/portal/config`)
    .then(res => res.json())
    .then(data => {
      if (data && data.status === "success") {
        portalConfig = data.config || {};
        applyPortalFeeLabels();

        const noticeBanner = document.getElementById("admin-notice-banner");
        const noticeText = document.getElementById("notice-text");
        if (portalConfig.broadcastNotice && noticeBanner && noticeText) {
          noticeText.textContent = portalConfig.broadcastNotice;
          noticeBanner.classList.remove("hidden");
        } else if (noticeBanner) {
          noticeBanner.classList.add("hidden");
        }

        if (portalConfig.isResultDeclared) {
          document.getElementById("org-result-ranking-box")?.classList.remove("hidden");
        } else {
          document.getElementById("org-result-ranking-box")?.classList.add("hidden");
        }
      }
    })
    .catch(() => {});
}

window.switchOrgTab = function (tabName) {
  const loginBox = document.getElementById("org-login-box");
  const forgotBox = document.getElementById("org-forgot-box");
  const regBox = document.getElementById("org-reg-box");

  loginBox?.classList.add("hidden");
  forgotBox?.classList.add("hidden");
  regBox?.classList.add("hidden");

  if (tabName === "forgot") {
    forgotBox?.classList.remove("hidden");
  } else if (tabName === "reg") {
    regBox?.classList.remove("hidden");
  } else {
    loginBox?.classList.remove("hidden");
  }
};

window.logoutOrganizerSession = function () {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  orgToken = "";
  currentOrg = null;
  userPrincipalOverride = null;
  unreadSupportCount = 0;
  lastSeenChatMessageKey = "";
  updateChatSupportBlinkState();
  sessionStorage.removeItem(ORG_TOKEN_KEY);
  localStorage.removeItem("nvmso_org_code");
  localStorage.removeItem("nvmso_org_pass");
  location.reload();
};

window.verifyOrgLogin = async () => {
  const code = document.getElementById("org-code-input")?.value.trim().toUpperCase() || "";
  const passInputEl = document.getElementById("org-pass-input");
  const password = passInputEl?.value.trim() || "";
  if (!code || !password) {
    alert("⚠️ Please enter credentials.");
    return;
  }

  try {
    const res = await fetch(`${SERVER_URL}/api/organizer/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgCode: code, password: password })
    });
    const response = await res.json();

    if (response && response.status === "success") {
      const d = response.data || {};
      orgToken = d.orgToken || "";
      if (orgToken) {
        sessionStorage.setItem(ORG_TOKEN_KEY, orgToken);
      }
      userPrincipalOverride = getManualPrincipalOverride(code);
      currentOrg = mergeServerOrgProfile(d, code);
      localStorage.setItem("nvmso_org_code", code);
      localStorage.removeItem("nvmso_org_pass");
      if (passInputEl) passInputEl.value = "";
      loadDashboardView();
      fetchRegisteredStudentsList();
      fetchOrganizerChatMessages();
    } else {
      alert("❌ " + (response?.message || "Access Denied! Check Organizer Code or Password."));
    }
  } catch (err) {
    alert("❌ Server connection error. Please try again.");
  }
};

window.handleForgotPassword = async () => {
  const orgCode = document.getElementById("forgot-org-code")?.value.trim().toUpperCase() || "";
  const mobile = document.getElementById("forgot-mobile")?.value.trim() || "";
  const pin = document.getElementById("forgot-pin")?.value.trim() || "";
  const newPassword = document.getElementById("forgot-new-pass")?.value.trim() || "";

  if (!orgCode || !mobile || !pin) {
    alert("⚠️ Please enter Organizer Code, Mobile Number, and 6-digit PIN.");
    return;
  }
  if (pin.length !== 6 || isNaN(pin)) {
    alert("❌ Security PIN must be strictly 6 digits!");
    return;
  }

  try {
    const res = await fetch(`${SERVER_URL}/api/organizer/recover_password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgCode: orgCode,
        contact: mobile,
        pin: pin,
        newPassword: newPassword || undefined
      })
    });
    const data = await res.json();

    if (data && data.status === "success") {
      if (data.password) {
        alert(`✅ Verified! Your Password is: ${data.password}`);
        document.getElementById("org-code-input").value = orgCode;
        document.getElementById("org-pass-input").value = data.password;
      } else {
        alert("✅ Password updated successfully! You can now log in with your new password.");
        document.getElementById("org-code-input").value = orgCode;
        document.getElementById("org-pass-input").value = newPassword || "";
      }
      switchOrgTab("login");
    } else {
      alert("❌ " + (data?.message || "Invalid Organizer Code, Mobile Number, or PIN!"));
    }
  } catch (err) {
    alert("❌ Could not process recovery request. Please check backend endpoint.");
  }
};

window.handleOrganizerRegister = function () {
  const pin = document.getElementById("new-org-pin")?.value.trim() || "";
  const termsChecked = document.getElementById("org-terms-check")?.checked;
  if (!termsChecked) {
    alert("⚠️ Please accept Terms & Conditions.");
    return;
  }
  if (pin.length !== 6 || isNaN(pin)) {
    alert("❌ PIN must be strictly 6-digits!");
    return;
  }

  const payload = {
    name: document.getElementById("new-org-name")?.value.trim() || "",
    schoolName: document.getElementById("new-org-school")?.value.trim() || "",
    contact: document.getElementById("new-org-contact")?.value.trim() || "",
    password: document.getElementById("new-org-pass")?.value.trim() || "",
    pin: pin,
    refCode: document.getElementById("new-org-ref")?.value.trim().toUpperCase() || ""
  };

  fetch(`${SERVER_URL}/api/organizer/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  })
    .then(res => res.json())
    .then(data => {
      if (data && data.status === "success") {
        alert(`🎉 Account Created! Code: ${data.orgCode}`);
        switchOrgTab("login");
        document.getElementById("org-code-input").value = data.orgCode;
      } else {
        alert("❌ Error: " + (data?.message || "Registration failed"));
      }
    })
    .catch(() => alert("❌ Network error while creating account."));
};

function loadDashboardView() {
  document.getElementById("org-auth-section")?.classList.add("hidden");
  document.getElementById("org-view")?.classList.remove("hidden");
  removeTermsNearLogout();
  updateChatSupportBlinkState();

  const orgCodeKey = getOrgCodeUpper();
  userPrincipalOverride = getManualPrincipalOverride(orgCodeKey);

  const schoolNameEl = document.getElementById("display-school-name");
  const orgCodeEl = document.getElementById("display-org-code");
  const modeSelect = document.getElementById("org-exam-mode-select");
  const activeMode = normalizeMode(currentOrg.examMode);

  if (schoolNameEl) schoolNameEl.textContent = currentOrg.schoolName || "Associated School";
  if (orgCodeEl) orgCodeEl.textContent = orgCodeKey;
  if (modeSelect) modeSelect.value = activeMode;

  syncPrincipalUi(!!currentOrg.principalApproved);
  syncExamDateUi(currentOrg.examDate, []);

  const activeUpi = String(
    currentOrg?.upiId ||
    currentOrg?.payoutUpi ||
    (orgCodeKey ? localStorage.getItem(`nvmso_org_upi_${orgCodeKey}`) : "") ||
    ""
  ).trim();

  persistUpiEverywhere(activeUpi, orgCodeKey);
  syncUpiInputs(activeUpi, true);
  applyPortalFeeLabels();

  if (!autoRefreshTimer) {
    autoRefreshTimer = setInterval(() => {
      fetchGlobalConfigAndNotice();
      fetchRegisteredStudentsList();
      fetchOrganizerChatMessages();
    }, 25000);
  }
}

function saveOrganizerProfileChanges(overrides = {}, onSuccess = null, onError = null) {
  if (!currentOrg || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();
  const upiIdVal = overrides.upiId !== undefined ? overrides.upiId : getSavedUpi(orgCodeKey);
  const cleanMode = normalizeMode(
    overrides.examMode !== undefined
      ? overrides.examMode
      : document.getElementById("org-exam-mode-select")?.value,
    currentOrg.examMode
  );
  const manualOverride = getManualPrincipalOverride(orgCodeKey);
  const principalFlag =
    overrides.principalApproved !== undefined
      ? !!overrides.principalApproved
      : manualOverride !== null
      ? !!manualOverride
      : !!currentOrg.principalApproved;
  const examDateVal =
    overrides.examDate !== undefined ? toIsoDateOnly(overrides.examDate) : toIsoDateOnly(currentOrg.examDate);

  const payload = {
    orgCode: orgCodeKey,
    examMode: cleanMode,
    principalApproved: principalFlag,
    principalVerified: principalFlag,
    examDate: examDateVal,
    upiId: upiIdVal,
    payoutUpi: upiIdVal
  };

  fetch(`${SERVER_URL}/api/organizer/update_profile`, {
    method: "POST",
    headers: getOrgHeaders(true),
    body: JSON.stringify(payload)
  })
    .then(async res => {
      if (res.status === 401) {
        handleUnauthorizedSession();
        return null;
      }
      return res.json();
    })
    .then(data => {
      if (!data) return;
      if (data && data.status === "success") {
        const respData = data.data || data.organizer || {};
        const hasRespMode =
          respData.examMode !== undefined ||
          respData.exam_mode !== undefined ||
          respData.mode !== undefined;
        const confirmedMode = hasRespMode
          ? normalizeMode(respData.examMode ?? respData.exam_mode ?? respData.mode, cleanMode)
          : cleanMode;

        const currentManual = getManualPrincipalOverride(orgCodeKey);
        const hasRespPrincipal =
          respData.principalApproved !== undefined ||
          respData.principal_approved !== undefined ||
          respData.principalVerified !== undefined ||
          respData.principal_verified !== undefined;

        const confirmedPrincipal =
          currentManual !== null
            ? !!currentManual
            : hasRespPrincipal
            ? parseBoolFlag(
                respData.principalApproved ??
                  respData.principal_approved ??
                  respData.principalVerified ??
                  respData.principal_verified,
                principalFlag
              )
            : principalFlag;

        const confirmedDate = toIsoDateOnly(
          respData.examDate ?? respData.exam_date ?? respData.scheduledExamDate ?? examDateVal
        );
        const confirmedUpi = String(respData.upiId || respData.payoutUpi || upiIdVal || "").trim();

        currentOrg.examMode = confirmedMode;
        currentOrg.principalApproved = confirmedPrincipal;
        currentOrg.examDate = confirmedDate;

        if (orgCodeKey) {
          localStorage.setItem(`nvmso_org_mode_${orgCodeKey}`, confirmedMode);
          localStorage.setItem(`nvmso_org_principal_${orgCodeKey}`, String(confirmedPrincipal));
          if (confirmedDate) {
            localStorage.setItem(`nvmso_org_exam_date_${orgCodeKey}`, confirmedDate);
          }
          if (confirmedUpi) {
            persistUpiEverywhere(confirmedUpi, orgCodeKey);
          }
        }

        syncPrincipalUi(confirmedPrincipal);
        syncExamDateUi(confirmedDate);
        if (typeof onSuccess === "function") onSuccess(data, respData);
      } else {
        if (typeof onError === "function") {
          onError(data?.message || "Could not save profile changes");
        }
      }
    })
    .catch(() => {
      if (typeof onError === "function") {
        onError("Network error while saving profile changes.");
      }
    });
}

window.updateExamMode = function (val) {
  if (!currentOrg) return;
  if (!orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }

  const orgCodeKey = getOrgCodeUpper();
  const previousMode = normalizeMode(currentOrg.examMode);
  const cleanMode = normalizeMode(val);
  const modeSelect = document.getElementById("org-exam-mode-select");

  if (!cleanMode) {
    currentOrg.examMode = "";
    if (orgCodeKey) {
      localStorage.setItem(`nvmso_org_mode_${orgCodeKey}`, "");
    }
    if (modeSelect) modeSelect.value = "";
    applyPortalFeeLabels();
    return;
  }

  currentOrg.examMode = cleanMode;
  if (orgCodeKey) {
    localStorage.setItem(`nvmso_org_mode_${orgCodeKey}`, cleanMode);
  }
  if (modeSelect) modeSelect.value = cleanMode;
  applyPortalFeeLabels();

  saveOrganizerProfileChanges(
    { examMode: cleanMode },
    () => {
      applyPortalFeeLabels();
      fetchRegisteredStudentsList();
    },
    errMsg => {
      currentOrg.examMode = previousMode;
      if (orgCodeKey) localStorage.setItem(`nvmso_org_mode_${orgCodeKey}`, previousMode);
      if (modeSelect) modeSelect.value = previousMode;
      applyPortalFeeLabels();
      alert("⚠️ Mode update response: " + errMsg);
    }
  );
};

window.saveOrganizerUpi = function () {
  if (!currentOrg) return;
  if (!orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }

  const orgCodeKey = getOrgCodeUpper();
  const upiInput = document.getElementById("org-upi-input");
  const upiIdVal = (upiInput?.value || "").trim();

  if (!upiIdVal || !upiIdVal.includes("@")) {
    alert("⚠️ Please enter a valid UPI ID (e.g. coordinator@upi).");
    upiInput?.focus();
    return;
  }

  persistUpiEverywhere(upiIdVal, orgCodeKey);
  syncUpiInputs(upiIdVal, true);

  saveOrganizerProfileChanges(
    { upiId: upiIdVal },
    (_, respData) => {
      const confirmedUpi = String(respData?.upiId || respData?.payoutUpi || upiIdVal).trim();
      persistUpiEverywhere(confirmedUpi, orgCodeKey);
      syncUpiInputs(confirmedUpi, true);
      alert(`✅ UPI ID (${confirmedUpi}) saved! Now you can submit payout requests.`);
    },
    errMsg => {
      alert("⚠️ UPI save response: " + errMsg);
    }
  );
};

window.togglePrincipalPermission = function (isChecked) {
  if (!currentOrg) return;
  if (!orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }

  const orgCodeKey = getOrgCodeUpper();
  const prevOverride = getManualPrincipalOverride(orgCodeKey);
  const prevState = !!currentOrg.principalApproved;
  const nextState = !!isChecked;

  setManualPrincipalOverride(nextState, orgCodeKey);
  currentOrg.principalApproved = nextState;
  syncPrincipalUi(nextState);

  saveOrganizerProfileChanges(
    { principalApproved: nextState },
    () => {
      syncPrincipalUi(!!currentOrg.principalApproved);
    },
    () => {
      // Keep user's explicit uncheck/check locked locally even if backend returns error
      syncPrincipalUi(nextState);
    }
  );
};

window.updateExamDate = function (rawDateVal) {
  if (!currentOrg) return;
  if (!orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }

  const orgCodeKey = getOrgCodeUpper();
  const inputEl = document.getElementById("org-exam-date-input");
  const chosenDate = toIsoDateOnly(rawDateVal !== undefined ? rawDateVal : inputEl?.value);
  const minAllowedDate = getMinimumAllowedExamDate();

  if (!chosenDate) {
    alert("⚠️ Please choose a valid exam date.");
    inputEl?.focus();
    return;
  }

  if (chosenDate < minAllowedDate) {
    alert(
      `❌ Invalid Exam Date! Exam date must be at least 3 days after registration (earliest allowed: ${formatDateDisplay(minAllowedDate)}).`
    );
    syncExamDateUi(currentOrg.examDate);
    return;
  }

  const prevDate = toIsoDateOnly(currentOrg.examDate);
  currentOrg.examDate = chosenDate;
  if (orgCodeKey) {
    localStorage.setItem(`nvmso_org_exam_date_${orgCodeKey}`, chosenDate);
  }
  syncExamDateUi(chosenDate);

  saveOrganizerProfileChanges(
    { examDate: chosenDate },
    () => {
      syncExamDateUi(currentOrg.examDate);
    },
    errMsg => {
      currentOrg.examDate = prevDate;
      if (orgCodeKey && prevDate) {
        localStorage.setItem(`nvmso_org_exam_date_${orgCodeKey}`, prevDate);
      }
      syncExamDateUi(prevDate);
      alert("⚠️ Exam date save failed: " + errMsg);
    }
  );
};

function updateSettlementCardDisplay(netPayableToNvms, refComm, isSettled) {
  const labelEl = document.getElementById("fin-settlement-label");
  const amountEl = document.getElementById("fin-settlement-amount");
  if (!labelEl || !amountEl) return;

  if (netPayableToNvms > 0) {
    labelEl.textContent = "Pay to NVMS";
    amountEl.textContent = `₹${netPayableToNvms}`;
    amountEl.style.color = "#f87171";
  } else if (refComm > 0) {
    labelEl.textContent = "Referral Settlement";
    amountEl.textContent = `₹${refComm}`;
    amountEl.style.color = "#4ade80";
  } else if (isSettled) {
    labelEl.textContent = "Settlement Status";
    amountEl.textContent = "₹0 (Settled)";
    amountEl.style.color = "#4ade80";
  } else {
    labelEl.textContent = "Settlement Status";
    amountEl.textContent = "₹0";
    amountEl.style.color = "#facc15";
  }
}

function normalizeFinancialsForDisplay(rawFin, backendSettled, codeKey) {
  let cashHeld = Math.max(0, Number(rawFin.cashHeld) || 0);
  let onlineCollected = Math.max(0, Number(rawFin.onlineCollected) || 0);
  let directComm = Math.max(0, Number(rawFin.directCommission) || 0);
  let refComm = Math.max(0, Number(rawFin.referralCommission) || 0);

  const localCycle = getLocalCycleState(codeKey);
  const hasServerSettlementBaseline =
    rawFin.settledCashBase !== undefined ||
    rawFin.settledOnlineBase !== undefined ||
    rawFin.settledDirectCommBase !== undefined;

  if (backendSettled && !hasServerSettlementBaseline) {
    if (!localCycle || !localCycle.settled) {
      setLocalCycleState(codeKey, {
        settled: true,
        settledCash: cashHeld,
        settledOnline: onlineCollected,
        settledDirectComm: directComm,
        settledRefComm: 0
      });
      cashHeld = 0;
      onlineCollected = 0;
      directComm = 0;
    } else {
      cashHeld = Math.max(0, cashHeld - (Number(localCycle.settledCash) || 0));
      onlineCollected = Math.max(0, onlineCollected - (Number(localCycle.settledOnline) || 0));
      directComm = Math.max(0, directComm - (Number(localCycle.settledDirectComm) || 0));
    }
  } else if (!backendSettled && localCycle?.settled) {
    const deltaCash = Math.max(0, cashHeld - (Number(localCycle.settledCash) || 0));
    const deltaOnline = Math.max(0, onlineCollected - (Number(localCycle.settledOnline) || 0));
    const deltaDirect = Math.max(0, directComm - (Number(localCycle.settledDirectComm) || 0));

    if (deltaCash === 0 && deltaOnline === 0 && deltaDirect === 0) {
      cashHeld = 0;
      onlineCollected = 0;
      directComm = 0;
    } else {
      setLocalCycleState(codeKey, {
        ...(localCycle || {}),
        settled: false
      });
      cashHeld = deltaCash;
      onlineCollected = deltaOnline;
      directComm = deltaDirect;
    }
  }

  if (rawFin.settledRefCommBase === undefined && localCycle?.settledRefComm > 0) {
    refComm = Math.max(0, refComm - (Number(localCycle.settledRefComm) || 0));
  }

  const netPayableToNvms = Math.max(0, cashHeld - directComm);
  const isSettled =
    (backendSettled || !!localCycle?.settled) &&
    cashHeld === 0 &&
    onlineCollected === 0 &&
    directComm === 0;

  return {
    approvedRegistrations: Number(rawFin.approvedRegistrations) || 0,
    cashHeld,
    onlineCollected,
    directComm,
    refComm,
    netPayableToNvms,
    isSettled
  };
}

function renderRankingTableFromStudents(studentsList) {
  const rankBox = document.getElementById("org-result-ranking-box");
  const rankContainer = document.getElementById("org-ranking-content");
  if (!rankBox || !rankContainer) return;

  if (!portalConfig?.isResultDeclared) {
    rankBox.classList.add("hidden");
    return;
  }

  rankBox.classList.remove("hidden");
  const completed = (studentsList || []).filter(s => s.examCompleted);
  completed.sort((a, b) => (parseFloat(b.score) || 0) - (parseFloat(a.score) || 0));

  if (!completed.length) {
    rankContainer.innerHTML = `<p style="color:#94a3b8; margin:0;">No completed exam records found yet.</p>`;
    return;
  }

  let rankHtml = `<table style="width:100%; border-collapse: collapse; font-size: 13px; color: #fff;"><thead><tr style="background:#1e293b;"><th style="padding:8px;">Rank</th><th style="padding:8px;">Name</th><th style="padding:8px; text-align:right;">Score</th></tr></thead><tbody>`;
  completed.forEach((s, idx) => {
    const maxMarks = getConfiguredTotalMarks(s);
    rankHtml += `<tr style="border-bottom:1px solid #1e293b;"><td style="padding:8px; color:#facc15;">#${idx + 1}</td><td style="padding:8px;">${escapeHtml(s.studentName)}${getSubjectBadge(s)}</td><td style="padding:8px; text-align:right; color:#4ade80;">${escapeHtml(s.score || 0)}/${maxMarks}</td></tr>`;
  });
  rankContainer.innerHTML = rankHtml + `</tbody></table>`;
}

function fetchRegisteredStudentsList() {
  const container = document.getElementById("student-roster-rows");
  if (!container || !currentOrg || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();

  fetch(`${SERVER_URL}/api/organizer/students`, {
    method: "POST",
    headers: getOrgHeaders(true),
    body: JSON.stringify({ orgCode: orgCodeKey })
  })
    .then(async res => {
      if (res.status === 401) {
        handleUnauthorizedSession();
        return null;
      }
      return res.json();
    })
    .then(data => {
      if (!data || data.status !== "success") return;

      const studentsList = Array.isArray(data.students) ? data.students : [];

      if (data.organizer || data.orgProfile) {
        currentOrg = mergeServerOrgProfile(data.organizer || data.orgProfile, orgCodeKey);
        const modeSelect = document.getElementById("org-exam-mode-select");
        if (modeSelect && document.activeElement !== modeSelect) {
          modeSelect.value = normalizeMode(currentOrg.examMode);
        }
        syncUpiInputs(getSavedUpi(orgCodeKey), false);
        syncPrincipalUi(!!currentOrg.principalApproved);
        applyPortalFeeLabels();
      }

      syncExamDateUi(currentOrg?.examDate, studentsList);
      renderRankingTableFromStudents(studentsList);

      if (data.financials) {
        const adminUpi = data.adminUpiId || portalConfig.adminUpiId || "narmada@upi";
        const fin = normalizeFinancialsForDisplay(data.financials, !!data.isSettled, orgCodeKey);

        const totalRegsEl = document.getElementById("fin-total-regs");
        if (totalRegsEl) totalRegsEl.textContent = fin.approvedRegistrations;
        document.getElementById("fin-cash-held").textContent = `₹${fin.cashHeld}`;
        document.getElementById("fin-online-collected").textContent = `₹${fin.onlineCollected}`;
        document.getElementById("fin-direct-comm").textContent = `₹${fin.directComm}`;
        document.getElementById("fin-ref-comm").textContent = `₹${fin.refComm}`;

        updateSettlementCardDisplay(fin.netPayableToNvms, fin.refComm, fin.isSettled);
        renderDynamicFinancialAction(fin.netPayableToNvms, fin.refComm, fin.isSettled, adminUpi);
      }

      if (!studentsList.length) {
        container.innerHTML =
          `<tr><td colspan="7" style="text-align:center; color:#64748b; padding:15px;">No students registered.</td></tr>`;
        return;
      }

      container.innerHTML = "";
      const orgMode = normalizeMode(currentOrg?.examMode);

      studentsList.forEach(s => {
        const isApproved = s.paymentStatus === "Approved" || s.paymentVerified === true;
        const utrInfo = s.utrNumber
          ? `<br><code style="color:#facc15; font-size:11px;">UTR: ${escapeHtml(s.utrNumber)}</code>`
          : "";

        let marksDisplay = `<span style="color:#94a3b8; font-size:11px;">Exam Pending</span>`;
        if (s.examCompleted || (s.score !== undefined && s.score !== null && s.score !== "")) {
          const scoreVal = parseFloat(s.score) || 0;
          const totalVal = getConfiguredTotalMarks(s);
          const pctVal =
            s.percentage !== undefined && s.percentage !== null && s.percentage !== ""
              ? s.percentage
              : totalVal > 0
              ? ((scoreVal / totalVal) * 100).toFixed(2)
              : 0;
          marksDisplay = `<strong style="color:#4ade80;">${scoreVal}/${totalVal}</strong> <br><span style="color:#38bdf8; font-size:11px;">${escapeHtml(pctVal)}%</span>`;
        }

        const rawStId = String(s.studentId || s.id || "").trim();
        const rowMode = normalizeMode(s.examMode, orgMode);
        const modeLabel = rowMode ? rowMode.toUpperCase() : "NOT SELECTED";
        const modeColor = rowMode === "offline" ? "#fbbf24" : rowMode === "online" ? "#38bdf8" : "#f87171";

        let actionCell = `<span style="color:#4ade80; font-weight:bold;">Approved</span>`;
        if (!isApproved && String(s.paymentMode || "").toLowerCase() === "offline") {
          actionCell = `<button type="button" onclick="approveStudentCashEntry('${escapeJsSingle(rawStId)}')" style="background:#10b981; color:#fff; padding:5px 10px; font-size:11px; border-radius:4px; border:none; cursor:pointer;">💸 Approve Cash</button>`;
        } else if (!isApproved) {
          actionCell = `<span style='color:#f59e0b; font-size:11px;'>Awaiting UTR</span>`;
        }

        container.innerHTML += `
          <tr style="border-bottom: 1px solid #1e293b;">
            <td style="padding:10px;"><strong>${escapeHtml(s.studentName)}${getSubjectBadge(s)}</strong></td>
            <td style="padding:10px;"><code style="color:#38bdf8;">${escapeHtml(s.rollNumber)}</code></td>
            <td style="padding:10px;">Class ${escapeHtml(s.studentClass)}</td>
            <td style="padding:10px;"><span style="color:${modeColor}; font-weight:700;">${escapeHtml(modeLabel)}</span></td>
            <td style="padding:10px;">${marksDisplay}</td>
            <td style="padding:10px;"><span style="color:${isApproved ? "#4ade80" : "#f59e0b"}; font-weight:bold;">${escapeHtml(s.paymentStatus || "Pending")}</span>${utrInfo}</td>
            <td style="padding:10px;">${actionCell}</td>
          </tr>
        `;
      });
    })
    .catch(() => {});
}

function renderDynamicFinancialAction(netPayable, refComm, isSettled, adminUpi) {
  const actionContainer = document.getElementById("dynamic-financial-action-container");
  if (!actionContainer) return;

  const activePayoutInput = document.getElementById("payout-upi-input");
  const activeAmountInput = document.getElementById("payout-amount-input");
  const userIsTypingPayoutUpi =
    activePayoutInput && document.activeElement === activePayoutInput;
  const userIsTypingPayoutAmt =
    activeAmountInput && document.activeElement === activeAmountInput;

  const preservedPayoutUpi = activePayoutInput
    ? activePayoutInput.value.trim()
    : String(currentOrg?.upiId || currentOrg?.payoutUpi || "").trim();

  const preservedPayoutAmt = activeAmountInput
    ? activeAmountInput.value
    : String(refComm || "");

  const upiPayLink = buildSafeUpiHref(adminUpi, "NVMSO Central Admin", netPayable);

  if (netPayable > 0) {
    const existingUtrVal = (document.getElementById("settlement-utr-input")?.value || "").trim();
    const existingAmtVal = Number(document.getElementById("settlement-amount-input")?.value) || netPayable;
    actionContainer.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;">
        <div>
          <p style="font-size: 13px; color: #f87171; font-weight: bold; margin: 0;">Pay to NVMS (Net Payable Settlement):</p>
          <h2 style="color: #f87171; margin: 5px 0 0 0;">₹${netPayable}</h2>
        </div>
        <div>
          ${
            upiPayLink
              ? `<a href="${escapeHtml(upiPayLink)}" rel="noopener noreferrer" class="btn-primary" style="background: #10b981; padding: 8px 14px; font-size: 12px; text-decoration: none; display: inline-block; border-radius: 6px; font-weight: bold;">📲 Pay ₹${netPayable} to NVMS</a>`
              : `<span style="font-size:12px; color:#facc15;">Admin UPI: ${escapeHtml(adminUpi)}</span>`
          }
        </div>
      </div>
      <div style="margin-top: 12px; border-top: 1px dashed #334155; padding-top: 10px; display: flex; gap: 10px; flex-wrap: wrap;">
        <input type="text" id="settlement-utr-input" value="${escapeHtml(existingUtrVal)}" placeholder="Enter UTR No after paying to NVMS" style="flex: 1; min-width: 180px;">
        <input type="number" id="settlement-amount-input" value="${existingAmtVal}" style="width: 110px;">
        <button type="button" onclick="submitSettlementProof(${netPayable})" class="btn-primary" style="background: #0284c7; width: auto; cursor:pointer;">Submit UTR</button>
      </div>
    `;
    return;
  }

  const savedUpi = String(
    currentOrg?.upiId ||
    currentOrg?.payoutUpi ||
    (getOrgCodeUpper() ? localStorage.getItem(`nvmso_org_upi_${getOrgCodeUpper()}`) : "") ||
    ""
  ).trim();

  const displayUpiValue = userIsTypingPayoutUpi
    ? preservedPayoutUpi
    : preservedPayoutUpi || savedUpi;

  const displayAmtValue = userIsTypingPayoutAmt
    ? preservedPayoutAmt
    : preservedPayoutAmt || String(refComm || "");

  actionContainer.innerHTML = `
    <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;">
      <div>
        <p style="font-size: 13px; color: #4ade80; font-weight: bold; margin: 0;">Referral Commission Settlement:</p>
        <h2 style="color: #4ade80; margin: 5px 0 0 0;">₹${refComm}</h2>
      </div>
      <span style="font-size: 12px; color: ${isSettled ? "#4ade80" : "#cbd5e1"};">
        ${isSettled ? "Settlement Completed" : "Enter a new or saved UPI ID below to request payout"}
      </span>
    </div>
    <div style="border-top: 1px dashed #334155; padding-top: 12px; margin-top: 12px; display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px;">
      <div style="flex: 1; min-width: 240px;">
        <label for="payout-upi-input" style="display:block; font-size:12px; color:#c084fc; margin-bottom:4px;">Referral Payout UPI ID (New UPI allowed):</label>
        <input type="text" id="payout-upi-input" value="${escapeHtml(displayUpiValue)}" placeholder="Enter new UPI ID (e.g. coordinator@okaxis)">
      </div>
      <div style="width: 160px;">
        <label for="payout-amount-input" style="display:block; font-size:12px; color:#facc15; margin-bottom:4px;">Amount (₹):</label>
        <input type="number" id="payout-amount-input" min="1" step="1" value="${escapeHtml(displayAmtValue)}" placeholder="Amount">
      </div>
      <button type="button" id="btn-request-ref-payout" onclick="submitOrganizerPayoutRequest()" class="btn-primary" style="background: #c084fc; color: #020617; width: auto; padding: 10px 16px; cursor: pointer;">💸 Request Referral Payout</button>
    </div>
    <small id="payout-active-upi-note" style="display:block; margin-top:6px; font-size:11px; color:${savedUpi ? "#4ade80" : "#94a3b8"};">
      ${savedUpi ? `Active Saved UPI: ${escapeHtml(savedUpi)}` : "Active Saved UPI: Not set"}
    </small>
  `;
}

window.submitOrganizerPayoutRequest = function () {
  if (!currentOrg) return;
  if (!orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }

  const orgCodeKey = getOrgCodeUpper();
  const payoutInput = document.getElementById("payout-upi-input");
  const amtInput = document.getElementById("payout-amount-input");
  const fallbackRef = Number(
    (document.getElementById("fin-ref-comm")?.textContent || "0").replace(/[^\d.]/g, "")
  ) || 0;

  const enteredUpi = (payoutInput ? payoutInput.value : "").trim();
  const amount = amtInput && amtInput.value !== "" ? Number(amtInput.value) : fallbackRef;

  if (!enteredUpi || !enteredUpi.includes("@")) {
    alert("⚠️ Please enter a valid UPI ID containing '@' (e.g. name@okaxis or name@ybl).");
    payoutInput?.focus();
    return;
  }
  if (!amount || amount <= 0) {
    alert("⚠️ Referral payout amount must be greater than ₹0.");
    amtInput?.focus();
    return;
  }

  fetch(`${SERVER_URL}/api/organizer/request_payout`, {
    method: "POST",
    headers: getOrgHeaders(true),
    body: JSON.stringify({
      orgCode: orgCodeKey,
      upiId: enteredUpi,
      payoutUpi: enteredUpi,
      amount: amount
    })
  })
    .then(async res => {
      if (res.status === 401) {
        handleUnauthorizedSession();
        return null;
      }
      return res.json();
    })
    .then(data => {
      if (!data) return;
      if (data.status === "success") {
        const finalUpi = String(
          data.data?.upiId || data.data?.payoutUpi || data.upiId || enteredUpi
        ).trim();
        persistUpiEverywhere(finalUpi, orgCodeKey);
        syncUpiInputs(finalUpi, true);
        alert(`✅ Referral payout request (₹${amount}) sent with UPI ID: ${finalUpi}`);
        fetchRegisteredStudentsList();
      } else {
        alert("❌ " + (data.message || "Could not submit referral payout request."));
      }
    })
    .catch(() => {
      alert("❌ Network error while submitting referral payout request.");
    });
};

window.submitSettlementProof = function (netPayable) {
  if (!currentOrg || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();
  const utrInput = document.getElementById("settlement-utr-input");
  const amtInput = document.getElementById("settlement-amount-input");
  const utrNo = (utrInput?.value || "").trim();
  const amount = Number(amtInput?.value || netPayable || 0);

  if (!utrNo || utrNo.length < 6) {
    alert("⚠️ Please enter a valid UTR number (minimum 6 characters).");
    utrInput?.focus();
    return;
  }
  if (!amount || amount <= 0) {
    alert("⚠️ Please enter a valid settlement amount.");
    amtInput?.focus();
    return;
  }

  fetch(`${SERVER_URL}/api/organizer/submit_settlement`, {
    method: "POST",
    headers: getOrgHeaders(true),
    body: JSON.stringify({
      orgCode: orgCodeKey,
      utrNumber: utrNo,
      amount: amount
    })
  })
    .then(async res => {
      if (res.status === 401) {
        handleUnauthorizedSession();
        return null;
      }
      return res.json();
    })
    .then(data => {
      if (!data) return;
      if (data.status === "success") {
        alert("✅ Settlement proof submitted!");
        fetchRegisteredStudentsList();
      } else {
        alert("❌ " + (data.message || "Failed to submit settlement proof."));
      }
    })
    .catch(() => alert("❌ Network error while submitting settlement proof."));
};

window.approveStudentCashEntry = function (studentId) {
  if (!studentId || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();

  fetch(`${SERVER_URL}/api/organizer/approve_cash`, {
    method: "POST",
    headers: getOrgHeaders(true),
    body: JSON.stringify({
      orgCode: orgCodeKey,
      studentId: studentId
    })
  })
    .then(async res => {
      if (res.status === 401) {
        handleUnauthorizedSession();
        return null;
      }
      return res.json();
    })
    .then(data => {
      if (!data) return;
      if (data.status === "success") {
        fetchRegisteredStudentsList();
      } else {
        alert("❌ " + (data.message || "Could not approve cash entry."));
      }
    })
    .catch(() => alert("❌ Network error while approving cash entry."));
};

window.toggleOrganizerChatBox = function () {
  const area = document.getElementById("organizer-chat-collapsible-area");
  const icon = document.getElementById("chat-toggle-icon");
  if (!area) return;
  const isHidden = area.classList.contains("hidden");
  area.classList.toggle("hidden", !isHidden);
  if (icon) icon.textContent = isHidden ? "▲ Close Chat" : "▼ Open Chat";
  if (isHidden) {
    unreadSupportCount = 0;
    updateChatSupportBlinkState();
    fetchOrganizerChatMessages();
  }
};

window.openOrganizerChatFromHeader = function () {
  const area = document.getElementById("organizer-chat-collapsible-area");
  const icon = document.getElementById("chat-toggle-icon");
  area?.classList.remove("hidden");
  if (icon) icon.textContent = "▲ Close Chat";
  unreadSupportCount = 0;
  updateChatSupportBlinkState();
  document.getElementById("organizer-support-chat-section")?.scrollIntoView({ behavior: "smooth" });
  fetchOrganizerChatMessages();
};

function fetchOrganizerChatMessages() {
  const box = document.getElementById("organizer-chat-box");
  if (!box || !currentOrg || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();

  fetch(`${SERVER_URL}/api/organizer/query_messages`, {
    method: "POST",
    headers: getOrgHeaders(true),
    body: JSON.stringify({ orgCode: orgCodeKey })
  })
    .then(async res => {
      if (res.status === 401) {
        handleUnauthorizedSession();
        return null;
      }
      return res.json();
    })
    .then(data => {
      if (!data || data.status !== "success") return;
      ensureChatSupportStyles();
      box.classList.add("wa-chat-container");

      const msgs = Array.isArray(data.messages) ? data.messages : [];
      const area = document.getElementById("organizer-chat-collapsible-area");
      const isChatOpen = area && !area.classList.contains("hidden");

      const latestMsg = msgs.length ? msgs[msgs.length - 1] : null;
      const latestKey = latestMsg
        ? `${latestMsg.id || ""}|${latestMsg.timestamp || latestMsg.createdAt || ""}|${latestMsg.text || latestMsg.message || ""}`
        : "";

      if (latestKey && latestKey !== lastSeenChatMessageKey) {
        if (lastSeenChatMessageKey && latestMsg?.isAdmin) {
          if (!isChatOpen) {
            unreadSupportCount += 1;
          } else {
            unreadSupportCount = 0;
          }
        }
        lastSeenChatMessageKey = latestKey;
      }

      if (isChatOpen) {
        unreadSupportCount = 0;
      }
      updateChatSupportBlinkState();

      if (!msgs.length) {
        box.innerHTML = `<p style="color:#94a3b8; font-size:12px; text-align:center; margin:12px 0;">No messages yet. Start chatting with NVMS Support.</p>`;
        return;
      }

      box.innerHTML = msgs
        .map(m => {
          const isOutgoing = !m.isAdmin;
          const rowClass = isOutgoing ? "outgoing" : "incoming";
          const sender = m.isAdmin
            ? "NVMS Support"
            : escapeHtml(m.senderName || m.sender || "Coordinator");
          const text = escapeHtml(m.text || m.message || "");
          const timeStr = escapeHtml(formatMessageTime(m));
          const safeImg = isSafeMediaUrl(m.imageUrl);
          const imgHtml = safeImg
            ? `<div style="margin-top:6px;"><img src="${escapeHtml(safeImg)}" alt="Attachment" style="max-width:190px; border-radius:8px; display:block;"></div>`
            : "";

          return `
            <div class="wa-msg-row ${rowClass}">
              <div class="wa-bubble">
                <div class="wa-sender">${sender}</div>
                ${text ? `<div>${text}</div>` : ""}
                ${imgHtml}
                ${timeStr ? `<div class="wa-time">${timeStr}</div>` : ""}
              </div>
            </div>
          `;
        })
        .join("");
      box.scrollTop = box.scrollHeight;
    })
    .catch(() => {});
}

window.sendOrganizerQuery = function () {
  if (!currentOrg || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();
  const inputEl = document.getElementById("organizer-chat-input");
  const fileEl = document.getElementById("organizer-chat-file");
  const messageText = (inputEl?.value || "").trim();
  const fileObj = fileEl?.files?.[0] || null;

  if (!messageText && !fileObj) {
    alert("⚠️ Please type a message or choose an image.");
    return;
  }

  if (fileObj) {
    if (!/^image\/(png|jpeg|jpg|gif|webp)$/i.test(fileObj.type)) {
      alert("⚠️ Only PNG, JPG, GIF, or WEBP images are allowed.");
      return;
    }
    if (fileObj.size > 2 * 1024 * 1024) {
      alert("⚠️ Image must be smaller than 2 MB.");
      return;
    }
  }

  const sendPayload = imageDataUrl => {
    fetch(`${SERVER_URL}/api/organizer/send_query`, {
      method: "POST",
      headers: getOrgHeaders(true),
      body: JSON.stringify({
        orgCode: orgCodeKey,
        senderName: `${currentOrg?.schoolName || "Coordinator"} (${orgCodeKey})`,
        message: messageText,
        imageUrl: imageDataUrl || ""
      })
    })
      .then(async res => {
        if (res.status === 401) {
          handleUnauthorizedSession();
          return null;
        }
        return res.json();
      })
      .then(data => {
        if (!data) return;
        if (data.status === "success") {
          if (inputEl) inputEl.value = "";
          if (fileEl) fileEl.value = "";
          unreadSupportCount = 0;
          updateChatSupportBlinkState();
          fetchOrganizerChatMessages();
        } else {
          alert("❌ " + (data.message || "Failed to send message."));
        }
      })
      .catch(() => alert("❌ Network error while sending message."));
  };

  if (fileObj) {
    const reader = new FileReader();
    reader.onload = () => sendPayload(String(reader.result || ""));
    reader.readAsDataURL(fileObj);
  } else {
    sendPayload("");
  }
};
