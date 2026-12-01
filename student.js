const SERVER_URL = "https://nvmso-backend.onrender.com";
let activeUpiString = "";
let isOrganizerVerified = false;
let verifiedSchoolName = "";
let verifiedOrgExamMode = "online";
let verifiedOrgExamDate = "";
let portalConfigData = {};
let currentExamQuestions = [];
let studentSessionData = null;
let lastFetchedResultData = null;
let examTimerInterval = null;
let isAutoSubmittingExam = false;
let isSubmittingExam = false;

const SENIOR_MATHS_SUBJECTS = ["Mathematics", "Physics", "Chemistry", "Reasoning"];
const SENIOR_BIO_SUBJECTS = ["Zoology", "Botany", "Chemistry", "General Science"];

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeSubjectLabel(sub) {
  const s = String(sub || "").trim();
  const low = s.toLowerCase();
  if (!s) return "General";
  if (low === "math" || low === "maths") return "Mathematics";
  if (low === "gk" || low === "general knowledge") return "General Knowledge";
  if (low === "chemistry (maths)" || low === "chemistry (bio)") return "Chemistry";
  return s;
}

function buildSafeUpiUri(upiId, payeeName, amount) {
  const cleanUpi = String(upiId || "").trim();
  const amt = Number(amount);
  if (!cleanUpi || !cleanUpi.includes("@") || !Number.isFinite(amt) || amt <= 0) {
    return "";
  }
  const safePayee =
    String(payeeName || "NVMSO").replace(/[^\w\s.-]/g, "").trim() || "NVMSO";
  return `upi://pay?pa=${encodeURIComponent(cleanUpi)}&pn=${encodeURIComponent(safePayee)}&am=${encodeURIComponent(String(amt))}&cu=INR`;
}

function ensureScorecardErrorContainer() {
  const scorecardBox = document.getElementById("student-scorecard-box");
  if (!scorecardBox) return null;
  let errEl = document.getElementById("scorecard-error-msg");
  if (!errEl) {
    errEl = document.createElement("div");
    errEl.id = "scorecard-error-msg";
    errEl.style.display = "none";
    errEl.style.color = "#f87171";
    errEl.style.textAlign = "center";
    errEl.style.padding = "18px";
    errEl.style.fontWeight = "700";
    scorecardBox.insertBefore(errEl, scorecardBox.firstChild);
  }
  return errEl;
}

document.addEventListener("DOMContentLoaded", () => {
  ensureScorecardErrorContainer();
  fetchPortalConfig();

  if (typeof window.handleClassChange === "function") {
    window.handleClassChange(document.getElementById("std-class")?.value || "");
  }

  ["std-roll", "login-roll", "res-roll"].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener("input", function () {
        this.value = this.value.replace(/[^0-9]/g, "");
      });
    }
  });

  const utrEl = document.getElementById("std-utr");
  if (utrEl) {
    utrEl.addEventListener("input", function () {
      this.value = this.value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (
      document.hidden &&
      document.getElementById("active-exam-container") &&
      !document.getElementById("active-exam-container").classList.contains("hidden")
    ) {
      alert("⚠️ WARNING: You switched tabs or minimized the browser! Suspicious activity is monitored.");
    }
  });
});

function getExamDurationMinutes() {
  const mins = Number(
    portalConfigData.examDurationMinutes ||
    portalConfigData.paperTimeLimit ||
    portalConfigData.durationMinutes ||
    30
  );
  return mins > 0 ? mins : 30;
}

function getConfiguredQuestionLimit() {
  const count = Number(
    portalConfigData.totalQuestions ||
    portalConfigData.questionCount ||
    portalConfigData.maxQuestions ||
    30
  );
  return count > 0 ? count : 30;
}

function updateExamMetaDisplays(actualQuestionCount) {
  const mins = getExamDurationMinutes();
  const qCount = actualQuestionCount > 0 ? actualQuestionCount : getConfiguredQuestionLimit();

  const instMinsEl = document.getElementById("inst-duration-mins");
  const instQEl = document.getElementById("inst-question-count");
  const examQEl = document.getElementById("exam-question-count");

  if (instMinsEl) instMinsEl.textContent = mins;
  if (instQEl) instQEl.textContent = qCount;
  if (examQEl) examQEl.textContent = `📝 Questions: ${qCount}`;
}

function extractClassNumber(val) {
  const digits = String(val ?? "").replace(/\D/g, "");
  return digits ? parseInt(digits, 10) : 0;
}

function resolveQuestionBucket(q) {
  const rawGroup = String(
    q.classGroup || q.classRange || q.targetClass || q.classCategory || q.group || ""
  )
    .trim()
    .toLowerCase();
  const rawSub = String(q.subject || "").trim().toLowerCase();
  const rawStream = String(q.stream || "").trim().toLowerCase();

  const clsNum = extractClassNumber(rawGroup || q.studentClass || q.class || "");
  if (clsNum >= 1 && clsNum <= 10) {
    return `class-${clsNum}`;
  }
  if (clsNum >= 11 && clsNum <= 12) {
    if (
      rawStream.includes("bio") ||
      rawStream.includes("zoology") ||
      rawStream.includes("botany") ||
      rawSub.includes("(bio)") ||
      ["zoology", "botany", "general science"].includes(rawSub)
    ) {
      return `class-${clsNum}-biology`;
    }
    if (
      rawStream.includes("math") ||
      rawStream.includes("sci") ||
      rawSub.includes("(maths)") ||
      ["mathematics", "physics", "reasoning"].includes(rawSub)
    ) {
      return `class-${clsNum}-maths`;
    }
    return `class-${clsNum}`;
  }

  if (rawGroup.includes("3") && rawGroup.includes("5")) return "3-5";
  if (rawGroup.includes("6") && rawGroup.includes("8")) return "6-8";
  if (rawGroup.includes("9") && rawGroup.includes("10")) return "9-10";
  if (rawGroup.includes("11") || rawGroup.includes("12")) {
    if (rawStream.includes("bio") || rawSub.includes("zoology") || rawSub.includes("botany")) {
      return "11-12-biology";
    }
    return "11-12-maths";
  }

  return "";
}

