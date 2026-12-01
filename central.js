const SERVER_URL = "https://nvmso-backend.onrender.com";
const ADMIN_TOKEN_KEY = "nvmso_admin_token";
const REF_SETTLED_STORAGE_KEY = "nvmso_settled_ref_base_map";
const SEEN_CHAT_STORAGE_KEY = "nvmso_admin_seen_chat_map";
const ANSWER_KEY_STORAGE_KEY = "nvmso_central_answer_keys_v1";

let adminToken = sessionStorage.getItem(ADMIN_TOKEN_KEY) || "";
let allStudentsCache = [];
let allOrganizersCache = [];
let pendingSettlementsCache = [];
let pendingPayoutsCache = [];
let centralPortalConfig = {};
let supportTicketsCache = [];
let unreadOrgCounts = new Map();
let readTicketLatestMsgKey = loadSeenChatMap();
let activeTicketId = "";
let targetOrgCodeForChat = "";
let isChatActivatedByClick = false;
let autoRefreshTimer = null;
let pendingReexamStudentId = "";
let pendingReexamTimeout = null;
let quotaCooldownUntil = 0;

function showQuotaBanner(msg) {
  const banner = document.getElementById("admin-quota-alert");
  const textEl = document.getElementById("admin-quota-alert-text");
  if (textEl && msg) {
    textEl.textContent = msg;
  }
  if (banner) {
    banner.classList.remove("hidden");
  }
}

window.dismissAdminQuotaAlert = function () {
  const banner = document.getElementById("admin-quota-alert");
  if (banner) {
    banner.classList.add("hidden");
  }
};

function isQuotaOrRateLimit(res, data) {
  if (res && res.status === 429) return true;
  const combined = `${data?.status || ""} ${data?.code || ""} ${data?.error || ""} ${data?.message || ""}`.toLowerCase();
  return combined.includes("429") || combined.includes("quota") || combined.includes("rate limit") || combined.includes("resource_exhausted");
}

function handleQuotaResponse(res, data, cooldownMs = 60000) {
  if (!isQuotaOrRateLimit(res, data)) return false;
  quotaCooldownUntil = Date.now() + cooldownMs;
  const detail = data?.message || data?.error || "Too many requests / quota exceeded. Auto-sync paused for 60s.";
  showQuotaBanner(`${detail} Showing cached data where available.`);
  return true;
}

function isInQuotaCooldown() {
  if (Date.now() < quotaCooldownUntil) return true;
  quotaCooldownUntil = 0;
  return false;
}

function loadSeenChatMap() {
  const map = new Map();
  try {
    const raw = localStorage.getItem(SEEN_CHAT_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object") {
      Object.entries(parsed).forEach(([k, v]) => {
        if (k && typeof v === "string") map.set(k, v);
      });
    }
  } catch (_) {}
  return map;
}

function saveSeenChatKey(ticketId, msgKey) {
  const tid = String(ticketId || "").trim();
  const key = String(msgKey || "").trim();
  if (!tid || !key) return;
  readTicketLatestMsgKey.set(tid, key);
  try {
    const obj = Object.fromEntries(readTicketLatestMsgKey.entries());
    localStorage.setItem(SEEN_CHAT_STORAGE_KEY, JSON.stringify(obj));
  } catch (_) {}
}

(function injectChatBlinkStyles() {
  if (document.getElementById("nvms-chat-blink-style")) return;
  const style = document.createElement("style");
  style.id = "nvms-chat-blink-style";
  style.textContent = `
    @keyframes nvmsChatBlink {
      0%, 100% {
        background-color: #9333ea;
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
    .chat-btn-blink {
      animation: nvmsChatBlink 0.9s infinite ease-in-out;
      border: 1px solid #fef08a !important;
      font-weight: 900 !important;
    }
  `;
  document.head.appendChild(style);
})();

function int(val) {
  return Math.floor(Number(val) || 0);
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
  const safeName = String(payeeName || "Organizer").replace(/[^\w\s.-]/g, "").trim() || "Organizer";
  return `upi://pay?pa=${encodeURIComponent(cleanUpi)}&pn=${encodeURIComponent(safeName)}&am=${encodeURIComponent(String(amt))}&cu=INR`;
}

