const SERVER_URL = "https://nvmso-backend.onrender.com";
const ADMIN_TOKEN_KEY = "nvmso_admin_token";

let cachedQuestionsList = [];
let configuredExamQuestionCount = 30;
let configuredExamDurationMinutes = 30;

const SET_CODES = ["N", "V", "O"];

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

function setSyncStatus(text, color = "#94a3b8") {
  const el = document.getElementById("server-sync-status");
  if (!el) return;
  el.textContent = text ? `• ${text}` : "";
  el.style.color = color;
}

function getAdminHeaders(includeJson = true) {
  const token =
    sessionStorage.getItem(ADMIN_TOKEN_KEY) ||
    localStorage.getItem(ADMIN_TOKEN_KEY) ||
    "";
  const headers = {};
  if (includeJson) headers["Content-Type"] = "application/json";
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
    headers["X-Admin-Token"] = token;
  }
  return headers;
}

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

function inferStreamFromSubject(classVal, subjectVal) {
  const num = parseInt(classVal, 10);
  const subLow = String(subjectVal || "").toLowerCase();
  if (num >= 11 && num <= 12) {
    if (
      ["zoology", "botany", "general science"].some(s => subLow.includes(s)) ||
      subLow.includes("(bio)")
    ) {
      return "biology";
    }
    return "maths";
  }
  return "general";
}

function getQuestionMarks(q) {
  const raw = q?.marks ?? q?.positiveMarks ?? q?.points ?? 1;
  const num = parseFloat(raw);
  return Number.isFinite(num) && num > 0 ? num : 1;
}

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
      const cfgLimit = Number(data.config.totalQuestions || data.config.questionCount || data.config.maxQuestions);
      if (cfgLimit > 0) {
        configuredExamQuestionCount = cfgLimit;
        syncQuestionLimitLabels();
      }
      const cfgMins = Number(data.config.examDurationMinutes || data.config.paperTimeLimit);
      if (cfgMins > 0) {
        configuredExamDurationMinutes = cfgMins;
      }
    }
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => {
  if (typeof syncSubjectOptionsForClass === "function") {
    syncSubjectOptionsForClass("q-class-select", "q-subject-select", false);
    syncSubjectOptionsForClass("filter-q-class", "filter-q-subject", true);
  }
  syncQuestionLimitLabels();
  loadSavedQuestions();
});

window.addNewQuestionToBank = async () => {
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
    document.getElementById("q-subject-select")?.value || "Mathematics"
  ).trim();
  const inferredStream = inferStreamFromSubject(selectedClass, selectedSubject);
  const rawMarks = parseFloat(document.getElementById("q-positive-marks")?.value);
  const cleanMarks = Number.isFinite(rawMarks) && rawMarks > 0 ? rawMarks : 1;
  const rawNeg = parseFloat(document.getElementById("q-negative-marking")?.value);
  const cleanNeg = Number.isFinite(rawNeg) && rawNeg > 0 ? rawNeg : 0;

  const payload = {
    classRange: selectedClass,
    classGroup: selectedClass,
    targetClass: selectedClass,
    subject: selectedSubject,
    stream: inferredStream,
    marks: cleanMarks,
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
      setSyncStatus("Admin session expired", "#f87171");
      alert("❌ Admin authentication required. Please open Central Panel (central.html) and login first.");
      return;
    }

    if (data && data.status === "success") {
      setSyncStatus("Connected", "#4ade80");
      alert("✅ Success: Question element securely published to the master database!");

      const qEl = document.getElementById("q-text");
      const aEl = document.getElementById("q-opt-a");
      const bEl = document.getElementById("q-opt-b");
      const cEl = document.getElementById("q-opt-c");
      const dEl = document.getElementById("q-opt-d");
      if (qEl) qEl.value = "";
      if (aEl) aEl.value = "";
      if (bEl) bEl.value = "";
      if (cEl) cEl.value = "";
      if (dEl) dEl.value = "";
      if (qEl) qEl.focus();

      const filterClsEl = document.getElementById("filter-q-class");
      if (filterClsEl) {
        filterClsEl.value = selectedClass;
        if (typeof syncSubjectOptionsForClass === "function") {
          syncSubjectOptionsForClass("filter-q-class", "filter-q-subject", true);
        }
      }
      const filterSubEl = document.getElementById("filter-q-subject");
      if (filterSubEl && Array.from(filterSubEl.options).some(o => o.value === selectedSubject)) {
        filterSubEl.value = selectedSubject;
      }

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
  const raw = String(q.classGroup || q.classRange || q.targetClass || q.studentClass || q.class || "").trim();
  const digits = raw.replace(/\D/g, "");
  return digits || raw;
}

