const SERVER_URL = "https://nvmso-backend.onrender.com";
const ORG_TOKEN_KEY = "nvmso_org_token";
const ORG_SEEN_CHAT_STORAGE_KEY = "nvmso_org_seen_chat_map";

let orgToken = sessionStorage.getItem(ORG_TOKEN_KEY) || localStorage.getItem(ORG_TOKEN_KEY) || "";
let currentOrg = null;
let portalConfig = {};
let autoRefreshTimer = null;
let orgSyncInFlight = false;
let latestStudentsCache = [];
let seenIncomingChatIds = new Set();
let unreadChatCount = 0;
let latestLoadedMessages = [];
let lastOrgChatFingerprint = "";

function updateOrgSyncStamp() {
  const bar = document.getElementById("org-live-sync-bar");
  const stamp = document.getElementById("org-last-sync-time");
  if (bar && currentOrg) bar.classList.remove("hidden");
  if (stamp) {
    const now = new Date();
    stamp.textContent = `Last synced: ${now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
  }
}

function isUserTypingInOrgForm() {
  const active = document.activeElement;
  if (!active) return false;
  const tag = String(active.tagName || "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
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
  const timeStr = String(m?.timestamp || m?.time || m?.createdAt || "");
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
    if (document.activeElement !== dateInput) dateInput.value = candidate;
  } else if (candidate && candidate < minAllowed) {
    if (document.activeElement !== dateInput) dateInput.value = "";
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
    cache: "no-store",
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
      refreshOrganizerNow();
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
  const fromPayoutInput = (document.getElementById("payout-upi-input")?.value || document.getElementById("org-payout-req-upi")?.value || "").trim();
  const fromProfileInput = (document.getElementById("org-upi-input")?.value || document.getElementById("org-payout-upi")?.value || "").trim();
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
  const profileInput = document.getElementById("org-upi-input") || document.getElementById("org-payout-upi");
  const payoutInput = document.getElementById("payout-upi-input") || document.getElementById("org-payout-req-upi");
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
  const permChk = document.getElementById("principal-perm-checkbox") || document.getElementById("org-principal-approved");
  const statusEl = document.getElementById("principal-perm-status");
  const approved = !!isApproved;

  if (permChk && document.activeElement !== permChk) {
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
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  orgToken = "";
  currentOrg = null;
  sessionStorage.removeItem(ORG_TOKEN_KEY);
  localStorage.removeItem(ORG_TOKEN_KEY);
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

async function runOrgLiveSyncCycle(force = false) {
  if (!force && (document.hidden || orgSyncInFlight)) return;
  if (!currentOrg || !orgToken) return;
  orgSyncInFlight = true;
  try {
    await Promise.all([
      fetchGlobalConfigAndNotice(),
      fetchRegisteredStudentsList(),
      fetchOrganizerChatMessages(true)
    ]);
    updateOrgSyncStamp();
  } catch (_) {
  } finally {
    orgSyncInFlight = false;
  }
}

window.refreshOrganizerNow = async function () {
  await runOrgLiveSyncCycle(true);
};

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && currentOrg && orgToken) {
    runOrgLiveSyncCycle(true);
  }
});

document.addEventListener("DOMContentLoaded", () => {
  removeGuideNearLogin();
  removeTermsNearLogout();
  bindPrincipalCheckboxListener();
  document.getElementById("org-result-ranking-box")?.classList.add("hidden");
  localStorage.removeItem("nvmso_org_pass");
  updateUnreadChatBadges(0);
  fetchGlobalConfigAndNotice();

  const savedOrgCode = (localStorage.getItem("nvmso_org_code") || "").trim().toUpperCase();
  const codeInput = document.getElementById("org-code-input") || document.getElementById("org-login-code");
  if (savedOrgCode && codeInput) {
    codeInput.value = savedOrgCode;
  }

  if (savedOrgCode && orgToken) {
    currentOrg = mergeServerOrgProfile({}, savedOrgCode);
    loadDashboardView();
    runOrgLiveSyncCycle(true);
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
    document.getElementById("org-exam-mode")?.value ||
    ""
  );
  const feeEl = document.getElementById("current-applicable-fee");
  if (feeEl) {
    if (activeMode === "offline") {
      feeEl.textContent = offlineFee;
    } else if (activeMode === "online") {
      feeEl.textContent = onlineFee;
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
  return fetch(`${SERVER_URL}/api/portal/config`, { cache: "no-store" })
    .then(res => res.json())
    .then(data => {
      if (data && data.status === "success") {
        portalConfig = data.config || {};
        applyPortalFeeLabels();

        const noticeTextVal = String(portalConfig.broadcastNotice || "").trim();
        const noticeBanner = document.getElementById("admin-notice-banner") || document.getElementById("org-broadcast-banner");
        const noticeText = document.getElementById("notice-text");
        if (noticeTextVal && noticeBanner) {
          if (noticeText) noticeText.textContent = noticeTextVal;
          else noticeBanner.textContent = `📢 ${noticeTextVal}`;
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
  removeGuideNearLogin();
};

window.switchOrgAuthTab = function (tabName) {
  const panels = {
    login: document.getElementById("org-login-panel"),
    register: document.getElementById("org-register-panel"),
    recover: document.getElementById("org-recover-panel")
  };
  Object.values(panels).forEach(p => p?.classList.add("hidden"));
  panels[tabName]?.classList.remove("hidden");
};

window.logoutOrganizerSession = function () {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  orgToken = "";
  currentOrg = null;
  sessionStorage.removeItem(ORG_TOKEN_KEY);
  localStorage.removeItem(ORG_TOKEN_KEY);
  localStorage.removeItem("nvmso_org_code");
  localStorage.removeItem("nvmso_org_pass");
  location.reload();
};

window.logoutOrganizer = window.logoutOrganizerSession;

window.verifyOrgLogin = async () => {
  const codeInputEl = document.getElementById("org-code-input") || document.getElementById("org-login-code");
  const passInputEl = document.getElementById("org-pass-input") || document.getElementById("org-login-pass");
  const msgEl = document.getElementById("org-auth-msg");

  const code = (codeInputEl?.value || "").trim().toUpperCase();
  const password = (passInputEl?.value || "").trim();
  if (!code || !password) {
    if (msgEl) msgEl.textContent = "⚠️ Please enter credentials.";
    else alert("⚠️ Please enter credentials.");
    return;
  }

  try {
    const res = await fetch(`${SERVER_URL}/api/organizer/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ orgCode: code, password: password })
    });
    const response = await res.json();

    if (response && response.status === "success") {
      const d = response.data || {};
      orgToken = d.orgToken || "";
      if (orgToken) {
        sessionStorage.setItem(ORG_TOKEN_KEY, orgToken);
        localStorage.setItem(ORG_TOKEN_KEY, orgToken);
      }
      currentOrg = mergeServerOrgProfile(d, code);
      localStorage.setItem("nvmso_org_code", code);
      localStorage.removeItem("nvmso_org_pass");
      if (passInputEl) passInputEl.value = "";
      if (msgEl) msgEl.textContent = "";
      loadDashboardView();
      await runOrgLiveSyncCycle(true);
    } else {
      const errMsg = response?.message || "Access Denied! Check Organizer Code or Password.";
      if (msgEl) msgEl.textContent = "❌ " + errMsg;
      else alert("❌ " + errMsg);
    }
  } catch (err) {
    alert("❌ Server connection error. Please try again.");
  }
};