function loadAnswerKeyStore() {
  try {
    const raw = localStorage.getItem(ANSWER_KEY_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveAnswerKeyStore(storeObj) {
  try {
    localStorage.setItem(ANSWER_KEY_STORAGE_KEY, JSON.stringify(storeObj));
  } catch (_) {}
}

function normalizeAnswerKeyList(rawKey) {
  if (Array.isArray(rawKey)) {
    return rawKey.map((val, idx) => {
      if (val && typeof val === "object") {
        return {
          qNo: Number(val.qNo || val.questionNumber || idx + 1),
          ans: String(val.correctOption || val.correctAnswer || val.answer || val.ans || "")
            .trim()
            .toUpperCase()
        };
      }
      return {
        qNo: idx + 1,
        ans: String(val ?? "").trim().toUpperCase()
      };
    });
  }

  if (typeof rawKey === "string" && rawKey.trim()) {
    return rawKey
      .split(/[\s,;|]+/)
      .map(s => s.trim().toUpperCase())
      .filter(Boolean)
      .map((ans, idx) => ({ qNo: idx + 1, ans }));
  }

  return [];
}

function getAnswerKeyForStudent(student) {
  const cls = String(student?.studentClass || student?.class || "").trim();
  const subRaw = String(student?.subject || student?.examSubject || student?.stream || "").trim();
  const subKey = subRaw.toLowerCase().startsWith("m")
    ? "Maths"
    : subRaw.toLowerCase().startsWith("s")
    ? "Science"
    : subRaw || "General";

  if (Array.isArray(student?.answerKey) && student.answerKey.length) {
    return normalizeAnswerKeyList(student.answerKey);
  }

  const store = loadAnswerKeyStore();
  const scopedKey =
    store?.[`${cls}_${subKey}`] ||
    store?.[`${cls}_${subRaw}`] ||
    store?.[subKey] ||
    store?.[subRaw] ||
    window.nvmsoAnswerKeys?.[cls]?.[subKey] ||
    window.nvmsoAnswerKeys?.[subKey];

  return normalizeAnswerKeyList(scopedKey);
}

window.saveOfficialAnswerKey = function (studentClass, subject, keyStringOrArray) {
  const cls = String(studentClass || "").trim();
  const subRaw = String(subject || "").trim();
  if (!cls || !subRaw) {
    alert("⚠️ Class and Subject are required to save Answer Key.");
    return;
  }
  const subKey = subRaw.toLowerCase().startsWith("m")
    ? "Maths"
    : subRaw.toLowerCase().startsWith("s")
    ? "Science"
    : subRaw;

  const parsedList = normalizeAnswerKeyList(keyStringOrArray);
  if (!parsedList.length) {
    alert("⚠️ Please enter valid answer options (e.g. A, B, C, D).");
    return;
  }

  const store = loadAnswerKeyStore();
  store[`${cls}_${subKey}`] = parsedList;
  saveAnswerKeyStore(store);
  alert(`✅ Answer Key saved for Class ${cls} (${subKey}) - ${parsedList.length} questions.`);
};

function normalizeQuestionPaperForStudent(student) {
  const cls = String(student?.studentClass || student?.class || "").trim();
  const subRaw = String(student?.subject || student?.examSubject || student?.stream || "").trim();
  const subKey = subRaw.toLowerCase().startsWith("m")
    ? "Maths"
    : subRaw.toLowerCase().startsWith("s")
    ? "Science"
    : subRaw || "General";

  const rawPaper =
    (Array.isArray(student?.questions) && student.questions.length ? student.questions : null) ||
    (Array.isArray(student?.questionPaper) && student.questionPaper.length ? student.questionPaper : null) ||
    (Array.isArray(window.nvmsoQuestionPapers?.[`${cls}_${subKey}`])
      ? window.nvmsoQuestionPapers[`${cls}_${subKey}`]
      : null) ||
    (Array.isArray(window.nvmsoQuestionPapers?.[subKey])
      ? window.nvmsoQuestionPapers[subKey]
      : null) ||
    (Array.isArray(window.nvmsoQuestions) ? window.nvmsoQuestions : null) ||
    [];

  const keyEntries = getAnswerKeyForStudent(student);

  return rawPaper.map((q, idx) => {
    const qNo = Number(q?.qNo || q?.questionNumber || q?.number || idx + 1);
    const questionText = String(
      q?.question || q?.questionText || q?.text || q?.title || `Question ${qNo}`
    ).trim();

    const optionsMap = {};
    if (Array.isArray(q?.options)) {
      const letters = ["A", "B", "C", "D", "E"];
      q.options.forEach((opt, oIdx) => {
        if (opt && typeof opt === "object") {
          const keyLetter = String(opt.key || opt.label || opt.option || letters[oIdx] || oIdx + 1)
            .trim()
            .toUpperCase();
          optionsMap[keyLetter] = String(opt.text || opt.value || opt.label || "").trim();
        } else {
          optionsMap[letters[oIdx] || String(oIdx + 1)] = String(opt ?? "").trim();
        }
      });
    } else if (q?.options && typeof q.options === "object") {
      Object.entries(q.options).forEach(([k, v]) => {
        optionsMap[String(k).trim().toUpperCase()] = String(v ?? "").trim();
      });
    } else {
      ["A", "B", "C", "D"].forEach(k => {
        const val = q?.[k] ?? q?.[`option${k}`] ?? q?.[`opt${k}`];
        if (val !== undefined && val !== null && String(val).trim() !== "") {
          optionsMap[k] = String(val).trim();
        }
      });
    }

    const correctOption = String(
      q?.correctOption ||
      q?.correctAnswer ||
      q?.answer ||
      q?.ans ||
      keyEntries.find(k => Number(k.qNo) === qNo)?.ans ||
      keyEntries[idx]?.ans ||
      ""
    )
      .trim()
      .toUpperCase();

    return {
      qNo,
      questionText,
      optionsMap,
      correctOption
    };
  });
}

function getStudentChosenOption(student, qNo, index) {
  const rawChoice =
    (Array.isArray(student?.responses) && student.responses[index] !== undefined
      ? student.responses[index]
      : null) ??
    (Array.isArray(student?.selectedOptions) && student.selectedOptions[index] !== undefined
      ? student.selectedOptions[index]
      : null) ??
    (student?.answers && typeof student.answers === "object"
      ? student.answers[qNo] ?? student.answers[String(qNo)] ?? student.answers[index]
      : null) ??
    "";

  return String(rawChoice ?? "").trim().toUpperCase();
}

window.printStudentAnswerKey = function (studentId) {
  const targetKey = String(studentId || "").trim();
  const student = allStudentsCache.find(s => {
    const candidates = [s.studentId, s.id, s.rollNumber, s.rollNo]
      .filter(v => v !== undefined && v !== null)
      .map(v => String(v).trim());
    return candidates.includes(targetKey);
  });

  if (!student) {
    alert("⚠️ Student record not found for Answer Key.");
    return;
  }

  const studentName = String(student.studentName || student.name || "Student").trim();
  const rollNo = String(student.rollNumber || student.rollNo || "--").trim();
  const studentClass = String(student.studentClass || student.class || "--").trim();
  const subject = String(student.subject || student.examSubject || student.stream || "General").trim();
  const orgCode = String(student.orgCode || student.code || student.organizerCode || "--")
    .trim()
    .toUpperCase();
  const paperQuestions = normalizeQuestionPaperForStudent(student);
  const keyEntries = getAnswerKeyForStudent(student);
  const totalQ = getConfiguredTotalQuestions(student) || Math.max(paperQuestions.length, keyEntries.length, 30);

  const scoreDisplay =
    student.score !== undefined && student.score !== null && String(student.score).trim() !== ""
      ? `${student.score} / ${totalQ}`
      : `Pending / ${totalQ}`;

  const questionBlocksHtml = [];
  const count = Math.max(totalQ, paperQuestions.length, keyEntries.length);

  for (let i = 0; i < count; i++) {
    const pq = paperQuestions[i];
    const qNo = Number(pq?.qNo || keyEntries[i]?.qNo || i + 1);
    const qText = pq?.questionText || `Question ${qNo}`;
    const correctOpt = String(pq?.correctOption || keyEntries[i]?.ans || "")
      .trim()
      .toUpperCase();
    const studentOpt = getStudentChosenOption(student, qNo, i);

    const optKeys = Object.keys(pq?.optionsMap || {});
    const allOptionKeys = Array.from(
      new Set([...optKeys, ...(correctOpt ? [correctOpt] : []), ...(studentOpt ? [studentOpt] : [])])
    );

    let optionsHtml = "";
    if (allOptionKeys.length > 0) {
      optionsHtml = allOptionKeys
        .map(optKey => {
          const optText = pq?.optionsMap?.[optKey] || "";
          const isCorrectOpt = correctOpt && optKey === correctOpt;
          const isStudentOpt = studentOpt && optKey === studentOpt;

          let boxStyle = "background:#ffffff; border:1px solid #cbd5e1; color:#0f172a;";
          let tagBadge = "";

          if (isCorrectOpt && isStudentOpt) {
            boxStyle = "background:#dcfce7; border:2px solid #15803d; color:#14532d; font-weight:700;";
            tagBadge = `<span style="margin-left:8px; padding:2px 7px; border-radius:4px; background:#15803d; color:#ffffff; font-size:11px;">✔ Correct · Student Clicked</span>`;
          } else if (isCorrectOpt) {
            boxStyle = "background:#dcfce7; border:2px solid #16a34a; color:#14532d; font-weight:700;";
            tagBadge = `<span style="margin-left:8px; padding:2px 7px; border-radius:4px; background:#16a34a; color:#ffffff; font-size:11px;">✔ Correct Answer</span>`;
          } else if (isStudentOpt) {
            boxStyle = "background:#fee2e2; border:2px solid #dc2626; color:#7f1d1d; font-weight:700;";
            tagBadge = `<span style="margin-left:8px; padding:2px 7px; border-radius:4px; background:#dc2626; color:#ffffff; font-size:11px;">✘ Student Clicked (Wrong)</span>`;
          }

          return `
            <div style="padding:7px 10px; border-radius:6px; margin-bottom:6px; font-size:12px; ${boxStyle}">
              <strong>(${escapeHtml(optKey)})</strong> ${optText ? escapeHtml(optText) : "<em>Option</em>"}${tagBadge}
            </div>
          `;
        })
        .join("");
    } else {
      const studentStatus = studentOpt
        ? `<span style="color:${studentOpt === correctOpt ? "#15803d" : "#dc2626"}; font-weight:700;">Student Clicked: ${escapeHtml(studentOpt)}</span>`
        : `<span style="color:#64748b;">Student Clicked: Not Attempted</span>`;
      const correctStatus = correctOpt
        ? `<span style="color:#15803d; font-weight:700;">Correct Answer: ${escapeHtml(correctOpt)}</span>`
        : `<span style="color:#475569;">Correct Answer: Official Key</span>`;
      optionsHtml = `<div style="font-size:12px; display:flex; gap:18px; flex-wrap:wrap;">${correctStatus}<span>|</span>${studentStatus}</div>`;
    }

    const summaryStatus = !studentOpt
      ? `<span style="color:#64748b; font-weight:700;">Not Attempted</span>`
      : studentOpt === correctOpt
      ? `<span style="color:#15803d; font-weight:700;">Clicked: ${escapeHtml(studentOpt)} (Correct)</span>`
      : `<span style="color:#dc2626; font-weight:700;">Clicked: ${escapeHtml(studentOpt)} (Wrong · Right: ${escapeHtml(correctOpt || "--")})</span>`;

    questionBlocksHtml.push(`
      <div style="border:1px solid #cbd5e1; border-radius:8px; padding:12px 14px; margin-bottom:12px; background:#f8fafc; page-break-inside:avoid;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px; margin-bottom:8px;">
          <div style="font-size:13px; font-weight:700; color:#0f172a;">Q${qNo}. ${escapeHtml(qText)}</div>
          <div style="font-size:11px; white-space:nowrap;">${summaryStatus}</div>
        </div>
        <div>${optionsHtml}</div>
      </div>
    `);
  }

  const printWin = window.open("", "_blank", "width=880,height=940");
  if (!printWin) {
    alert("⚠️ Pop-up blocked! Please allow pop-ups to print Answer Key.");
    return;
  }

  printWin.document.write(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <title>NVMSO Question Paper &amp; Answer Key - ${escapeHtml(rollNo)}</title>
      <style>
        body { font-family: Arial, sans-serif; color: #0f172a; padding: 22px; background: #ffffff; }
        .top { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 14px; }
        .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 20px; background: #f1f5f9; border: 1px solid #cbd5e1; padding: 10px 12px; border-radius: 6px; margin-bottom: 14px; font-size: 12px; }
        .legend { display: flex; gap: 14px; flex-wrap: wrap; font-size: 11px; margin-bottom: 14px; }
        .legend span { padding: 4px 8px; border-radius: 4px; font-weight: 700; }
        @media print { .no-print { display: none; } body { padding: 10px; } }
      </style>
    </head>
    <body>
      <div class="no-print" style="margin-bottom:12px; text-align:right;">
        <button onclick="window.print()" style="padding:8px 16px; background:#0284c7; color:#fff; border:none; border-radius:6px; cursor:pointer; font-weight:bold;">🖨️ Print / Save PDF for WhatsApp</button>
      </div>
      <div class="top">
        <div>
          <h2 style="margin:0;">NVMSO - Question Paper &amp; Answer Key</h2>
          <small>Narmada Valley Maths &amp; Science Olympiad</small>
        </div>
        <div style="text-align:right; font-size:12px;">
          <div><strong>Roll No:</strong> ${escapeHtml(rollNo)}</div>
          <div><strong>Score:</strong> ${escapeHtml(scoreDisplay)}</div>
        </div>
      </div>
      <div class="meta">
        <div><strong>Student Name:</strong> ${escapeHtml(studentName)}</div>
        <div><strong>Organizer Code:</strong> ${escapeHtml(orgCode)}</div>
        <div><strong>Class:</strong> ${escapeHtml(studentClass)}</div>
        <div><strong>Subject:</strong> ${escapeHtml(subject)}</div>
      </div>
      <div class="legend">
        <span style="background:#dcfce7; color:#14532d; border:1px solid #16a34a;">Green = Correct Answer</span>
        <span style="background:#fee2e2; color:#7f1d1d; border:1px solid #dc2626;">Red = Student Clicked (Wrong)</span>
      </div>
      ${questionBlocksHtml.join("")}
    </body>
    </html>
  `);
  printWin.document.close();
  printWin.focus();
};

function isPrincipalApproved(org) {
  const code = String(org?.code || org?.orgCode || "").trim().toUpperCase();
  if (typeof org?.principalApproved === "boolean") {
    return org.principalApproved;
  }
  const localVal = code ? localStorage.getItem(`nvmso_org_perm_${code}`) : null;
  if (localVal === "true") return true;
  if (localVal === "false") return false;
  return false;
}

function getLocalRefSettledMap() {
  try {
    const raw = localStorage.getItem(REF_SETTLED_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function setLocalRefSettledBase(orgCode, amount) {
  const code = String(orgCode || "").trim().toUpperCase();
  if (!code) return;
  const map = getLocalRefSettledMap();
  const prev = int(map[code]);
  map[code] = Math.max(prev, int(amount));
  try {
    localStorage.setItem(REF_SETTLED_STORAGE_KEY, JSON.stringify(map));
  } catch (_) {}
}

function getEffectiveSettledRefBase(org, rawRefComm) {
  const code = String(org?.code || org?.orgCode || "").trim().toUpperCase();
  const serverBase = int(org?.settledRefCommBase);
  const localMap = getLocalRefSettledMap();
  const localBase = code ? int(localMap[code]) : 0;

  let effectiveBase = Math.max(serverBase, localBase);

  const statusStr = String(org?.refPayoutStatus || org?.referralStatus || "").toLowerCase();
  if (
    effectiveBase === 0 &&
    int(org?.referralPaidOut) > 0 &&
    (statusStr === "paid" || statusStr === "settled" || org?.referralSettled === true)
  ) {
    effectiveBase = int(rawRefComm);
    if (code) setLocalRefSettledBase(code, effectiveBase);
  }

  return effectiveBase;
}

function getAdminHeaders(includeJson = true) {
  const headers = {};
  if (includeJson) headers["Content-Type"] = "application/json";
  if (adminToken) {
    headers["Authorization"] = `Bearer ${adminToken}`;
    headers["X-Admin-Token"] = adminToken;
  }
  return headers;
}

function getStudentExamMode(student) {
  const orgCodeUpper = String(student?.orgCode || student?.schoolCode || "").trim().toUpperCase();
  const orgObj =
    allOrganizersCache.find(o => String(o.code || o.orgCode || "").trim().toUpperCase() === orgCodeUpper) || {};
  const mode = String(orgObj.examMode || student?.examMode || "online").trim().toLowerCase();
  return mode === "offline" ? "offline" : "online";
}

function isDirectNvmsOnlineStudent(student) {
  const mode = String(student?.paymentMode || "online").trim().toLowerCase();
  const utr = String(student?.utrNumber || "").trim().toUpperCase();
  if (mode === "offline" || mode === "cash" || utr === "CASH_MODE") {
    return false;
  }
  return mode === "online" || (utr.length > 0 && utr !== "NOT_PROVIDED");
}

function getConfiguredTotalQuestions(student) {
  const fromStudent = Number(student?.totalQuestions || student?.totalMarks);
  if (fromStudent > 0) return fromStudent;
  const fromInput = Number(document.getElementById("cfg-total-questions")?.value);
  if (fromInput > 0) return fromInput;
  const fromConfig = Number(centralPortalConfig?.totalQuestions || centralPortalConfig?.questionCount);
  if (fromConfig > 0) return fromConfig;
  return 30;
}

function getSubjectBadge(student) {
  const rawSub = String(
    student?.subject ||
    student?.examSubject ||
    student?.stream ||
    student?.selectedSubject ||
    student?.course ||
    ""
  )
    .trim()
    .toLowerCase();

  if (rawSub === "m" || rawSub.startsWith("math") || rawSub.includes("maths")) {
    return ` <span style="color:#38bdf8; font-weight:800;">(M)</span>`;
  }
  if (rawSub === "s" || rawSub.startsWith("sci")) {
    return ` <span style="color:#4ade80; font-weight:800;">(S)</span>`;
  }
  return "";
}

function getOrganizerPayoutUpi(org) {
  const code = String(org?.code || org?.orgCode || "").trim().toUpperCase();
  const fromObj = String(org?.upiId || org?.payoutUpi || org?.upi || "").trim();
  const fromLocal = code ? String(localStorage.getItem(`nvmso_org_upi_${code}`) || "").trim() : "";
  return fromObj || fromLocal || "";
}

function getOrganizerExamDate(org) {
  const code = String(org?.code || org?.orgCode || "").trim().toUpperCase();
  const fromObj = String(
    org?.examDate ||
    org?.scheduledExamDate ||
    org?.testDate ||
    ""
  ).trim();
  const fromLocal = code ? String(localStorage.getItem(`nvmso_org_exam_date_${code}`) || "").trim() : "";
  return fromObj || fromLocal || "Not Set";
}

function getOrgUnreadCount(orgCode) {
  const code = String(orgCode || "").trim().toUpperCase();
  return code ? int(unreadOrgCounts.get(code)) : 0;
}

function setOrgUnreadCount(orgCode, count) {
  const code = String(orgCode || "").trim().toUpperCase();
  if (!code) return false;
  const cleanCount = Math.max(0, int(count));
  const prevCount = int(unreadOrgCounts.get(code));
  if (cleanCount === prevCount) return false;
  if (cleanCount > 0) {
    unreadOrgCounts.set(code, cleanCount);
  } else {
    unreadOrgCounts.delete(code);
  }
  return true;
}

function clearOrgUnread(orgCode) {
  const code = String(orgCode || "").trim().toUpperCase();
  if (!code) return false;
  const ticket = supportTicketsCache.find(t => extractTicketOrgCode(t) === code);
  if (ticket) {
    const tid = String(ticket.ticketId || ticket.id || "").trim();
    const lastKey = String(ticket.lastMessageId || ticket.lastMessage || ticket.updatedAt || "seen");
    if (tid) {
      saveSeenChatKey(tid, lastKey);
    }
  }
  return setOrgUnreadCount(code, 0);
}

function computeOrganizerMetrics(org, onlineFeeConfig, offlineFeeConfig) {
  const code = String(org.code || org.orgCode || "").trim().toUpperCase();
  const isSettled = !!org.manualSettled;

  const allSchoolStudents = allStudentsCache.filter(
    s => String(s.orgCode || s.schoolCode || "").trim().toUpperCase() === code
  );
  const verifiedStudents = allSchoolStudents.filter(
    s => s.paymentStatus === "Approved" || s.paymentVerified === true
  );

  const totalReg = verifiedStudents.length || 0;
  const pendingReviewCount = allSchoolStudents.filter(
    s => s.paymentStatus && String(s.paymentStatus).includes("Pending")
  ).length;

  const onlineRegs = verifiedStudents.filter(
    s => String(s.paymentMode || "online").toLowerCase() === "online"
  ).length;
  const cashRegs = verifiedStudents.filter(
    s =>
      String(s.paymentMode || "").toLowerCase() === "offline" ||
      String(s.paymentMode || "").toLowerCase() === "cash"
  ).length;

  const examMode = String(org.examMode || "").trim().toLowerCase();
  const perStudentFee = examMode === "offline" ? offlineFeeConfig : onlineFeeConfig;

  const rawOnlineGross = onlineRegs * onlineFeeConfig;
  const rawCashGross = cashRegs * perStudentFee;
  const rawDirectComm = int(totalReg * onlineFeeConfig * 0.15);

  const settledCashBase = isSettled ? int(org.settledCashBase) : 0;
  const settledDirectBase = isSettled ? int(org.settledDirectCommBase) : 0;

  const cashGross = Math.max(0, rawCashGross - settledCashBase);
  const directComm = Math.max(0, rawDirectComm - settledDirectBase);

  const referredOrganizers = allOrganizersCache.filter(otherOrg => {
    const otherCode = String(otherOrg.code || otherOrg.orgCode || "").trim().toUpperCase();
    const otherRefCode = String(otherOrg.refCode || "").trim().toUpperCase();
    return (
      code &&
      otherCode &&
      otherCode !== code &&
      otherRefCode.length > 0 &&
      otherRefCode !== "NONE" &&
      otherRefCode === code
    );
  });

  let rawRefComm = 0;
  referredOrganizers.forEach(refOrg => {
    const refOrgCode = String(refOrg.code || refOrg.orgCode || "").trim().toUpperCase();
    const refOrgVerifiedStudents = allStudentsCache.filter(
      s =>
        String(s.orgCode || s.schoolCode || "").trim().toUpperCase() === refOrgCode &&
        (s.paymentStatus === "Approved" || s.paymentVerified === true)
    );
    rawRefComm += int(refOrgVerifiedStudents.length * onlineFeeConfig * 0.05);
  });

  const settledRefBase = getEffectiveSettledRefBase(org, rawRefComm);
  const refComm = Math.max(0, rawRefComm - settledRefBase);
  const refCommPaidTotal = Math.max(0, settledRefBase);

  const netCashToPortal = Math.max(0, cashGross - directComm);
  const netCashSettledToPortal = isSettled ? Math.max(0, rawCashGross - rawDirectComm) : 0;

  const nvmsNetProfit = Math.max(0, rawOnlineGross + netCashSettledToPortal - refCommPaidTotal);

  return {
    code,
    isSettled,
    totalReg,
    pendingReviewCount,
    onlineRegs,
    cashRegs,
    examMode,
    rawOnlineGross,
    rawCashGross,
    cashGross,
    directComm,
    rawRefComm,
    settledRefBase,
    refComm,
    refCommPaidTotal,
    netCashToPortal,
    netCashSettledToPortal,
    nvmsNetProfit
  };
}

document.addEventListener("DOMContentLoaded", () => {
  startLiveClockTracker();

  const searchInput = document.getElementById("central-quick-search");
  if (searchInput && !searchInput.dataset.boundSearch) {
    searchInput.dataset.boundSearch = "1";
    searchInput.addEventListener("input", () => loadSchoolStudentLedger());
  }

  if (sessionStorage.getItem("nvmso_admin_logged") === "true" && adminToken) {
    const loginScreen = document.getElementById("admin-login-screen");
    const mainContainer = document.getElementById("admin-main-container");
    if (loginScreen) loginScreen.classList.add("hidden");
    if (mainContainer) mainContainer.classList.remove("hidden");
    initializeCentralPanelData();
  } else {
    sessionStorage.removeItem("nvmso_admin_logged");
    sessionStorage.removeItem(ADMIN_TOKEN_KEY);
    adminToken = "";
  }
});

function startLiveClockTracker() {
  const clockEl = document.getElementById("admin-live-clock");
  if (!clockEl) return;

  const updateClock = () => {
    const now = new Date();
    clockEl.textContent = now.toLocaleTimeString() + " (" + now.toLocaleDateString() + ")";
  };

  updateClock();
  setInterval(updateClock, 1000);
}

window.logoutAdminSession = function () {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  adminToken = "";
  sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  sessionStorage.removeItem("nvmso_admin_logged");
  location.reload();
};

window.verifyAdminPassword = async () => {
  const passInputEl = document.getElementById("admin-pass-input");
  const alertBox = document.getElementById("login-security-alert");
  const submitBtn = document.getElementById("btn-admin-auth");
  const passInput = passInputEl ? passInputEl.value.trim() : "";

  if (!passInput) {
    if (alertBox) {
      alertBox.textContent = "⚠️ Please input master authorization key.";
      alertBox.style.display = "block";
    }
    return;
  }

  if (alertBox) alertBox.style.display = "none";
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Authenticating...";
  }

  try {
    const res = await fetch(`${SERVER_URL}/api/admin/authenticate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: passInput })
    });
    const data = await res.json().catch(() => ({}));

    if (res.ok && data && data.status === "success" && data.token) {
      adminToken = data.token;
      sessionStorage.setItem(ADMIN_TOKEN_KEY, adminToken);
      sessionStorage.setItem("nvmso_admin_logged", "true");
      if (passInputEl) passInputEl.value = "";
      triggerGrandWelcome();
      initializeCentralPanelData();
    } else if (res.status === 401 || data?.status === "unauthorized") {
      throw new Error(data?.message || "Wrong password");
    } else if (res.status === 429 || data?.status === "rate_limited") {
      throw new Error(data?.message || "Too many wrong attempts (429). Try again later.");
    } else {
      throw new Error(data?.message || `Server responded with HTTP ${res.status}`);
    }
  } catch (err) {
    if (alertBox) {
      alertBox.textContent = `🚨 Security Alert: ${err?.message || "Master Password Verification Failed!"}`;
      alertBox.style.display = "block";
    }
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Authenticate Panel";
    }
  }
};