function getFilteredQuestionsList() {
  const classFilterVal = String(document.getElementById("filter-q-class")?.value || "ALL").trim();
  const subjectFilterVal = String(document.getElementById("filter-q-subject")?.value || "ALL")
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
    container.innerHTML = `<p style="color: #64748b; font-size: 13px; text-align: center;">No questions found for this class selection.</p>`;
    return;
  }

  container.innerHTML = "";
  listToShow.forEach((q, idx) => {
    const clsLabel = normalizeClassKey(q) ? `Class ${normalizeClassKey(q)}` : "N/A";
    const subLabel = q.subject || "General";
    const rawId = String(q.id || q.questionId || q._id || "");
    const safeJsId = escapeJsSingle(rawId);
    const qBody = q.questionText || q.question || "";
    const qAns = q.correctOption || q.answer || "A";
    const qMarks = getQuestionMarks(q);
    const qNeg = q.negativeMarking || 0;
    const optA = q.optionA ?? q.options?.A ?? "";
    const optB = q.optionB ?? q.options?.B ?? "";
    const optC = q.optionC ?? q.options?.C ?? "";
    const optD = q.optionD ?? q.options?.D ?? "";

    container.innerHTML += `
      <div style="background:#020617; border:1px solid #1e293b; padding:12px; border-radius:8px; margin-bottom:10px; font-size:12px; position:relative;">
        <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:6px; color:#38bdf8; margin-bottom:4px;">
          <strong>#${idx + 1} | ${escapeHtml(clsLabel)} — ${escapeHtml(subLabel)}</strong>
          <div>
            <span style="color:#4ade80; font-weight:bold; margin-right:8px;">+${escapeHtml(qMarks)} Marks</span>
            <span style="color:#f87171; margin-right:10px;">Neg: -${escapeHtml(qNeg)}</span>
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

function getDeterministicShuffleOrder(length, setSlot, saltSeed) {
  const indices = Array.from({ length }, (_, i) => i);
  if (length <= 1) return indices;

  let seed = (setSlot * 2654435761 + saltSeed * 977 + 131) >>> 0;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = indices[i];
    indices[i] = indices[j];
    indices[j] = tmp;
  }
  return indices;
}

function getQuestionsForStudentClassAndStream(classKey, streamVal, subjectFilterVal) {
  const clsNum = parseInt(classKey, 10);
  const streamLow = String(streamVal || "").trim().toLowerCase();

  return cachedQuestionsList.filter(q => {
    const qClsKey = normalizeClassKey(q);
    if (String(qClsKey) !== String(classKey)) {
      return false;
    }

    if (clsNum >= 11 && clsNum <= 12 && streamLow) {
      const qStream = String(q.stream || inferStreamFromSubject(qClsKey, q.subject || ""))
        .trim()
        .toLowerCase();
      if (streamLow.includes("bio") && qStream !== "biology") return false;
      if (streamLow.includes("math") && qStream !== "maths") return false;
    }

    if (subjectFilterVal && subjectFilterVal !== "ALL") {
      const qSub = String(q.subject || "").trim().toLowerCase();
      if (qSub !== subjectFilterVal.toLowerCase()) return false;
    }

    return true;
  });
}

function buildSubjectContinuedShuffledQuestions(questionsForClass, setSlot, limit) {
  const subjectOrderList = [];
  const groupedBySubject = new Map();

  questionsForClass.forEach(q => {
    const subName = String(q.subject || "General").trim() || "General";
    if (!groupedBySubject.has(subName)) {
      groupedBySubject.set(subName, []);
      subjectOrderList.push(subName);
    }
    groupedBySubject.get(subName).push(q);
  });

  const combined = [];
  subjectOrderList.forEach((subName, sIdx) => {
    const subItems = groupedBySubject.get(subName) || [];
    const order = getDeterministicShuffleOrder(subItems.length, setSlot, sIdx + 1);
    order.forEach(idx => {
      combined.push(subItems[idx]);
    });
  });

  return combined.slice(0, limit);
}

function buildSingleWatermarkMarkup() {
  return `<div class="nvmso-center-watermark">NVMSO</div>`;
}

function isOmrAllowedForClass(classKey) {
  const num = parseInt(classKey, 10);
  if (Number.isFinite(num) && (num === 1 || num === 2)) {
    return false;
  }
  return true;
}

function buildRulesFirstPageMarkup(classTitle, coordCode, schoolName, setLetter, setCopyNum, totalQuestionsCount, totalMarks) {
  const hasOmr = isOmrAllowedForClass(classTitle.replace(/\D/g, ""));
  return `
    <div class="nvmso-single-page rules-instruction-page">
      ${buildSingleWatermarkMarkup()}
      <div class="nvmso-page-content">
        <div style="text-align: center; border-bottom: 2.5px solid #000; padding-bottom: 12px; margin-bottom: 16px;">
          <h1 style="margin: 0; font-size: 22px; font-weight: 900; letter-spacing: 0.4px; text-transform: uppercase;">
            Narmada Valley Maths and Science Olympiad
          </h1>
          <div style="margin-top: 8px; display: flex; justify-content: center; align-items: center; gap: 18px; flex-wrap: wrap;">
            <span style="font-size: 20px; font-weight: 900; border: 2px solid #000; padding: 3px 14px; border-radius: 6px; letter-spacing: 1px;">
              CODE: ${escapeHtml(coordCode)}
            </span>
            <span style="font-size: 20px; font-weight: 900; border: 2px solid #000; padding: 3px 14px; border-radius: 6px; background: #f1f5f9;">
              SET: ${escapeHtml(setLetter)}
            </span>
          </div>
          <div style="font-size: 12.5px; margin-top: 8px; font-weight: 700;">
            ${escapeHtml(schoolName)} | <strong>${escapeHtml(classTitle)}</strong> | Copy #${setCopyNum} | Total Questions: <strong>${totalQuestionsCount}</strong> | Max Marks: <strong>${escapeHtml(totalMarks)}</strong> | Time: <strong>${configuredExamDurationMinutes} Mins</strong>
          </div>
        </div>

        <div style="border: 1.5px solid #000; border-radius: 6px; padding: 10px 14px; margin-bottom: 16px; display: grid; grid-template-columns: 1fr 1fr; gap: 10px 20px; font-size: 13px; font-weight: 700;">
          <div>Student Name: ________________________________</div>
          <div>Roll Number: _________________________________</div>
          <div>Class &amp; Section: _____________________________</div>
          <div>Candidate Signature: __________________________</div>
        </div>

        <div style="border: 2px solid #000; border-radius: 8px; padding: 16px 18px; background: rgba(255,255,255,0.92);">
          <h3 style="margin: 0 0 10px 0; text-align: center; font-size: 16px; text-decoration: underline;">
            परीक्षा के महत्वपूर्ण नियम एवं शर्तें (EXAM RULES &amp; INSTRUCTIONS)
          </h3>
          <ol style="margin: 0; padding-left: 20px; font-size: 13px; line-height: 1.75; font-weight: 600;">
            <li>परीक्षा प्रारंभ होने से पहले प्रश्न-पत्र की सील या पृष्ठ न खोलें। निरीक्षक (Invigilator) के निर्देश पर ही प्रश्न-पत्र खोलें।</li>
            <li>अपने प्रश्न-पत्र का <strong>Set Code (${escapeHtml(setLetter)})</strong> एवं <strong>Coordinator Code (${escapeHtml(coordCode)})</strong> ओ.एम.आर. शीट पर सही-सही जांच लें।</li>
            <li>${hasOmr
              ? "सभी उत्तर अगले पृष्ठ पर दी गई <strong>OMR SHEET</strong> में केवल नीले या काले बॉल-पॉइंट पेन (Blue/Black Ball Pen) से गोले को पूरा काला करके भरें।"
              : "कक्षा 1 एवं 2 के विद्यार्थियों के लिए ओ.एम.आर. शीट नहीं है; सही विकल्प पर प्रश्न-पत्र में ही स्पष्ट निशान लगाएं।"}</li>
            <li>एक प्रश्न के लिए केवल एक ही गोला भरें। एक से अधिक गोले भरने या काट-छांट (Whitener/Eraser) करने पर उत्तर अमान्य माना जाएगा।</li>
            <li>सभी विषयों के प्रश्न क्रमवार दिए गए हैं। प्रत्येक प्रश्न के सामने उसके निर्धारित अंक (+Marks एवं यदि लागू हो तो -Negative Marks) अंकित हैं।</li>
            <li>परीक्षा कक्ष में मोबाइल फोन, कैलकुलेटर, स्मार्ट वॉच या किसी भी प्रकार की अनुचित सामग्री पूर्णतः वर्जित है।</li>
            <li>परीक्षा समाप्त होने पर OMR Sheet को बाईं ओर दी गई डॉटेड लाइन (<strong>Side Se Faadein</strong>) से सावधानीपूर्वक फाड़कर कक्ष निरीक्षक / NVMSO को जमा करें।</li>
          </ol>
        </div>
      </div>
    </div>
  `;
}

function buildSeparateOmrPageMarkup(questionCount, classTitle, coordCode, setLetter) {
  const rows = Array.from({ length: questionCount }, (_, i) => `
    <div class="omr-row">
      <span>Q${i + 1}</span>
      <span class="omr-bubbles">
        <span class="omr-bubble">A</span>
        <span class="omr-bubble">B</span>
        <span class="omr-bubble">C</span>
        <span class="omr-bubble">D</span>
      </span>
    </div>
  `).join("");

  return `
    <div class="nvmso-single-page omr-sheet-page">
      ${buildSingleWatermarkMarkup()}
      <div class="nvmso-page-content omr-tear-wrapper">
        <div class="omr-tear-strip">
          ✂️ SIDE SE FAADEIN — NVMSO KO SUBMIT KAREIN (TEAR FROM HERE &amp; SUBMIT TO NVMSO)
        </div>
        <div class="omr-main-body">
          <div style="text-align: center; border-bottom: 2.5px solid #000; padding-bottom: 10px; margin-bottom: 12px;">
            <h1 style="margin: 0; font-size: 22px; font-weight: 900; letter-spacing: 1px;">NVMSO-2026</h1>
            <div style="font-size: 13px; font-weight: 800; margin-top: 2px;">OMR ANSWER SHEET</div>
            <div style="margin-top: 6px; display: flex; justify-content: center; align-items: center; gap: 16px; flex-wrap: wrap;">
              <span style="font-size: 19px; font-weight: 900; border: 2px solid #000; padding: 2px 14px; border-radius: 6px;">
                CODE: ${escapeHtml(coordCode)}
              </span>
              <span style="font-size: 19px; font-weight: 900; border: 2px solid #000; padding: 2px 14px; border-radius: 6px; background: #f1f5f9;">
                SET: ${escapeHtml(setLetter)}
              </span>
              <span style="font-size: 14px; font-weight: 800;">
                ${escapeHtml(classTitle)}
              </span>
            </div>
          </div>

          <div style="border: 1.5px solid #000; border-radius: 6px; padding: 10px 12px; margin-bottom: 10px; display: grid; grid-template-columns: 1fr 1fr; gap: 10px 16px; font-size: 13px; font-weight: 700; background: rgba(255,255,255,0.95);">
            <div>Student Name: _____________________________</div>
            <div>Roll No: __________________________________</div>
            <div>Student Sign: _____________________________</div>
            <div>Invigilator Sign: _________________________</div>
          </div>

          <div style="font-size: 11.5px; font-weight: 700; margin-bottom: 6px;">
            नोट: बाईं तरफ़ दी गई डॉटेड लाइन (Side Se Faadein) से OMR शीट फाड़कर NVMSO को जमा करें।
          </div>

          <div class="omr-box">
            <div class="omr-grid">${rows}</div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function buildQuestionPaperPageMarkup(paperQuestions, classTitle, coordCode, setLetter, setCopyNum) {
  const totalMarks = paperQuestions.reduce((sum, q) => sum + getQuestionMarks(q), 0);

  const questionsHtml = paperQuestions
    .map((q, index) => {
      const qBody = q.questionText || q.question || "";
      const qMarks = getQuestionMarks(q);
      const qNeg = q.negativeMarking || 0;
      const optA = q.optionA ?? q.options?.A ?? "";
      const optB = q.optionB ?? q.options?.B ?? "";
      const optC = q.optionC ?? q.options?.C ?? "";
      const optD = q.optionD ?? q.options?.D ?? "";

      return `
      <div style="margin-bottom: 13px; page-break-inside: avoid; break-inside: avoid;">
        <div style="font-weight: 700; margin-bottom: 4px; font-size: 13px;">
          Q${index + 1}. ${escapeHtml(qBody)}
          <span style="font-size: 11px; font-weight: 600; color: #334155;">[+${escapeHtml(qMarks)}M${qNeg > 0 ? `, -${escapeHtml(qNeg)}M` : ""}]</span>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 4px 16px; padding-left: 14px; font-size: 12.5px;">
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
    <div class="nvmso-single-page question-paper-page">
      ${buildSingleWatermarkMarkup()}
      <div class="nvmso-page-content">
        <div style="text-align: center; border-bottom: 2.5px solid #000; padding-bottom: 10px; margin-bottom: 14px;">
          <h2 style="margin: 0; font-size: 20px; font-weight: 900; text-transform: uppercase;">
            Narmada Valley Maths and Science Olympiad
          </h2>
          <div style="margin-top: 6px; display: flex; justify-content: center; align-items: center; gap: 16px; flex-wrap: wrap;">
            <span style="font-size: 18px; font-weight: 900; border: 2px solid #000; padding: 2px 12px; border-radius: 6px;">
              CODE: ${escapeHtml(coordCode)}
            </span>
            <span style="font-size: 18px; font-weight: 900; border: 2px solid #000; padding: 2px 12px; border-radius: 6px; background: #f1f5f9;">
              SET: ${escapeHtml(setLetter)}
            </span>
            <span style="font-size: 13px; font-weight: 800;">
              ${escapeHtml(classTitle)} | Copy #${setCopyNum} | Questions: ${paperQuestions.length} | Max Marks: ${escapeHtml(totalMarks)}
            </span>
          </div>
        </div>
        ${questionsHtml}
      </div>
    </div>
  `;
}

function buildCompleteStudentBundleMarkup(classKey, streamVal, subjectFilterVal, limit, coordCode, schoolName, setCopyNum) {
  const classQuestions = getQuestionsForStudentClassAndStream(classKey, streamVal, subjectFilterVal);
  if (!classQuestions.length) return "";

  const slotIndex = (setCopyNum - 1) % 3;
  const setLetter = SET_CODES[slotIndex];
  const paperQuestions = buildSubjectContinuedShuffledQuestions(classQuestions, slotIndex + 1, limit);
  if (!paperQuestions.length) return "";

  const totalMarks = paperQuestions.reduce((sum, q) => sum + getQuestionMarks(q), 0);
  const classTitle = classKey ? `Class ${classKey}` : "General Class";

  const page1Rules = buildRulesFirstPageMarkup(
    classTitle,
    coordCode,
    schoolName,
    setLetter,
    setCopyNum,
    paperQuestions.length,
    totalMarks
  );

  const page2Omr = isOmrAllowedForClass(classKey)
    ? buildSeparateOmrPageMarkup(paperQuestions.length, classTitle, coordCode, setLetter)
    : "";

  const page3Questions = buildQuestionPaperPageMarkup(
    paperQuestions,
    classTitle,
    coordCode,
    setLetter,
    setCopyNum
  );

  return page1Rules + page2Omr + page3Questions;
}

window.printExamQuestionPaper = async function () {
  const coordCode = String(document.getElementById("coordinator-code-input")?.value || "")
    .trim()
    .toUpperCase();

  if (!coordCode) {
    alert("❌ Paper print karne ke liye pehle Registered Coordinator Code (jaise NVMS911) daalein!");
    document.getElementById("coordinator-code-input")?.focus();
    return;
  }

  const classFilterVal = String(document.getElementById("filter-q-class")?.value || "ALL").trim();
  const subjectFilterVal = String(document.getElementById("filter-q-subject")?.value || "ALL").trim();
  const limit = Math.max(1, parseInt(configuredExamQuestionCount, 10) || 30);

  const printBtn = document.getElementById("print-paper-btn");
  const prevBtnHtml = printBtn ? printBtn.innerHTML : "";
  if (printBtn) {
    printBtn.disabled = true;
    printBtn.textContent = "Verifying Coordinator & Students...";
  }

  try {
    const res = await fetchWithRetry(
      `${SERVER_URL}/api/admin/all_data`,
      {
        method: "POST",
        headers: getAdminHeaders(true),
        body: JSON.stringify({})
      },
      2,
      2500
    );

    if (res.status === 401) {
      alert("❌ Admin session required. Please login in Central Panel (central.html) first.");
      return;
    }

    const data = await res.json().catch(() => ({}));
    if (data.status !== "success") {
      alert("❌ Unable to verify coordinator data: " + (data.message || "Server error"));
      return;
    }

    const organizers = Array.isArray(data.organizers) ? data.organizers : [];
    const students = Array.isArray(data.students) ? data.students : [];

    const matchedOrg = organizers.find(
      o => String(o.code || o.orgCode || "").trim().toUpperCase() === coordCode
    );

    if (!matchedOrg) {
      alert(`❌ Invalid Code: "${coordCode}" kisi bhi registered coordinator ka code nahi hai!`);
      return;
    }

    const orgExamMode = String(matchedOrg.examMode || "").trim().toLowerCase();
    if (orgExamMode !== "offline") {
      alert(
        `🚫 Print Blocked: Coordinator "${coordCode}" (${matchedOrg.schoolName || ""}) ka exam mode "${orgExamMode || "NOT SET"}" hai. Paper print sirf OFFLINE mode wale coordinator ke liye hi hoga!`
      );
      return;
    }

    let orgStudents = students.filter(
      s => String(s.orgCode || s.schoolCode || "").trim().toUpperCase() === coordCode
    );

    if (classFilterVal !== "ALL") {
      orgStudents = orgStudents.filter(s => {
        const sCls = String(s.studentClass || s.class || "").replace(/\D/g, "");
        return sCls === classFilterVal;
      });
    }

    if (!orgStudents.length) {
      alert(`⚠️ Coordinator "${coordCode}" ke liye koi registered student nahi mila!`);
      return;
    }

    orgStudents.sort((a, b) => {
      const ca = parseInt(String(a.studentClass || "0").replace(/\D/g, ""), 10) || 0;
      const cb = parseInt(String(b.studentClass || "0").replace(/\D/g, ""), 10) || 0;
      if (ca !== cb) return ca - cb;
      const ra = parseInt(String(a.rollNumber || "0").replace(/\D/g, ""), 10) || 0;
      const rb = parseInt(String(b.rollNumber || "0").replace(/\D/g, ""), 10) || 0;
      return ra - rb;
    });

    const schoolName = matchedOrg.schoolName || coordCode;
    let paperMarkup = "";
    let generatedSetsCount = 0;

    orgStudents.forEach((st, idx) => {
      const stClassKey = String(st.studentClass || st.class || "").replace(/\D/g, "");
      const stStream = String(st.stream || st.subject || "").trim();
      const setCopyNum = idx + 1;
      const bundleHtml = buildCompleteStudentBundleMarkup(
        stClassKey,
        stStream,
        subjectFilterVal,
        limit,
        coordCode,
        schoolName,
        setCopyNum
      );
      if (bundleHtml) {
        paperMarkup += bundleHtml;
        generatedSetsCount += 1;
      }
    });

    if (!paperMarkup) {
      alert(`⚠️ Coordinator "${coordCode}" ke students ki class ke liye Question Bank mein questions available nahi hain!`);
      return;
    }

    const summaryEl = document.getElementById("print-preview-summary");
    if (summaryEl) {
      summaryEl.textContent = `📄 Code: ${coordCode} (${schoolName}) | Total Students: ${orgStudents.length} | Generated Sets (N / V / O): ${generatedSetsCount}`;
    }

    const sheetEl = document.getElementById("printable-paper-sheet");
    const overlayEl = document.getElementById("print-preview-overlay");
    const previewBodyEl = document.getElementById("print-preview-body");

    if (sheetEl) sheetEl.innerHTML = paperMarkup;
    if (previewBodyEl) previewBodyEl.innerHTML = paperMarkup;
    if (overlayEl) overlayEl.style.display = "block";

    setTimeout(() => {
      try {
        window.print();
      } catch (e) {}
    }, 150);
  } catch (err) {
    alert("❌ Network error while verifying coordinator code and student count.");
  } finally {
    if (printBtn) {
      printBtn.disabled = false;
      printBtn.innerHTML = prevBtnHtml;
    }
  }
};

async function loadSavedQuestions() {
  setSyncStatus("Syncing...", "#facc15");
  await fetchConfiguredQuestionLimit();
  try {
    const res = await fetchWithRetry(
      `${SERVER_URL}/api/questions`,
      {
        method: "GET",
        headers: getAdminHeaders(false)
      },
      2,
      2500
    );
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      cachedQuestionsList = [];
      setSyncStatus("Admin session expired", "#f87171");
      const container = document.getElementById("saved-questions-container");
      if (container) {
        container.innerHTML = `<p style="color: #f87171; font-size: 13px; text-align: center;">🔒 Admin session required. Please login in Central Panel (central.html) first.</p>`;
      }
      return;
    }
    if (data && data.status === "success" && Array.isArray(data.questions)) {
      cachedQuestionsList = data.questions;
      setSyncStatus(`Connected (${cachedQuestionsList.length})`, "#4ade80");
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
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      alert("❌ Admin authentication required. Login in Central Panel first.");
      return;
    }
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