function filterQuestionsForStudent(questions, student) {
  const clsNum = extractClassNumber(student?.studentClass || student?.class || "");
  if (!clsNum) return [];

  const streamRaw = String(student?.stream || "").trim().toLowerCase();

  let studentBucket = "";
  if (clsNum >= 1 && clsNum <= 10) {
    studentBucket = `class-${clsNum}`;
  } else if (clsNum >= 11 && clsNum <= 12) {
    if (
      streamRaw.includes("bio") ||
      streamRaw.includes("zoology") ||
      streamRaw.includes("botany")
    ) {
      studentBucket = `class-${clsNum}-biology`;
    } else {
      studentBucket = `class-${clsNum}-maths`;
    }
  }

  return (questions || []).filter(q => {
    const qBucket = resolveQuestionBucket(q);
    const qClsNum = extractClassNumber(
      q.classGroup || q.classRange || q.targetClass || q.studentClass || q.class || ""
    );
    const qSubNorm = normalizeSubjectLabel(q.subject || "").toLowerCase();

    if (clsNum >= 1 && clsNum <= 10) {
      return qBucket === `class-${clsNum}` || qClsNum === clsNum;
    }

    if (clsNum >= 11 && clsNum <= 12) {
      if (studentBucket.endsWith("-maths")) {
        const validBucket =
          qBucket === `class-${clsNum}-maths` ||
          qBucket === `class-${clsNum}` ||
          qBucket === "11-12-maths";
        const allowedSub =
          !qSubNorm ||
          qSubNorm === "general" ||
          SENIOR_MATHS_SUBJECTS.map(x => x.toLowerCase()).includes(qSubNorm);
        return validBucket && allowedSub;
      }

      if (studentBucket.endsWith("-biology")) {
        const validBucket =
          qBucket === `class-${clsNum}-biology` ||
          qBucket === `class-${clsNum}` ||
          qBucket === "11-12-biology";
        const allowedSub =
          !qSubNorm ||
          qSubNorm === "general" ||
          SENIOR_BIO_SUBJECTS.map(x => x.toLowerCase()).includes(qSubNorm);
        return validBucket && allowedSub;
      }
    }

    return false;
  });
}

function fetchPortalConfig() {
  const statusMsg = document.getElementById("portal-status-msg");
  const regView = document.getElementById("registration-view");
  const examView = document.getElementById("exam-login-view");
  const resultView = document.getElementById("result-view");

  [regView, examView, resultView].forEach(v => v?.classList.add("hidden"));

  fetch(`${SERVER_URL}/api/portal/config`)
    .then(res => res.json())
    .then(data => {
      if (data && data.status === "success") {
        portalConfigData = data.config || {};
        activeUpiString = String(portalConfigData.adminUpiId || "narmada@upi").trim();
        updateExamMetaDisplays();

        const noticeText = String(portalConfigData.broadcastNotice || "").trim();
        const isRegOpen = !!portalConfigData.isRegistrationOpen;
        const isExamActive = !!portalConfigData.isExamActive;
        const isResultDeclared = !!portalConfigData.isResultDeclared;

        if (isResultDeclared) {
          resultView?.classList.remove("hidden");
          if (statusMsg) {
            statusMsg.textContent = noticeText
              ? `🏆 Exam Results Declared! — ${noticeText}`
              : "🏆 Exam Results Officially Declared!";
            statusMsg.style.color = "#facc15";
          }
        } else if (isExamActive) {
          examView?.classList.remove("hidden");
          if (statusMsg) {
            statusMsg.textContent = noticeText
              ? `✍️ Online Exam Portal Active — ${noticeText}`
              : "✍️ Online Exam Portal is Active. Login to start.";
            statusMsg.style.color = "#0284c7";
          }
        } else if (isRegOpen) {
          regView?.classList.remove("hidden");
          if (statusMsg) {
            statusMsg.textContent = noticeText
              ? `🟢 NVMSO Registration Live — ${noticeText}`
              : "🟢 NVMSO Registration is Live & Active.";
            statusMsg.style.color = "#10b981";
          }
        } else {
          if (statusMsg) {
            statusMsg.textContent = noticeText
              ? `🔴 ${noticeText}`
              : "🔴 Portal is currently offline / locked by NVMSO.";
            statusMsg.style.color = "#ef4444";
          }
        }
      }
    })
    .catch(() => {
      if (statusMsg) statusMsg.textContent = "Server Connection Offline";
    });
}

