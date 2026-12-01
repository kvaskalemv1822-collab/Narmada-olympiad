const SERVER_URL = "https://nvmso-backend.onrender.com";
const ORG_TOKEN_KEY = "nvmso_org_token";
const ORG_SEEN_CHAT_STORAGE_KEY = "nvmso_org_seen_chat_map";

let orgToken = sessionStorage.getItem(ORG_TOKEN_KEY) || "";
let currentOrg = null;
let portalConfig = {};
let autoRefreshTimer = null;
let latestStudentsCache = [];
let seenIncomingChatIds = new Set();
let unreadChatCount = 0;
let latestLoadedMessages = [];
let isHandlingUnauthorized = false;

function isSafeUpiId(upi) {
  const clean = String(upi || "").trim();
  return /^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/.test(clean);
}

function formatChatTimestamp(rawVal) {
  if (!rawVal) return "";
  if (typeof rawVal === "string" || typeof rawVal === "number") {
    return String(rawVal);
  }
  if (typeof rawVal === "object") {
    const secs = rawVal._seconds ?? rawVal.seconds;
    if (typeof secs === "number") {
      const d = new Date(secs * 1000);
      if (!Number.isNaN(d.getTime())) {
        return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      }
    }
  }
  return "";
}

function getOrgSeenChatMap() {
  try {
    const raw = localStorage.getItem(ORG_SEEN_CHAT_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function getSavedSeenLatestKey(orgCode) {
  const code = String(orgCode || getOrgCodeUpper()).trim().toUpperCase();
  if (!code) return "";
  const map = getOrgSeenChatMap();
  return String(map[code] || "").trim();
}

function saveSeenLatestKey(orgCode, msgKey) {
  const code = String(orgCode || getOrgCodeUpper()).trim().toUpperCase();
  const key = String(msgKey || "").trim();
  if (!code || !key) return;
  const map = getOrgSeenChatMap();
  map[code] = key;
  try {
    localStorage.setItem(ORG_SEEN_CHAT_STORAGE_KEY, JSON.stringify(map));
  } catch (_) {}
}

function buildOrgChatMessageKey(m, idx = 0) {
  const senderName = String(m?.sender || m?.senderName || "");
  const text = String(m?.message || m?.text || m?.query || "");
  const timeStr = formatChatTimestamp(m?.timestamp || m?.time || m?.createdAt || "");
  return String(m?.id || m?._id || `${idx}_${senderName}_${text}_${timeStr}`);
}

function markLatestMessagesSeen() {
  const code = getOrgCodeUpper();
  if (!code || !latestLoadedMessages.length) return;
  const lastIdx = latestLoadedMessages.length - 1;
  const latestKey = buildOrgChatMessageKey(latestLoadedMessages[lastIdx], lastIdx);
  saveSeenLatestKey(code, latestKey);
  latestLoadedMessages.forEach((m, idx) => {
    seenIncomingChatIds.add(buildOrgChatMessageKey(m, idx));
  });
}

(function injectOrgChatBlinkStyles() {
  if (document.getElementById("nvms-org-chat-blink-style")) return;
  const style = document.createElement("style");
  style.id = "nvms-org-chat-blink-style";
  style.textContent = `
    @keyframes nvmsOrgChatBlink {
      0%, 100% {
        background-color: #0284c7;
        color: #ffffff;
        box-shadow: 0 0 0 0 rgba(250, 204, 21, 0.9), 0 0 12px rgba(250, 204, 21, 0.85);
        transform: scale(1);
      }
      50% {
        background-color: #facc15;
        color: #090d16;
        box-shadow: 0 0 0 6px rgba(250, 204, 21, 0), 0 0 18px rgba(250, 204, 21, 1);
        transform: scale(1.06);
      }
    }
    .org-chat-btn-blink {
      animation: nvmsOrgChatBlink 0.9s infinite ease-in-out !important;
      border: 1px solid #fef08a !important;
      font-weight: 900 !important;
    }
    #org-chat-panel-header,
    #org-chat-panel-header * {
      animation: none !important;
    }
  `;
  document.head.appendChild(style);
})();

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
    .replace(/\r?\n/g, " ");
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
  if (!isSafeUpiId(cleanUpi) || amt <= 0) return "";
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

function formatDateYmd(dateObj) {
  const d = new Date(dateObj);
  if (Number.isNaN(d.getTime())) return "";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function addDaysToDate(baseDateInput, daysToAdd) {
  const d = baseDateInput ? new Date(baseDateInput) : new Date();
  if (Number.isNaN(d.getTime())) {
    const now = new Date();
    now.setDate(now.getDate() + daysToAdd);
    return formatDateYmd(now);
  }
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + daysToAdd);
  return formatDateYmd(d);
}

function getLatestStudentRegistrationDate(studentsList = latestStudentsCache) {
  let latestTs = 0;
  (studentsList || []).forEach(s => {
    const raw =
      s?.registeredAt ||
      s?.createdAt ||
      s?.registrationDate ||
      s?.timestamp ||
      s?.date ||
      "";
    if (!raw) return;
    const t = new Date(raw).getTime();
    if (!Number.isNaN(t) && t > latestTs) {
      latestTs = t;
    }
  });
  return latestTs > 0 ? new Date(latestTs) : null;
}

function getMinimumAllowedExamDate(studentsList = latestStudentsCache) {
  const todayPlus3 = addDaysToDate(new Date(), 3);
  const latestRegDate = getLatestStudentRegistrationDate(studentsList);
  if (!latestRegDate) return todayPlus3;
  const regPlus3 = addDaysToDate(latestRegDate, 3);
  return regPlus3 > todayPlus3 ? regPlus3 : todayPlus3;
}

function applyExamDateConstraints(savedDateStr = "") {
  const dateInput = document.getElementById("org-exam-date-input");
  const noteEl = document.getElementById("org-exam-date-note");
  if (!dateInput) return;

  const minAllowed = getMinimumAllowedExamDate();
  dateInput.min = minAllowed;

  const candidate = String(savedDateStr || dateInput.value || "").trim();
  if (candidate && candidate >= minAllowed) {
    dateInput.value = candidate;
  } else if (candidate && candidate < minAllowed) {
    dateInput.value = "";
  }

  if (noteEl) {
    noteEl.textContent = `Earliest allowed exam date: ${minAllowed} (at least 3 days after registration).`;
    noteEl.style.color = "#38bdf8";
  }
}

window.handleExamDateChange = function (val) {
  const minAllowed = getMinimumAllowedExamDate();
  const noteEl = document.getElementById("org-exam-date-note");
  if (!val) return;
  if (val < minAllowed) {
    alert(`⚠️ Exam date must be at least 3 days after student registration (${minAllowed} or later).`);
    const inp = document.getElementById("org-exam-date-input");
    if (inp) inp.value = "";
    if (noteEl) {
      noteEl.textContent = `Invalid date! Select ${minAllowed} or later (3+ days after registration).`;
      noteEl.style.color = "#f87171";
    }
    return;
  }
  if (noteEl) {
    noteEl.textContent = `Selected valid exam date: ${val} (3+ days after registration).`;
    noteEl.style.color = "#4ade80";
  }
};

window.saveOrganizerExamDate = function () {
  if (!currentOrg || !orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }
  const dateInput = document.getElementById("org-exam-date-input");
  const chosenDate = (dateInput?.value || "").trim();
  const minAllowed = getMinimumAllowedExamDate();

  if (!chosenDate) {
    alert("⚠️ Please select an exam date first.");
    dateInput?.focus();
    return;
  }
  if (chosenDate < minAllowed) {
    alert(`⚠️ Exam date must be at least 3 days after student registration (${minAllowed} or later).`);
    if (dateInput) dateInput.value = "";
    return;
  }

  const orgCodeKey = getOrgCodeUpper();
  const selectedMode = normalizeMode(
    document.getElementById("org-exam-mode-select")?.value,
    currentOrg.examMode
  );
  currentOrg.examDate = chosenDate;
  if (orgCodeKey) {
    localStorage.setItem(`nvmso_org_exam_date_${orgCodeKey}`, chosenDate);
  }

  const profilePayload = {
    orgCode: orgCodeKey,
    examDate: chosenDate,
    principalApproved: !!currentOrg.principalApproved,
    upiId: getSavedUpi(orgCodeKey)
  };
  if (selectedMode) {
    profilePayload.examMode = selectedMode;
  }

  fetch(`${SERVER_URL}/api/organizer/update_profile`, {
    method: "POST",
    headers: getOrgHeaders(true),
    body: JSON.stringify(profilePayload)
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
        alert(`✅ Exam date (${chosenDate}) saved!`);
      } else {
        alert(`✅ Exam date (${chosenDate}) set locally; backend note: ${data?.message || "saved"}`);
      }
    })
    .catch(() => {
      alert(`✅ Exam date (${chosenDate}) saved on panel.`);
    });
};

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

function extractPrincipalApprovalFlag(obj) {
  if (!obj || typeof obj !== "object") return undefined;
  const val =
    obj.principalApproved !== undefined
      ? obj.principalApproved
      : obj.principal_approved !== undefined
      ? obj.principal_approved
      : obj.isPrincipalApproved;
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const low = val.trim().toLowerCase();
    if (low === "true" || low === "1" || low === "approved" || low === "yes") return true;
    if (low === "false" || low === "0" || low === "pending" || low === "no") return false;
  }
  return undefined;
}

function hasCompletedExamForOrg(studentsList = latestStudentsCache) {
  if (!Array.isArray(studentsList) || !studentsList.length) return false;
  return studentsList.some(s => {
    if (!s || typeof s !== "object") return false;
    if (s.examCompleted === true || s.examSubmitted === true || s.isExamCompleted === true) {
      return true;
    }
    const statusText = String(s.examStatus || "").trim().toLowerCase();
    if (statusText === "completed" || statusText === "submitted" || statusText === "done") {
      return true;
    }
    if (s.score !== undefined && s.score !== null && String(s.score).trim() !== "") {
      return true;
    }
    return false;
  });
}

function syncPrincipalApprovalAfterExamResult(codeKey = getOrgCodeUpper(), studentsList = latestStudentsCache) {
  const resultDeclared = !!(portalConfig?.isResultDeclared || currentOrg?.resultDeclared);
  if (!resultDeclared) return false;

  const examDone = hasCompletedExamForOrg(studentsList);
  if (!examDone) return false;

  const autoUncheckKey = codeKey ? `nvmso_org_auto_unchecked_exam_${codeKey}` : "";
  if (autoUncheckKey && localStorage.getItem(autoUncheckKey) === "true") {
    return false;
  }

  if (autoUncheckKey) {
    localStorage.setItem(autoUncheckKey, "true");
  }
  if (currentOrg) {
    currentOrg.principalApproved = false;
  }
  if (codeKey) {
    localStorage.setItem(`nvmso_org_perm_${codeKey}`, "false");
  }

  updatePrincipalPermissionUi(
    false,
    "Status: Auto-unchecked after result declaration (exam completed for this school; check manually to re-enable)"
  );
  return true;
}

function updatePrincipalPermissionUi(isApproved, noteText = "") {
  const permChk = document.getElementById("principal-perm-checkbox");
  const statusEl = document.getElementById("principal-perm-status");
  const approved = !!isApproved;

  if (permChk) {
    permChk.checked = approved;
    permChk.disabled = false;
  }
  if (statusEl) {
    if (noteText) {
      statusEl.textContent = noteText;
    } else {
      statusEl.textContent = approved
        ? "Status: Principal authorization verified & saved"
        : "Status: Pending confirmation";
    }
    statusEl.style.color = approved ? "#4ade80" : "#94a3b8";
  }
}

function bindPrincipalCheckboxListener() {
  const permChk = document.getElementById("principal-perm-checkbox");
  if (!permChk || permChk.dataset.boundChange === "1") return;
  permChk.dataset.boundChange = "1";
  permChk.addEventListener("change", () => {
    window.togglePrincipalPermission(permChk.checked);
  });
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

function removeGuideNearLogin() {
  const targets = [
    document.getElementById("org-auth-section"),
    document.getElementById("org-login-box"),
    document.getElementById("org-reg-box"),
    document.getElementById("org-forgot-box"),
    document.body
  ].filter(Boolean);

  targets.forEach(root => {
    root.querySelectorAll("div, section, aside, p, h2, h3, h4, span, button").forEach(el => {
      if (el.id === "org-view" || el.closest("#org-view")) return;
      if (el.querySelector("form, input, select, table")) return;
      const text = String(el.textContent || "").replace(/\s+/g, " ").trim().toUpperCase();
      if (
        text === "NEW COORDINATOR / LOGIN GUIDE" ||
        text.includes("NEW COORDINATOR / LOGIN GUIDE")
      ) {
        const containerCard = el.closest(".card-box, .control-box, .guide-box, .info-box, section, aside");
        if (containerCard && containerCard !== root) {
          containerCard.remove();
        } else {
          el.remove();
        }
      }
    });
  });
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
  const localMode = codeKey ? (localStorage.getItem(`nvmso_org_mode_${codeKey}`) || "").trim() : "";
  const localDate = codeKey ? (localStorage.getItem(`nvmso_org_exam_date_${codeKey}`) || "").trim() : "";
  const localPerm = codeKey ? localStorage.getItem(`nvmso_org_perm_${codeKey}`) === "true" : false;

  const resolvedMode = normalizeMode(
    serverOrg?.examMode,
    currentOrg?.examMode || localMode || ""
  );

  const serverUpi = String(serverOrg?.upiId || serverOrg?.payoutUpi || "").trim();
  const currentUpi = String(currentOrg?.upiId || currentOrg?.payoutUpi || "").trim();
  const resolvedUpi = serverUpi || currentUpi || localUpi;

  const resolvedSchoolName = String(
    serverOrg?.schoolName || currentOrg?.schoolName || "Associated School"
  ).trim();

  const resolvedDate = String(
    serverOrg?.examDate || currentOrg?.examDate || localDate || ""
  ).trim();

  const serverPerm = extractPrincipalApprovalFlag(serverOrg);
  const currentPerm = extractPrincipalApprovalFlag(currentOrg);
  const resolvedPrincipalApproved =
    serverPerm !== undefined ? serverPerm : currentPerm !== undefined ? currentPerm : localPerm;

  if (codeKey && resolvedUpi) {
    localStorage.setItem(`nvmso_org_upi_${codeKey}`, resolvedUpi);
  }
  if (codeKey && resolvedMode) {
    localStorage.setItem(`nvmso_org_mode_${codeKey}`, resolvedMode);
  }
  if (codeKey && resolvedDate) {
    localStorage.setItem(`nvmso_org_exam_date_${codeKey}`, resolvedDate);
  }
  if (codeKey) {
    localStorage.setItem(`nvmso_org_perm_${codeKey}`, String(!!resolvedPrincipalApproved));
  }

  return {
    ...(currentOrg || {}),
    ...(serverOrg || {}),
    schoolName: resolvedSchoolName,
    code: codeKey,
    orgCode: codeKey,
    examMode: resolvedMode,
    examDate: resolvedDate,
    upiId: resolvedUpi,
    payoutUpi: resolvedUpi,
    principalApproved: !!resolvedPrincipalApproved
  };
}

function handleUnauthorizedSession() {
  if (isHandlingUnauthorized) return;
  isHandlingUnauthorized = true;

  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  orgToken = "";
  currentOrg = null;
  sessionStorage.removeItem(ORG_TOKEN_KEY);
  localStorage.removeItem("nvmso_org_code");
  localStorage.removeItem("nvmso_org_pass");
  alert("🔒 Session expired or invalid. Please login again.");
  location.reload();
}

function updateUnreadChatBadges(count) {
  unreadChatCount = Math.max(0, Number(count) || 0);
  const headerBadge = document.getElementById("header-chat-badge");
  const panelBadge = document.getElementById("panel-chat-badge");
  const headerChatBtn =
    document.getElementById("org-header-chat-btn") ||
    document.querySelector(".wa-chat-header-btn");
  const panelChatHeader =
    document.getElementById("org-chat-panel-header") ||
    document.querySelector("#organizer-support-chat-section .chat-panel-header");

  [headerBadge, panelBadge].forEach(badge => {
    if (!badge) return;
    if (unreadChatCount > 0) {
      badge.textContent = String(unreadChatCount);
      badge.classList.remove("hidden");
      badge.classList.add("blink-badge");
    } else {
      badge.textContent = "0";
      badge.classList.add("hidden");
      badge.classList.remove("blink-badge");
    }
  });

  if (headerChatBtn) {
    if (unreadChatCount > 0) {
      headerChatBtn.classList.add("org-chat-btn-blink");
    } else {
      headerChatBtn.classList.remove("org-chat-btn-blink");
    }
  }

  if (panelChatHeader) {
    panelChatHeader.classList.remove("org-chat-btn-blink");
  }
}

window.focusNvmsNoticeBanner = function () {
  window.openOrganizerChatFromHeader();
};

document.addEventListener("DOMContentLoaded", () => {
  removeGuideNearLogin();
  removeTermsNearLogout();
  bindPrincipalCheckboxListener();
  document.getElementById("org-result-ranking-box")?.classList.add("hidden");
  localStorage.removeItem("nvmso_org_pass");
  updateUnreadChatBadges(0);
  fetchGlobalConfigAndNotice();

  const savedOrgCode = (localStorage.getItem("nvmso_org_code") || "").trim().toUpperCase();
  if (savedOrgCode) {
    const codeInput = document.getElementById("org-code-input");
    if (codeInput) codeInput.value = savedOrgCode;
  }

  if (savedOrgCode && orgToken) {
    currentOrg = mergeServerOrgProfile({}, savedOrgCode);
    loadDashboardView();
    fetchRegisteredStudentsList();
    fetchOrganizerChatMessages(true);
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
  if (feeEl) {
    if (activeMode === "offline") {
      feeEl.textContent = `₹${offlineFee}`;
    } else if (activeMode === "online") {
      feeEl.textContent = `₹${onlineFee}`;
    } else {
      feeEl.textContent = "Select Application Mode";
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
        } else {
          noticeBanner?.classList.add("hidden");
        }

        document.getElementById("org-result-ranking-box")?.classList.add("hidden");
        if (portalConfig.isResultDeclared) {
          syncPrincipalApprovalAfterExamResult(getOrgCodeUpper(), latestStudentsCache);
        }
        if (latestStudentsCache.length) {
          renderStudentRosterRows(latestStudentsCache);
        }
      }
    })
    .catch(() => {});
}

window.switchOrgTab = function (tabName) {
  const loginBox = document.getElementById("org-login