window.loginOrganizer = window.verifyOrgLogin;

window.handleForgotPassword = async () => {
  const orgCode = (document.getElementById("forgot-org-code")?.value || document.getElementById("org-rec-code")?.value || "").trim().toUpperCase();
  const mobile = (document.getElementById("forgot-mobile")?.value || document.getElementById("org-rec-contact")?.value || "").trim();
  const pin = (document.getElementById("forgot-pin")?.value || document.getElementById("org-rec-pin")?.value || "").trim();
  const newPassword = (document.getElementById("forgot-new-pass")?.value || document.getElementById("org-rec-newpass")?.value || "").trim();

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
      cache: "no-store",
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
      } else {
        alert("✅ Password updated successfully! You can now log in with your new password.");
      }
      switchOrgTab("login");
      switchOrgAuthTab("login");
    } else {
      alert("❌ " + (data?.message || "Invalid Organizer Code, Mobile Number, or PIN!"));
    }
  } catch (err) {
    alert("❌ Could not process recovery request. Please check backend endpoint.");
  }
};

window.recoverOrganizerPassword = window.handleForgotPassword;

window.handleOrganizerRegister = function () {
  const pin = (document.getElementById("new-org-pin")?.value || document.getElementById("org-reg-pin")?.value || "").trim();
  const termsEl = document.getElementById("org-terms-check");
  if (termsEl && !termsEl.checked) {
    alert("⚠️ Please accept Terms & Conditions.");
    return;
  }
  if (pin.length !== 6 || isNaN(pin)) {
    alert("❌ PIN must be strictly 6-digits!");
    return;
  }

  const payload = {
    name: (document.getElementById("new-org-name")?.value || document.getElementById("org-reg-name")?.value || "").trim(),
    schoolName: (document.getElementById("new-org-school")?.value || document.getElementById("org-reg-school")?.value || "").trim(),
    contact: (document.getElementById("new-org-contact")?.value || document.getElementById("org-reg-contact")?.value || "").trim(),
    password: (document.getElementById("new-org-pass")?.value || document.getElementById("org-reg-pass")?.value || "").trim(),
    pin: pin,
    refCode: (document.getElementById("new-org-ref")?.value || document.getElementById("org-reg-ref")?.value || "").trim().toUpperCase()
  };

  fetch(`${SERVER_URL}/api/organizer/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    body: JSON.stringify(payload)
  })
    .then(res => res.json())
    .then(data => {
      if (data && data.status === "success") {
        alert(`🎉 Account Created! Code: ${data.orgCode}`);
        switchOrgTab("login");
        switchOrgAuthTab("login");
        const codeInp = document.getElementById("org-code-input") || document.getElementById("org-login-code");
        if (codeInp) codeInp.value = data.orgCode;
      } else {
        alert("❌ Error: " + (data?.message || "Registration failed"));
      }
    })
    .catch(() => alert("❌ Network error while creating account."));
};

window.registerOrganizer = window.handleOrganizerRegister;

function loadDashboardView() {
  document.getElementById("org-auth-section")?.classList.add("hidden");
  document.getElementById("org-auth-wrapper")?.classList.add("hidden");
  document.getElementById("org-view")?.classList.remove("hidden");
  document.getElementById("org-dashboard")?.classList.remove("hidden");
  document.getElementById("org-result-ranking-box")?.classList.add("hidden");
  removeTermsNearLogout();
  bindPrincipalCheckboxListener();

  const orgCodeKey = getOrgCodeUpper();
  const schoolNameEl = document.getElementById("display-school-name");
  const orgCodeEl = document.getElementById("display-org-code");
  const welcomeTitle = document.getElementById("org-welcome-title");
  const metaSub = document.getElementById("org-meta-sub");
  const modeSelect = document.getElementById("org-exam-mode-select") || document.getElementById("org-exam-mode");
  const activeMode = normalizeMode(currentOrg?.examMode, "");

  const localPerm = orgCodeKey ? localStorage.getItem(`nvmso_org_perm_${orgCodeKey}`) === "true" : false;
  const parsedCurrentPerm = extractPrincipalApprovalFlag(currentOrg);
  const isPermApproved = parsedCurrentPerm !== undefined ? parsedCurrentPerm : localPerm;
  currentOrg.principalApproved = !!isPermApproved;

  if (schoolNameEl) schoolNameEl.textContent = currentOrg.schoolName || "Associated School";
  if (orgCodeEl) orgCodeEl.textContent = orgCodeKey;
  if (welcomeTitle) welcomeTitle.textContent = currentOrg.schoolName || `School Coordinator (${orgCodeKey})`;
  if (metaSub) metaSub.textContent = `Org Code: ${orgCodeKey} | Coordinator: ${currentOrg.name || "Coordinator"}`;

  if (modeSelect && document.activeElement !== modeSelect) {
    modeSelect.value = activeMode;
  }
  applyExamDateConstraints(currentOrg.examDate || "");

  updatePrincipalPermissionUi(!!isPermApproved);
  syncPrincipalApprovalAfterExamResult(orgCodeKey, latestStudentsCache);

  const activeUpi = String(
    currentOrg?.upiId ||
    currentOrg?.payoutUpi ||
    (orgCodeKey ? localStorage.getItem(`nvmso_org_upi_${orgCodeKey}`) : "") ||
    ""
  ).trim();

  persistUpiEverywhere(activeUpi, orgCodeKey);
  syncUpiInputs(activeUpi, true);
  applyPortalFeeLabels();
  updateOrgSyncStamp();

  if (!autoRefreshTimer) {
    autoRefreshTimer = setInterval(() => {
      runOrgLiveSyncCycle(false);
    }, 4500);
  }
}

window.saveOrganizerProfile = async function () {
  if (!currentOrg || !orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }
  const orgCodeKey = getOrgCodeUpper();
  const modeVal = normalizeMode(
    (document.getElementById("org-exam-mode")?.value || document.getElementById("org-exam-mode-select")?.value || ""),
    currentOrg.examMode
  );
  const upiVal = (document.getElementById("org-payout-upi")?.value || document.getElementById("org-upi-input")?.value || getSavedUpi(orgCodeKey)).trim();
  const sigVal = (document.getElementById("org-signature")?.value || "").trim();
  const permEl = document.getElementById("org-principal-approved") || document.getElementById("principal-perm-checkbox");
  const permVal = permEl ? !!permEl.checked : !!currentOrg.principalApproved;

  if (upiVal) persistUpiEverywhere(upiVal, orgCodeKey);
  if (modeVal) {
    currentOrg.examMode = modeVal;
    if (orgCodeKey) localStorage.setItem(`nvmso_org_mode_${orgCodeKey}`, modeVal);
  }
  currentOrg.principalApproved = permVal;
  if (orgCodeKey) localStorage.setItem(`nvmso_org_perm_${orgCodeKey}`, String(permVal));

  const feedback = document.getElementById("org-profile-feedback");
  try {
    const res = await fetch(`${SERVER_URL}/api/organizer/update_profile`, {
      method: "POST",
      headers: getOrgHeaders(true),
      cache: "no-store",
      body: JSON.stringify({
        orgCode: orgCodeKey,
        examMode: modeVal,
        examDate: currentOrg.examDate || "",
        principalApproved: permVal,
        principal_approved: permVal,
        upiId: upiVal,
        payoutUpi: upiVal,
        signature: sigVal
      })
    });
    if (res.status === 401) {
      handleUnauthorizedSession();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      if (feedback) {
        feedback.textContent = "✅ Settings saved and synced.";
        feedback.style.color = "#4ade80";
      }
      await runOrgLiveSyncCycle(true);
    } else if (feedback) {
      feedback.textContent = "❌ " + (data?.message || "Failed to save settings.");
      feedback.style.color = "#f87171";
    }
  } catch (_) {
    if (feedback) {
      feedback.textContent = "❌ Network error while saving settings.";
      feedback.style.color = "#f87171";
    }
  }
};

window.submitOrganizerSettlement = async function () {
  if (!currentOrg || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();
  const utrNumber = (document.getElementById("org-settle-utr")?.value || "").trim();
  const amount = Number(document.getElementById("org-settle-amount")?.value || 0);
  const msgEl = document.getElementById("org-settle-msg");

  if (!utrNumber || amount <= 0) {
    if (msgEl) {
      msgEl.textContent = "⚠️ Enter valid UTR and amount.";
      msgEl.style.color = "#facc15";
    }
    return;
  }

  try {
    const res = await fetch(`${SERVER_URL}/api/organizer/submit_settlement`, {
      method: "POST",
      headers: getOrgHeaders(true),
      cache: "no-store",
      body: JSON.stringify({ orgCode: orgCodeKey, utrNumber, amount })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      if (msgEl) {
        msgEl.textContent = "✅ Settlement submitted for Central approval.";
        msgEl.style.color = "#4ade80";
      }
      await runOrgLiveSyncCycle(true);
    } else if (msgEl) {
      msgEl.textContent = "❌ " + (data?.message || "Settlement failed.");
      msgEl.style.color = "#f87171";
    }
  } catch (_) {}
};

window.requestOrganizerPayout = async function () {
  if (!currentOrg || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();
  const upiId = (document.getElementById("org-payout-req-upi")?.value || document.getElementById("payout-upi-input")?.value || getSavedUpi(orgCodeKey)).trim();
  const amount = Number(document.getElementById("org-payout-req-amount")?.value || document.getElementById("payout-amount-input")?.value || 0);
  const msgEl = document.getElementById("org-payout-msg");

  if (!upiId || !upiId.includes("@") || amount <= 0) {
    if (msgEl) {
      msgEl.textContent = "⚠️ Enter valid UPI ID and payout amount.";
      msgEl.style.color = "#facc15";
    }
    return;
  }

  persistUpiEverywhere(upiId, orgCodeKey);
  try {
    const res = await fetch(`${SERVER_URL}/api/organizer/request_payout`, {
      method: "POST",
      headers: getOrgHeaders(true),
      cache: "no-store",
      body: JSON.stringify({ orgCode: orgCodeKey, upiId, amount })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      if (msgEl) {
        msgEl.textContent = "✅ Payout request submitted.";
        msgEl.style.color = "#4ade80";
      }
      await runOrgLiveSyncCycle(true);
    } else if (msgEl) {
      msgEl.textContent = "❌ " + (data?.message || "Payout request failed.");
      msgEl.style.color = "#f87171";
    }
  } catch (_) {}
};

window.updateExamMode = function (val) {
  if (!currentOrg) return;
  if (!orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }

  const cleanMode = normalizeMode(val, "");
  const modeSelect = document.getElementById("org-exam-mode-select");
  if (!cleanMode) {
    currentOrg.examMode = "";
    if (modeSelect) modeSelect.value = "";
    applyPortalFeeLabels();
    return;
  }

  const orgCodeKey = getOrgCodeUpper();
  const previousMode = normalizeMode(currentOrg.examMode, "");
  const upiIdVal = getSavedUpi(orgCodeKey);

  currentOrg.examMode = cleanMode;
  if (orgCodeKey) {
    localStorage.setItem(`nvmso_org_mode_${orgCodeKey}`, cleanMode);
  }
  if (modeSelect) modeSelect.value = cleanMode;
  applyPortalFeeLabels();

  fetch(`${SERVER_URL}/api/organizer/update_profile`, {
    method: "POST",
    headers: getOrgHeaders(true),
    cache: "no-store",
    body: JSON.stringify({
      orgCode: orgCodeKey,
      examMode: cleanMode,
      examDate: currentOrg.examDate || "",
      principalApproved: !!currentOrg.principalApproved,
      principal_approved: !!currentOrg.principalApproved,
      upiId: upiIdVal,
      payoutUpi: upiIdVal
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
      if (data && data.status === "success") {
        const savedMode = normalizeMode(data.data?.examMode, cleanMode) || cleanMode;
        currentOrg.examMode = savedMode;
        if (orgCodeKey) {
          localStorage.setItem(`nvmso_org_mode_${orgCodeKey}`, savedMode);
        }
        if (modeSelect) modeSelect.value = savedMode;
        if (upiIdVal) {
          persistUpiEverywhere(upiIdVal, orgCodeKey);
        }
        applyPortalFeeLabels();
        fetchRegisteredStudentsList();
      } else {
        currentOrg.examMode = previousMode;
        if (orgCodeKey) localStorage.setItem(`nvmso_org_mode_${orgCodeKey}`, previousMode);
        if (modeSelect) modeSelect.value = previousMode;
        applyPortalFeeLabels();
        alert("⚠️ Mode update response: " + (data?.message || "Could not confirm from server"));
      }
    })
    .catch(() => {
      currentOrg.examMode = previousMode;
      if (orgCodeKey) localStorage.setItem(`nvmso_org_mode_${orgCodeKey}`, previousMode);
      if (modeSelect) modeSelect.value = previousMode;
      applyPortalFeeLabels();
      alert("❌ Network error while saving exam mode.");
    });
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

  const cleanMode = normalizeMode(
    document.getElementById("org-exam-mode-select")?.value,
    currentOrg.examMode
  );

  persistUpiEverywhere(upiIdVal, orgCodeKey);
  currentOrg.examMode = cleanMode;
  syncUpiInputs(upiIdVal, true);

  const profilePayload = {
    orgCode: orgCodeKey,
    examDate: currentOrg.examDate || "",
    principalApproved: !!currentOrg.principalApproved,
    principal_approved: !!currentOrg.principalApproved,
    upiId: upiIdVal,
    payoutUpi: upiIdVal
  };
  if (cleanMode) {
    profilePayload.examMode = cleanMode;
  }

  fetch(`${SERVER_URL}/api/organizer/update_profile`, {
    method: "POST",
    headers: getOrgHeaders(true),
    cache: "no-store",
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
      if (data && data.status === "success") {
        const confirmedUpi = String(data.data?.upiId || data.data?.payoutUpi || upiIdVal).trim();
        persistUpiEverywhere(confirmedUpi, orgCodeKey);
        syncUpiInputs(confirmedUpi, true);
        alert(`✅ UPI ID (${confirmedUpi}) saved! Now you can submit payout requests.`);
      } else {
        alert("⚠️ UPI save response: " + (data?.message || "Failed to save UPI"));
      }
    })
    .catch(() => {
      alert("❌ Network error while saving UPI ID.");
    });
};

window.togglePrincipalPermission = function (isChecked) {
  if (!currentOrg) return;
  if (!orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }

  const orgCodeKey = getOrgCodeUpper();
  const permChk = document.getElementById("principal-perm-checkbox");
  const resolvedChecked =
    typeof isChecked === "boolean"
      ? isChecked
      : typeof isChecked?.target?.checked === "boolean"
      ? isChecked.target.checked
      : !!permChk?.checked;

  const prevState = !!currentOrg.principalApproved;
  const nextState = !!resolvedChecked;
  const upiIdVal = getSavedUpi(orgCodeKey);
  const cleanMode = normalizeMode(currentOrg.examMode, "");

  currentOrg.principalApproved = nextState;
  if (orgCodeKey) {
    localStorage.setItem(`nvmso_org_perm_${orgCodeKey}`, String(nextState));
    if (nextState) {
      localStorage.removeItem(`nvmso_org_auto_unchecked_exam_${orgCodeKey}`);
    }
  }
  updatePrincipalPermissionUi(
    nextState,
    nextState ? "Status: Saving verification..." : "Status: Updating status..."
  );

  const profilePayload = {
    orgCode: orgCodeKey,
    examDate: currentOrg.examDate || "",
    principalApproved: nextState,
    principal_approved: nextState,
    upiId: upiIdVal,
    payoutUpi: upiIdVal
  };
  if (cleanMode) {
    profilePayload.examMode = cleanMode;
  }

  fetch(`${SERVER_URL}/api/organizer/update_profile`, {
    method: "POST",
    headers: getOrgHeaders(true),
    cache: "no-store",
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
        const serverFlag =
          extractPrincipalApprovalFlag(data.data) ?? extractPrincipalApprovalFlag(data);
        const confirmedState = serverFlag !== undefined ? serverFlag : nextState;
        currentOrg.principalApproved = !!confirmedState;
        if (orgCodeKey) {
          localStorage.setItem(`nvmso_org_perm_${orgCodeKey}`, String(!!confirmedState));
        }
        updatePrincipalPermissionUi(!!confirmedState);
      } else {
        currentOrg.principalApproved = prevState;
        if (orgCodeKey) {
          localStorage.setItem(`nvmso_org_perm_${orgCodeKey}`, String(prevState));
        }
        updatePrincipalPermissionUi(prevState);
        alert("⚠️ Could not save Principal approval: " + (data?.message || "Server rejected update"));
      }
    })
    .catch(() => {
      currentOrg.principalApproved = prevState;
      if (orgCodeKey) {
        localStorage.setItem(`nvmso_org_perm_${orgCodeKey}`, String(prevState));
      }
      updatePrincipalPermissionUi(prevState);
      alert("❌ Network error while saving Principal approval.");
    });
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

function getStudentNumericScore(student) {
  const hasAttempt =
    student?.examCompleted === true ||
    student?.examSubmitted === true ||
    (student?.score !== undefined && student?.score !== null && String(student.score).trim() !== "");
  if (!hasAttempt) return -1;
  const parsed = parseFloat(student?.score);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function arrangeStudentsByRank(studentsList) {
  const list = Array.isArray(studentsList) ? [...studentsList] : [];
  list.sort((a, b) => {
    const scoreA = getStudentNumericScore(a);
    const scoreB = getStudentNumericScore(b);
    if (scoreB !== scoreA) return scoreB - scoreA;
    const pctA = parseFloat(a?.percentage) || 0;
    const pctB = parseFloat(b?.percentage) || 0;
    if (pctB !== pctA) return pctB - pctA;
    return String(a?.studentName || "").localeCompare(String(b?.studentName || ""));
  });

  let currentRank = 0;
  let prevScore = null;
  return list.map((s, index) => {
    const sc = getStudentNumericScore(s);
    if (sc < 0) {
      return { ...s, rankNumber: null };
    }
    if (prevScore === null || sc !== prevScore) {
      currentRank = index + 1;
      prevScore = sc;
    }
    return { ...s, rankNumber: currentRank };
  });
}

function renderStudentRosterRows(studentsList) {
  const container = document.getElementById("student-roster-rows") || document.getElementById("org-students-rows");
  if (!container) return;

  document.getElementById("org-result-ranking-box")?.classList.add("hidden");

  if (!Array.isArray(studentsList) || !studentsList.length) {
    container.innerHTML =
      `<tr><td colspan="7" style="text-align:center; color:#64748b; padding:15px;">No students registered.</td></tr>`;
    return;
  }

  const resultDeclared = !!(portalConfig?.isResultDeclared || currentOrg?.resultDeclared);
  const rowsToRender = resultDeclared ? arrangeStudentsByRank(studentsList) : studentsList;
  const orgMode = normalizeMode(currentOrg?.examMode, "");

  container.innerHTML = "";
  rowsToRender.forEach(s => {
    const isApproved = s.paymentStatus === "Approved" || s.paymentVerified === true;
    const utrInfo = s.utrNumber
      ? `<br><code style="color:#facc15; font-size:11px;">UTR: ${escapeHtml(s.utrNumber)}</code>`
      : "";

    const rankBadge =
      resultDeclared && s.rankNumber
        ? `<span style="display:inline-block; background:#facc15; color:#090d16; font-size:10px; font-weight:900; padding:1px 6px; border-radius:4px; margin-right:6px;">#${s.rankNumber}</span>`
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
    const modeLabel = rowMode ? rowMode.toUpperCase() : "Select Application Mode";
    let actionCell = `<span style="color:#4ade80; font-weight:bold;">Approved</span>`;
    if (!isApproved && String(s.paymentMode || "").toLowerCase() === "offline") {
      actionCell = `<button type="button" onclick="approveStudentCashEntry('${escapeJsSingle(rawStId)}')" style="background:#10b981; color:#fff; padding:5px 10px; font-size:11px; border-radius:4px; border:none; cursor:pointer;">💸 Approve Cash</button>`;
    } else if (!isApproved) {
      actionCell = `<span style='color:#f59e0b; font-size:11px;'>Awaiting UTR</span>`;
    }

    container.innerHTML += `
      <tr style="border-bottom: 1px solid #1e293b;">
        <td style="padding:10px;">${rankBadge}<strong>${escapeHtml(s.studentName)}${getSubjectBadge(s)}</strong></td>
        <td style="padding:10px;"><code style="color:#38bdf8;">${escapeHtml(s.rollNumber)}</code></td>
        <td style="padding:10px;">Class ${escapeHtml(s.studentClass)}</td>
        <td style="padding:10px;"><span style="color:${rowMode === "offline" ? "#fbbf24" : rowMode === "online" ? "#38bdf8" : "#94a3b8"}; font-weight:700;">${escapeHtml(modeLabel)}</span></td>
        <td style="padding:10px;">${marksDisplay}</td>
        <td style="padding:10px;"><span style="color:${isApproved ? "#4ade80" : "#f59e0b"}; font-weight:bold;">${escapeHtml(s.paymentStatus || "Pending")}</span>${utrInfo}</td>
        <td style="padding:10px;">${actionCell}</td>
      </tr>
    `;
  });
}