window.fetchSchoolName = function (val) {
  const display = document.getElementById("school-name-display");
  const modeBadge = document.getElementById("display-student-exam-mode");
  const dateBadge = document.getElementById("display-student-exam-date");
  const onlineSection = document.getElementById("online-payment-section");

  if (!val || val.trim().length < 4) {
    if (display) display.innerHTML = "";
    isOrganizerVerified = false;
    verifiedSchoolName = "";
    verifiedOrgExamDate = "";
    if (modeBadge) modeBadge.innerText = "Exam Conduct Mode: ENTER ORGANIZER CODE FIRST";
    if (dateBadge) {
      dateBadge.style.display = "none";
      dateBadge.textContent = "";
    }
    if (onlineSection) onlineSection.style.display = "none";
    return;
  }

  fetch(`${SERVER_URL}/api/student/verify-school`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgCode: val.trim().toUpperCase() })
  })
    .then(res => res.json())
    .then(data => {
      if (data && data.status === "success") {
        const cleanSchool = String(data.schoolName || "").trim();
        verifiedSchoolName = cleanSchool;
        verifiedOrgExamDate = String(data.examDate || "").trim();
        verifiedOrgExamMode = data.examMode || "online";
        isOrganizerVerified = true;

        if (display) {
          display.innerHTML = `✅ Authorized School: <strong style="color:#10b981; font-weight:800;">${escapeHtml(cleanSchool)}</strong>`;
        }
        if (modeBadge) {
          modeBadge.innerText = `EXAM CONDUCT MODE: ${String(verifiedOrgExamMode).toUpperCase()}`;
        }
        if (dateBadge) {
          if (verifiedOrgExamDate) {
            dateBadge.style.display = "block";
            dateBadge.textContent = `📅 Scheduled Exam Date: ${verifiedOrgExamDate}`;
          } else {
            dateBadge.style.display = "none";
            dateBadge.textContent = "";
          }
        }
        if (document.getElementById("payment-mode")?.value === "online" && onlineSection) {
          onlineSection.style.display = "block";
        }
        renderDynamicUPIQR();
      } else {
        if (display) {
          display.innerHTML = `<strong style="color:#ef4444; font-weight:800;">❌ ${escapeHtml(data?.message || "Invalid Organizer Code!")}</strong>`;
        }
        isOrganizerVerified = false;
        verifiedSchoolName = "";
        verifiedOrgExamDate = "";
        if (dateBadge) {
          dateBadge.style.display = "none";
          dateBadge.textContent = "";
        }
        if (onlineSection) onlineSection.style.display = "none";
      }
    })
    .catch(() => {
      if (display) {
        display.innerHTML = `<strong style="color:#f59e0b; font-weight:800;">⚠️ Unable to verify code right now.</strong>`;
      }
      isOrganizerVerified = false;
      verifiedSchoolName = "";
      verifiedOrgExamDate = "";
    });
};

function renderDynamicUPIQR() {
  const qrBox = document.getElementById("dynamic-qr-container");
  if (!qrBox) return;
  qrBox.innerHTML = "";
  if (!isOrganizerVerified) return;
  const fee =
    verifiedOrgExamMode === "offline"
      ? Number(portalConfigData.offlineFee) || 120
      : Number(portalConfigData.onlineFee) || 100;
  const upiUrl = buildSafeUpiUri(activeUpiString, "NVMSO", fee);
  if (upiUrl && typeof QRCode !== "undefined") {
    new QRCode(qrBox, { text: upiUrl, width: 160, height: 160 });
  }
}

window.openDirectUpiApp = function () {
  if (!isOrganizerVerified) {
    alert("Verify School Organizer Code first!");
    return;
  }
  const fee =
    verifiedOrgExamMode === "offline"
      ? Number(portalConfigData.offlineFee) || 120
      : Number(portalConfigData.onlineFee) || 100;
  const upiUrl = buildSafeUpiUri(activeUpiString, "NVMSO", fee);
  if (!upiUrl) {
    alert("⚠️ UPI payment configuration is unavailable right now.");
    return;
  }
  window.location.href = upiUrl;
};

