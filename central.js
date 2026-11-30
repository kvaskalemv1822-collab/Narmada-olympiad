const SERVER_URL = "https://nvmso-backend.onrender.com";
const ADMIN_TOKEN_KEY = "nvmso_admin_token";

let adminToken = sessionStorage.getItem(ADMIN_TOKEN_KEY) || localStorage.getItem(ADMIN_TOKEN_KEY) || "";
let centralOrganizers = [];
let centralStudents = [];
let centralSettlements = [];
let centralPayouts = [];
let centralSupportTickets = [];
let selectedAdminTicketId = "";
let selectedAdminOrgCode = "";
let lastChatFingerprint = "";
let centralAutoSyncTimer = null;
let centralSyncRunning = false;
let isEditingConfigInput = false;

function updateLastSyncStamp() {
  const stampEl = document.getElementById("central-last-sync-time");
  if (!stampEl) return;
  const now = new Date();
  stampEl.textContent = `Last updated: ${now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
}

function startCentralAutoSync() {
  stopCentralAutoSync();
  centralAutoSyncTimer = setInterval(async () => {
    if (document.hidden || centralSyncRunning) return;
    const mainEl = document.getElementById("admin-main-container");
    if (!mainEl || mainEl.classList.contains("hidden")) return;
    if (!adminToken) return;

    centralSyncRunning = true;
    try {
      await Promise.all([
        fetchGlobalConfigSilent(),
        fetchAllCentralData(true),
        fetchAdminSupportTickets(true),
      ]);
      if (selectedAdminTicketId) {
        await loadAdminTicketMessages(selectedAdminTicketId, true);
      }
      updateLastSyncStamp();
    } catch (_) {
    } finally {
      centralSyncRunning = false;
    }
  }, 4500);
}

function stopCentralAutoSync() {
  if (centralAutoSyncTimer) {
    clearInterval(centralAutoSyncTimer);
    centralAutoSyncTimer = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && adminToken) {
    const mainEl = document.getElementById("admin-main-container");
    if (mainEl && !mainEl.classList.contains("hidden")) {
      fetchGlobalConfigSilent();
      fetchAllCentralData(true);
      fetchAdminSupportTickets(true);
      if (selectedAdminTicketId) {
        loadAdminTicketMessages(selectedAdminTicketId, true);
      }
      updateLastSyncStamp();
    }
  }
});

function startLiveClock() {
  const el = document.getElementById("admin-live-clock");
  const tick = () => {
    if (!el) return;
    const now = new Date();
    el.textContent = now.toLocaleTimeString("en-IN", { hour12: true });
  };
  tick();
  setInterval(tick, 1000);
}

function showLoginAlert(msg) {
  const box = document.getElementById("login-security-alert");
  if (!box) return;
  box.textContent = msg;
  box.style.display = "block";
}

function hideLoginAlert() {
  const box = document.getElementById("login-security-alert");
  if (!box) return;
  box.textContent = "";
  box.style.display = "none";
}

function saveAdminSessionToken(token) {
  adminToken = String(token || "").trim();
  if (adminToken) {
    sessionStorage.setItem(ADMIN_TOKEN_KEY, adminToken);
    localStorage.setItem(ADMIN_TOKEN_KEY, adminToken);
  }
}

function clearAdminSessionToken() {
  adminToken = "";
  sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  localStorage.removeItem(ADMIN_TOKEN_KEY);
}

function getAdminHeaders(includeJson = true) {
  const token = adminToken || sessionStorage.getItem(ADMIN_TOKEN_KEY) || localStorage.getItem(ADMIN_TOKEN_KEY) || "";
  const headers = {};
  if (includeJson) headers["Content-Type"] = "application/json";
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
    headers["X-Admin-Token"] = token;
  }
  return headers;
}

window.verifyAdminPassword = async function () {
  hideLoginAlert();
  const passInput = document.getElementById("admin-pass-input");
  const btn = document.getElementById("btn-admin-auth");
  const password = (passInput?.value || "").trim();

  if (!password) {
    showLoginAlert("⚠️ Please enter the Master Admin Password.");
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = "Authenticating...";
  }

  try {
    const res = await fetch(`${SERVER_URL}/api/admin/authenticate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ password }),
    });
    const data = await res.json().catch(() => ({}));

    if (res.ok && data.status === "success" && data.token) {
      saveAdminSessionToken(data.token);
      document.getElementById("admin-login-screen")?.classList.add("hidden");
      showGrandWelcomeCurtain();
    } else {
      showLoginAlert(`❌ ${data.message || "Authentication failed"}`);
    }
  } catch (_) {
    showLoginAlert("❌ Server unreachable. Please check backend connection.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Authenticate Panel";
    }
  }
};