function renderOrgFinancialCards(fin, adminUpi) {
  const cardsEl = document.getElementById("org-financial-cards");
  const settleInfo = document.getElementById("org-settlement-info");
  const payoutInfo = document.getElementById("org-payout-info");

  if (settleInfo) {
    settleInfo.innerHTML = `Net Cash Payable to NVMSO: <strong style="color:#f87171;">₹${fin.netPayableToNvms}</strong> | Admin UPI: <code style="color:#facc15;">${escapeHtml(adminUpi)}</code>`;
  }
  if (payoutInfo) {
    payoutInfo.innerHTML = `Available Referral Commission: <strong style="color:#4ade80;">₹${fin.refComm}</strong> | Direct Commission: <strong>₹${fin.directComm}</strong>`;
  }

  if (!cardsEl) return;
  cardsEl.innerHTML = `
    <div style="background:#020617; border:1px solid #334155; padding:12px; border-radius:8px;">
      <div style="font-size:11px; color:#94a3b8;">Approved Registrations</div>
      <div style="font-size:18px; font-weight:800; color:#38bdf8;">${fin.approvedRegistrations}</div>
    </div>
    <div style="background:#020617; border:1px solid #334155; padding:12px; border-radius:8px;">
      <div style="font-size:11px; color:#94a3b8;">Cash Held</div>
      <div style="font-size:18px; font-weight:800; color:#facc15;">₹${fin.cashHeld}</div>
    </div>
    <div style="background:#020617; border:1px solid #334155; padding:12px; border-radius:8px;">
      <div style="font-size:11px; color:#94a3b8;">Online Collected</div>
      <div style="font-size:18px; font-weight:800; color:#38bdf8;">₹${fin.onlineCollected}</div>
    </div>
    <div style="background:#020617; border:1px solid #334155; padding:12px; border-radius:8px;">
      <div style="font-size:11px; color:#94a3b8;">Direct Comm (15%)</div>
      <div style="font-size:18px; font-weight:800; color:#4ade80;">₹${fin.directComm}</div>
    </div>
    <div style="background:#020617; border:1px solid #334155; padding:12px; border-radius:8px;">
      <div style="font-size:11px; color:#94a3b8;">Referral Comm (5%)</div>
      <div style="font-size:18px; font-weight:800; color:#c084fc;">₹${fin.refComm}</div>
    </div>
  `;
}