function triggerGrandWelcome() {
  const loginScreen = document.getElementById("admin-login-screen");
  if (loginScreen) loginScreen.classList.add("hidden");

  const welcomeScreen = document.getElementById("grand-welcome-screen");
  const mainContainer = document.getElementById("admin-main-container");
  if (welcomeScreen) {
    welcomeScreen.classList.remove("reveal-open");
    welcomeScreen.classList.remove("hidden");
  }

  let countdown = 3;
  let progressWidth = 0;
  const countdownEl = document.getElementById("welcome-countdown");
  const progressEl = document.getElementById("welcome-progress");

  if (countdownEl) countdownEl.textContent = countdown;
  if (progressEl) progressEl.style.width = "0%";

  const progressInterval = setInterval(() => {
    progressWidth += 3.34;
    if (progressEl) {
      progressEl.style.width = `${Math.min(progressWidth, 100)}%`;
    }
  }, 100);

  const countdownInterval = setInterval(() => {
    countdown--;
    if (countdownEl) countdownEl.textContent = Math.max(countdown, 0);
    if (countdown <= 0) {
      clearInterval(countdownInterval);
      clearInterval(progressInterval);
      if (progressEl) progressEl.style.width = "100%";
      if (welcomeScreen) welcomeScreen.classList.add("reveal-open");
      setTimeout(() => {
        if (welcomeScreen) welcomeScreen.classList.add("hidden");
        if (mainContainer) mainContainer.classList.remove("hidden");
      }, 800);
    }
  }, 1000);
}