window.showReviewDetailsModal = function () {
  if (!isOrganizerVerified) {
    alert("⚠️ Enter valid School Organizer Code first!");
    return;
  }
  const fields = ["org-code", "std-name", "std-mother", "std-father", "std-class", "std-roll", "std-contact"];
  for (const id of fields) {
    if (!document.getElementById(id)?.value.trim()) {
      alert("❌ Please fill out all required fields!");
      return;
    }
  }

  const contactDigits = (document.getElementById("std-contact")?.value || "").replace(/\D/g, "");
  if (contactDigits.length < 10) {
    alert("❌ Please enter a valid 10-digit contact number!");
    return;
  }

  const selectedClassVal = document.getElementById("std-class").value;
  const isSenior = extractClassNumber(selectedClassVal) >= 11;
  const streamVal = isSenior ? (document.getElementById("std-stream")?.value || "").trim() : "";

  if (isSenior && !streamVal) {
    alert("⚠️ Please select your Academic Stream (Maths or Biology) for Class 11–12!");
    document.getElementById("std-stream")?.focus();
    return;
  }

  const schoolNameDisplayElem = document.getElementById("school-name-display");
  const fallbackSchool = schoolNameDisplayElem
    ? schoolNameDisplayElem.textContent.replace(/^✅\s*(School Authorized|Authorized School):\s*/i, "").trim()
    : document.getElementById("org-code").value.toUpperCase();
  const schoolFullName = verifiedSchoolName || fallbackSchool;

  const streamRow = isSenior
    ? `<div style="display: flex; gap: 12px; margin-bottom: 10px; border-bottom: 1px dashed #334155; padding-bottom: 8px; text-align: left;">
        <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">Academic Stream :-</span>
        <strong style="color: #c084fc; font-weight: 800;">${escapeHtml(streamVal)}</strong>
      </div>`
    : "";

  const examDateRow = verifiedOrgExamDate
    ? `<div style="display: flex; gap: 12px; margin-bottom: 10px; border-bottom: 1px dashed #334155; padding-bottom: 8px; text-align: left;">
        <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">Exam Date :-</span>
        <strong style="color: #93c5fd; font-weight: 800;">${escapeHtml(verifiedOrgExamDate)}</strong>
      </div>`
    : "";

  const reviewHtml = `
    <div style="display: flex; gap: 12px; margin-bottom: 10px; border-bottom: 1px dashed #334155; padding-bottom: 8px; text-align: left;">
      <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">School Name :-</span> 
      <strong style="color: #4ade80; font-weight: 800;">${escapeHtml(schoolFullName)}</strong>
    </div>
    <div style="display: flex; gap: 12px; margin-bottom: 10px; border-bottom: 1px dashed #334155; padding-bottom: 8px; text-align: left;">
      <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">Coordinator Code :-</span> 
      <strong style="color: #38bdf8;">${escapeHtml(document.getElementById("org-code").value.toUpperCase())}</strong>
    </div>
    ${examDateRow}
    <div style="display: flex; gap: 12px; margin-bottom: 10px; border-bottom: 1px dashed #334155; padding-bottom: 8px; text-align: left;">
      <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">Student Name :-</span> 
      <strong style="color: #fff;">${escapeHtml(document.getElementById("std-name").value)}</strong>
    </div>
    <div style="display: flex; gap: 12px; margin-bottom: 10px; border-bottom: 1px dashed #334155; padding-bottom: 8px; text-align: left;">
      <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">Mother's Name :-</span> 
      <strong style="color: #fff;">${escapeHtml(document.getElementById("std-mother").value)}</strong>
    </div>
    <div style="display: flex; gap: 12px; margin-bottom: 10px; border-bottom: 1px dashed #334155; padding-bottom: 8px; text-align: left;">
      <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">Father's Name :-</span> 
      <strong style="color: #fff;">${escapeHtml(document.getElementById("std-father").value)}</strong>
    </div>
    <div style="display: flex; gap: 12px; margin-bottom: 10px; border-bottom: 1px dashed #334155; padding-bottom: 8px; text-align: left;">
      <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">Class :-</span> 
      <strong style="color: #facc15;">Class ${escapeHtml(selectedClassVal)}</strong>
    </div>
    ${streamRow}
    <div style="display: flex; gap: 12px; margin-bottom: 10px; border-bottom: 1px dashed #334155; padding-bottom: 8px; text-align: left;">
      <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">Roll Number :-</span> 
      <strong style="color: #38bdf8;">${escapeHtml(document.getElementById("std-roll").value)}</strong>
    </div>
    <div style="display: flex; gap: 12px; text-align: left;">
      <span style="color: #94a3b8; width: 140px; flex-shrink: 0;">Contact Number :-</span> 
      <strong style="color: #fff;">${escapeHtml(contactDigits)}</strong>
    </div>
  `;
  document.getElementById("review-content").innerHTML = reviewHtml;
  document.getElementById("details-section").style.display = "none";
  document.getElementById("review-section").style.display = "block";
  window.scrollTo({ top: 0, behavior: "smooth" });
};

window.backToEditDetails = function () {
  document.getElementById("review-section").style.display = "none";
  document.getElementById("details-section").style.display = "block";
};

window.proceedToPaymentFromReview = function () {
  document.getElementById("review-section").style.display = "none";
  document.getElementById("payment-section").style.display = "block";
  renderDynamicUPIQR();
  window.scrollTo({ top: 0, behavior: "smooth" });
};

window.backToDetails = function () {
  document.getElementById("payment-section").style.display = "none";
  document.getElementById("details-section").style.display = "block";
};

window.toggleQrDisplay = function () {
  const qrDiv = document.getElementById("dynamic-qr-container");
  if (!qrDiv) return;
  qrDiv.style.display =
    qrDiv.style.display === "none" || qrDiv.style.display === "" ? "flex" : "none";
};

window.submitStudentRegistration = function () {
  const payMode = document.getElementById("payment-mode")?.value || "online";
  const utrInput = document.getElementById("std-utr")
    ? document.getElementById("std-utr").value.replace(/[^a-zA-Z0-9]/g, "").trim().toUpperCase()
    : "";

  if (payMode === "online" && (!utrInput || utrInput.length < 6)) {
    alert("❌ Error: Online payment selected! Please enter a valid UTR / Transaction Reference Number.");
    return;
  }

  const classVal = document.getElementById("std-class")?.value || "";
  const isSenior = extractClassNumber(classVal) >= 11;
  const streamVal = isSenior ? (document.getElementById("std-stream")?.value || "").trim() : "";

  if (isSenior && !streamVal) {
    alert("⚠️ Please select your Academic Stream (Maths or Biology) for Class 11–12!");
    return;
  }

  const submitBtn = document.getElementById("btn-final-submit");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "⏳ Submitting...";
  }

  const payload = {
    orgCode: (document.getElementById("org-code")?.value || "").trim().toUpperCase(),
    studentName: (document.getElementById("std-name")?.value || "").trim(),
    motherName: (document.getElementById("std-mother")?.value || "").trim(),
    fatherName: (document.getElementById("std-father")?.value || "").trim(),
    studentClass: classVal,
    rollNumber: (document.getElementById("std-roll")?.value || "").trim(),
    stream: streamVal,
    contactNumber: (document.getElementById("std-contact")?.value || "").replace(/\D/g, "").trim(),
    paymentMode: payMode,
    utrNumber: utrInput || "NOT_PROVIDED"
  };

  fetch(`${SERVER_URL}/api/student/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  })
    .then(res => res.json())
    .then(data => {
      if (data && data.status === "success") {
        alert("🎉 Registration Submitted Successfully!");
        location.reload();
      } else {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "COMPLETE REGISTRATION";
        }
        alert("❌ Error: " + (data?.message || "Registration failed"));
      }
    })
    .catch(() => {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "COMPLETE REGISTRATION";
      }
      alert("❌ Network error while submitting registration.");
    });
};

window.verifyStudentLoginAndStartExam = function () {
  const orgCode = (document.getElementById("login-org-code")?.value || "").trim().toUpperCase();
  const roll = (document.getElementById("login-roll")?.value || "").trim();
  const password = (document.getElementById("login-password")?.value || "").trim();
  if (!orgCode || !roll || !password) {
    alert("⚠️ Enter all credentials.");
    return;
  }

  fetch(`${SERVER_URL}/api/student/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgCode: orgCode, rollNumber: roll, password: password })
  })
    .then(res => res.json())
    .then(data => {
      if (data && data.status === "success") {
        studentSessionData = data.student;

        if (studentSessionData?.examMode && String(studentSessionData.examMode).toLowerCase() === "offline") {
          alert("❌ Access Denied: Your school has selected OFFLINE mode for examinations.");
          return;
        }

        updateExamMetaDisplays();
        document.getElementById("student-auth-box")?.classList.add("hidden");
        document.getElementById("exam-instructions-modal")?.classList.remove("hidden");
      } else {
        alert("❌ Login Failed: " + (data?.message || "Invalid credentials"));
      }
    })
    .catch(() => alert("❌ Network error while logging in."));
};