function fetchRegisteredStudentsList() {
  const container = document.getElementById("student-roster-rows") || document.getElementById("org-students-rows");
  if (!container || !currentOrg || !orgToken) return Promise.resolve();
  const orgCodeKey = getOrgCodeUpper();

  return fetch(`${SERVER_URL}/api/organizer/students`, {
    method: "POST",
    headers: getOrgHeaders(true),
    cache: "no-store",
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

      if (data.organizer || data.orgProfile) {
        currentOrg = mergeServerOrgProfile(data.organizer || data.orgProfile, orgCodeKey);
        const modeSelect = document.getElementById("org-exam-mode-select") || document.getElementById("org-exam-mode");
        if (modeSelect && document.activeElement !== modeSelect) {
          modeSelect.value = normalizeMode(currentOrg.examMode, "");
        }
        updatePrincipalPermissionUi(!!currentOrg.principalApproved);
        syncUpiInputs(getSavedUpi(orgCodeKey), false);
        applyPortalFeeLabels();
      }

      const studentsList = Array.isArray(data.students) ? data.students : [];
      latestStudentsCache = studentsList;
      applyExamDateConstraints(currentOrg?.examDate || "");

      if (portalConfig?.isResultDeclared) {
        syncPrincipalApprovalAfterExamResult(orgCodeKey, studentsList);
      }

      if (data.financials) {
        const adminUpi = data.adminUpiId || portalConfig.adminUpiId || "narmada@upi";
        const fin = normalizeFinancialsForDisplay(data.financials, !!data.isSettled, orgCodeKey);

        const totalRegsEl = document.getElementById("fin-total-regs");
        if (totalRegsEl) totalRegsEl.textContent = fin.approvedRegistrations;
        const cashEl = document.getElementById("fin-cash-held");
        if (cashEl) cashEl.textContent = `₹${fin.cashHeld}`;
        const onEl = document.getElementById("fin-online-collected");
        if (onEl) onEl.textContent = `₹${fin.onlineCollected}`;
        const dirEl = document.getElementById("fin-direct-comm");
        if (dirEl) dirEl.textContent = `₹${fin.directComm}`;
        const refEl = document.getElementById("fin-ref-comm");
        if (refEl) refEl.textContent = `₹${fin.refComm}`;

        renderOrgFinancialCards(fin, adminUpi);
        updateSettlementCardDisplay(fin.netPayableToNvms, fin.refComm, fin.isSettled);
        renderDynamicFinancialAction(fin.netPayableToNvms, fin.refComm, fin.isSettled, adminUpi);
      }

      renderStudentRosterRows(studentsList);
    })
    .catch(() => {});
}