function applyPortalConfigToUi(config) {
  if (!config || typeof config !== "object") return;
  centralPortalConfig = config;

  if (document.getElementById("cfg-online-fee")) {
    document.getElementById("cfg-online-fee").value = config.onlineFee ?? 100;
  }
  if (document.getElementById("cfg-offline-fee")) {
    document.getElementById("cfg-offline-fee").value = config.offlineFee ?? 120;
  }
  if (document.getElementById("cfg-total-questions")) {
    document.getElementById("cfg-total-questions").value =
      config.totalQuestions || config.questionCount || 30;
  }
  if (document.getElementById("cfg-exam-duration")) {
    document.getElementById("cfg-exam-duration").value =
      config.examDurationMinutes || config.paperTimeLimit || 30;
  }
  if (document.getElementById("cfg-reg-active")) {
    document.getElementById("cfg-reg-active").checked = !!config.isRegistrationOpen;
  }
  if (document.getElementById("cfg-exam-active")) {
    document.getElementById("cfg-exam-active").checked = !!config.isExamActive;
  }
  if (document.getElementById("cfg-result-allowed")) {
    document.getElementById("cfg-result-allowed").checked = !!config.isResultDeclared;
  }
  if (document.getElementById("admin-broadcast-input")) {
    document.getElementById("admin-broadcast-input").value = config.broadcastNotice || "";
  }
}

window.refreshCentralDashboardData = function () {
  quotaCooldownUntil = 0;
  window.dismissAdminQuotaAlert();
  fetchAllCentralData(true);
  fetchAdminSupportTickets(false);
};

function initializeCentralPanelData() {
  if (!adminToken) return;
  setupSmartSwitchesExclusiveRule();

  fetch(`${SERVER_URL}/api/portal/config`)
    .then(async res => {
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (data && data.status === "success") {
        applyPortalConfigToUi(data.config || {});
      }
      fetchAllCentralData(false);
      fetchAdminSupportTickets(true);
    })
    .catch(() => {
      fetchAllCentralData(false);
    });

  if (!autoRefreshTimer) {
    autoRefreshTimer = setInterval(() => {
      if (adminToken && !isInQuotaCooldown()) {
        fetchAllCentralData(false);
      }
    }, 25000);
  }
}

function setupSmartSwitchesExclusiveRule() {
  const regChk = document.getElementById("cfg-reg-active");
  const examChk = document.getElementById("cfg-exam-active");
  const resultChk = document.getElementById("cfg-result-allowed");

  if (regChk && examChk && resultChk && regChk.dataset.bound !== "1") {
    regChk.dataset.bound = "1";
    examChk.dataset.bound = "1";
    resultChk.dataset.bound = "1";

    regChk.addEventListener("change", () => {
      if (regChk.checked) {
        examChk.checked = false;
        resultChk.checked = false;
      }
    });
    examChk.addEventListener("change", () => {
      if (examChk.checked) {
        regChk.checked = false;
        resultChk.checked = false;
      }
    });
    resultChk.addEventListener("change", () => {
      if (resultChk.checked) {
        regChk.checked = false;
        examChk.checked = false;
      }
    });
  }
}

window.saveGlobalConfig = async () => {
  if (!adminToken) {
    alert("⚠️ Admin session expired. Please authenticate again.");
    return;
  }

  const adminUpiEl = document.getElementById("cfg-admin-upi");
  const onlineFeeVal = Math.max(0, Number(document.getElementById("cfg-online-fee")?.value ?? 100) || 0);
  const offlineFeeVal = Math.max(0, Number(document.getElementById("cfg-offline-fee")?.value ?? 120) || 0);
  const totalQuestionsVal = Math.min(300, Math.max(1, Number(document.getElementById("cfg-total-questions")?.value) || 30));
  const examDurationVal = Math.min(360, Math.max(1, Number(document.getElementById("cfg-exam-duration")?.value) || 30));
  const resultDeclaredFlag = !!document.getElementById("cfg-result-allowed")?.checked;

  const payload = {
    onlineFee: onlineFeeVal,
    offlineFee: offlineFeeVal,
    totalQuestions: totalQuestionsVal,
    questionCount: totalQuestionsVal,
    examDurationMinutes: examDurationVal,
    paperTimeLimit: examDurationVal,
    adminUpiId: adminUpiEl ? (adminUpiEl.value.trim() || "narmada@upi") : "narmada@upi",
    isRegistrationOpen: !!document.getElementById("cfg-reg-active")?.checked,
    isExamActive: !!document.getElementById("cfg-exam-active")?.checked,
    isResultDeclared: resultDeclaredFlag,
    resetPrincipalVerificationOnResult: resultDeclaredFlag,
    broadcastNotice: (document.getElementById("admin-broadcast-input")?.value || "").trim().slice(0, 500)
  };

  fetch(`${SERVER_URL}/api/admin/update_config`, {
    method: "POST",
    headers: getAdminHeaders(true),
    body: JSON.stringify(payload)
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (!data) return;
      if (data && data.status === "success") {
        centralPortalConfig = { ...centralPortalConfig, ...payload };
        if (resultDeclaredFlag) {
          allOrganizersCache.forEach(org => {
            const c = String(org.code || org.orgCode || "").trim().toUpperCase();
            if (c) localStorage.setItem(`nvmso_org_perm_${c}`, "false");
            org.principalApproved = false;
          });
        }
        alert(
          resultDeclaredFlag
            ? "✅ Command Dispatched: Result declared & coordinator verification checkboxes reset!"
            : "✅ Command Dispatched: Portal phases, question count, and paper time limit updated!"
        );
        renderMergedOrganizersTable();
        renderNvmsCollectionLedger();
        loadSchoolRankings();
        loadSchoolStudentLedger();
      } else {
        alert("❌ Error: " + (data?.message || "Failed to update config"));
      }
    })
    .catch(() => alert("❌ Network error while saving config."));
};

function extractOrganizersArray(payload) {
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload.organizers)) return payload.organizers;
  if (Array.isArray(payload.data?.organizers)) return payload.data.organizers;
  if (Array.isArray(payload.records?.organizers)) return payload.records.organizers;
  return [];
}

function extractStudentsArray(payload) {
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload.students)) return payload.students;
  if (Array.isArray(payload.data?.students)) return payload.data.students;
  if (Array.isArray(payload.records?.students)) return payload.records.students;
  return [];
}