function showGrandWelcomeCurtain() {
  const welcomeEl = document.getElementById("grand-welcome-screen");
  const mainEl = document.getElementById("admin-main-container");
  const barEl = document.getElementById("welcome-progress");
  const countEl = document.getElementById("welcome-countdown");

  if (!welcomeEl || !mainEl) {
    openCentralWorkspace();
    return;
  }

  welcomeEl.classList.remove("hidden");
  welcomeEl.classList.remove("reveal-open");
  let sec = 3;
  if (countEl) countEl.textContent = String(sec);
  if (barEl) barEl.style.width = "100%";

  const timer = setInterval(() => {
    sec -= 1;
    if (countEl && sec >= 0) countEl.textContent = String(sec);
    if (sec <= 0) {
      clearInterval(timer);
      welcomeEl.classList.add("reveal-open");
      setTimeout(() => {
        welcomeEl.classList.add("hidden");
        openCentralWorkspace();
      }, 650);
    }
  }, 1000);
}

async function openCentralWorkspace() {
  const mainEl = document.getElementById("admin-main-container");
  if (mainEl) mainEl.classList.remove("hidden");
  startLiveClock();
  await fetchGlobalConfigSilent();
  await fetchAllCentralData(false);
  await fetchAdminSupportTickets(false);
  updateLastSyncStamp();
  startCentralAutoSync();
}

window.logoutAdminSession = function () {
  stopCentralAutoSync();
  clearAdminSessionToken();
  document.getElementById("admin-main-container")?.classList.add("hidden");
  document.getElementById("admin-login-screen")?.classList.remove("hidden");
};

function bindConfigEditGuard() {
  const inputIds = [
    "admin-broadcast-input",
    "cfg-online-fee",
    "cfg-offline-fee",
    "cfg-total-questions",
    "cfg-exam-duration",
  ];
  inputIds.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("focus", () => {
      isEditingConfigInput = true;
    });
    el.addEventListener("blur", () => {
      setTimeout(() => {
        isEditingConfigInput = false;
      }, 400);
    });
  });
}