window.proceedToActualExamPaper = function () {
  const agreeCheck = document.getElementById("agree-instructions");
  if (!agreeCheck?.checked) {
    alert("⚠️ Please check the box to confirm exam rules.");
    return;
  }

  isAutoSubmittingExam = false;
  isSubmittingExam = false;
  document.getElementById("exam-instructions-modal")?.classList.add("hidden");
  document.getElementById("active-exam-container")?.classList.remove("hidden");

  const clsText = studentSessionData?.studentClass ? `Class ${studentSessionData.studentClass}` : "";
  const streamText = studentSessionData?.stream ? ` (${studentSessionData.stream})` : "";
  const infoEl = document.getElementById("exam-student-info");
  if (infoEl) {
    infoEl.textContent = `Student: ${studentSessionData?.studentName || ""} | ${clsText}${streamText}`;
  }

  loadExamQuestionsForClass();
  startExamTimer(getExamDurationMinutes() * 60);
};

function loadExamQuestionsForClass() {
  const limitCount = getConfiguredQuestionLimit();
  const params = new URLSearchParams();
  if (studentSessionData?.studentClass) params.set("studentClass", studentSessionData.studentClass);
  if (studentSessionData?.stream) params.set("stream", studentSessionData.stream);

  const sessionToken = studentSessionData?.sessionToken || "";
  const url = `${SERVER_URL}/api/student/questions${params.toString() ? `?${params.toString()}` : ""}`;

  fetch(url, {
    headers: sessionToken ? { "X-Student-Token": sessionToken } : {}
  })
    .then(res => res.json())
    .then(data => {
      const qContainer = document.getElementById("exam-questions-list");
      if (!qContainer) return;
      if (data && data.status === "success" && Array.isArray(data.questions)) {
        const matched = filterQuestionsForStudent(data.questions, studentSessionData);
        currentExamQuestions = matched.slice(0, limitCount);
        updateExamMetaDisplays(currentExamQuestions.length);

        qContainer.innerHTML = "";
        if (!currentExamQuestions.length) {
          qContainer.innerHTML = `<p style="color:#f87171; text-align:center; padding:16px;">No questions available for your class/stream yet.</p>`;
          return;
        }

        currentExamQuestions.forEach((q, idx) => {
          const qId = escapeHtml(q.id);
          const subBadge = q.subject ? ` <span style="font-size:11px; color:#0284c7;">[${escapeHtml(q.subject)}]</span>` : "";
          qContainer.innerHTML += `
            <div style="background: #ffffff; border: 1px solid #ccc; padding: 15px; border-radius: 8px; margin-bottom: 12px; color: #333;">
              <p style="color: #1e3c72; font-weight: bold; margin-bottom: 8px;">Q${idx + 1}.${subBadge} ${escapeHtml(q.questionText || q.question || "")}</p>
              <div style="display: flex; flex-direction: column; gap: 6px;">
                <label><input type="radio" name="q_${qId}" value="A"> A) ${escapeHtml(q.optionA)}</label>
                <label><input type="radio" name="q_${qId}" value="B"> B) ${escapeHtml(q.optionB)}</label>
                <label><input type="radio" name="q_${qId}" value="C"> C) ${escapeHtml(q.optionC)}</label>
                <label><input type="radio" name="q_${qId}" value="D"> D) ${escapeHtml(q.optionD)}</label>
              </div>
            </div>
          `;
        });
      }
    })
    .catch(() => {});
}

function startExamTimer(durationSeconds) {
  if (examTimerInterval) clearInterval(examTimerInterval);
  let timer = durationSeconds;
  const timerDisplay = document.getElementById("exam-timer-display");

  const renderCountdown = sec => {
    const safeSec = Math.max(0, sec);
    const m = Math.floor(safeSec / 60);
    const s = safeSec % 60;
    if (timerDisplay) {
      timerDisplay.textContent = `⏱️ Time Left: ${m}:${s < 10 ? "0" : ""}${s}`;
      timerDisplay.style.color = safeSec <= 120 ? "#f87171" : "#facc15";
    }
  };

  renderCountdown(timer);

  examTimerInterval = setInterval(() => {
    timer--;
    renderCountdown(timer);
    if (timer <= 0) {
      clearInterval(examTimerInterval);
      if (!isAutoSubmittingExam && !isSubmittingExam) {
        isAutoSubmittingExam = true;
        alert("⏰ Time limit khatam ho gayi hai! Aapka paper automatically submit kiya ja raha hai.");
        window.submitExamAnswers(true);
      }
    }
  }, 1000);
}