function fetchAllCentralData(force = false) {
  if (!adminToken) return;
  if (!force && isInQuotaCooldown()) {
    renderMergedOrganizersTable();
    renderNvmsCollectionLedger();
    populateSchoolDropdowns();
    loadSchoolRankings();
    loadSchoolStudentLedger();
    return;
  }

  fetch(`${SERVER_URL}/api/admin/all_data`, {
    method: "POST",
    headers: getAdminHeaders(true),
    body: JSON.stringify({})
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data1 => {
      if (data1 && data1.status === "success") {
        const parsedOrgs = extractOrganizersArray(data1);
        const parsedStudents = extractStudentsArray(data1);
        if (parsedOrgs.length > 0 || allOrganizersCache.length === 0) {
          allOrganizersCache = parsedOrgs;
        }
        if (parsedStudents.length > 0 || allStudentsCache.length === 0) {
          allStudentsCache = parsedStudents;
        }
      }

      renderMergedOrganizersTable();
      renderNvmsCollectionLedger();
      populateSchoolDropdowns();
      loadSchoolRankings();
      loadSchoolStudentLedger();

      if (isInQuotaCooldown()) return null;

      return fetch(`${SERVER_URL}/api/admin/financial_requests`, {
        method: "GET",
        headers: getAdminHeaders(false)
      }).then(async res2 => {
        if (res2.status === 401) {
          window.logoutAdminSession();
          return null;
        }
        const data2 = await res2.json().catch(() => ({}));
        if (handleQuotaResponse(res2, data2)) return null;
        return data2;
      });
    })
    .then(data2 => {
      if (data2 && data2.status === "success") {
        pendingSettlementsCache = Array.isArray(data2.settlements) ? data2.settlements : [];
        pendingPayoutsCache = Array.isArray(data2.payouts) ? data2.payouts : [];
        renderMergedOrganizersTable();
        renderNvmsCollectionLedger();
      }
    })
    .catch(() => {
      renderMergedOrganizersTable();
    });
}

function renderMergedOrganizersTable() {
  const tbody = document.getElementById("admin-organizers-rows");
  const countBadge = document.getElementById("admin-org-count-badge");
  if (countBadge) {
    countBadge.textContent = `Organizers: ${allOrganizersCache.length}`;
  }
  if (!tbody) return;

  if (!allOrganizersCache.length) {
    const emptyMsg = isInQuotaCooldown()
      ? "⚠️ 429 Quota limit reached — no cached organizers yet. Click 'SYNC ORGANIZERS' after a moment."
      : "No organizers registered yet.";
    tbody.innerHTML = `<tr><td colspan='8' style='text-align:center; color:#94a3b8; padding:15px;'>${escapeHtml(emptyMsg)}</td></tr>`;
    return;
  }

  tbody.innerHTML = "";
  const onlineFeeConfig = Number(document.getElementById("cfg-online-fee")?.value) || 100;
  const offlineFeeConfig = Number(document.getElementById("cfg-offline-fee")?.value) || 120;

  allOrganizersCache.forEach(org => {
    const m = computeOrganizerMetrics(org, onlineFeeConfig, offlineFeeConfig);
    const code = m.code || String(org.code || org.orgCode || org.id || "").trim().toUpperCase();
    const examDateStr = getOrganizerExamDate(org);
    const unreadCount = getOrgUnreadCount(code);
    const hasUnreadMsg = unreadCount > 0;
    const principalOk = isPrincipalApproved(org);

    const codeClass = principalOk ? "org-code-approved" : "org-code-unapproved";
    const principalBadge = principalOk
      ? `<span style="font-size:9px; color:#4ade80; font-weight:700;">✔ Principal Approved</span>`
      : `<span style="font-size:9px; color:#fb7185; font-weight:800;">⚠ Principal Approval Pending</span>`;

    const modeDisplay =
      m.examMode === "offline"
        ? `<span style="background:#1e293b; padding:1px 6px; border-radius:4px; font-size:10px; font-weight:bold; color:#fbbf24;">OFFLINE</span>`
        : m.examMode === "online"
        ? `<span style="background:#1e293b; padding:1px 6px; border-radius:4px; font-size:10px; font-weight:bold; color:#38bdf8;">ONLINE</span>`
        : `<span style="background:#1e293b; padding:1px 6px; border-radius:4px; font-size:10px; font-weight:bold; color:#94a3b8;">MODE NOT SET</span>`;

    const sett = pendingSettlementsCache.find(
      s => String(s.orgCode || "").trim().toUpperCase() === code
    );
    const payoutReq = pendingPayoutsCache.find(
      p => String(p.orgCode || "").trim().toUpperCase() === code
    );

    let settCell =
      m.netCashToPortal === 0 && (m.isSettled || m.cashGross === 0)
        ? "<span style='color:#4ade80; font-weight:bold;'>✔️ Settled (₹0 Due)</span>"
        : "<span style='color:#f87171;'>Pending Settlement</span>";

    if (sett) {
      settCell = `<code style="color:#facc15;">UTR: ${escapeHtml(sett.utrNumber)}<br>(₹${escapeHtml(sett.amount)})</code>`;
    } else if (payoutReq) {
      settCell = `<code style="color:#c084fc;">Payout Req: ₹${escapeHtml(payoutReq.amount)}<br>(${escapeHtml(payoutReq.upiId || "")})</code>`;
    }

    const actionParts = [];
    if (sett) {
      actionParts.push(
        `<button type="button" onclick="approveOrganizerSettlement('${escapeJsSingle(code)}', '${escapeJsSingle(sett.id)}')" style="background:#10b981; color:#fff; border:none; padding:4px 8px; font-size:10px; border-radius:4px; font-weight:bold; cursor:pointer; margin-bottom:3px;">Verify UTR</button>`
      );
    } else if (m.netCashToPortal > 0) {
      actionParts.push(
        `<button type="button" onclick="approveOrganizerSettlement('${escapeJsSingle(code)}', '')" style="background:#0284c7; color:#fff; border:none; padding:4px 8px; font-size:10px; border-radius:4px; font-weight:bold; cursor:pointer; margin-bottom:3px;">Mark Settled</button>`
      );
    }

    if (m.refComm > 0) {
      actionParts.push(
        `<button type="button" onclick="completeOrganizerPayout('${escapeJsSingle(payoutReq?.id || "")}', '${escapeJsSingle(code)}', ${m.rawRefComm})" style="background:#f59e0b; color:#020617; border:none; padding:4px 8px; font-size:10px; border-radius:4px; font-weight:bold; cursor:pointer; margin-bottom:3px;">Pay Referral (₹${m.refComm})</button>`
      );
    }

    const chatLabel = hasUnreadMsg ? `💬 Chat (${unreadCount})` : "💬 Chat";
    const chatBlinkClass = hasUnreadMsg ? "chat-btn-blink" : "";
    const chatDefaultBg = hasUnreadMsg ? "#facc15" : "#7e22ce";
    const chatDefaultColor = hasUnreadMsg ? "#090d16" : "#fff";

    actionParts.push(
      `<button type="button" class="${chatBlinkClass}" onclick="openOrganizerChat('${escapeJsSingle(code)}')" style="background:${chatDefaultBg}; color:${chatDefaultColor}; border:none; padding:4px 8px; font-size:10px; border-radius:4px; font-weight:bold; cursor:pointer;">${escapeHtml(chatLabel)}</button>`
    );

    const actionCell = actionParts.join("<br>");

    const pendingBadge =
      m.pendingReviewCount > 0
        ? `<br><span style="font-size:9px; color:#f59e0b; font-weight:bold;">(${m.pendingReviewCount} Pending)</span>`
        : "";

    const orgUpi = getOrganizerPayoutUpi(org);
    const orgLabel = org.schoolName || "Organizer";

    const directUpiLink = m.directComm > 0 ? buildSafeUpiHref(orgUpi, orgLabel, m.directComm) : "";
    const refUpiLink = m.refComm > 0 ? buildSafeUpiHref(orgUpi, orgLabel, m.refComm) : "";

    const mergedCommHtml = `
      <div style="line-height:1.45;">
        <div><span style="font-size:10px; color:#94a3b8;">Dir (15%):</span> <strong style="color:#facc15;">₹${m.directComm}</strong> ${
          directUpiLink
            ? `<a href="${escapeHtml(directUpiLink)}" rel="noopener noreferrer" style="padding:1px 6px; font-size:9px; margin-left:4px;">Pay</a>`
            : ""
        }</div>
        <div style="margin-top:3px;"><span style="font-size:10px; color:#94a3b8;">Ref (5%):</span> <strong style="color:#c084fc;">₹${m.refComm}</strong> ${
          refUpiLink
            ? `<a href="${escapeHtml(refUpiLink)}" rel="noopener noreferrer" style="background:#f59e0b; color:#020617 !important; padding:1px 6px; font-size:9px; margin-left:4px;">Pay</a>`
            : ""
        }</div>
        ${m.refCommPaidTotal > 0 ? `<div style="font-size:9px; color:#4ade80;">Ref Paid: ₹${m.refCommPaidTotal}</div>` : ""}
      </div>
    `;

    tbody.innerHTML += `
      <tr style="border-bottom:1px solid #1e293b; ${!principalOk ? "background:rgba(244,63,94,0.04);" : ""}">
        <td style="padding:10px;">
          <code class="${codeClass}" style="font-size:13px;">${escapeHtml(code || "--")}</code><br>
          ${principalBadge}<br>
          <span style="font-size:12px; color:#cbd5e1; font-weight:600;">${escapeHtml(org.schoolName || "School")}</span><br>
          ${modeDisplay}
        </td>
        <td style="padding:10px;">
          <strong style="color:${examDateStr !== "Not Set" ? "#38bdf8" : "#94a3b8"}; font-size:12px;">${escapeHtml(examDateStr)}</strong>
        </td>
        <td style="padding:10px;">
          <strong>${escapeHtml(org.name || org.coordinatorName || "N/A")}</strong><br>
          <span style="font-size:11px; color:#94a3b8;">${escapeHtml(org.contact || "")}</span><br>
          <span style="font-size:10px; color:${orgUpi ? "#4ade80" : "#f87171"};">UPI: ${escapeHtml(orgUpi || "Not Set")}</span>
        </td>
        <td style="padding:10px; color:#4ade80; font-weight:bold; text-align:center;">
          ${m.totalReg} ${pendingBadge}<br><span style="font-size:10px; color:#94a3b8;">(${m.onlineRegs} On / ${m.cashRegs} Cash)</span>
        </td>
        <td style="padding:10px;">${mergedCommHtml}</td>
        <td style="padding:10px;">
          <strong style="color:${m.netCashToPortal > 0 ? "#f87171" : "#4ade80"}; font-size:14px;">₹${m.netCashToPortal}</strong><br>
          <span style="font-size:10px; color:#94a3b8;">Cash Held: ₹${m.cashGross}</span>
        </td>
        <td style="padding:10px;">${settCell}</td>
        <td style="padding:10px;">${actionCell}</td>
      </tr>
    `;
  });
}

function renderNvmsCollectionLedger() {
  const summaryEl = document.getElementById("nvms-profit-summary-cards");
  const tbody = document.getElementById("nvms-collection-ledger-rows");
  if (!summaryEl || !tbody) return;

  const onlineFeeConfig = Number(document.getElementById("cfg-online-fee")?.value) || 100;
  const offlineFeeConfig = Number(document.getElementById("cfg-offline-fee")?.value) || 120;

  let totalOnlineReceived = 0;
  let totalNetCashSettled = 0;
  let totalReferralPaid = 0;
  let totalNvmsProfit = 0;

  const rowsHtml = [];

  allOrganizersCache.forEach(org => {
    const m = computeOrganizerMetrics(org, onlineFeeConfig, offlineFeeConfig);
    totalOnlineReceived += m.rawOnlineGross;
    totalNetCashSettled += m.netCashSettledToPortal;
    totalReferralPaid += m.refCommPaidTotal;
    totalNvmsProfit += m.nvmsNetProfit;

    rowsHtml.push(`
      <tr style="border-bottom:1px solid #1e293b;">
        <td style="padding:10px;">
          <code style="color:#38bdf8; font-weight:bold;">${escapeHtml(m.code)}</code>
          <span style="color:#cbd5e1; margin-left:6px;">${escapeHtml(org.schoolName || "School")}</span>
        </td>
        <td style="padding:10px; color:#38bdf8; font-weight:bold;">₹${m.rawOnlineGross}</td>
        <td style="padding:10px; color:#facc15; font-weight:bold;">₹${m.netCashSettledToPortal}</td>
        <td style="padding:10px; color:#f87171; font-weight:bold;">-₹${m.refCommPaidTotal}</td>
        <td style="padding:10px; color:#4ade80; font-weight:900; font-size:14px;">₹${m.nvmsNetProfit}</td>
      </tr>
    `);
  });

  const knownCodes = new Set(
    allOrganizersCache.map(o => String(o.code || o.orgCode || "").trim().toUpperCase())
  );
  const unmappedOnlineStudents = allStudentsCache.filter(
    s =>
      (s.paymentStatus === "Approved" || s.paymentVerified === true) &&
      String(s.paymentMode || "online").toLowerCase() === "online" &&
      !knownCodes.has(String(s.orgCode || s.schoolCode || "").trim().toUpperCase())
  );

  if (unmappedOnlineStudents.length > 0) {
    const extraOnline = unmappedOnlineStudents.length * onlineFeeConfig;
    totalOnlineReceived += extraOnline;
    totalNvmsProfit += extraOnline;
    rowsHtml.push(`
      <tr style="border-bottom:1px solid #1e293b;">
        <td style="padding:10px;"><span style="color:#94a3b8;">Direct / Unassigned School</span></td>
        <td style="padding:10px; color:#38bdf8; font-weight:bold;">₹${extraOnline}</td>
        <td style="padding:10px; color:#94a3b8;">₹0</td>
        <td style="padding:10px; color:#94a3b8;">₹0</td>
        <td style="padding:10px; color:#4ade80; font-weight:900; font-size:14px;">₹${extraOnline}</td>
      </tr>
    `);
  }

  summaryEl.innerHTML = `
    <div style="background:#020617; border:1px solid #1e293b; border-radius:8px; padding:12px;">
      <div style="font-size:11px; color:#94a3b8;">Verified Online Received</div>
      <div style="font-size:18px; font-weight:800; color:#38bdf8; margin-top:4px;">₹${totalOnlineReceived}</div>
    </div>
    <div style="background:#020617; border:1px solid #1e293b; border-radius:8px; padding:12px;">
      <div style="font-size:11px; color:#94a3b8;">Net Cash Settled to NVMSO</div>
      <div style="font-size:18px; font-weight:800; color:#facc15; margin-top:4px;">₹${totalNetCashSettled}</div>
    </div>
    <div style="background:#020617; border:1px solid #1e293b; border-radius:8px; padding:12px;">
      <div style="font-size:11px; color:#94a3b8;">Referral Commissions Paid</div>
      <div style="font-size:18px; font-weight:800; color:#f87171; margin-top:4px;">-₹${totalReferralPaid}</div>
    </div>
    <div style="background:#020617; border:1px solid #16a34a; border-radius:8px; padding:12px;">
      <div style="font-size:11px; color:#86efac;">NVMSO Net Profit</div>
      <div style="font-size:20px; font-weight:900; color:#4ade80; margin-top:4px;">₹${totalNvmsProfit}</div>
    </div>
  `;

  tbody.innerHTML = rowsHtml.length
    ? rowsHtml.join("")
    : "<tr><td colspan='5' style='text-align:center; color:#64748b; padding:15px;'>No verified collection recorded yet.</td></tr>";
}

function extractTicketOrgCode(ticket) {
  const direct = String(ticket?.orgCode || ticket?.code || "").trim().toUpperCase();
  if (direct) return direct;
  const tid = String(ticket?.ticketId || ticket?.id || "").trim().toUpperCase();
  if (tid.startsWith("TICKET_")) return tid.replace(/^TICKET_/, "");
  return "";
}

function isIncomingCoordinatorMsg(msg) {
  if (typeof msg?.isAdmin === "boolean") {
    return !msg.isAdmin;
  }
  const role = String(msg?.senderRole || msg?.role || msg?.from || "").trim().toLowerCase();
  if (role.includes("admin") || role.includes("central") || role.includes("nvms")) {
    return false;
  }
  return true;
}

function buildMessageKey(msg, idx = 0) {
  return String(
    msg?.id ||
    msg?._id ||
    `${idx}_${msg?.timestamp || msg?.createdAt || ""}_${msg?.text || msg?.message || ""}`
  );
}

function deriveUnreadFromTicketSummary(tickets) {
  let anyChanged = false;
  tickets.forEach(t => {
    const tid = String(t.ticketId || t.id || "").trim();
    const orgCode = extractTicketOrgCode(t);
    if (!tid || !orgCode) return;

    if (isChatActivatedByClick && tid === activeTicketId) {
      if (clearOrgUnread(orgCode)) anyChanged = true;
      return;
    }

    const lastKey = String(t.lastMessageId || t.lastMessage || t.updatedAt || "").trim();
    const seenKey = readTicketLatestMsgKey.get(tid) || "";
    const lastFromAdmin =
      typeof t.lastMessageIsAdmin === "boolean"
        ? t.lastMessageIsAdmin
        : String(t.lastSenderRole || t.lastSender || "").toLowerCase().includes("admin");

    if (lastFromAdmin || (lastKey && lastKey === seenKey)) {
      if (setOrgUnreadCount(orgCode, 0)) anyChanged = true;
    } else if (lastKey && lastKey !== seenKey) {
      const serverUnread = int(t.unreadCount || t.unread || 1);
      if (setOrgUnreadCount(orgCode, Math.max(1, serverUnread))) anyChanged = true;
    }
  });

  if (anyChanged) {
    renderMergedOrganizersTable();
  }
}

function populateSupportTicketSelect(tickets) {
  const selectEl = document.getElementById("admin-chat-ticket-select");
  if (!selectEl) return;

  let opts = `<option value="">Select School Support Ticket (${tickets.length})...</option>`;
  tickets.forEach(t => {
    const tid = String(t.ticketId || t.id || "").trim();
    if (!tid) return;
    const orgCode = extractTicketOrgCode(t);
    const unread = getOrgUnreadCount(orgCode);
    const orgTag = orgCode ? `[${orgCode}] ` : "";
    const unreadTag = unread > 0 ? `🔔 (${unread} NEW) ` : "";
    const label = `${unreadTag}${orgTag}${t.senderName || tid}${t.lastMessage ? " - " + String(t.lastMessage).slice(0, 28) : ""}`;
    opts += `<option value="${escapeHtml(tid)}">${escapeHtml(label)}</option>`;
  });
  selectEl.innerHTML = opts;

  deriveUnreadFromTicketSummary(tickets);
}

window.openOrganizerChat = function (orgCode) {
  const normalizedCode = String(orgCode || "").trim().toUpperCase();
  targetOrgCodeForChat = normalizedCode;
  isChatActivatedByClick = true;

  if (clearOrgUnread(normalizedCode)) {
    renderMergedOrganizersTable();
  }

  const selectEl = document.getElementById("admin-chat-ticket-select");
  const bannerEl = document.getElementById("admin-chat-target-banner");
  const msgBox = document.getElementById("admin-chat-messages");
  const inputEl = document.getElementById("admin-chat-reply-input");

  if (bannerEl) {
    bannerEl.innerHTML = `Active Chat Target: <strong>${escapeHtml(normalizedCode)}</strong>`;
  }

  if (!isInQuotaCooldown()) {
    fetch(`${SERVER_URL}/api/admin/queries`, {
      method: "GET",
      headers: getAdminHeaders(false)
    })
      .then(async res => {
        if (res.status === 401) {
          window.logoutAdminSession();
          return null;
        }
        const data = await res.json().catch(() => ({}));
        if (handleQuotaResponse(res, data)) return null;
        return data;
      })
      .then(data => {
        if (!data || data.status !== "success") return;
        supportTicketsCache = Array.isArray(data.queries) ? data.queries : [];
        populateSupportTicketSelect(supportTicketsCache);

        const matchedTicket = supportTicketsCache.find(t => {
          const tOrg = extractTicketOrgCode(t);
          const tId = String(t.ticketId || t.id || "").trim().toUpperCase();
          return tOrg === normalizedCode || tId.includes(normalizedCode);
        });

        if (matchedTicket) {
          const tid = String(matchedTicket.ticketId || matchedTicket.id || "").trim();
          if (selectEl) selectEl.value = tid;
          activeTicketId = tid;
          if (clearOrgUnread(normalizedCode)) {
            renderMergedOrganizersTable();
          }
          fetchAdminTicketMessages(tid);
        } else {
          activeTicketId = `TICKET_${normalizedCode}`;
          if (selectEl) selectEl.value = "";
          if (msgBox) {
            msgBox.innerHTML = `<p style="color:#cbd5e1; font-size:12px; text-align:center;">Chat active for <strong>${escapeHtml(normalizedCode)}</strong>. Type a message below to start.</p>`;
          }
        }
      })
      .catch(() => {});
  }

  const chatSection = document.getElementById("support-chat-section");
  if (chatSection) {
    chatSection.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  if (inputEl) {
    setTimeout(() => inputEl.focus(), 250);
  }
};

window.fetchAdminSupportTickets = function (silentBackground = false) {
  if (!adminToken || isInQuotaCooldown()) return;
  const selectEl = document.getElementById("admin-chat-ticket-select");
  const msgBox = document.getElementById("admin-chat-messages");
  if (!selectEl || !msgBox) return;

  fetch(`${SERVER_URL}/api/admin/queries`, {
    method: "GET",
    headers: getAdminHeaders(false)
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (!data || data.status !== "success") return;
      supportTicketsCache = Array.isArray(data.queries) ? data.queries : [];
      populateSupportTicketSelect(supportTicketsCache);

      if (isChatActivatedByClick && activeTicketId && [...selectEl.options].some(o => o.value === activeTicketId)) {
        selectEl.value = activeTicketId;
        fetchAdminTicketMessages(activeTicketId);
      } else if (!silentBackground && !isChatActivatedByClick) {
        selectEl.value = "";
        msgBox.innerHTML = `<p style="color:#64748b; font-size:12px; text-align:center;">Click 💬 Chat on an organizer row or pick a ticket above.</p>`;
      }
    })
    .catch(() => {});
};

window.onAdminTicketChange = function () {
  const selectEl = document.getElementById("admin-chat-ticket-select");
  const bannerEl = document.getElementById("admin-chat-target-banner");
  const tid = String(selectEl?.value || "").trim();
  if (!tid) return;

  isChatActivatedByClick = true;
  activeTicketId = tid;
  const found = supportTicketsCache.find(t => String(t.ticketId || t.id || "").trim() === tid);
  const foundOrg = extractTicketOrgCode(found);
  if (foundOrg) {
    targetOrgCodeForChat = foundOrg;
    if (clearOrgUnread(foundOrg)) {
      renderMergedOrganizersTable();
    }
  }
  if (bannerEl) {
    bannerEl.innerHTML = `Active Chat Target: <strong>${escapeHtml(targetOrgCodeForChat || tid)}</strong>`;
  }
  fetchAdminTicketMessages(tid);
};

function fetchAdminTicketMessages(ticketId) {
  if (!adminToken || !ticketId || !isChatActivatedByClick || isInQuotaCooldown()) return;
  const msgBox = document.getElementById("admin-chat-messages");
  if (!msgBox) return;

  fetch(`${SERVER_URL}/api/admin/query_messages?ticketId=${encodeURIComponent(ticketId)}`, {
    method: "GET",
    headers: getAdminHeaders(false)
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (!data || data.status !== "success") return;
      const msgs = Array.isArray(data.messages) ? data.messages : [];
      if (!msgs.length) {
        msgBox.innerHTML = `<p style="color:#64748b; font-size:12px; text-align:center;">No messages in this thread yet.</p>`;
        return;
      }

      const lastIdx = msgs.length - 1;
      const latestKey = buildMessageKey(msgs[lastIdx], lastIdx);
      saveSeenChatKey(ticketId, latestKey);

      const ticketObj = supportTicketsCache.find(
        t => String(t.ticketId || t.id || "").trim() === ticketId
      );
      const tOrg = extractTicketOrgCode(ticketObj) || targetOrgCodeForChat;
      if (tOrg && setOrgUnreadCount(tOrg, 0)) {
        renderMergedOrganizersTable();
      }

      msgBox.innerHTML = msgs
        .map(m => {
          const isAdmin = !!m.isAdmin;
          const safeImg = isSafeMediaUrl(m.imageUrl || m.photo);
          const timeText = m.timestamp || m.time || m.createdAt || "";
          return `
            <div class="admin-msg-row ${isAdmin ? "outgoing" : "incoming"}">
              <div style="font-size:10px; font-weight:700; color:${isAdmin ? "#c084fc" : "#38bdf8"}; margin-bottom:2px; padding:0 4px;">${isAdmin ? "Central Admin" : escapeHtml(m.senderName || m.sender || "Coordinator")}</div>
              <div class="admin-msg-bubble">
                ${escapeHtml(m.text || m.message || "")}
                ${safeImg ? `<img src="${escapeHtml(safeImg)}" alt="Attachment" style="max-width:190px; border-radius:8px; margin-top:6px; display:block;">` : ""}
              </div>
              ${timeText ? `<div style="font-size:10px; color:#94a3b8; margin-top:2px; padding:0 4px;">${escapeHtml(String(timeText))}</div>` : ""}
            </div>
          `;
        })
        .join("");
      msgBox.scrollTop = msgBox.scrollHeight;
    })
    .catch(() => {});
}

window.sendAdminChatReply = async function () {
  if (!adminToken) return;
  const selectEl = document.getElementById("admin-chat-ticket-select");
  const inputEl = document.getElementById("admin-chat-reply-input");
  const sendBtn = document.getElementById("btn-send-admin-reply");
  const feedbackEl = document.getElementById("admin-chat-feedback");
  const msg = inputEl ? inputEl.value.trim() : "";
  const tid =
    activeTicketId ||
    (selectEl ? String(selectEl.value || "").trim() : "") ||
    (targetOrgCodeForChat ? `TICKET_${targetOrgCodeForChat}` : "");

  if (!tid || !msg) {
    if (feedbackEl) {
      feedbackEl.textContent = "⚠️ Select a ticket or click Chat on an organizer, and type a reply.";
      feedbackEl.style.color = "#facc15";
    }
    return;
  }

  isChatActivatedByClick = true;
  if (sendBtn) {
    sendBtn.disabled = true;
    sendBtn.textContent = "Sending...";
  }
  if (feedbackEl) {
    feedbackEl.textContent = "⏳ Delivering reply to coordinator...";
    feedbackEl.style.color = "#38bdf8";
  }

  const payload = {
    ticketId: tid,
    orgCode: targetOrgCodeForChat,
    message: msg,
    text: msg,
    sender: "Central Admin",
    senderRole: "admin"
  };

  const replyEndpoints = [
    `${SERVER_URL}/api/admin/reply_query`,
    `${SERVER_URL}/api/admin/chat/reply`,
    `${SERVER_URL}/api/organizer/chat/send`
  ];

  let delivered = false;
  let resultData = null;
  let lastErr = "Failed to send reply.";

  for (const url of replyEndpoints) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: getAdminHeaders(true),
        body: JSON.stringify(payload)
      });
      if (res.status === 401) {
        window.logoutAdminSession();
        return;
      }
      if (res.status === 404 || res.status === 405) continue;
      const d = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, d)) {
        lastErr = d?.message || "429 Quota limit reached.";
        break;
      }
      if (res.ok && d && d.status === "success") {
        delivered = true;
        resultData = d;
        break;
      }
      if (d?.message) lastErr = d.message;
    } catch (_) {}
  }

  if (sendBtn) {
    sendBtn.disabled = false;
    sendBtn.textContent = "Send Reply";
  }

  if (delivered) {
    if (inputEl) inputEl.value = "";
    activeTicketId = resultData?.ticketId || tid;
    if (targetOrgCodeForChat && clearOrgUnread(targetOrgCodeForChat)) {
      renderMergedOrganizersTable();
    }
    if (feedbackEl) {
      feedbackEl.textContent = "✅ Reply delivered.";
      feedbackEl.style.color = "#4ade80";
    }
    fetchAdminTicketMessages(activeTicketId);
  } else {
    if (feedbackEl) {
      feedbackEl.textContent = `❌ ${lastErr}`;
      feedbackEl.style.color = "#f87171";
    }
  }
};