function renderDynamicFinancialAction(netPayable, refComm, isSettled, adminUpi) {
  const actionContainer = document.getElementById("dynamic-financial-action-container");
  if (!actionContainer) return;

  const savedUpi = getSavedUpi();
  if (netPayable > 0) {
    const upiHref = buildSafeUpiHref(adminUpi, "NVMSO Central Admin", netPayable);
    actionContainer.innerHTML = `
      <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px;">
        <div>
          <p style="margin:0; font-size:13px; color:#f87171; font-weight:700;">Net Payable to NVMS: ₹${netPayable}</p>
          <small style="color:#94a3b8;">Admin UPI: <code style="color:#facc15;">${escapeHtml(adminUpi)}</code></small>
        </div>
        ${upiHref ? `<a href="${upiHref}" style="background:#10b981; color:#fff; padding:10px 16px; border-radius:6px; text-decoration:none; font-size:12px; font-weight:700;">📲 Pay ₹${netPayable} via UPI</a>` : ""}
      </div>
    `;
  } else if (document.activeElement?.id !== "payout-upi-input" && document.activeElement?.id !== "payout-amount-input") {
    actionContainer.innerHTML = `
      <div style="display:flex; flex-wrap:wrap; align-items:flex-end; gap:12px;">
        <div style="flex:1; min-width:240px;">
          <label for="payout-upi-input" style="color:#c084fc;">Referral Commission Payout UPI ID (Edit for New UPI):</label>
          <input type="text" id="payout-upi-input" value="${escapeHtml(savedUpi)}" placeholder="Enter new or registered UPI ID (e.g. name@okaxis)">
          <small id="payout-active-upi-note" style="display:block; margin-top:4px; font-size:11px; color:${savedUpi ? "#4ade80" : "#94a3b8"};">${savedUpi ? `Active Saved UPI: ${escapeHtml(savedUpi)}` : "Active Saved UPI: Not set"}</small>
        </div>
        <div style="width:180px;">
          <label for="payout-amount-input" style="color:#facc15;">Payout Amount (₹):</label>
          <input type="number" id="payout-amount-input" min="1" step="1" placeholder="Amount">
        </div>
        <button type="button" id="btn-request-ref-payout" onclick="submitOrganizerPayoutRequest()" class="btn-primary" style="background:#c084fc; color:#020617; width:auto; padding:12px 18px; cursor:pointer;">💸 Request Referral Payout</button>
      </div>
    `;
  }
}