window.submitExamAnswers = function (isAutoSubmit = false) {
  if (isSubmittingExam) return;
  if (!isAutoSubmit && !isAutoSubmittingExam) {
    if (!confirm("Are you sure you want to submit your exam answers?")) return;
  }
  if (examTimerInterval) {
    clearInterval(examTimerInterval);
    examTimerInterval = null;
  }

  isSubmittingExam = true;
  const submitBtn = document.getElementById("btn-submit-exam");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = isAutoSubmit ? "⏳ Auto-Submitting..." : "⏳ Submitting...";
  }

  const answers = {};
  currentExamQuestions.forEach(q => {
    const sel = document.querySelector(`input[name="q_${q.id}"]:checked`);
    answers[q.id] = sel ? sel.value : "";
  });

  const sessionToken = studentSessionData?.sessionToken || "";

  fetch(`${SERVER_URL}/api/student/submit_exam`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(sessionToken ? { "X-Student-Token": sessionToken } : {})
    },
    body: JSON.stringify({
      studentId: studentSessionData?.studentId,
      sessionToken: sessionToken,
      answers: answers,
      totalQuestions: currentExamQuestions.length || getConfiguredQuestionLimit(),
      autoSubmitted: !!isAutoSubmit
    })
  })
    .then(res => res.json())
    .then(data => {
      if (data && data.status === "success") {
        alert(isAutoSubmit ? "⏰ Time over! Exam auto-submitted successfully." : "✅ Exam Submitted Successfully!");
        location.reload();
      } else {
        isSubmittingExam = false;
        isAutoSubmittingExam = false;
        alert("❌ Error: " + (data?.message || "Failed to submit exam"));
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "📤 Submit Final Exam Answers";
        }
      }
    })
    .catch(() => {
      isSubmittingExam = false;
      isAutoSubmittingExam = false;
      alert("❌ Network error while submitting exam.");
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "📤 Submit Final Exam Answers";
      }
    });
};