window.approveOrganizerSettlement = function (orgCode, requestId) {
  if (!adminToken) return;
  const code = String(orgCode || "").trim().toUpperCase();
  if (!code) return;

  fetch(`${SERVER_URL}/api/admin/approve_settlement`, {
    method: "POST",
    headers: getAdminHeaders(true),
    body: JSON.stringify({ orgCode: code, requestId: requestId || "" })
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (!data) return;
      if (data.status === "success") {
        alert("✅ Settlement approved!");
        fetchAllCentralData(true);
      } else {
        alert("❌ " + (data.message || "Settlement failed."));
      }
    })
    .catch(() => alert("❌ Network error while approving settlement."));
};

window.completeOrganizerPayout = function (payoutId, orgCode, rawRefComm) {
  if (!adminToken) return;
  const code = String(orgCode || "").trim().toUpperCase();
  if (!code) return;

  fetch(`${SERVER_URL}/api/admin/complete_payout`, {
    method: "POST",
    headers: getAdminHeaders(true),
    body: JSON.stringify({
      payoutId: payoutId || "",
      orgCode: code,
      settledRefCommBase: int(rawRefComm)
    })
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (!data) return;
      if (data.status === "success") {
        setLocalRefSettledBase(code, int(rawRefComm));
        alert("✅ Referral payout marked completed!");
        fetchAllCentralData(true);
      } else {
        alert("❌ " + (data.message || "Payout completion failed."));
      }
    })
    .catch(() => alert("❌ Network error while completing payout."));
};