window.submitOrganizerPayoutRequest = function () {
  if (!currentOrg || !orgToken) {
    alert("🔒 Valid coordinator session required! Please login again.");
    return;
  }
  const orgCodeKey = getOrgCodeUpper();
  const upiVal = (document.getElementById("payout-upi-input")?.value || getSavedUpi(orgCodeKey)).trim();
  const amtVal = Number(document.getElementById("payout-amount-input")?.value || 0);

  if (!upiVal || !upiVal.includes("@")) {
    alert("⚠️ Please enter a valid UPI ID.");
    return;
  }
  if (!amtVal || amtVal <= 0) {
    alert("⚠️ Please enter a valid payout amount.");
    return;
  }

  persistUpiEverywhere(upiVal, orgCodeKey);
  syncUpiInputs(upiVal, true);

  fetch(`${SERVER_URL}/api/organizer/request_payout`, {
    method: "POST",
    headers: getOrgHeaders(true),
    cache: "no-store",
    body: JSON.stringify({
      orgCode: orgCodeKey,
      upiId: upiVal,
      amount: amtVal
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
        alert(`✅ Payout request of ₹${amtVal} submitted to ${upiVal}.`);
        runOrgLiveSyncCycle(true);
      } else {
        alert("⚠️ " + (data?.message || "Could not submit payout request."));
      }
    })
    .catch(() => alert("❌ Network error while requesting payout."));
};

window.approveStudentCashEntry = function (studentId) {
  if (!studentId || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();

  fetch(`${SERVER_URL}/api/organizer/approve_cash`, {
    method: "POST",
    headers: getOrgHeaders(true),
    cache: "no-store",
    body: JSON.stringify({ orgCode: orgCodeKey, studentId })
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
        runOrgLiveSyncCycle(true);
      } else {
        alert("⚠️ " + (data?.message || "Could not approve student entry."));
      }
    })
    .catch(() => alert("❌ Network error while approving student."));
};

window.toggleOrganizerChatBox = function () {
  const area = document.getElementById("organizer-chat-collapsible-area");
  const icon = document.getElementById("chat-toggle-icon");
  if (!area) return;
  const isHidden = area.classList.contains("hidden");
  if (isHidden) {
    area.classList.remove("hidden");
    if (icon) icon.textContent = "▲ Hide Chat";
    markLatestMessagesSeen();
    updateUnreadChatBadges(0);
    fetchOrganizerChatMessages(false);
  } else {
    area.classList.add("hidden");
    if (icon) icon.textContent = "▼ Open Chat";
  }
};

window.openOrganizerChatFromHeader = function () {
  const area = document.getElementById("organizer-chat-collapsible-area");
  const icon = document.getElementById("chat-toggle-icon");
  const section = document.getElementById("organizer-support-chat-section");
  if (area && area.classList.contains("hidden")) {
    area.classList.remove("hidden");
    if (icon) icon.textContent = "▲ Hide Chat";
  }
  markLatestMessagesSeen();
  updateUnreadChatBadges(0);
  section?.scrollIntoView({ behavior: "smooth" });
  fetchOrganizerChatMessages(false);
};

function isOutgoingOrganizerMessage(msg) {
  if (typeof msg?.isAdmin === "boolean") {
    return !msg.isAdmin;
  }
  const senderRole = String(msg?.senderRole || msg?.from || msg?.role || "").trim().toLowerCase();
  const senderLabel = String(msg?.sender || msg?.senderName || "").trim().toLowerCase();
  const orgCode = getOrgCodeUpper().toLowerCase();

  if (["admin", "nvms", "nvmso", "central", "support", "system"].some(k => senderRole.includes(k))) {
    return false;
  }
  if (
    senderRole === "organizer" ||
    senderRole === "coordinator" ||
    senderLabel === "organizer" ||
    senderLabel === "coordinator" ||
    (orgCode && senderLabel.includes(orgCode))
  ) {
    return true;
  }
  return false;
}

function renderChatThread(msgs, silentBackground = false) {
  const box = document.getElementById("organizer-chat-box") || document.getElementById("org-chat-messages");
  if (!box) return;

  latestLoadedMessages = Array.isArray(msgs) ? msgs : [];
  const fp = JSON.stringify(latestLoadedMessages.map((m, i) => [buildOrgChatMessageKey(m, i), m.message || m.text || m.query, m.isAdmin]));
  if (silentBackground && fp === lastOrgChatFingerprint) return;
  lastOrgChatFingerprint = fp;

  if (!latestLoadedMessages.length) {
    box.innerHTML = `<p style="color:#64748b; font-size:12px; text-align:center;">No messages yet. Send a message to NVMSO portal below.</p>`;
    updateUnreadChatBadges(0);
    return;
  }

  const orgCodeKey = getOrgCodeUpper();
  const areaHidden = document.getElementById("organizer-chat-collapsible-area")?.classList.contains("hidden");
  const savedSeenKey = getSavedSeenLatestKey(orgCodeKey);
  const lastIdx = latestLoadedMessages.length - 1;
  const latestKey = buildOrgChatMessageKey(latestLoadedMessages[lastIdx], lastIdx);
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 75;

  box.innerHTML = latestLoadedMessages
    .map((m, idx) => {
      const sentByOrg = isOutgoingOrganizerMessage(m);
      const senderName = sentByOrg
        ? escapeHtml(m.sender || m.senderName || "You (Coordinator)")
        : escapeHtml(m.sender || m.senderName || "NVMSO Support");
      const text = escapeHtml(m.message || m.text || m.query || "");
      const timeStr = m.timestamp || m.time || m.createdAt || "";
      const timeHtml = timeStr ? `<span class="msg-meta">${escapeHtml(String(timeStr))}</span>` : "";
      const safeImg = isSafeMediaUrl(m.imageUrl || m.photo || m.attachment);
      const imgHtml = safeImg
        ? `<div style="margin-top:6px;"><img src="${safeImg}" alt="Attachment" style="max-width:190px; border-radius:8px;"></div>`
        : "";

      const msgKey = buildOrgChatMessageKey(m, idx);
      seenIncomingChatIds.add(msgKey);

      return `
        <div class="msg-row ${sentByOrg ? "sent" : "received"}">
          <div style="font-size:10px; font-weight:700; color:${sentByOrg ? "#38bdf8" : "#4ade80"}; margin-bottom:2px; padding:0 4px;">${senderName}</div>
          <div class="msg-bubble">${text}${imgHtml}</div>
          ${timeHtml}
        </div>
      `;
    })
    .join("");

  if (!areaHidden) {
    saveSeenLatestKey(orgCodeKey, latestKey);
    updateUnreadChatBadges(0);
  } else {
    const lastMsg = latestLoadedMessages[lastIdx];
    if (isOutgoingOrganizerMessage(lastMsg) || latestKey === savedSeenKey) {
      saveSeenLatestKey(orgCodeKey, latestKey);
      updateUnreadChatBadges(0);
    } else {
      let trailingIncoming = 0;
      for (let i = lastIdx; i >= 0; i--) {
        const k = buildOrgChatMessageKey(latestLoadedMessages[i], i);
        if (k === savedSeenKey || isOutgoingOrganizerMessage(latestLoadedMessages[i])) {
          break;
        }
        trailingIncoming += 1;
      }
      updateUnreadChatBadges(Math.max(1, trailingIncoming));
    }
  }

  if (nearBottom || !silentBackground) {
    box.scrollTop = box.scrollHeight;
  }
}

async function fetchOrganizerChatMessages(silentBackground = false) {
  const box = document.getElementById("organizer-chat-box") || document.getElementById("org-chat-messages");
  if (!box || !currentOrg || !orgToken) return;
  const orgCodeKey = getOrgCodeUpper();

  const endpoints = [
    `${SERVER_URL}/api/organizer/query_messages`,
    `${SERVER_URL}/api/organizer/chat/messages`
  ];

  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: getOrgHeaders(true),
        cache: "no-store",
        body: JSON.stringify({ orgCode: orgCodeKey })
      });
      if (res.status === 401) {
        handleUnauthorizedSession();
        return;
      }
      if (res.status === 404 || res.status === 405) {
        continue;
      }
      const data = await res.json().catch(() => null);
      if (data && data.status === "success") {
        const msgs = Array.isArray(data.messages)
          ? data.messages
          : Array.isArray(data.chats)
          ? data.chats
          : [];
        renderChatThread(msgs, silentBackground);
        return;
      }
    } catch {
      // Try next fallback route if available
    }
  }

  if (!silentBackground && box) {
    box.innerHTML = `<p style="color:#f87171; font-size:12px; text-align:center;">Unable to load chat history right now.</p>`;
  }
}