async function fetchGlobalConfigSilent() {
  try {
    const res = await fetch(`${SERVER_URL}/api/portal/config`, { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (data.status === "success" && data.config) {
      const cfg = data.config;
      const regCb = document.getElementById("cfg-reg-active");
      const examCb = document.getElementById("cfg-exam-active");
      const resCb = document.getElementById("cfg-result-allowed");

      if (regCb && document.activeElement !== regCb) regCb.checked = Boolean(cfg.isRegistrationOpen);
      if (examCb && document.activeElement !== examCb) examCb.checked = Boolean(cfg.isExamActive);
      if (resCb && document.activeElement !== resCb) resCb.checked = Boolean(cfg.isResultDeclared);

      if (!isEditingConfigInput) {
        const bInput = document.getElementById("admin-broadcast-input");
        const onFee = document.getElementById("cfg-online-fee");
        const offFee = document.getElementById("cfg-offline-fee");
        const qCount = document.getElementById("cfg-total-questions");
        const durMin = document.getElementById("cfg-exam-duration");

        if (bInput && document.activeElement !== bInput) bInput.value = cfg.broadcastNotice || "";
        if (onFee && document.activeElement !== onFee) onFee.value = cfg.onlineFee ?? 100;
        if (offFee && document.activeElement !== offFee) offFee.value = cfg.offlineFee ?? 120;
        if (qCount && document.activeElement !== qCount) qCount.value = cfg.totalQuestions ?? cfg.questionCount ?? 30;
        if (durMin && document.activeElement !== durMin) durMin.value = cfg.examDurationMinutes ?? cfg.paperTimeLimit ?? 30;
      }
    }
  } catch (_) {}
}

window.saveGlobalConfig = async function () {
  const payload = {
    isRegistrationOpen: Boolean(document.getElementById("cfg-reg-active")?.checked),
    isExamActive: Boolean(document.getElementById("cfg-exam-active")?.checked),
    isResultDeclared: Boolean(document.getElementById("cfg-result-allowed")?.checked),
    onlineFee: Number(document.getElementById("cfg-online-fee")?.value || 100),
    offlineFee: Number(document.getElementById("cfg-offline-fee")?.value || 120),
    totalQuestions: Number(document.getElementById("cfg-total-questions")?.value || 30),
    examDurationMinutes: Number(document.getElementById("cfg-exam-duration")?.value || 30),
    broadcastNotice: String(document.getElementById("admin-broadcast-input")?.value || "").trim(),
  };

  try {
    const res = await fetch(`${SERVER_URL}/api/admin/update_config`, {
      method: "POST",
      headers: getAdminHeaders(true),
      cache: "no-store",
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      await fetchGlobalConfigSilent();
      updateLastSyncStamp();
      alert("✅ Master configuration & notice published live!");
    } else {
      alert("❌ " + (data.message || "Failed to update config"));
    }
  } catch (_) {
    alert("❌ Network error while saving configuration.");
  }
};

async function fetchAllCentralData(silent = false) {
  try {
    const [allRes, finRes] = await Promise.all([
      fetch(`${SERVER_URL}/api/admin/all_data`, {
        method: "POST",
        headers: getAdminHeaders(true),
        cache: "no-store",
        body: JSON.stringify({}),
      }),
      fetch(`${SERVER_URL}/api/admin/financial_requests`, {
        method: "GET",
        headers: getAdminHeaders(false),
        cache: "no-store",
      }),
    ]);

    if (allRes.status === 401 || finRes.status === 401) {
      if (!silent) logoutAdminSession();
      return;
    }

    const allData = await allRes.json().catch(() => ({}));
    const finData = await finRes.json().catch(() => ({}));

    if (allData.status === "success") {
      centralOrganizers = Array.isArray(allData.organizers) ? allData.organizers : [];
      centralStudents = Array.isArray(allData.students) ? allData.students : [];
    }
    if (finData.status === "success") {
      centralSettlements = Array.isArray(finData.settlements) ? finData.settlements : [];
      centralPayouts = Array.isArray(finData.payouts) ? finData.payouts : [];
    }

    renderOrganizersTable();
    renderCollectionLedger();
    populateSchoolFilterDropdowns();
    loadSchoolRankings();
    loadSchoolStudentLedger();
  } catch (_) {}
}

function renderOrganizersTable() {
  const tbody = document.getElementById("admin-organizers-rows");
  if (!tbody) return;

  if (!centralOrganizers.length) {
    tbody.innerHTML = `<tr><td colspan="8" style="padding:14px; color:#94a3b8; text-align:center;">No school organizers registered yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = centralOrganizers.map((org) => {
    const code = String(org.orgCode || org.code || "").toUpperCase();
    const school = org.schoolName || code;
    const mode = String(org.examMode || "NOT SET").toUpperCase();
    const coordName = org.name || "Coordinator";
    const upi = org.upiId || org.payoutUpi || "Not set";
    const approvedPerm = Boolean(org.principalApproved);

    const orgSts = centralStudents.filter((s) => String(s.orgCode || s.schoolCode || "").toUpperCase() === code);
    const onlineCnt = orgSts.filter((s) => String(s.paymentMode || "").toLowerCase() === "online").length;
    const cashCnt = orgSts.filter((s) => String(s.paymentMode || "").toLowerCase() !== "online").length;

    const pendingSettle = centralSettlements.find((st) => String(st.orgCode || "").toUpperCase() === code);
    const pendingPayout = centralPayouts.find((po) => String(po.orgCode || "").toUpperCase() === code);

    const codeBadge = approvedPerm
      ? `<span class="org-code-approved">${code}</span>`
      : `<span class="org-code-unapproved">${code} (NOC Pending)</span>`;

    return `
      <tr style="border-bottom: 1px solid #1e293b;">
        <td style="padding:10px;">
          ${codeBadge}<br>
          <strong>${school}</strong><br>
          <span style="font-size:11px; color:#94a3b8;">Mode: ${mode}</span>
        </td>
        <td style="padding:10px;">${org.examDate || "TBD"}</td>
        <td style="padding:10px;">${coordName}<br><span style="font-size:11px; color:#38bdf8;">${upi}</span></td>
        <td style="padding:10px;">Total: ${orgSts.length}<br><span style="font-size:11px; color:#94a3b8;">On: ${onlineCnt} | Cash: ${cashCnt}</span></td>
        <td style="padding:10px;">15% Dir / 5% Ref</td>
        <td style="padding:10px;">${pendingSettle ? `₹${pendingSettle.amount} (${pendingSettle.utrNumber})` : "—"}</td>
        <td style="padding:10px;">${org.manualSettled ? "Settled" : "Active"}</td>
        <td style="padding:10px; display:flex; flex-direction:column; gap:5px;">
          ${pendingSettle ? `<button type="button" onclick="approveSettlement('${code}', '${pendingSettle.id}')" style="background:#10b981; color:#020617; padding:5px 8px; font-size:11px;">✅ Approve Settle</button>` : ""}
          ${pendingPayout ? `<button type="button" onclick="completePayout('${code}', '${pendingPayout.id}')" style="background:#38bdf8; color:#020617; padding:5px 8px; font-size:11px;">💸 Pay ₹${pendingPayout.amount}</button>` : ""}
          <button type="button" id="chat-btn-${code}" onclick="openTicketChatForOrg('${code}', '${school.replace(/'/g, "\\'")}')" style="background:#9333ea; color:#fff; padding:5px 8px; font-size:11px;">💬 Chat</button>
        </td>
      </tr>
    `;
  }).join("");
}

window.approveSettlement = async function (orgCode, requestId) {
  try {
    const res = await fetch(`${SERVER_URL}/api/admin/approve_settlement`, {
      method: "POST",
      headers: getAdminHeaders(true),
      cache: "no-store",
      body: JSON.stringify({ orgCode, requestId }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      await fetchAllCentralData(true);
      updateLastSyncStamp();
    } else {
      alert("❌ " + (data.message || "Settlement failed"));
    }
  } catch (_) {}
};

window.completePayout = async function (orgCode, payoutId) {
  try {
    const res = await fetch(`${SERVER_URL}/api/admin/complete_payout`, {
      method: "POST",
      headers: getAdminHeaders(true),
      cache: "no-store",
      body: JSON.stringify({ orgCode, payoutId }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      await fetchAllCentralData(true);
      updateLastSyncStamp();
    } else {
      alert("❌ " + (data.message || "Payout failed"));
    }
  } catch (_) {}
};

function renderCollectionLedger() {
  const cardsEl = document.getElementById("nvms-profit-summary-cards");
  const rowsEl = document.getElementById("nvms-collection-ledger-rows");
  if (!cardsEl || !rowsEl) return;

  const onlineFee = Number(document.getElementById("cfg-online-fee")?.value || 100);
  const offlineFee = Number(document.getElementById("cfg-offline-fee")?.value || 120);

  let totalOnlineVer = 0;
  let totalCashNet = 0;
  let totalNetProfit = 0;

  const rowsHtml = centralOrganizers.map((org) => {
    const code = String(org.orgCode || org.code || "").toUpperCase();
    const approved = centralStudents.filter(
      (s) => String(s.orgCode || s.schoolCode || "").toUpperCase() === code && (s.paymentVerified === true || s.paymentStatus === "Approved")
    );
    const onVerCount = approved.filter((s) => String(s.paymentMode || "").toLowerCase() === "online").length;
    const cashVerCount = approved.filter((s) => String(s.paymentMode || "").toLowerCase() !== "online").length;

    const onlineReceived = onVerCount * onlineFee;
    const grossCash = cashVerCount * offlineFee;
    const directComm = Math.round(approved.length * onlineFee * 0.15);
    const netCashToNvms = Math.max(0, grossCash - directComm);
    const refPaid = Number(org.settledRefCommBase || 0);
    const profit = onlineReceived + netCashToNvms - refPaid;

    totalOnlineVer += onlineReceived;
    totalCashNet += netCashToNvms;
    totalNetProfit += profit;

    return `
      <tr style="border-bottom: 1px solid #1e293b;">
        <td style="padding:10px;"><strong>${org.schoolName || code}</strong> (${code})</td>
        <td style="padding:10px;">₹${onlineReceived}</td>
        <td style="padding:10px;">₹${netCashToNvms}</td>
        <td style="padding:10px;">₹${refPaid}</td>
        <td style="padding:10px; color:#4ade80; font-weight:800;">₹${profit}</td>
      </tr>
    `;
  }).join("");

  cardsEl.innerHTML = `
    <div style="background:#020617; border:1px solid #334155; padding:12px; border-radius:8px;">
      <div style="font-size:11px; color:#94a3b8;">Verified Online Collection</div>
      <div style="font-size:20px; font-weight:800; color:#38bdf8;">₹${totalOnlineVer}</div>
    </div>
    <div style="background:#020617; border:1px solid #334155; padding:12px; border-radius:8px;">
      <div style="font-size:11px; color:#94a3b8;">Net Cash Settled to NVMSO</div>
      <div style="font-size:20px; font-weight:800; color:#facc15;">₹${totalCashNet}</div>
    </div>
    <div style="background:#020617; border:1px solid #22c55e; padding:12px; border-radius:8px;">
      <div style="font-size:11px; color:#94a3b8;">NVMSO Net Profit</div>
      <div style="font-size:20px; font-weight:900; color:#4ade80;">₹${totalNetProfit}</div>
    </div>
  `;

  rowsEl.innerHTML = rowsHtml || `<tr><td colspan="5" style="padding:12px; color:#94a3b8; text-align:center;">No collection records yet.</td></tr>`;
}

async function fetchAdminSupportTickets(silent = false) {
  try {
    const res = await fetch(`${SERVER_URL}/api/admin/queries`, {
      method: "GET",
      headers: getAdminHeaders(false),
      cache: "no-store",
    });
    if (res.status === 401) {
      if (!silent) logoutAdminSession();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (data.status === "success" && Array.isArray(data.queries)) {
      centralSupportTickets = data.queries;
      populateTicketDropdown();
    }
  } catch (_) {}
}

function populateTicketDropdown() {
  const sel = document.getElementById("admin-chat-ticket-select");
  if (!sel) return;

  const prevVal = selectedAdminTicketId || sel.value;
  sel.innerHTML = `<option value="">Select School Support Ticket...</option>`;

  centralSupportTickets.forEach((t) => {
    const tid = t.ticketId || "";
    const code = t.orgCode || tid.replace(/^TICKET_/i, "");
    const opt = document.createElement("option");
    opt.value = tid;
    opt.textContent = `${code} — ${t.senderName || "Coordinator"} (${t.lastMessage || "Chat"})`;
    sel.appendChild(opt);
  });

  if (prevVal && Array.from(sel.options).some((o) => o.value === prevVal)) {
    sel.value = prevVal;
    selectedAdminTicketId = prevVal;
  }
}

window.onAdminTicketChange = async function () {
  const sel = document.getElementById("admin-chat-ticket-select");
  selectedAdminTicketId = sel?.value || "";
  const ticketObj = centralSupportTickets.find((t) => t.ticketId === selectedAdminTicketId);
  selectedAdminOrgCode = ticketObj?.orgCode || selectedAdminTicketId.replace(/^TICKET_/i, "");

  const banner = document.getElementById("admin-chat-target-banner");
  if (banner) {
    banner.innerHTML = selectedAdminTicketId
      ? `Active Chat Target: <strong>${selectedAdminOrgCode}</strong> (${selectedAdminTicketId})`
      : `Active Chat Target: <strong>All Tickets</strong>`;
  }

  lastChatFingerprint = "";
  if (selectedAdminTicketId) {
    await loadAdminTicketMessages(selectedAdminTicketId, false);
  }
};

window.openTicketChatForOrg = async function (orgCode, schoolName) {
  const code = String(orgCode || "").toUpperCase();
  const tid = `TICKET_${code}`;
  selectedAdminTicketId = tid;
  selectedAdminOrgCode = code;

  const sel = document.getElementById("admin-chat-ticket-select");
  if (sel && !Array.from(sel.options).some((o) => o.value === tid)) {
    const opt = document.createElement("option");
    opt.value = tid;
    opt.textContent = `${code} — ${schoolName || "Coordinator"}`;
    sel.appendChild(opt);
  }
  if (sel) sel.value = tid;

  const banner = document.getElementById("admin-chat-target-banner");
  if (banner) {
    banner.innerHTML = `Active Chat Target: <strong>${code}</strong> (${schoolName || tid})`;
  }

  document.getElementById("support-chat-section")?.scrollIntoView({ behavior: "smooth" });
  lastChatFingerprint = "";
  await loadAdminTicketMessages(tid, false);
};

async function loadAdminTicketMessages(ticketId, silent = false) {
  if (!ticketId) return;
  try {
    const res = await fetch(`${SERVER_URL}/api/admin/query_messages?ticketId=${encodeURIComponent(ticketId)}`, {
      method: "GET",
      headers: getAdminHeaders(false),
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success" && Array.isArray(data.messages)) {
      const fp = JSON.stringify(data.messages.map((m) => [m.text, m.imageUrl, m.isAdmin]));
      if (silent && fp === lastChatFingerprint) return;
      lastChatFingerprint = fp;
      renderAdminChatThread(data.messages);
    }
  } catch (_) {}
}

function renderAdminChatThread(messages) {
  const box = document.getElementById("admin-chat-messages");
  if (!box) return;

  if (!messages.length) {
    box.innerHTML = `<p style="color: #64748b; font-size: 12px; text-align: center;">No messages in this ticket yet.</p>`;
    return;
  }

  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 70;

  box.innerHTML = messages.map((m) => {
    const outgoing = Boolean(m.isAdmin);
    const cls = outgoing ? "outgoing" : "incoming";
    const sender = outgoing ? "Central Command" : (m.senderName || "Coordinator");
    return `
      <div class="admin-msg-row ${cls}">
        <div class="admin-msg-bubble">
          <div style="font-size:10px; opacity:0.8; margin-bottom:2px;"><strong>${sender}</strong></div>
          <div>${m.text || ""}</div>
        </div>
      </div>
    `;
  }).join("");

  if (nearBottom || !lastChatFingerprint) {
    box.scrollTop = box.scrollHeight;
  }
}

window.sendAdminChatReply = async function () {
  const input = document.getElementById("admin-chat-reply-input");
  const feedback = document.getElementById("admin-chat-feedback");
  const text = (input?.value || "").trim();
  const tid = selectedAdminTicketId || document.getElementById("admin-chat-ticket-select")?.value || "";

  if (!tid) {
    if (feedback) feedback.textContent = "⚠️ Please select a coordinator ticket first.";
    return;
  }
  if (!text) return;

  const btn = document.getElementById("btn-send-admin-reply");
  if (btn) btn.disabled = true;

  try {
    const res = await fetch(`${SERVER_URL}/api/admin/reply_query`, {
      method: "POST",
      headers: getAdminHeaders(true),
      cache: "no-store",
      body: JSON.stringify({
        ticketId: tid,
        orgCode: selectedAdminOrgCode || tid.replace(/^TICKET_/i, ""),
        message: text,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      if (input) input.value = "";
      if (feedback) feedback.textContent = "✅ Reply delivered live.";
      lastChatFingerprint = "";
      await Promise.all([
        loadAdminTicketMessages(tid, false),
        fetchAdminSupportTickets(true),
      ]);
      updateLastSyncStamp();
    } else if (feedback) {
      feedback.textContent = "❌ " + (data.message || "Failed to send reply");
    }
  } catch (_) {
    if (feedback) feedback.textContent = "❌ Network error sending reply.";
  } finally {
    if (btn) btn.disabled = false;
  }
};

function populateSchoolFilterDropdowns() {
  const rankSel = document.getElementById("ranking-school-select");
  const ledgSel = document.getElementById("ledger-school-select");

  const prevRank = rankSel?.value || "ALL";
  const prevLedg = ledgSel?.value || "ALL";

  if (rankSel) {
    rankSel.innerHTML = `<option value="ALL">🏫 All Schools Combined</option>`;
    centralOrganizers.forEach((o) => {
      const c = String(o.orgCode || o.code || "").toUpperCase();
      const opt = document.createElement("option");
      opt.value = c;
      opt.textContent = `${o.schoolName || c} (${c})`;
      rankSel.appendChild(opt);
    });
    if (Array.from(rankSel.options).some((o) => o.value === prevRank)) rankSel.value = prevRank;
  }

  if (ledgSel) {
    ledgSel.innerHTML = `<option value="ALL">📋 All Schools Ledger</option>`;
    centralOrganizers.forEach((o) => {
      const c = String(o.orgCode || o.code || "").toUpperCase();
      const opt = document.createElement("option");
      opt.value = c;
      opt.textContent = `${o.schoolName || c} (${c})`;
      ledgSel.appendChild(opt);
    });
    if (Array.from(ledgSel.options).some((o) => o.value === prevLedg)) ledgSel.value = prevLedg;
  }
}

window.loadSchoolRankings = function () {
  const grid = document.getElementById("school-rankings-grid");
  const schoolVal = document.getElementById("ranking-school-select")?.value || "ALL";
  if (!grid) return;

  const pool = centralStudents.filter((s) => {
    const matchesOrg = schoolVal === "ALL" || String(s.orgCode || s.schoolCode || "").toUpperCase() === schoolVal;
    return matchesOrg && (s.examCompleted === true || s.manualEntry === true);
  });

  const sorted = [...pool].sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
  const cls1to6 = sorted.filter((s) => {
    const n = parseInt(String(s.studentClass || "").replace(/\D/g, ""), 10);
    return n >= 1 && n <= 6;
  }).slice(0, 10);

  const cls7to12 = sorted.filter((s) => {
    const n = parseInt(String(s.studentClass || "").replace(/\D/g, ""), 10);
    return n >= 7 && n <= 12;
  }).slice(0, 10);

  const renderCol = (title, list) => `
    <div style="background:#020617; border:1px solid #334155; border-radius:10px; padding:14px;">
      <h4 style="color:#facc15; margin-bottom:10px;">${title}</h4>
      ${list.length ? list.map((st, i) => `
        <div style="display:flex; justify-content:space-between; padding:7px 0; border-bottom:1px solid #1e293b; font-size:12px;">
          <span><strong>#${i + 1}</strong> ${st.studentName} (Cls ${st.studentClass || "-"}, ${st.orgCode || ""})</span>
          <strong style="color:#4ade80;">${st.score ?? 0} / ${st.totalMarks ?? 30} (${st.percentage ?? 0}%)</strong>
        </div>
      `).join("") : `<p style="color:#64748b; font-size:12px;">No ranked students yet.</p>`}
    </div>
  `;

  grid.innerHTML = renderCol("Class 1 to 6 Toppers", cls1to6) + renderCol("Class 7 to 12 Toppers", cls7to12);
};

window.loadSchoolStudentLedger = function () {
  const tbody = document.getElementById("ledger-student-rows");
  const schoolVal = document.getElementById("ledger-school-select")?.value || "ALL";
  const query = String(document.getElementById("central-quick-search")?.value || "").trim().toLowerCase();
  if (!tbody) return;

  const filtered = centralStudents.filter((s) => {
    const code = String(s.orgCode || s.schoolCode || "").toUpperCase();
    if (schoolVal !== "ALL" && code !== schoolVal) return false;
    if (!query) return true;
    return (
      String(s.rollNumber || "").toLowerCase().includes(query) ||
      code.toLowerCase().includes(query) ||
      String(s.studentName || "").toLowerCase().includes(query) ||
      String(s.utrNumber || "").toLowerCase().includes(query)
    );
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="padding:14px; color:#94a3b8; text-align:center;">No matching student records.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map((s) => {
    const sid = s.studentId || s.id;
    const isOnline = String(s.paymentMode || "").toLowerCase() === "online";
    const isApproved = s.paymentVerified === true || s.paymentStatus === "Approved";
    const statusText = s.paymentStatus || (isApproved ? "Approved" : "Pending");

    return `
      <tr style="border-bottom: 1px solid #1e293b;">
        <td style="padding:10px;"><strong>${s.studentName}</strong><br><span style="font-size:11px; color:#94a3b8;">Roll: ${s.rollNumber} | ${s.orgCode || ""}</span></td>
        <td style="padding:10px;">${s.studentClass || "-"}</td>
        <td style="padding:10px;">
          <span>${statusText}</span><br>
          <span style="font-size:11px; color:#38bdf8;">${isOnline ? `UTR: ${s.utrNumber || "-"}` : "CASH"}</span>
        </td>
        <td style="padding:10px;">${s.score ?? 0} / ${s.totalMarks ?? 30} (${s.percentage ?? 0}%)</td>
        <td style="padding:10px; display:flex; gap:6px; flex-wrap:wrap;">
          ${isOnline && !isApproved ? `
            <button type="button" onclick="approveStudentPayment('${sid}')" style="background:#10b981; color:#020617; padding:5px 8px; font-size:11px;">✅ Approve</button>
            <button type="button" onclick="rejectStudentPayment('${sid}')" style="background:#dc2626; color:#fff; padding:5px 8px; font-size:11px;">❌ Reject</button>
          ` : ""}
          <button type="button" onclick="openManualScoreModal('${sid}', '${String(s.studentName || "").replace(/'/g, "\\'")}', ${s.score ?? 0}, ${s.totalMarks ?? 30})" style="background:#0284c7; color:#fff; padding:5px 8px; font-size:11px;">✍️ Score</button>
        </td>
      </tr>
    `;
  }).join("");
};

window.approveStudentPayment = async function (studentId) {
  try {
    const res = await fetch(`${SERVER_URL}/api/admin/approve_payment`, {
      method: "POST",
      headers: getAdminHeaders(true),
      cache: "no-store",
      body: JSON.stringify({ studentId }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      await fetchAllCentralData(true);
      updateLastSyncStamp();
    } else {
      alert("❌ " + (data.message || "Approve failed"));
    }
  } catch (_) {}
};

window.rejectStudentPayment = async function (studentId) {
  const reason = prompt("Enter rejection reason:", "Invalid UTR") || "Invalid UTR";
  try {
    const res = await fetch(`${SERVER_URL}/api/admin/reject_payment`, {
      method: "POST",
      headers: getAdminHeaders(true),
      cache: "no-store",
      body: JSON.stringify({ studentId, reason }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      await fetchAllCentralData(true);
      updateLastSyncStamp();
    } else {
      alert("❌ " + (data.message || "Reject failed"));
    }
  } catch (_) {}
};

window.openManualScoreModal = function (studentId, studentName, score, totalMarks) {
  document.getElementById("modal-student-id").value = studentId;
  document.getElementById("modal-student-info").textContent = `Student: ${studentName} (${studentId})`;
  document.getElementById("modal-score").value = score ?? 0;
  document.getElementById("modal-total").value = totalMarks ?? 30;
  document.getElementById("manual-score-modal")?.classList.remove("hidden");
};

window.closeManualScoreModal = function () {
  document.getElementById("manual-score-modal")?.classList.add("hidden");
};

window.saveManualScore = async function () {
  const studentId = document.getElementById("modal-student-id")?.value || "";
  const score = Number(document.getElementById("modal-score")?.value);
  const totalMarks = Number(document.getElementById("modal-total")?.value || 30);

  try {
    const res = await fetch(`${SERVER_URL}/api/admin/manual_score_entry`, {
      method: "POST",
      headers: getAdminHeaders(true),
      cache: "no-store",
      body: JSON.stringify({ studentId, score, totalMarks }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === "success") {
      closeManualScoreModal();
      await fetchAllCentralData(true);
      updateLastSyncStamp();
    } else {
      alert("❌ " + (data.message || "Failed to save score"));
    }
  } catch (_) {}
};

document.addEventListener("DOMContentLoaded", async () => {
  startLiveClock();
  bindConfigEditGuard();
  await fetchGlobalConfigSilent();

  if (adminToken) {
    document.getElementById("admin-login-screen")?.classList.add("hidden");
    await openCentralWorkspace();
  }
});