window.approveStudentPayment = function (studentId) {
  if (!adminToken || !studentId) return;
  const student = allStudentsCache.find(s => String(s.studentId || s.id || "").trim() === studentId);
  if (student && !isDirectNvmsOnlineStudent(student)) {
    alert("ℹ️ Cash/Offline student payments are approved by the School Organizer.");
    return;
  }

  fetch(`${SERVER_URL}/api/admin/approve_payment`, {
    method: "POST",
    headers: getAdminHeaders(true),
    body: JSON.stringify({ studentId })
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (!data) return;
      if (data.status === "success") {
        alert("✅ NVMSO online payment approved!");
        fetchAllCentralData(true);
      } else {
        alert("❌ " + (data.message || "Approval failed."));
      }
    })
    .catch(() => alert("❌ Network error while approving payment."));
};

window.openManualScoreModal = function (studentId, studentName, studentClass) {
  const modal = document.getElementById("manual-score-modal");
  const student = allStudentsCache.find(s => String(s.studentId || s.id || "").trim() === studentId) || {};
  const maxQ = getConfiguredTotalQuestions(student);

  if (document.getElementById("modal-student-id")) {
    document.getElementById("modal-student-id").value = studentId;
  }
  if (document.getElementById("modal-student-info")) {
    document.getElementById("modal-student-info").textContent =
      `${studentName || "Student"} (Class ${studentClass || "-"}) • Offline Manual Entry • Max Marks: ${maxQ}`;
  }
  if (document.getElementById("modal-score")) {
    document.getElementById("modal-score").value = student.score ?? "";
  }
  if (document.getElementById("modal-total")) {
    document.getElementById("modal-total").value = maxQ;
  }
  if (modal) modal.classList.remove("hidden");
};

window.closeManualScoreModal = function () {
  const modal = document.getElementById("manual-score-modal");
  if (modal) modal.classList.add("hidden");
};

window.saveManualScore = function () {
  if (!adminToken) return;
  const studentId = String(document.getElementById("modal-student-id")?.value || "").trim();
  const score = Number(document.getElementById("modal-score")?.value);
  const totalMarks = Number(document.getElementById("modal-total")?.value || 30);

  if (!studentId || Number.isNaN(score) || score < 0 || totalMarks <= 0 || score > totalMarks) {
    alert("⚠️ Enter a valid score within total marks.");
    return;
  }

  fetch(`${SERVER_URL}/api/admin/manual_score_entry`, {
    method: "POST",
    headers: getAdminHeaders(true),
    body: JSON.stringify({ studentId, score, totalMarks, scoreMode: "manual" })
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (!data) return;
      if (data.status === "success") {
        window.closeManualScoreModal();
        alert("✅ Manual score saved!");
        fetchAllCentralData(true);
      } else {
        alert("❌ " + (data.message || "Failed to save score."));
      }
    })
    .catch(() => alert("❌ Network error while saving score."));
};

window.autoScoreStudent = function (studentId) {
  if (!adminToken || !studentId) return;
  const student = allStudentsCache.find(s => String(s.studentId || s.id || "").trim() === studentId);
  const tot = getConfiguredTotalQuestions(student || {});
  const currentScore = parseFloat(student?.score);
  const scoreToSave = Number.isFinite(currentScore) ? Math.min(tot, Math.max(0, currentScore)) : 0;

  fetch(`${SERVER_URL}/api/admin/manual_score_entry`, {
    method: "POST",
    headers: getAdminHeaders(true),
    body: JSON.stringify({
      studentId,
      score: scoreToSave,
      totalMarks: tot,
      autoScored: true,
      scoreMode: "auto"
    })
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (!data) return;
      if (data.status === "success") {
        alert("⚡ Auto score synced for online exam!");
        fetchAllCentralData(true);
      } else {
        alert("❌ " + (data.message || "Failed to auto score."));
      }
    })
    .catch(() => alert("❌ Network error during auto score."));
};