function renderSubjectWiseScorecard(resData) {
  const detailsEl = document.getElementById("scorecard-candidate-details");
  const tbodyEl = document.getElementById("scorecard-subject-tbody");
  const tfootEl = document.getElementById("scorecard-subject-tfoot");
  const summaryEl = document.getElementById("scorecard-final-summary");

  const maxMarks = Number(resData.totalMarks || resData.totalQuestions || getConfiguredQuestionLimit() || 30);
  const scoreVal = Number(resData.score ?? 0);
  const pctVal =
    resData.percentage !== undefined && resData.percentage !== null
      ? Number(resData.percentage)
      : maxMarks > 0
      ? Number(((scoreVal / maxMarks) * 100).toFixed(2))
      : 0;

  const streamLabel = resData.stream ? ` (${escapeHtml(resData.stream)})` : "";

  if (detailsEl) {
    detailsEl.innerHTML = `
      <table style="width:100%; border-collapse:collapse; font-size:12px;">
        <tr>
          <td style="padding:5px 8px; border:1px solid #cbd5e1; background:#f8fafc; font-weight:700; width:22%;">Candidate Name</td>
          <td style="padding:5px 8px; border:1px solid #cbd5e1; width:28%;">${escapeHtml(resData.studentName || "-")}</td>
          <td style="padding:5px 8px; border:1px solid #cbd5e1; background:#f8fafc; font-weight:700; width:22%;">Roll Number</td>
          <td style="padding:5px 8px; border:1px solid #cbd5e1; width:28%;">${escapeHtml(resData.rollNumber || "-")}</td>
        </tr>
        <tr>
          <td style="padding:5px 8px; border:1px solid #cbd5e1; background:#f8fafc; font-weight:700;">Class &amp; Stream</td>
          <td style="padding:5px 8px; border:1px solid #cbd5e1;">Class ${escapeHtml(resData.studentClass || "-")}${streamLabel}</td>
          <td style="padding:5px 8px; border:1px solid #cbd5e1; background:#f8fafc; font-weight:700;">School Code</td>
          <td style="padding:5px 8px; border:1px solid #cbd5e1;">${escapeHtml(resData.orgCode || "-")}</td>
        </tr>
        <tr>
          <td style="padding:5px 8px; border:1px solid #cbd5e1; background:#f8fafc; font-weight:700;">School Name</td>
          <td colspan="3" style="padding:5px 8px; border:1px solid #cbd5e1;"><strong>${escapeHtml(resData.schoolName || resData.orgCode || "-")}</strong></td>
        </tr>
      </table>
    `;
  }

  const breakdown = Array.isArray(resData.subjectBreakdown)
    ? resData.subjectBreakdown
    : resData.subjectBreakdown && typeof resData.subjectBreakdown === "object"
    ? Object.entries(resData.subjectBreakdown).map(([subject, stats]) => ({ subject, ...(stats || {}) }))
    : [];

  let sumQs = 0;
  let sumRight = 0;
  let sumWrong = 0;
  let sumObtained = 0;
  let sumMax = 0;

  if (tbodyEl) {
    if (breakdown.length) {
      tbodyEl.innerHTML = breakdown
        .map(row => {
          const subName = normalizeSubjectLabel(row.subject || row.name || "Subject");
          const qCount = Number(row.totalQuestions ?? row.questions ?? 0);
          const rightCount = Number(row.right ?? row.correct ?? 0);
          const wrongCount = Number(row.wrong ?? row.incorrect ?? 0);
          const obtained = Number(row.obtainedMarks ?? row.score ?? row.marks ?? 0);
          const rowMax = Number(row.maxMarks ?? row.totalMarks ?? qCount ?? 0);

          sumQs += qCount;
          sumRight += rightCount;
          sumWrong += wrongCount;
          sumObtained += obtained;
          sumMax += rowMax;

          return `
            <tr>
              <td style="border:1px solid #cbd5e1; padding:7px 8px; text-align:left; font-weight:700;">${escapeHtml(subName)}</td>
              <td style="border:1px solid #cbd5e1; padding:7px 8px;">${escapeHtml(qCount)}</td>
              <td style="border:1px solid #cbd5e1; padding:7px 8px; color:#15803d; font-weight:700;">${escapeHtml(rightCount)}</td>
              <td style="border:1px solid #cbd5e1; padding:7px 8px; color:#b91c1c; font-weight:700;">${escapeHtml(wrongCount)}</td>
              <td style="border:1px solid #cbd5e1; padding:7px 8px; font-weight:700;">${escapeHtml(obtained)}</td>
              <td style="border:1px solid #cbd5e1; padding:7px 8px;">${escapeHtml(rowMax)}</td>
            </tr>
          `;
        })
        .join("");
    } else {
      const subName = resData.subject ? normalizeSubjectLabel(resData.subject) : "Overall Examination";
      sumQs = Number(resData.totalQuestions || maxMarks);
      sumRight = Number(resData.correctCount ?? "-");
      sumWrong = Number(resData.wrongCount ?? "-");
      sumObtained = scoreVal;
      sumMax = maxMarks;

      tbodyEl.innerHTML = `
        <tr>
          <td style="border:1px solid #cbd5e1; padding:7px 8px; text-align:left; font-weight:700;">${escapeHtml(subName)}</td>
          <td style="border:1px solid #cbd5e1; padding:7px 8px;">${escapeHtml(sumQs)}</td>
          <td style="border:1px solid #cbd5e1; padding:7px 8px; color:#15803d; font-weight:700;">${escapeHtml(sumRight)}</td>
          <td style="border:1px solid #cbd5e1; padding:7px 8px; color:#b91c1c; font-weight:700;">${escapeHtml(sumWrong)}</td>
          <td style="border:1px solid #cbd5e1; padding:7px 8px; font-weight:700;">${escapeHtml(sumObtained)}</td>
          <td style="border:1px solid #cbd5e1; padding:7px 8px;">${escapeHtml(sumMax)}</td>
        </tr>
      `;
    }
  }

  if (tfootEl) {
    const footObtained = breakdown.length ? sumObtained : scoreVal;
    const footMax = breakdown.length && sumMax > 0 ? sumMax : maxMarks;
    tfootEl.innerHTML = `
      <tr style="background:#e2e8f0; font-weight:800; color:#0f172a;">
        <td style="border:1px solid #0f172a; padding:8px; text-align:left;">GRAND TOTAL</td>
        <td style="border:1px solid #0f172a; padding:8px;">${escapeHtml(sumQs || footMax)}</td>
        <td style="border:1px solid #0f172a; padding:8px; color:#15803d;">${escapeHtml(breakdown.length ? sumRight : "-")}</td>
        <td style="border:1px solid #0f172a; padding:8px; color:#b91c1c;">${escapeHtml(breakdown.length ? sumWrong : "-")}</td>
        <td style="border:1px solid #0f172a; padding:8px;">${escapeHtml(footObtained)}</td>
        <td style="border:1px solid #0f172a; padding:8px;">${escapeHtml(footMax)}</td>
      </tr>
    `;
  }

  if (summaryEl) {
    summaryEl.innerHTML = `
      <div style="font-size:13px;">
        <strong>Total Marks Obtained:</strong>
        <span style="font-size:15px; font-weight:800; color:#0f172a;">${escapeHtml(scoreVal)} / ${escapeHtml(maxMarks)}</span>
      </div>
      <div style="font-size:14px; background:#0f172a; color:#facc15; padding:6px 14px; border-radius:4px; font-weight:800;">
        PERCENTAGE: ${escapeHtml(pctVal)}%
      </div>
    `;
  }
}