async function postChatWithFallback(orgCodeKey, message, photoData) {
  const payload = {
    orgCode: orgCodeKey,
    code: orgCodeKey,
    schoolName: currentOrg?.schoolName || "",
    senderName: currentOrg?.schoolName || `Coordinator (${orgCodeKey})`,
    sender: currentOrg?.schoolName || orgCodeKey,
    senderRole: "organizer",
    message,
    text: message,
    photo: photoData || "",
    imageUrl: photoData || ""
  };

  const endpoints = [
    `${SERVER_URL}/api/organizer/send_query`,
    `${SERVER_URL}/api/organizer/chat/send`,
    `${SERVER_URL}/api/organizer/support/send`,
    `${SERVER_URL}/api/support/message`
  ];

  let lastErrorText = "Could not send message.";

  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: getOrgHeaders(true),
        cache: "no-store",
        body: JSON.stringify(payload)
      });

      if (res.status === 401) {
        return { unauthorized: true };
      }

      if (res.status === 404 || res.status === 405) {
        continue;
      }

      const data = await res.json().catch(() => null);
      if (res.ok && data && data.status === "success") {
        return { ok: true, data };
      }
      if (data?.message) {
        lastErrorText = data.message;
      }
    } catch {
      // Try next fallback route if available
    }
  }

  return { ok: false, message: lastErrorText };
}