window.triggerStudentReexam = function (studentId) {
  if (!adminToken || !studentId) return;

  if (pendingReexamStudentId !== studentId) {
    pendingReexamStudentId = studentId;
    if (pendingReexamTimeout) clearTimeout(pendingReexamTimeout);
    pendingReexamTimeout = setTimeout(() => {
      pendingReexamStudentId = "";
    }, 6000);
    alert("⚠️ Click Re-Exam once more within 6 seconds to reset this student's exam attempt.");
    return;
  }

  pendingReexamStudentId = "";
  if (pendingReexamTimeout) {
    clearTimeout(pendingReexamTimeout);
    pendingReexamTimeout = null;
  }

  fetch(`${SERVER_URL}/api/admin/reexam`, {
    method: "POST",
    headers: getAdminHeaders(true),
    body: JSON.stringify({ studentId })
  })
    .then(async res => {
      if (res.status === 401) {
        window.logoutAdminSession();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (handleQuotaResponse(res, data)) return null;
      return data;
    })
    .then(data => {
      if (!data) return;
      if (data.status === "success") {
        alert("✅ Re-Exam enabled for student!");
        fetchAllCentralData(true);
      } else {
        alert("❌ " + (data.message || "Failed to trigger Re-Exam."));
      }
    })
    .catch(() => alert("❌ Network error while triggering Re-Exam."));
};

function populateSchoolDropdowns() {
  const rankSelect = document.getElementById("ranking-school-select");
  const ledgerSelect = document.getElementById("ledger-school-select");

  const schoolMap = new Map();
  allOrganizersCache.forEach(o => {
    const code = String(o.code || o.orgCode || "").trim().toUpperCase();
    if (code) schoolMap.set(code, o.schoolName || code);
  });
  allStudentsCache.forEach(s => {
    const code = String(s.orgCode || s.schoolCode || "").trim().toUpperCase();
    if (code && !schoolMap.has(code)) schoolMap.set(code, code);
  });

  const sortedCodes = [...schoolMap.keys()].sort();
  const optionsHtml =
    `<option value="ALL">🏫 All Schools Combined (${sortedCodes.length})</option>` +
    sortedCodes
      .map(code => `<option value="${escapeHtml(code)}">${escapeHtml(code)} - ${escapeHtml(schoolMap.get(code))}</option>`)
      .join("");

  [rankSelect, ledgerSelect].forEach(sel => {
    if (!sel) return;
    const prev = sel.value || "ALL";
    sel.innerHTML = optionsHtml;
    sel.value = [...sel.options].some(o => o.value === prev) ? prev : "ALL";
  });
}

function parseClassNumber(val) {
  const digits = String(val ?? "").replace(/\D/g, "");
  return digits ? parseInt(digits, 10) : 0;
}

function getAwardLabelByRank(rankIdx) {
  if (rankIdx === 0) return `🏅 Gold Medal + Physical Cert`;
  if (rankIdx === 1) return `🥈 Silver Medal + Physical Cert`;
  if (rankIdx === 2) return `🥉 Bronze Medal + Physical Cert`;
  return `📜 Physical Certificate`;
}

function renderSplitRankColumn(title, studentsList, showSchoolTag = false) {
  const topSix = [...studentsList]
    .sort((a, b) => {
      const scoreA = parseFloat(a.score) || 0;
      const scoreB = parseFloat(b.score) || 0;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return String(a.studentName || "").localeCompare(String(b.studentName || ""));
    })
    .slice(0, 6);

  const itemsHtml = topSix.length
    ? topSix
        .map((st, idx) => {
          const clsNum = parseClassNumber(st.studentClass || st.class);
          const sc = parseFloat(st.score) || 0;
          const schoolSub = showSchoolTag
            ? ` <span style="font-size:10px; color:#94a3b8;">[${escapeHtml(String(st.orgCode || st.schoolCode || "").toUpperCase())}]</span>`
            : "";
          return `
            <div style="padding:10px 8px; border-bottom:1px solid #1e293b;">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                <span style="font-size:13px; color:#f8fafc;">
                  <strong style="color:#facc15;">#${idx + 1}</strong>
                  <span style="margin-left:4px;">${escapeHtml(st.studentName || "Student")}${getSubjectBadge(st)}</span>
                  <span style="color:#94a3b8; margin-left:4px;">(${clsNum || escapeHtml(st.studentClass || "-")})</span>${schoolSub}
                </span>
                <strong style="color:#38bdf8; font-size:14px;">${sc}</strong>
              </div>
              <div style="font-size:11px; color:#e2e8f0; margin-top:4px; padding-left:22px;">
                ${getAwardLabelByRank(idx)}
              </div>
            </div>
          `;
        })
        .join("")
    : `<div style="padding:12px; font-size:12px; color:#64748b; text-align:center;">No ranked students in this group.</div>`;

  return `
    <div style="background:#0b1220; border:1px solid #1e293b; border-radius:10px; padding:10px;">
      <div style="text-align:center; font-weight:800; font-size:13px; color:#38bdf8; padding-bottom:8px; border-bottom:1px solid #1e293b;">
        ${escapeHtml(title)}
      </div>
      <div>${itemsHtml}</div>
    </div>
  `;
}

function renderSplitRankCard(headingLabel, codeBadge, filteredStudents, showSchoolTag = false) {
  const groupLeft = filteredStudents.filter(s => {
    const c = parseClassNumber(s.studentClass || s.class);
    return c >= 1 && c <= 6;
  });
  const groupRight = filteredStudents.filter(s => {
    const c = parseClassNumber(s.studentClass || s.class);
    return c >= 7 && c <= 12;
  });

  return `
    <div style="grid-column:1 / -1; background:#060c18; border:1px solid #1e293b; border-radius:12px; padding:14px;">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:12px; flex-wrap:wrap;">
        <div style="font-weight:800; font-size:15px; color:#f8fafc;">
          ${escapeHtml(headingLabel)} <span style="font-size:12px; color:#94a3b8;">(${escapeHtml(codeBadge)})</span>
        </div>
        <span style="background:#0f172a; border:1px solid #334155; color:#cbd5e1; padding:4px 10px; border-radius:8px; font-size:12px; font-weight:700;">
          ${filteredStudents.length} Total
        </span>
      </div>
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(290px, 1fr)); gap:12px;">
        ${renderSplitRankColumn("Classes 1 to 6", groupLeft, showSchoolTag)}
        ${renderSplitRankColumn("Classes 7 to 12", groupRight, showSchoolTag)}
      </div>
    </div>
  `;
}

window.loadSchoolRankings = function () {
  const container =
    document.getElementById("school-rankings-grid") || document.getElementById("school-rankings-container");
  if (!container) return;

  const selectedCode = String(document.getElementById("ranking-school-select")?.value || "ALL")
    .trim()
    .toUpperCase();

  if (selectedCode === "ALL") {
    container.innerHTML = renderSplitRankCard(
      "🌐 All Schools Combined Top Students",
      "ALL SCHOOLS",
      allStudentsCache,
      true
    );
    return;
  }

  const orgObj = allOrganizersCache.find(
    o => String(o.code || o.orgCode || "").trim().toUpperCase() === selectedCode
  );
  const sName = orgObj?.schoolName || selectedCode;
  const stList = allStudentsCache.filter(
    s => String(s.orgCode || s.schoolCode || "").trim().toUpperCase() === selectedCode
  );

  container.innerHTML = renderSplitRankCard(`🏫 ${sName}`, selectedCode, stList, false);
};

function getQuickSearchedStudents(list) {
  const query = String(document.getElementById("central-quick-search")?.value || "")
    .trim()
    .toLowerCase();
  if (!query) return list;

  return list.filter(s => {
    const roll = String(s?.rollNumber || s?.rollNo || "").toLowerCase();
    const orgCode = String(s?.orgCode || s?.code || s?.organizerCode || "").toLowerCase();
    return roll.includes(query) || orgCode.includes(query);
  });
}

window.loadSchoolStudentLedger = function () {
  const tbody = document.getElementById("ledger-student-rows");
  const selectEl = document.getElementById("ledger-school-select");
  if (!tbody) return;

  const selectedCode = String(selectEl?.value || "ALL").trim().toUpperCase();
  const schoolFiltered =
    selectedCode === "ALL"
      ? allStudentsCache
      : allStudentsCache.filter(
          s => String(s.orgCode || s.schoolCode || "").trim().toUpperCase() === selectedCode
        );

  const list = getQuickSearchedStudents(schoolFiltered);

  if (!list.length) {
    tbody.innerHTML =
      "<tr><td colspan='5' style='text-align:center; color:#64748b; padding:15px;'>No students found for this selection.</td></tr>";
    return;
  }

  tbody.innerHTML = list
    .map(s => {
      const stId = String(s.studentId || s.id || s.rollNumber || "").trim();
      const isApproved = s.paymentStatus === "Approved" || s.paymentVerified === true;
      const isDirectOnline = isDirectNvmsOnlineStudent(s);
      const examMode = getStudentExamMode(s);

      const utrHtml = s.utrNumber
        ? `<br><code style="color:#facc15; font-size:11px;">UTR: ${escapeHtml(s.utrNumber)}</code>`
        : "";

      let marksHtml = `<span style="color:#94a3b8; font-size:11px;">Pending</span>`;
      if (s.examCompleted || (s.score !== undefined && s.score !== null && s.score !== "")) {
        const sc = parseFloat(s.score) || 0;
        const tot = getConfiguredTotalQuestions(s);
        const pct =
          s.percentage !== undefined && s.percentage !== null && s.percentage !== ""
            ? s.percentage
            : tot > 0
            ? ((sc / tot) * 100).toFixed(2)
            : 0;
        marksHtml = `<strong style="color:#4ade80;">${sc}/${tot}</strong> <span style="color:#38bdf8; font-size:11px;">(${escapeHtml(pct)}%)</span>`;
      }

      const approveBtn =
        !isApproved && isDirectOnline
          ? `<button type="button" onclick="approveStudentPayment('${escapeJsSingle(stId)}')" style="background:#10b981; color:#fff; border:none; padding:5px 10px; font-size:11px; border-radius:6px; cursor:pointer; margin:2px; font-weight:700;">Approve</button>`
          : "";

      const scoreActionBtn =
        examMode === "offline"
          ? `<button type="button" onclick="openManualScoreModal('${escapeJsSingle(stId)}', '${escapeJsSingle(s.studentName || "")}', '${escapeJsSingle(s.studentClass || "")}')" style="background:#f59e0b; color:#020617; border:none; padding:5px 10px; font-size:11px; border-radius:6px; cursor:pointer; margin:2px; font-weight:800;">✍️ Manual Score</button>`
          : `<button type="button" onclick="autoScoreStudent('${escapeJsSingle(stId)}')" style="background:transparent; color:#38bdf8; border:none; padding:5px 8px; font-size:12px; border-radius:6px; cursor:pointer; margin:2px; font-weight:800;">⚡ Auto Score</button>`;

      const reExamBtn = `<button type="button" onclick="triggerStudentReexam('${escapeJsSingle(stId)}')" style="background:#7e22ce; color:#fff; border:none; padding:5px 10px; font-size:11px; border-radius:6px; cursor:pointer; margin:2px; font-weight:700;">🔁 Re-Exam</button>`;

      const printKeyBtn = `<button type="button" onclick="printStudentAnswerKey('${escapeJsSingle(stId)}')" style="background:#0284c7; color:#fff; border:none; padding:5px 10px; font-size:11px; border-radius:6px; cursor:pointer; margin:2px; font-weight:700;">🖨️ Print Answer Key</button>`;

      const modeTag = `<span style="font-size:10px; color:${examMode === "offline" ? "#fbbf24" : "#38bdf8"}; font-weight:700;">${examMode.toUpperCase()}</span>`;

      return `
        <tr style="border-bottom:1px solid #1e293b;">
          <td style="padding:10px;">
            <strong>${escapeHtml(s.studentName || "Student")}${getSubjectBadge(s)}</strong> ${modeTag}<br>
            <span style="font-size:11px; color:#94a3b8;">${escapeHtml(s.orgCode || "")} • Roll: ${escapeHtml(s.rollNumber || "")}</span>
          </td>
          <td style="padding:10px;">Class ${escapeHtml(s.studentClass || "-")}</td>
          <td style="padding:10px;">
            <span style="color:${isApproved ? "#4ade80" : "#f59e0b"}; font-weight:bold;">${escapeHtml(s.paymentStatus || "Pending")}</span>${utrHtml}
          </td>
          <td style="padding:10px;">${marksHtml}</td>
          <td style="padding:10px;">${approveBtn}${scoreActionBtn}${reExamBtn}${printKeyBtn}</td>
        </tr>
      `;
    })
    .join("");
};