window.printStudentScorecard = function () {
  const sheet = document.getElementById("official-scorecard-sheet");
  if (!sheet) return;
  const win = window.open("", "_blank", "width=820,height=700");
  if (!win) {
    window.print();
    return;
  }
  win.document.write(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>NVMSO 2026 Result Scorecard</title>
      <style>
        body { font-family: Arial, sans-serif; padding: 24px; color: #0f172a; }
        table { width: 100%; border-collapse: collapse; }
      </style>
    </head>
    <body>${sheet.outerHTML}</body>
    </html>
  `);
  win.document.close();
  win.focus();
  setTimeout(() => {
    win.print();
    win.close();
  }, 200);
};

window.printStudentCertificate = function () {
  if (!lastFetchedResultData) {
    alert("⚠️ Please fetch your result first.");
    return;
  }
  const r = lastFetchedResultData;
  const maxMarks = Number(r.totalMarks || r.totalQuestions || getConfiguredQuestionLimit() || 30);
  const scoreVal = Number(r.score ?? 0);
  const pctVal =
    r.percentage !== undefined && r.percentage !== null
      ? Number(r.percentage)
      : maxMarks > 0
      ? Number(((scoreVal / maxMarks) * 100).toFixed(2))
      : 0;
  const streamText = r.stream ? ` (${escapeHtml(r.stream)})` : "";

  const certHtml = `
    <!DOCTYPE html>
    <html>
    <head>
      <title>NVMSO 2026 Certificate - ${escapeHtml(r.studentName || "")}</title>
      <style>
        @page { size: A4 landscape; margin: 12mm; }
        body { font-family: Georgia, "Times New Roman", serif; background: #fff; color: #0f172a; margin: 0; padding: 16px; }
        .cert-border { border: 6px double #1e3a8a; border-radius: 12px; padding: 28px 36px; text-align: center; background: #fffdf7; }
        .org-title { font-size: 24px; font-weight: 800; color: #1e3a8a; letter-spacing: 1px; text-transform: uppercase; }
        .sub-title { font-size: 13px; font-weight: 700; color: #b45309; margin-top: 4px; letter-spacing: 1.5px; }
        .heading { font-size: 32px; font-weight: 800; color: #0f172a; margin: 18px 0 12px; }
        .body-text { font-size: 17px; line-height: 1.75; max-width: 820px; margin: 0 auto 20px; }
        .highlight { font-weight: 800; color: #1e3a8a; text-decoration: underline; }
        .meta-row { display: flex; justify-content: space-around; margin-top: 28px; font-size: 13px; color: #334155; font-weight: 700; }
      </style>
    </head>
    <body>
      <div class="cert-border">
        <div class="org-title">Narmada Valley Maths &amp; Science Olympiad (NVMSO)</div>
        <div class="sub-title">OFFICIAL MERIT &amp; PARTICIPATION CERTIFICATE — 2026</div>
        <div class="heading">Certificate of Achievement</div>
        <p class="body-text">
          This is to certify that <span class="highlight">${escapeHtml(r.studentName || "-")}</span>
          (Roll No: <strong>${escapeHtml(r.rollNumber || "-")}</strong>), studying in
          <strong>Class ${escapeHtml(r.studentClass || "-")}${streamText}</strong> from
          <span class="highlight">${escapeHtml(r.schoolName || r.orgCode || "-")}</span>
          (Code: <strong>${escapeHtml(r.orgCode || "-")}</strong>), has successfully appeared in the
          Narmada Valley Maths &amp; Science Olympiad 2026 and secured
          <strong>${escapeHtml(scoreVal)} / ${escapeHtml(maxMarks)}</strong> marks (<strong>${escapeHtml(pctVal)}%</strong>).
        </p>
        <div class="meta-row">
          <div>Session: 2026</div>
          <div>Roll No: ${escapeHtml(r.rollNumber || "-")}</div>
          <div>NVMSO Examination Cell</div>
        </div>
      </div>
    </body>
    </html>
  `;

  const win = window.open("", "_blank", "width=960,height=680");
  if (!win) {
    window.print();
    return;
  }
  win.document.write(certHtml);
  win.document.close();
  win.focus();
  setTimeout(() => {
    win.print();
    win.close();
  }, 200);
};

window.fetchStudentResult = function () {
  const orgCode = (document.getElementById("res-org-code")?.value || "").trim().toUpperCase();
  const roll = (document.getElementById("res-roll")?.value || "").trim();
  const scorecardBox = document.getElementById("student-scorecard-box");
  const officialSheet = document.getElementById("official-scorecard-sheet");
  const errEl = ensureScorecardErrorContainer();
  const certBtn = document.getElementById("btn-print-certificate");

  if (!orgCode || !roll) {
    alert("Enter School Code and Roll No.");
    return;
  }

  fetch(`${SERVER_URL}/api/student/result`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgCode: orgCode, rollNumber: roll })
  })
    .then(res => res.json())
    .then(data => {
      if (!scorecardBox) return;
      scorecardBox.style.display = "block";
      if (data && data.status === "success" && data.result) {
        lastFetchedResultData = data.result;
        if (errEl) {
          errEl.style.display = "none";
          errEl.textContent = "";
        }
        if (officialSheet) officialSheet.classList.remove("hidden");
        if (certBtn) certBtn.classList.remove("hidden");
        renderSubjectWiseScorecard(data.result);
      } else {
        lastFetchedResultData = null;
        if (officialSheet) officialSheet.classList.add("hidden");
        if (certBtn) certBtn.classList.add("hidden");
        if (errEl) {
          errEl.style.display = "block";
          errEl.textContent = `❌ ${data?.message || "Result not found"}`;
        }
      }
    })
    .catch(() => {
      lastFetchedResultData = null;
      if (scorecardBox) {
        scorecardBox.style.display = "block";
        if (officialSheet) officialSheet.classList.add("hidden");
        if (certBtn) certBtn.classList.add("hidden");
        if (errEl) {
          errEl.style.display = "block";
          errEl.textContent = "❌ Network error while fetching result.";
        }
      }
    });
};

window.handlePaymentModeChange = mode => {
  const onlineSec = document.getElementById("online-payment-section");
  if (onlineSec) {
    onlineSec.style.display = mode === "online" && isOrganizerVerified ? "block" : "none";
  }
};

window.handleClassChange = val => {
  const isSenior = extractClassNumber(val) >= 11;
  const container = document.getElementById("senior-stream-container");
  const streamSelect = document.getElementById("std-stream");
  container?.classList.toggle("hidden", !isSenior);
  document.getElementById("stream-group")?.classList.toggle("hidden", !isSenior);
  if (isSenior && streamSelect) {
    streamSelect.value = "";
  }
};