window.sendOrganizerQuery = async function () {
  if (!currentOrg || !orgToken) {
    alert("🔒 Please login again to send messages.");
    return;
  }

  const input = document.getElementById("organizer-chat-input") || document.getElementById("org-chat-input");
  const fileInput = document.getElementById("organizer-chat-file");
  const sendBtn = document.getElementById("btn-send-org-chat");
  const feedbackEl = document.getElementById("organizer-chat-feedback") || document.getElementById("org-chat-feedback");

  const message = (input?.value || "").trim();
  const file = fileInput?.files?.[0] || null;

  if (!message && !file) {
    if (feedbackEl) {
      feedbackEl.textContent = "⚠️ Type a message or attach a photo before sending.";
      feedbackEl.style.color = "#facc15";
    }
    return;
  }

  let photoData = "";
  if (file) {
    photoData = await new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => resolve("");
      reader.readAsDataURL(file);
    });
  }

  const orgCodeKey = getOrgCodeUpper();
  if (sendBtn) {
    sendBtn.disabled = true;
    sendBtn.textContent = "Sending...";
  }
  if (feedbackEl) {
    feedbackEl.textContent = "⏳ Sending message to NVMSO portal...";
    feedbackEl.style.color = "#38bdf8";
  }

  const result = await postChatWithFallback(orgCodeKey, message, photoData);

  if (sendBtn) {
    sendBtn.disabled = false;
    sendBtn.textContent = "Send";
  }

  if (result?.unauthorized) {
    handleUnauthorizedSession();
    return;
  }

  if (result?.ok) {
    if (input) input.value = "";
    if (fileInput) fileInput.value = "";
    if (feedbackEl) {
      feedbackEl.textContent = "✅ Message sent to NVMSO portal.";
      feedbackEl.style.color = "#4ade80";
    }
    lastOrgChatFingerprint = "";
    await fetchOrganizerChatMessages(false);
    updateOrgSyncStamp();
  } else {
    if (feedbackEl) {
      feedbackEl.textContent = `❌ ${result?.message || "Could not send message."}`;
      feedbackEl.style.color = "#f87171";
    }
  }
};

window.sendOrganizerChatMessage = window.sendOrganizerQuery;
