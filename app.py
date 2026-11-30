import os
import json
import hmac
import time
import base64
import hashlib
import random
from collections import defaultdict, deque
import requests
from flask import Flask, request, jsonify
from flask_cors import CORS
from werkzeug.security import generate_password_hash, check_password_hash
import firebase_admin
from firebase_admin import credentials, firestore

app = Flask(__name__)

ALLOWED_ORIGINS_ENV = os.environ.get("ALLOWED_ORIGINS", "*").strip()
if not ALLOWED_ORIGINS_ENV or ALLOWED_ORIGINS_ENV == "*":
    allowed_origins = "*"
else:
    allowed_origins = [o.strip() for o in ALLOWED_ORIGINS_ENV.split(",") if o.strip()]

CORS(
    app,
    resources={
        r"/api/*": {
            "origins": allowed_origins,
            "allow_headers": ["Content-Type", "Authorization", "X-Admin-Token", "X-Org-Token", "X-Student-Token"],
            "methods": ["GET", "POST", "OPTIONS"],
        }
    },
)

# ==========================================================================
# CLOUD FIREBASE DATABASE INITIALIZATION GRID
# ==========================================================================
db = None
_DB_INIT_ERROR = ""
try:
    if not firebase_admin._apps:
        firebase_key_json = os.environ.get("FIREBASE_CONFIG_JSON")
        if not firebase_key_json:
            if os.path.exists("serviceAccountKey.json"):
                cred = credentials.Certificate("serviceAccountKey.json")
                firebase_admin.initialize_app(cred)
            else:
                raise ValueError("CRITICAL: FIREBASE_CONFIG_JSON environment variable or serviceAccountKey.json is missing!")
        else:
            cred_dict = json.loads(firebase_key_json)
            cred = credentials.Certificate(cred_dict)
            firebase_admin.initialize_app(cred)
    db = firestore.client()
except Exception as e:
    _DB_INIT_ERROR = str(e)
    print(f"❌ Critical Core Setup Exception Tracker: {_DB_INIT_ERROR}")

GOOGLE_SHEET_WEBHOOK_URL = os.environ.get("GOOGLE_SHEETS_WEBHOOK_URL", "").strip()
ADMIN_SECRET_KEY = os.environ.get("ADMIN_SECRET_KEY", "").strip()
_EPHEMERAL_FALLBACK_SECRET = os.urandom(32)

# ==========================================================================
# CRYPTOGRAPHIC TOKEN & RATE LIMITING ENGINE
# ==========================================================================
_RATE_BUCKETS = defaultdict(deque)


def _json_body() -> dict:
    body = request.get_json(silent=True)
    return body if isinstance(body, dict) else {}


def _ensure_db():
    if db is None:
        raise RuntimeError(_DB_INIT_ERROR or "Database connection is not initialized.")


def _get_client_ip() -> str:
    xff = request.headers.get("X-Forwarded-For", "").strip()
    if xff:
        return xff.split(",")[0].strip()
    return request.remote_addr or "unknown"


def _rate_limited(bucket_key: str, max_requests: int, window_seconds: int) -> bool:
    now = time.time()
    q = _RATE_BUCKETS[bucket_key]
    while q and (now - q[0]) > window_seconds:
        q.popleft()
    if len(q) >= max_requests:
        return True
    q.append(now)
    return False


def _get_signing_secret() -> bytes:
    if ADMIN_SECRET_KEY:
        return ADMIN_SECRET_KEY.encode("utf-8")
    fb_env = os.environ.get("FIREBASE_CONFIG_JSON", "").strip()
    if fb_env:
        return hashlib.sha256(fb_env.encode("utf-8")).digest()
    if os.path.exists("serviceAccountKey.json"):
        with open("serviceAccountKey.json", "rb") as f:
            return hashlib.sha256(f.read()).digest()
    return _EPHEMERAL_FALLBACK_SECRET


def _create_signed_token(payload_dict: dict, ttl_seconds: int = 28800) -> str:
    body = {
        **payload_dict,
        "iat": int(time.time()),
        "exp": int(time.time()) + ttl_seconds,
    }
    raw_json = json.dumps(body, separators=(",", ":"), sort_keys=True).encode("utf-8")
    b64_payload = base64.urlsafe_b64encode(raw_json).decode("utf-8").rstrip("=")
    sig = hmac.new(_get_signing_secret(), b64_payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{b64_payload}.{sig}"


def _verify_signed_token(token: str):
    if not token or "." not in token:
        return None
    parts = token.strip().split(".", 1)
    b64_payload, sig = parts[0], parts[1]
    try:
        expected_sig = hmac.new(_get_signing_secret(), b64_payload.encode("utf-8"), hashlib.sha256).hexdigest()
    except Exception:
        return None
    if not hmac.compare_digest(sig, expected_sig):
        return None
    padded = b64_payload + "=" * (-len(b64_payload) % 4)
    try:
        payload = json.loads(base64.urlsafe_b64decode(padded.encode("utf-8")).decode("utf-8"))
    except Exception:
        return None
    if int(payload.get("exp", 0)) < int(time.time()):
        return None
    return payload


def _extract_bearer_token() -> str:
    auth_header = request.headers.get("Authorization", "").strip()
    if auth_header.lower().startswith("bearer "):
        return auth_header[7:].strip()
    return ""


def _require_admin():
    token = _extract_bearer_token() or request.headers.get("X-Admin-Token", "").strip()
    payload = _verify_signed_token(token)
    if not payload or payload.get("role") != "admin":
        return None
    return payload


def _require_organizer(requested_org_code: str = ""):
    token = _extract_bearer_token() or request.headers.get("X-Org-Token", "").strip()
    payload = _verify_signed_token(token)
    if not payload or payload.get("role") != "organizer":
        return None
    token_org = str(payload.get("orgCode", "")).strip().upper()
    if not token_org:
        return None
    if requested_org_code and str(requested_org_code).strip().upper() != token_org:
        return None
    return token_org


def _require_student(requested_student_id: str = ""):
    token = _extract_bearer_token() or request.headers.get("X-Student-Token", "").strip()
    body = _json_body()
    if not token and request.method == "POST":
        token = str(body.get("sessionToken") or "").strip()
    payload = _verify_signed_token(token)
    if not payload or payload.get("role") != "student":
        return None
    token_sid = str(payload.get("studentId", "")).strip()
    if not token_sid:
        return None
    if requested_student_id and str(requested_student_id).strip() != token_sid:
        return None
    return token_sid


def _verify_secret_value(plain_val: str, stored_val: str) -> bool:
    if not plain_val or not stored_val:
        return False
    if stored_val.startswith("scrypt:") or stored_val.startswith("pbkdf2:"):
        return check_password_hash(stored_val, plain_val)
    return hmac.compare_digest(plain_val, stored_val)


def _parse_bool_flag(val):
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    if isinstance(val, str):
        low = val.strip().lower()
        if low in ("true", "1", "yes", "approved", "checked"):
            return True
        if low in ("false", "0", "no", "pending", "unchecked", ""):
            return False
    return None


def _normalize_exam_mode(val) -> str:
    low = str(val or "").strip().lower()
    if low in ("online", "offline"):
        return low
    return ""


def _to_title_case_name(name_str) -> str:
    cleaned = " ".join(str(name_str or "").strip().split())
    if not cleaned:
        return ""
    return " ".join(word.capitalize() for word in cleaned.split(" "))


def _clean_number(val, fallback: float = 0.0):
    try:
        num = float(val)
        if num != num:
            return fallback
        if num.is_integer():
            return int(num)
        return round(num, 2)
    except Exception:
        return fallback


def _get_question_positive_marks(q_data: dict) -> float:
    raw = q_data.get("marks")
    if raw is None or raw == "":
        raw = q_data.get("positiveMarks")
    if raw is None or raw == "":
        raw = q_data.get("points")
    if raw is None or raw == "":
        return 1.0
    try:
        val = float(raw)
        if val != val or val <= 0:
            return 1.0
        return min(100.0, val)
    except Exception:
        return 1.0


@app.after_request
def apply_security_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return response


def backup_data_to_sheets(payload_type, data_body):
    if GOOGLE_SHEET_WEBHOOK_URL:
        try:
            requests.post(GOOGLE_SHEET_WEBHOOK_URL, json={"type": payload_type, "data": data_body}, timeout=4)
        except Exception:
            pass


def format_school_name(name_str):
    if not name_str:
        return "NVMSO Associated School"
    return " ".join([word.capitalize() for word in name_str.split()])


SENIOR_MATHS_SUBJECTS = {
    "mathematics",
    "physics",
    "chemistry",
    "reasoning",
}

SENIOR_BIO_SUBJECTS = {
    "zoology",
    "botany",
    "chemistry",
    "general science",
}


def _normalize_subject_name(sub_str: str) -> str:
    s = str(sub_str or "").strip().lower()
    if s in ("math", "maths"):
        return "mathematics"
    if s in ("gk", "general knowledge"):
        return "general knowledge"
    if s in ("chemistry (maths)", "chemistry (bio)"):
        return "chemistry"
    return s


def _display_subject_name(sub_str: str) -> str:
    raw = " ".join(str(sub_str or "").strip().split())
    low = raw.lower()
    if not raw:
        return "General"
    if low in ("math", "maths", "mathematics"):
        return "Mathematics"
    if low in ("gk", "general knowledge"):
        return "General Knowledge"
    if low in ("chemistry (maths)", "chemistry (bio)", "chemistry"):
        return "Chemistry"
    return " ".join(part.capitalize() for part in raw.split(" "))


def _resolve_student_bucket(student_class_str, stream_str="", subject_str=""):
    cls_clean = "".join(ch for ch in str(student_class_str or "") if ch.isdigit())
    cls_num = int(cls_clean) if cls_clean else 0
    stream_low = str(stream_str or "").strip().lower()
    sub_norm = _normalize_subject_name(subject_str)

    if 1 <= cls_num <= 10:
        return f"class-{cls_num}", ""

    if 11 <= cls_num <= 12:
        if "math" in stream_low or stream_low in ("m", "pcm") or sub_norm in ("mathematics", "physics"):
            return f"class-{cls_num}-maths", "maths"
        if any(k in stream_low for k in ("bio", "zoology", "botany", "pcb")) or sub_norm in ("zoology", "botany", "general science"):
            return f"class-{cls_num}-biology", "biology"
        if "sci" in stream_low or stream_low == "s":
            return f"class-{cls_num}-maths", "maths"
        return f"class-{cls_num}", ""

    return "", ""


def _resolve_question_bucket(q_data):
    grp = str(q_data.get("classGroup") or q_data.get("classRange") or q_data.get("targetClass") or "").strip().lower()
    sub_raw = str(q_data.get("subject") or "").strip().lower()
    stream_raw = str(q_data.get("stream") or "").strip().lower()
    sub_norm = _normalize_subject_name(sub_raw)

    cls_clean = "".join(ch for ch in grp if ch.isdigit())
    cls_num = int(cls_clean) if cls_clean else 0

    if 1 <= cls_num <= 10:
        return f"class-{cls_num}", sub_norm

    if 11 <= cls_num <= 12:
        if any(k in stream_raw for k in ("bio", "zoology", "botany", "pcb")) or "(bio)" in sub_raw or sub_norm in ("zoology", "botany", "general science"):
            return f"class-{cls_num}-biology", sub_norm
        if any(k in stream_raw for k in ("math", "pcm")) or "(maths)" in sub_raw or sub_norm in ("mathematics", "physics"):
            return f"class-{cls_num}-maths", sub_norm
        return f"class-{cls_num}", sub_norm

    if grp in ("3-5", "3rd to 5th") or ("3" in grp and "5" in grp):
        return "3-5", sub_norm
    if grp in ("6-8", "6th to 8th") or ("6" in grp and "8" in grp):
        return "6-8", sub_norm
    if grp in ("9-10", "9th to 10th") or ("9" in grp and "10" in grp):
        return "9-10", sub_norm
    if "11" in grp or "12" in grp:
        if "bio" in stream_raw or "zoology" in sub_norm or "botany" in sub_norm:
            return "11-12-biology", sub_norm
        return "11-12-maths", sub_norm

    return "", sub_norm


def _filter_questions_for_student(questions_list, student_data):
    raw_cls = student_data.get("studentClass") or student_data.get("class") or ""
    raw_stream = student_data.get("stream") or ""
    raw_sub = student_data.get("subject") or ""
    st_bucket, _ = _resolve_student_bucket(raw_cls, raw_stream, raw_sub)
    if not st_bucket:
        return []

    cls_clean = "".join(ch for ch in str(raw_cls) if ch.isdigit())
    cls_num = int(cls_clean) if cls_clean else 0
    desired_sub = _normalize_subject_name(raw_sub) if raw_sub and _normalize_subject_name(raw_sub) not in ("maths", "mathematics", "biology", "science") else ""

    filtered = []
    for q in questions_list:
        q_bucket, q_sub = _resolve_question_bucket(q)
        q_cls_digits = "".join(ch for ch in str(q.get("classGroup") or q.get("classRange") or q.get("targetClass") or "") if ch.isdigit())
        q_cls_num = int(q_cls_digits) if q_cls_digits else 0

        if 1 <= cls_num <= 10:
            if q_bucket == f"class-{cls_num}" or (q_cls_num == cls_num):
                if not desired_sub or q_sub == desired_sub:
                    filtered.append(q)
        elif 11 <= cls_num <= 12:
            if st_bucket.endswith("-maths"):
                valid_bucket = q_bucket in (f"class-{cls_num}-maths", f"class-{cls_num}", "11-12-maths")
                if valid_bucket and (not q_sub or q_sub in SENIOR_MATHS_SUBJECTS):
                    if not desired_sub or q_sub == desired_sub:
                        filtered.append(q)
            elif st_bucket.endswith("-biology"):
                valid_bucket = q_bucket in (f"class-{cls_num}-biology", f"class-{cls_num}", "11-12-biology")
                if valid_bucket and (not q_sub or q_sub in SENIOR_BIO_SUBJECTS):
                    if not desired_sub or q_sub == desired_sub:
                        filtered.append(q)
            else:
                if q_cls_num == cls_num:
                    filtered.append(q)
    return filtered


def _build_student_answer_sheet_data(s_data: dict, all_questions_list: list, default_q_limit: int = 30):
    submitted_answers = s_data.get("submittedAnswers")
    answers_map = submitted_answers if isinstance(submitted_answers, dict) else {}

    matched = _filter_questions_for_student(all_questions_list, s_data)
    q_pool = matched if matched else all_questions_list
    selected_q = q_pool[: max(1, min(300, int(default_q_limit or 30)))]

    paper_items = []
    responses_list = []

    for idx, q in enumerate(selected_q, start=1):
        q_id = str(q.get("id") or f"Q{idx}")
        q_text = str(q.get("question") or q.get("questionText") or f"Question {idx}").strip()
        opt_a = str(q.get("optionA") or "").strip()
        opt_b = str(q.get("optionB") or "").strip()
        opt_c = str(q.get("optionC") or "").strip()
        opt_d = str(q.get("optionD") or "").strip()
        correct_opt = str(q.get("correctOption") or q.get("answer") or "").strip().upper()
        clicked_opt = str(answers_map.get(q_id) or "").strip().upper()
        pos_marks = _clean_number(_get_question_positive_marks(q), 1.0)

        responses_list.append(clicked_opt)
        paper_items.append({
            "qNo": idx,
            "id": q_id,
            "question": q_text,
            "questionText": q_text,
            "subject": _display_subject_name(q.get("subject") or "General"),
            "marks": pos_marks,
            "options": {
                "A": opt_a,
                "B": opt_b,
                "C": opt_c,
                "D": opt_d,
            },
            "optionA": opt_a,
            "optionB": opt_b,
            "optionC": opt_c,
            "optionD": opt_d,
            "correctOption": correct_opt,
            "clickedOption": clicked_opt,
            "isCorrect": bool(clicked_opt and correct_opt and clicked_opt == correct_opt),
        })

    return paper_items, answers_map, responses_list


def _compute_subject_breakdown(eval_questions: list, answers_map: dict):
    grouped = {}
    ordered_keys = []

    for q in eval_questions:
        q_id = str(q.get("id") or "")
        raw_sub = q.get("subject") or "General"
        disp_sub = _display_subject_name(raw_sub)
        key = disp_sub.lower()
        q_pos_marks = _get_question_positive_marks(q)

        if key not in grouped:
            grouped[key] = {
                "subject": disp_sub,
                "totalQuestions": 0,
                "correct": 0,
                "incorrect": 0,
                "right": 0,
                "wrong": 0,
                "obtainedMarks": 0.0,
                "maxMarks": 0.0,
            }
            ordered_keys.append(key)

        entry = grouped[key]
        entry["totalQuestions"] += 1
        entry["maxMarks"] += q_pos_marks

        selected_opt = str((answers_map or {}).get(q_id) or "").strip().upper()
        if selected_opt not in ("A", "B", "C", "D"):
            continue

        correct_opt = str(q.get("correctOption") or "").strip().upper()
        neg_marking = max(0.0, min(20.0, float(q.get("negativeMarking") or 0)))

        if selected_opt == correct_opt:
            entry["correct"] += 1
            entry["right"] += 1
            entry["obtainedMarks"] += q_pos_marks
        else:
            entry["incorrect"] += 1
            entry["wrong"] += 1
            entry["obtainedMarks"] -= neg_marking

    result_list = []
    for key in ordered_keys:
        item = grouped[key]
        item["obtainedMarks"] = _clean_number(max(0.0, min(item["maxMarks"], item["obtainedMarks"])), 0.0)
        item["maxMarks"] = _clean_number(item["maxMarks"], 0.0)
        result_list.append(item)

    return result_list


def _sanitize_org_profile(org_code: str, od: dict) -> dict:
    clean = dict(od or {})
    clean.pop("password", None)
    clean.pop("pin", None)
    clean["code"] = org_code
    clean["orgCode"] = org_code
    clean["examMode"] = _normalize_exam_mode(clean.get("examMode"))
    upi_val = str(clean.get("upiId") or clean.get("payoutUpi") or "").strip()
    clean["upiId"] = upi_val
    clean["payoutUpi"] = upi_val
    clean["principalApproved"] = bool(clean.get("principalApproved", False))
    sig_val = str(clean.get("organizerSignature") or clean.get("signature") or "").strip()
    clean["organizerSignature"] = sig_val
    clean["signature"] = sig_val
    return clean


def _compute_org_ledger_totals(org_code: str, org_raw: dict, students: list, g_cfg: dict):
    approved = [s for s in students if s.get("paymentStatus") == "Approved" or s.get("paymentVerified") is True]
    exam_mode = _normalize_exam_mode(org_raw.get("examMode"))

    online_fee = int(g_cfg.get("onlineFee", 100) or 100)
    offline_fee = int(g_cfg.get("offlineFee", 120) or 120)
    current_fee_per_student = offline_fee if exam_mode == "offline" else online_fee

    cash_approved = [s for s in approved if (s.get("paymentMode") or "").lower() in ["offline", "cash"]]
    online_approved = [s for s in approved if (s.get("paymentMode") or "").lower() == "online"]

    total_cash_held = len(cash_approved) * current_fee_per_student
    total_online_collected = len(online_approved) * online_fee
    gross_total = len(approved) * current_fee_per_student
    total_direct_comm = int(round(len(approved) * online_fee * 0.15))

    referred_organizers_summary = []
    total_ref_comm = 0
    for ref_doc in db.collection("organizers").where("refCode", "==", org_code).stream():
        ref_org_code = str(ref_doc.id).strip().upper()
        if not ref_org_code or ref_org_code == org_code:
            continue

        ref_students = []
        ref_seen = set()
        for rf in ["orgCode", "schoolCode"]:
            for s_doc in db.collection("students").where(rf, "==", ref_org_code).stream():
                if s_doc.id not in ref_seen:
                    ref_seen.add(s_doc.id)
                    ref_students.append(s_doc.to_dict())

        ref_approved_count = len([
            s for s in ref_students
            if s.get("paymentStatus") == "Approved" or s.get("paymentVerified") is True
        ])
        ref_earned = int(round(ref_approved_count * online_fee * 0.05))
        total_ref_comm += ref_earned
        referred_organizers_summary.append({
            "orgCode": ref_org_code,
            "schoolName": ref_doc.to_dict().get("schoolName", ref_org_code),
            "approvedRegistrations": ref_approved_count,
            "referralCommission": ref_earned,
        })

    return {
        "approved": approved,
        "gross_total": gross_total,
        "total_cash_held": total_cash_held,
        "total_online_collected": total_online_collected,
        "total_direct_comm": total_direct_comm,
        "total_ref_comm": total_ref_comm,
        "referred_organizers_summary": referred_organizers_summary,
    }


# ==========================================================================
# 1. ADMIN AUTHENTICATION ENGINE
# ==========================================================================
@app.route("/api/admin/authenticate", methods=["POST"])
def admin_authenticate():
    ip = _get_client_ip()
    if _rate_limited(f"admin_auth:{ip}", max_requests=10, window_seconds=300):
        return jsonify({"status": "rate_limited", "message": "⏳ Too many login attempts. Try again later."}), 429
    try:
        _ensure_db()
        data = _json_body()
        password = str(data.get("password", "")).strip()

        config_doc = db.collection("settings").document("portal_config").get()
        if not config_doc.exists:
            return jsonify({"status": "error", "message": "Config document (settings/portal_config) missing in Firestore!"}), 500

        cfg_data = config_doc.to_dict() or {}
        stored_password = str(cfg_data.get("adminPassword", "")).strip()
        if not stored_password:
            return jsonify({"status": "error", "message": "adminPassword field is not set in settings/portal_config!"}), 500

        if _verify_secret_value(password, stored_password):
            admin_token = _create_signed_token({"role": "admin"}, ttl_seconds=28800)
            return jsonify({
                "status": "success",
                "message": "Master Node Auth Success!",
                "token": admin_token,
            }), 200

        return jsonify({"status": "unauthorized", "message": "Wrong password"}), 401
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


# ==========================================================================
# 2. GLOBAL PORTAL PHASE LIFECYCLE MANAGEMENT ROUTERS
# ==========================================================================
@app.route("/api/portal/config", methods=["GET"])
def get_global_config():
    try:
        _ensure_db()
        config_doc = db.collection("settings").document("portal_config").get()
        if config_doc.exists:
            config = config_doc.to_dict()
            config.pop("adminPassword", None)
            if "totalQuestions" not in config:
                config["totalQuestions"] = int(config.get("questionCount", 30) or 30)
            if "examDurationMinutes" not in config:
                config["examDurationMinutes"] = int(config.get("paperTimeLimit", 30) or 30)
            return jsonify({"status": "success", "config": config}), 200
        return jsonify({"status": "error", "message": "Config mapping trace missing!"}), 404
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/update_config", methods=["POST"])
def update_master_portal_settings():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        is_reg = bool(data.get("isRegistrationOpen", False))
        is_exam = bool(data.get("isExamActive", False))
        is_result = bool(data.get("isResultDeclared", False))

        if is_result:
            is_reg = False
            is_exam = False
        elif is_exam:
            is_reg = False
            is_result = False
        elif is_reg:
            is_exam = False
            is_result = False

        online_fee = max(0, int(data.get("onlineFee", 100)))
        offline_fee = max(0, int(data.get("offlineFee", 120)))
        total_questions = max(1, min(300, int(data.get("totalQuestions", data.get("questionCount", 30)) or 30)))
        exam_duration = max(1, min(360, int(data.get("examDurationMinutes", data.get("paperTimeLimit", 30)) or 30)))

        update_payload = {
            "onlineFee": online_fee,
            "offlineFee": offline_fee,
            "totalQuestions": total_questions,
            "questionCount": total_questions,
            "examDurationMinutes": exam_duration,
            "paperTimeLimit": exam_duration,
            "adminUpiId": str(data.get("adminUpiId", "narmada@upi")).strip(),
            "isRegistrationOpen": is_reg,
            "isExamActive": is_exam,
            "isResultDeclared": is_result,
            "broadcastNotice": str(data.get("broadcastNotice", "")).strip(),
        }

        db.collection("settings").document("portal_config").set(update_payload, merge=True)
        return jsonify({"status": "success", "message": "Master parameters synced!"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


# ==========================================================================
# 3. STUDENT REGISTRATION & SCHOOL VERIFICATION ROUTERS
# ==========================================================================
@app.route("/api/student/verify-school", methods=["POST"])
def verify_school_code():
    try:
        _ensure_db()
        data = _json_body()
        org_code = str(data.get("orgCode", "")).strip().upper()
        if not org_code:
            return jsonify({"status": "invalid", "message": "Organizer School Code Required!"}), 200

        org_doc = db.collection("organizers").document(org_code).get()
        if org_doc.exists:
            org_data = org_doc.to_dict()
            if not org_data.get("principalApproved", False):
                return jsonify({"status": "locked", "message": "Registration Locked! Principal Permission NOC pending."}), 200

            config_doc = db.collection("settings").document("portal_config").get()
            g_cfg = config_doc.to_dict() if config_doc.exists else {}

            exam_mode = _normalize_exam_mode(org_data.get("examMode"))
            fee = g_cfg.get("offlineFee", 120) if exam_mode == "offline" else g_cfg.get("onlineFee", 100)

            return jsonify({
                "status": "success",
                "schoolName": org_data.get("schoolName"),
                "examMode": exam_mode,
                "applicableFee": fee,
            }), 200
        return jsonify({"status": "invalid", "message": "Organizer School Code Not Found!"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/student/register", methods=["POST"])
def secure_registration():
    ip = _get_client_ip()
    if _rate_limited(f"std_reg:{ip}", max_requests=25, window_seconds=300):
        return jsonify({"status": "rate_limited", "message": "⏳ Too many registration attempts. Try again later."}), 429
    try:
        _ensure_db()
        data = _json_body()
        org_code = str(data.get("orgCode", "")).strip().upper()
        roll_num = str(data.get("rollNumber", "")).strip()
        student_name = _to_title_case_name(data.get("studentName", ""))
        student_class = str(data.get("studentClass", "")).strip()
        payment_mode = str(data.get("paymentMode", "online")).strip().lower()
        if payment_mode not in ("online", "offline"):
            payment_mode = "online"

        utr_number = "".join(ch for ch in str(data.get("utrNumber", "")).strip().upper() if ch.isalnum()) or "NOT_PROVIDED"
        mother_name = _to_title_case_name(data.get("motherName", ""))
        father_name = _to_title_case_name(data.get("fatherName", ""))
        stream = str(data.get("stream", "")).strip()
        subject = str(data.get("subject", "")).strip()
        contact_number = "".join(ch for ch in str(data.get("contactNumber", "")) if ch.isdigit())

        if not org_code or not roll_num or not student_name or not roll_num.isdigit() or len(contact_number) < 10:
            return jsonify({"status": "error", "message": "Invalid registration fields! Check Roll No and 10-digit Mobile."}), 400

        if payment_mode == "online" and (utr_number == "NOT_PROVIDED" or len(utr_number) < 6):
            return jsonify({"status": "error", "message": "Valid UTR number is required for online payment!"}), 400

        config_doc = db.collection("settings").document("portal_config").get()
        g_cfg = config_doc.to_dict() if config_doc.exists else {}
        if not g_cfg.get("isRegistrationOpen", False):
            return jsonify({"status": "error", "message": "🚫 Registration is currently closed by Central Admin!"}), 403

        org_doc = db.collection("organizers").document(org_code).get()
        if not org_doc.exists:
            return jsonify({"status": "error", "message": "🚫 Invalid School Organizer Code!"}), 400
        if not org_doc.to_dict().get("principalApproved", False):
            return jsonify({"status": "locked", "message": "🚫 Principal Permission NOC pending for this school!"}), 403

        student_id = f"{org_code}_{roll_num}"
        student_ref = db.collection("students").document(student_id)
        utr_lock_ref = db.collection("utr_locks").document(utr_number) if payment_mode == "online" else None

        initial_status = "Pending Payment Verification" if payment_mode == "online" else "Pending Organizer Cash Approval"
        student_payload = {
            "studentId": student_id,
            "orgCode": org_code,
            "schoolCode": org_code,
            "rollNumber": roll_num,
            "studentName": student_name,
            "motherName": mother_name,
            "fatherName": father_name,
            "studentClass": student_class,
            "stream": stream,
            "subject": subject or stream,
            "contactNumber": contact_number,
            "paymentMode": payment_mode,
            "utrNumber": utr_number if payment_mode == "online" else "CASH_MODE",
            "paymentStatus": initial_status,
            "paymentVerified": False,
            "examCompleted": False,
            "score": 0,
            "percentage": 0,
            "timestamp": firestore.SERVER_TIMESTAMP,
        }

        transaction = db.transaction()

        @firestore.transactional
        def _register_tx(tx):
            if student_ref.get(transaction=tx).exists:
                return "DUPLICATE_ROLL"
            if utr_lock_ref is not None:
                if utr_lock_ref.get(transaction=tx).exists:
                    return "DUPLICATE_UTR"
                tx.set(utr_lock_ref, {
                    "utrNumber": utr_number,
                    "studentId": student_id,
                    "orgCode": org_code,
                    "createdAt": firestore.SERVER_TIMESTAMP,
                })
            tx.set(student_ref, student_payload)
            return "OK"

        tx_status = _register_tx(transaction)
        if tx_status == "DUPLICATE_ROLL":
            return jsonify({"status": "error", "message": "🚫 Roll Number already registered under this school!"}), 409
        if tx_status == "DUPLICATE_UTR":
            return jsonify({"status": "error", "message": "🚫 Duplicate UTR Number detected! Each UTR can be used only once."}), 409

        db.collection("organizers").document(org_code).set({"manualSettled": False}, merge=True)
        backup_data_to_sheets("STUDENT_REGISTRATION", {**student_payload, "timestamp": None})

        return jsonify({"status": "success", "message": "Registration successful!", "studentId": student_id}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


# ==========================================================================
# 4. STUDENT EXAM LOGIN & ASSESSMENT ROUTERS
# ==========================================================================
@app.route("/api/student/login", methods=["POST"])
def student_login():
    ip = _get_client_ip()
    if _rate_limited(f"std_login:{ip}", max_requests=20, window_seconds=300):
        return jsonify({"status": "rate_limited", "message": "⏳ Too many login attempts. Try again later."}), 429
    try:
        _ensure_db()
        data = _json_body()
        org_code = str(data.get("orgCode", "")).strip().upper()
        roll_number = str(data.get("rollNumber", "")).strip()
        input_password = str(data.get("password", "")).strip()

        if not org_code or not roll_number or not input_password:
            return jsonify({"status": "error", "message": "Missing login credentials"}), 400

        student_id = f"{org_code}_{roll_number}"
        student_ref = db.collection("students").document(student_id)
        student_doc = student_ref.get()
        if not student_doc.exists:
            return jsonify({"status": "error", "message": "Student record not found. Check School Code & Roll No."}), 404

        s_data = student_doc.to_dict()
        is_verified = bool(s_data.get("paymentVerified", False) or s_data.get("paymentStatus") == "Approved")
        pay_mode = str(s_data.get("paymentMode", "online")).lower()

        if not is_verified:
            if pay_mode == "online":
                return jsonify({"status": "error", "message": "🔒 Exam Locked! Your online payment UTR is pending Central Admin verification."}), 403
            return jsonify({"status": "error", "message": "🔒 Exam Locked! Your cash payment is pending School Organizer approval."}), 403

        if s_data.get("examCompleted", False):
            return jsonify({"status": "error", "message": "⚠️ You have already submitted your exam! Multiple attempts are not allowed."}), 403

        mother_name = s_data.get("motherName", "").strip()
        expected_password = (mother_name[:2].upper() + roll_number) if len(mother_name) >= 2 else roll_number

        if not hmac.compare_digest(input_password, expected_password):
            return jsonify({"status": "error", "message": "Invalid password! Format is Mother's first 2 capital letters + Roll No."}), 401

        if not s_data.get("examStartedAt"):
            student_ref.set({"examStartedAt": int(time.time())}, merge=True)

        org_doc = db.collection("organizers").document(org_code).get()
        if org_doc.exists:
            org_d = org_doc.to_dict()
            s_data["schoolName"] = org_d.get("schoolName", org_code)
            s_data["examMode"] = _normalize_exam_mode(org_d.get("examMode"))
        else:
            s_data["schoolName"] = org_code
            s_data["examMode"] = _normalize_exam_mode(s_data.get("examMode"))

        s_data["studentName"] = _to_title_case_name(s_data.get("studentName", ""))
        s_data.pop("submittedAnswers", None)
        s_data["id"] = student_doc.id
        s_data["studentId"] = student_id
        s_data["sessionToken"] = _create_signed_token({"role": "student", "studentId": student_id}, ttl_seconds=10800)
        return jsonify({"status": "success", "student": s_data}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/student/questions", methods=["GET"])
def student_get_questions():
    try:
        _ensure_db()
        student_id = _require_student()
        if not student_id:
            return jsonify({"status": "unauthorized", "message": "🔒 Valid student session required!"}), 401

        config_doc = db.collection("settings").document("portal_config").get()
        g_cfg = config_doc.to_dict() if config_doc.exists else {}
        if not bool(g_cfg.get("isExamActive", False)):
            return jsonify({"status": "error", "message": "Exam is not active right now."}), 403

        st_doc = db.collection("students").document(student_id).get()
        if not st_doc.exists:
            return jsonify({"status": "error", "message": "Student record not found."}), 404

        student_data = st_doc.to_dict() or {}
        is_verified = bool(student_data.get("paymentVerified", False) or student_data.get("paymentStatus") == "Approved")
        if not is_verified:
            return jsonify({"status": "error", "message": "Payment is not verified yet."}), 403
        if bool(student_data.get("examCompleted", False)):
            return jsonify({"status": "error", "message": "Exam already submitted."}), 403

        effective_class = str(request.args.get("studentClass") or request.args.get("class") or student_data.get("studentClass") or student_data.get("class") or "").strip()
        effective_stream = str(request.args.get("stream") or student_data.get("stream") or "").strip()
        effective_subject = str(request.args.get("subject") or student_data.get("subject") or "").strip()

        questions = []
        for doc in db.collection("questions").stream():
            q_data = doc.to_dict() or {}
            q_data["id"] = doc.id
            questions.append(q_data)

        if effective_class:
            questions = _filter_questions_for_student(
                questions,
                {
                    "studentClass": effective_class,
                    "stream": effective_stream,
                    "subject": effective_subject,
                },
            )

        safe_questions = []
        for q_data in questions:
            clean_q = dict(q_data)
            clean_q["marks"] = _clean_number(_get_question_positive_marks(q_data), 1.0)
            clean_q.pop("correctOption", None)
            clean_q.pop("answer", None)
            safe_questions.append(clean_q)

        return jsonify({"status": "success", "questions": safe_questions}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/student/submit_exam", methods=["POST"])
def student_submit_exam():
    try:
        _ensure_db()
        data = _json_body()
        student_id = str(data.get("studentId") or "").strip()
        answers = data.get("answers", {})
        auto_submitted = bool(data.get("autoSubmitted", False))

        if not student_id or not isinstance(answers, dict):
            return jsonify({"status": "error", "message": "Invalid submission payload"}), 400

        verified_sid = _require_student(student_id)
        if not verified_sid:
            return jsonify({"status": "unauthorized", "message": "🔒 Valid student session token required!"}), 401

        student_ref = db.collection("students").document(student_id)
        doc = student_ref.get()
        if not doc.exists:
            return jsonify({"status": "error", "message": "Student not found"}), 404

        s_data = doc.to_dict() or {}
        if s_data.get("examCompleted", False):
            return jsonify({"status": "error", "message": "Exam already submitted earlier!"}), 409

        is_verified = bool(s_data.get("paymentVerified", False) or s_data.get("paymentStatus") == "Approved")
        if not is_verified:
            return jsonify({"status": "error", "message": "Payment not verified!"}), 403

        config_doc = db.collection("settings").document("portal_config").get()
        g_cfg = config_doc.to_dict() if config_doc.exists else {}
        if not bool(g_cfg.get("isExamActive", False)):
            return jsonify({"status": "error", "message": "Exam is not active!"}), 403

        configured_q_limit = max(1, min(300, int(g_cfg.get("totalQuestions") or g_cfg.get("questionCount") or 30)))
        exam_duration_sec = max(60, int(g_cfg.get("examDurationMinutes") or g_cfg.get("paperTimeLimit") or 30) * 60)
        started_at = s_data.get("examStartedAt")
        elapsed_exceeded = bool(started_at and (int(time.time()) - int(started_at)) > (exam_duration_sec + 180))

        all_q_docs = list(db.collection("questions").stream())
        questions_map = {q.id: q.to_dict() for q in all_q_docs}

        matched_q_list = _filter_questions_for_student(
            [{"id": q.id, **q.to_dict()} for q in all_q_docs],
            s_data,
        )
        if matched_q_list:
            selected_q_list = matched_q_list[:configured_q_limit]
        else:
            selected_q_list = [{"id": q.id, **q.to_dict()} for q in all_q_docs[:configured_q_limit]]

        allowed_q_ids = {q["id"] for q in selected_q_list}

        total_max_marks = sum(_get_question_positive_marks(q) for q in selected_q_list)
        if total_max_marks <= 0:
            total_max_marks = float(max(1, len(selected_q_list) or configured_q_limit))

        obtained_score = 0.0
        sanitized_answers = {}

        for q_id, selected_opt in answers.items():
            q_id_str = str(q_id)
            if q_id_str not in allowed_q_ids or q_id_str not in questions_map:
                continue
            opt_clean = str(selected_opt or "").strip().upper()
            if opt_clean not in ("A", "B", "C", "D", ""):
                continue
            sanitized_answers[q_id_str] = opt_clean

            q_obj = questions_map[q_id_str]
            correct_opt = str(q_obj.get("correctOption", "")).strip().upper()
            pos_marks = _get_question_positive_marks(q_obj)
            neg_marking = max(0.0, min(20.0, float(q_obj.get("negativeMarking", 0) or 0)))

            if opt_clean and opt_clean == correct_opt:
                obtained_score += pos_marks
            elif opt_clean and opt_clean != correct_opt:
                obtained_score -= neg_marking

        final_score = _clean_number(max(0.0, min(float(total_max_marks), obtained_score)), 0.0)
        total_marks_clean = _clean_number(total_max_marks, 1.0)
        percentage = round((float(final_score) / float(total_marks_clean)) * 100, 2) if float(total_marks_clean) > 0 else 0.0
        question_count_val = len(selected_q_list) if selected_q_list else configured_q_limit

        subject_breakdown = _compute_subject_breakdown(selected_q_list, sanitized_answers)

        update_payload = {
            "examCompleted": True,
            "score": final_score,
            "totalMarks": total_marks_clean,
            "totalQuestions": question_count_val,
            "percentage": percentage,
            "subjectBreakdown": subject_breakdown,
            "autoSubmitted": bool(auto_submitted or elapsed_exceeded),
            "submittedAnswers": sanitized_answers,
            "submittedAt": firestore.SERVER_TIMESTAMP,
        }

        transaction = db.transaction()

        @firestore.transactional
        def _submit_tx(tx):
            snap = student_ref.get(transaction=tx)
            if not snap.exists:
                return "NOT_FOUND"
            cur = snap.to_dict() or {}
            if cur.get("examCompleted", False):
                return "ALREADY_SUBMITTED"
            tx.update(student_ref, update_payload)
            return "OK"

        tx_res = _submit_tx(transaction)
        if tx_res == "NOT_FOUND":
            return jsonify({"status": "error", "message": "Student not found"}), 404
        if tx_res == "ALREADY_SUBMITTED":
            return jsonify({"status": "error", "message": "Exam already submitted earlier!"}), 409

        return jsonify({
            "status": "success",
            "score": final_score,
            "total": total_marks_clean,
            "totalMarks": total_marks_clean,
            "totalQuestions": question_count_val,
            "percentage": percentage,
            "subjectBreakdown": subject_breakdown,
        }), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/student/result", methods=["POST"])
def student_get_result():
    ip = _get_client_ip()
    if _rate_limited(f"std_res:{ip}", max_requests=30, window_seconds=300):
        return jsonify({"status": "rate_limited", "message": "⏳ Too many requests. Try again later."}), 429
    try:
        _ensure_db()
        data = _json_body()
        org_code = str(data.get("orgCode", "")).strip().upper()
        roll_number = str(data.get("rollNumber", "")).strip()

        if not org_code or not roll_number or not roll_number.isdigit():
            return jsonify({"status": "error", "message": "Missing or invalid school code / roll number"}), 400

        config_doc = db.collection("settings").document("portal_config").get()
        g_cfg = config_doc.to_dict() if config_doc.exists else {}
        if not g_cfg.get("isResultDeclared", False):
            return jsonify({"status": "error", "message": "Result has not been declared by Central Admin yet!"}), 403

        student_id = f"{org_code}_{roll_number}"
        student_doc = db.collection("students").document(student_id).get()
        if not student_doc.exists:
            return jsonify({"status": "error", "message": "Student record not found."}), 404

        s_data = student_doc.to_dict() or {}
        exam_attempted = bool(s_data.get("examCompleted", False) or s_data.get("manualEntry", False))
        if not exam_attempted:
            return jsonify({
                "status": "error",
                "message": "🚫 Exam has not been attempted yet! Result can only be checked after completing the exam."
            }), 403

        submitted_answers = s_data.get("submittedAnswers") or {}
        s_data.pop("submittedAnswers", None)

        org_doc = db.collection("organizers").document(org_code).get()
        org_d = org_doc.to_dict() if org_doc.exists else {}
        school_name = org_d.get("schoolName", org_code)
        organizer_sig = str(org_d.get("organizerSignature") or org_d.get("signature") or "").strip()

        all_q_docs = list(db.collection("questions").stream())
        all_questions_list = [{"id": q.id, **q.to_dict()} for q in all_q_docs]
        matched_q_list = _filter_questions_for_student(all_questions_list, s_data)
        eval_q_list = matched_q_list if matched_q_list else all_questions_list

        subject_breakdown = s_data.get("subjectBreakdown")
        if not isinstance(subject_breakdown, list) or not subject_breakdown:
            subject_breakdown = _compute_subject_breakdown(eval_q_list, submitted_answers if isinstance(submitted_answers, dict) else {})
        else:
            normalized_rows = []
            for row in subject_breakdown:
                if not isinstance(row, dict):
                    continue
                tot_q = int(float(row.get("totalQuestions") or 0))
                corr_q = int(float(row.get("correct") if row.get("correct") is not None else (row.get("right") or 0)))
                incorr_q = int(float(row.get("incorrect") if row.get("incorrect") is not None else (row.get("wrong") or 0)))
                max_m_val = _clean_number(row.get("maxMarks"), float(tot_q))
                obt_m_val = _clean_number(max(0.0, float(row.get("obtainedMarks") or 0)), 0.0)
                normalized_rows.append({
                    "subject": _display_subject_name(row.get("subject") or "General"),
                    "totalQuestions": tot_q,
                    "correct": corr_q,
                    "incorrect": incorr_q,
                    "right": corr_q,
                    "wrong": incorr_q,
                    "obtainedMarks": obt_m_val,
                    "maxMarks": max_m_val,
                })
            subject_breakdown = normalized_rows

        computed_total_qs = sum(int(r.get("totalQuestions") or 0) for r in subject_breakdown)
        computed_max_marks = sum(float(r.get("maxMarks") or 0) for r in subject_breakdown)

        total_marks_raw = s_data.get("totalMarks")
        if total_marks_raw is None or total_marks_raw == "":
            total_marks_raw = computed_max_marks or 30
        total_marks = _clean_number(total_marks_raw, 30)

        total_qs_raw = s_data.get("totalQuestions") or computed_total_qs or 30
        total_qs = int(float(total_qs_raw)) if str(total_qs_raw).replace(".", "", 1).isdigit() else (computed_total_qs or 30)

        final_score = _clean_number(max(0.0, float(s_data.get("score") or 0)), 0)
        pct_val = round((float(final_score) / float(total_marks)) * 100, 2) if float(total_marks) > 0 else 0
        formatted_name = _to_title_case_name(s_data.get("studentName", ""))

        safe_result = {
            "studentId": s_data.get("studentId", student_id),
            "orgCode": org_code,
            "schoolName": school_name,
            "rollNumber": s_data.get("rollNumber"),
            "studentName": formatted_name,
            "studentClass": s_data.get("studentClass"),
            "stream": s_data.get("stream", ""),
            "subject": s_data.get("subject", ""),
            "score": final_score,
            "totalMarks": total_marks,
            "totalQuestions": total_qs,
            "percentage": pct_val,
            "subjectBreakdown": subject_breakdown,
            "examCompleted": True,
            "organizerSignature": organizer_sig,
            "signature": organizer_sig,
        }
        return jsonify({"status": "success", "result": safe_result}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


# ==========================================================================
# 5. ADMIN CENTRAL PANEL & ORGANIZER MANAGEMENT ROUTERS
# ==========================================================================
@app.route("/api/admin/all_data", methods=["POST"])
def admin_get_all_data():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        cfg_doc = db.collection("settings").document("portal_config").get()
        g_cfg = cfg_doc.to_dict() if cfg_doc.exists else {}
        q_limit = max(1, min(300, int(g_cfg.get("totalQuestions") or g_cfg.get("questionCount") or 30)))

        all_questions_list = []
        for q_doc in db.collection("questions").stream():
            qd = q_doc.to_dict() or {}
            qd["id"] = q_doc.id
            qd["marks"] = _clean_number(_get_question_positive_marks(qd), 1.0)
            all_questions_list.append(qd)

        orgs = []
        for doc in db.collection("organizers").stream():
            orgs.append(_sanitize_org_profile(doc.id, doc.to_dict()))

        students = []
        for doc in db.collection("students").stream():
            sd = doc.to_dict() or {}
            sd["studentName"] = _to_title_case_name(sd.get("studentName", ""))
            paper_items, answers_map, responses_list = _build_student_answer_sheet_data(
                sd, all_questions_list, default_q_limit=q_limit
            )
            sd.pop("submittedAnswers", None)
            sd["id"] = doc.id
            sd["questions"] = paper_items
            sd["answers"] = answers_map
            sd["responses"] = responses_list
            students.append(sd)

        return jsonify({"status": "success", "organizers": orgs, "students": students}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/financial_requests", methods=["GET"])
def admin_get_financial_requests():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        settlements = [{**doc.to_dict(), "id": doc.id} for doc in db.collection("settlements").where("status", "==", "pending").stream()]
        payouts = [{**doc.to_dict(), "id": doc.id} for doc in db.collection("payouts").where("status", "==", "pending").stream()]
        return jsonify({"status": "success", "settlements": settlements, "payouts": payouts}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/approve_payment", methods=["POST"])
def admin_approve_online_payment():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        student_id = str(data.get("studentId") or "").strip()
        if not student_id:
            return jsonify({"status": "error", "message": "Missing ID"}), 400
        db.collection("students").document(student_id).update({
            "paymentVerified": True,
            "paymentStatus": "Approved",
            "rejectionReason": "",
            "paymentApprovedAt": firestore.SERVER_TIMESTAMP,
        })
        return jsonify({"status": "success", "message": "Payment approved"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/reject_payment", methods=["POST"])
def admin_reject_online_payment():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        student_id = str(data.get("studentId") or "").strip()
        reason = str(data.get("reason") or "Invalid UTR").strip()
        if not student_id:
            return jsonify({"status": "error", "message": "Missing ID"}), 400
        db.collection("students").document(student_id).update({
            "paymentVerified": False,
            "paymentStatus": "Rejected",
            "rejectionReason": reason,
        })
        return jsonify({"status": "success", "message": "Payment rejected"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/manual_score_entry", methods=["POST"])
def admin_manual_score_entry():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        student_id = str(data.get("studentId") or "").strip()
        score = float(data.get("score", 0))
        total_marks = float(data.get("totalMarks", data.get("totalQuestions", 30)) or 30)
        if not student_id or total_marks <= 0 or score < 0 or score > total_marks:
            return jsonify({"status": "error", "message": "Invalid score or total marks range!"}), 400

        percentage = round((score / total_marks) * 100, 2)
        db.collection("students").document(student_id).update({
            "score": _clean_number(score, 0),
            "totalMarks": _clean_number(total_marks, 30),
            "totalQuestions": int(total_marks) if float(total_marks).is_integer() else 30,
            "percentage": percentage,
            "examCompleted": True,
            "manualEntry": True,
        })
        return jsonify({"status": "success", "message": "Score saved successfully"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/reexam", methods=["POST"])
def admin_trigger_reexam():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        student_id = str(data.get("studentId") or "").strip()
        if not student_id:
            return jsonify({"status": "error", "message": "Missing ID"}), 400
        db.collection("students").document(student_id).update({
            "examCompleted": False,
            "manualEntry": False,
            "examStartedAt": firestore.DELETE_FIELD,
            "score": 0,
            "percentage": 0,
            "subjectBreakdown": [],
            "submittedAnswers": {},
        })
        return jsonify({"status": "success", "message": "Re-exam triggered"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/approve_settlement", methods=["POST"])
def admin_approve_settlement():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        org_code = str(data.get("orgCode") or "").strip().upper()
        req_id = str(data.get("requestId") or "").strip()

        if org_code:
            org_ref = db.collection("organizers").document(org_code)
            org_doc = org_ref.get()
            org_raw = org_doc.to_dict() if org_doc.exists else {}

            cfg_doc = db.collection("settings").document("portal_config").get()
            g_cfg = cfg_doc.to_dict() if cfg_doc.exists else {}

            students = []
            seen = set()
            for f in ["orgCode", "schoolCode"]:
                for doc in db.collection("students").where(f, "==", org_code).stream():
                    if doc.id not in seen:
                        seen.add(doc.id)
                        students.append(doc.to_dict())

            totals = _compute_org_ledger_totals(org_code, org_raw, students, g_cfg)

            org_ref.set({
                "manualSettled": True,
                "settledApprovedCount": len(totals["approved"]),
                "settledCashBase": totals["total_cash_held"],
                "settledOnlineBase": totals["total_online_collected"],
                "settledDirectCommBase": totals["total_direct_comm"],
                "settledAt": firestore.SERVER_TIMESTAMP,
            }, merge=True)

        if req_id:
            db.collection("settlements").document(req_id).update({
                "status": "approved",
                "approvedAt": firestore.SERVER_TIMESTAMP,
            })

        return jsonify({"status": "success", "message": "Settlement approved"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/complete_payout", methods=["POST"])
def admin_complete_payout():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        payout_id = str(data.get("payoutId") or "").strip()
        org_code = str(data.get("orgCode") or "").strip().upper()
        explicit_ref_base = data.get("settledRefCommBase")

        if payout_id:
            payout_ref = db.collection("payouts").document(payout_id)
            payout_doc = payout_ref.get()
            payout_ref.update({
                "status": "completed",
                "completedAt": firestore.SERVER_TIMESTAMP,
            })
            if payout_doc.exists and not org_code:
                p_data = payout_doc.to_dict()
                org_code = str(p_data.get("orgCode") or "").strip().upper()

        if org_code:
            org_ref = db.collection("organizers").document(org_code)
            org_raw = org_ref.get().to_dict() or {}
            cfg_doc = db.collection("settings").document("portal_config").get()
            g_cfg = cfg_doc.to_dict() if cfg_doc.exists else {}
            students = []
            seen = set()
            for f in ["orgCode", "schoolCode"]:
                for s_doc in db.collection("students").where(f, "==", org_code).stream():
                    if s_doc.id not in seen:
                        seen.add(s_doc.id)
                        students.append(s_doc.to_dict())
            totals = _compute_org_ledger_totals(org_code, org_raw, students, g_cfg)
            ref_base_val = max(
                int(totals["total_ref_comm"]),
                int(explicit_ref_base or 0),
                int(org_raw.get("settledRefCommBase", 0) or 0),
            )
            org_ref.set({
                "settledRefCommBase": ref_base_val,
                "payoutSettledAt": firestore.SERVER_TIMESTAMP,
            }, merge=True)

        return jsonify({"status": "success", "message": "Payout completed"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


# ==========================================================================
# 6. ORGANIZER PORTAL & STUDENTS MATRIX
# ==========================================================================
@app.route("/api/organizer/login", methods=["POST"])
def organizer_login():
    ip = _get_client_ip()
    if _rate_limited(f"org_login:{ip}", max_requests=15, window_seconds=300):
        return jsonify({"status": "rate_limited", "message": "⏳ Too many login attempts. Try again later."}), 429
    try:
        _ensure_db()
        data = _json_body()
        org_code = str(data.get("orgCode", "")).strip().upper()
        password = str(data.get("password", "")).strip()
        org_doc = db.collection("organizers").document(org_code).get()
        if not org_doc.exists:
            return jsonify({"status": "error", "message": "Invalid credentials"}), 401
        stored_pass = str(org_doc.to_dict().get("password", "")).strip()
        if not _verify_secret_value(password, stored_pass):
            return jsonify({"status": "error", "message": "Invalid credentials"}), 401

        org_ref = db.collection("organizers").document(org_code)
        login_update = {}
        if "examMode" in data and data.get("examMode"):
            selected_mode = _normalize_exam_mode(data.get("examMode"))
            if selected_mode:
                login_update["examMode"] = selected_mode
        if login_update:
            org_ref.set(login_update, merge=True)
            org_doc = org_ref.get()

        org_data = _sanitize_org_profile(org_code, org_doc.to_dict())
        org_data["orgToken"] = _create_signed_token({"role": "organizer", "orgCode": org_code}, ttl_seconds=28800)
        return jsonify({"status": "success", "data": org_data}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/organizer/recover_password", methods=["POST"])
def organizer_recover_password():
    ip = _get_client_ip()
    if _rate_limited(f"org_recover:{ip}", max_requests=10, window_seconds=300):
        return jsonify({"status": "rate_limited", "message": "⏳ Too many recovery attempts. Try again later."}), 429
    try:
        _ensure_db()
        data = _json_body()
        org_code = str(data.get("orgCode", "")).strip().upper()
        contact = "".join(ch for ch in str(data.get("contact", "")) if ch.isdigit())
        pin = str(data.get("pin", "")).strip()
        new_password = str(data.get("newPassword", "")).strip()

        if not org_code or len(contact) < 10 or len(pin) != 6 or not pin.isdigit():
            return jsonify({"status": "error", "message": "Enter valid Organizer Code, Mobile Number, and 6-digit PIN."}), 400

        org_doc = db.collection("organizers").document(org_code).get()
        if not org_doc.exists:
            return jsonify({"status": "error", "message": "Organizer Code not found."}), 404

        od = org_doc.to_dict()
        stored_contact = "".join(ch for ch in str(od.get("contact", "")) if ch.isdigit())
        stored_pin = str(od.get("pin", "")).strip()

        if contact != stored_contact or not _verify_secret_value(pin, stored_pin):
            return jsonify({"status": "error", "message": "Mobile number or 6-digit PIN does not match."}), 401

        if new_password:
            if len(new_password) < 4:
                return jsonify({"status": "error", "message": "New password must be at least 4 characters."}), 400
            db.collection("organizers").document(org_code).update({
                "password": generate_password_hash(new_password)
            })
            return jsonify({"status": "success", "message": "Password reset successfully!"}), 200

        stored_pass = str(od.get("password", "")).strip()
        if stored_pass and not (stored_pass.startswith("scrypt:") or stored_pass.startswith("pbkdf2:")):
            return jsonify({"status": "success", "password": stored_pass}), 200

        return jsonify({"status": "error", "message": "Please enter a New Password to reset your hashed credential."}), 400
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/organizer/register", methods=["POST"])
def organizer_register():
    ip = _get_client_ip()
    if _rate_limited(f"org_reg:{ip}", max_requests=10, window_seconds=300):
        return jsonify({"status": "rate_limited", "message": "⏳ Too many registration attempts. Try again later."}), 429
    try:
        _ensure_db()
        data = _json_body()
        school_name = str(data.get("schoolName", "")).strip()
        name = _to_title_case_name(data.get("name", ""))
        contact = "".join(ch for ch in str(data.get("contact", "")) if ch.isdigit())
        password = str(data.get("password", "")).strip()
        pin = str(data.get("pin", "")).strip()
        ref_code = str(data.get("refCode", "")).strip().upper()

        if not school_name or not name or len(contact) < 10 or len(password) < 4 or len(pin) != 6 or not pin.isdigit():
            return jsonify({"status": "error", "message": "Please fill all fields properly (10-digit mobile, 6-digit PIN)."}), 400

        existing_contact = list(db.collection("organizers").where("contact", "==", contact).limit(1).stream())
        if existing_contact:
            return jsonify({"status": "error", "message": "An organizer account with this contact number already exists!"}), 409

        rand_num = random.randint(100, 999)
        org_code = f"NVMS{rand_num}"
        while db.collection("organizers").document(org_code).get().exists:
            org_code = f"NVMS{random.randint(100, 999)}"

        org_payload = {
            "schoolName": format_school_name(school_name),
            "name": name,
            "contact": contact,
            "password": generate_password_hash(password),
            "pin": generate_password_hash(pin),
            "refCode": ref_code,
            "examMode": "",
            "upiId": "",
            "payoutUpi": "",
            "organizerSignature": "",
            "signature": "",
            "principalApproved": False,
            "manualSettled": False,
            "settledCashBase": 0,
            "settledOnlineBase": 0,
            "settledDirectCommBase": 0,
            "settledRefCommBase": 0,
            "totalRegistrations": 0,
            "timestamp": firestore.SERVER_TIMESTAMP,
        }
        db.collection("organizers").document(org_code).set(org_payload)
        return jsonify({"status": "success", "orgCode": org_code}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/organizer/update_profile", methods=["POST"])
def organizer_update_profile():
    try:
        _ensure_db()
        data = _json_body()
        org_code = str(data.get("orgCode", "")).strip().upper()
        verified_org = _require_organizer(org_code)
        if not verified_org:
            return jsonify({"status": "unauthorized", "message": "🔒 Valid coordinator session required!"}), 401

        update_fields = {}

        if "examMode" in data and data.get("examMode") is not None:
            exam_mode = _normalize_exam_mode(data.get("examMode"))
            update_fields["examMode"] = exam_mode

        upi_raw = data.get("upiId") if "upiId" in data else (
            data.get("payoutUpi") if "payoutUpi" in data else data.get("upi")
        )
        if upi_raw is not None:
            upi_val = str(upi_raw).strip()
            update_fields["upiId"] = upi_val
            update_fields["payoutUpi"] = upi_val

        sig_raw = data.get("organizerSignature") if "organizerSignature" in data else data.get("signature")
        if sig_raw is not None:
            sig_val = str(sig_raw).strip()
            update_fields["organizerSignature"] = sig_val
            update_fields["signature"] = sig_val

        perm_raw = (
            data.get("principalApproved")
            if "principalApproved" in data
            else (
                data.get("principal_approved")
                if "principal_approved" in data
                else data.get("isPrincipalApproved")
            )
        )
        parsed_perm = _parse_bool_flag(perm_raw)
        if parsed_perm is not None:
            update_fields["principalApproved"] = parsed_perm

        if not update_fields:
            return jsonify({"status": "error", "message": "No profile fields provided to update"}), 400

        org_ref = db.collection("organizers").document(verified_org)
        org_ref.set(update_fields, merge=True)
        updated_doc = org_ref.get()
        sanitized = _sanitize_org_profile(verified_org, updated_doc.to_dict() if updated_doc.exists else update_fields)

        return jsonify({
            "status": "success",
            "message": "Updated",
            "upiId": sanitized.get("upiId", ""),
            "payoutUpi": sanitized.get("payoutUpi", ""),
            "organizerSignature": sanitized.get("organizerSignature", ""),
            "signature": sanitized.get("signature", ""),
            "principalApproved": sanitized.get("principalApproved", False),
            "data": sanitized,
        }), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/organizer/students", methods=["POST"])
def organizer_get_students():
    try:
        _ensure_db()
        data = _json_body()
        req_org = str(data.get("orgCode", "")).strip().upper()
        org_code = _require_organizer(req_org)
        if not org_code:
            return jsonify({"status": "unauthorized", "message": "🔒 Valid coordinator session required!"}), 401

        students = []
        seen = set()
        for f in ["orgCode", "schoolCode"]:
            for doc in db.collection("students").where(f, "==", org_code).stream():
                if doc.id not in seen:
                    seen.add(doc.id)
                    sd = doc.to_dict()
                    sd["studentName"] = _to_title_case_name(sd.get("studentName", ""))
                    sd.pop("submittedAnswers", None)
                    sd["id"] = doc.id
                    students.append(sd)

        org_doc = db.collection("organizers").document(org_code).get()
        org_raw = org_doc.to_dict() if org_doc.exists else {}
        org_clean = _sanitize_org_profile(org_code, org_raw)
        is_settled = bool(org_raw.get("manualSettled", False))
        cfg_doc = db.collection("settings").document("portal_config").get()
        g_cfg = cfg_doc.to_dict() if cfg_doc.exists else {}

        totals = _compute_org_ledger_totals(org_code, org_raw, students, g_cfg)

        settled_cash_base = int(org_raw.get("settledCashBase", 0) or 0) if is_settled else 0
        settled_online_base = int(org_raw.get("settledOnlineBase", 0) or 0) if is_settled else 0
        settled_direct_base = int(org_raw.get("settledDirectCommBase", 0) or 0) if is_settled else 0
        settled_ref_base = int(org_raw.get("settledRefCommBase", 0) or 0)

        active_cash_held = max(0, totals["total_cash_held"] - settled_cash_base)
        active_online_collected = max(0, totals["total_online_collected"] - settled_online_base)
        active_direct_comm = max(0, totals["total_direct_comm"] - settled_direct_base)
        active_ref_comm = max(0, totals["total_ref_comm"] - settled_ref_base)
        active_total_comm = active_direct_comm + active_ref_comm

        net_payable_to_nvms = max(0, active_cash_held - active_direct_comm)
        nvms_owes_organizer = active_ref_comm

        return jsonify({
            "status": "success",
            "students": students,
            "organizer": org_clean,
            "isSettled": is_settled,
            "adminUpiId": g_cfg.get("adminUpiId", "narmada@upi"),
            "isResultDeclared": bool(g_cfg.get("isResultDeclared", False)),
            "referredOrganizers": totals["referred_organizers_summary"],
            "financials": {
                "totalRegistrations": len(students),
                "approvedRegistrations": len(totals["approved"]),
                "totalFees": totals["gross_total"],
                "cashHeld": active_cash_held,
                "onlineCollected": active_online_collected,
                "totalCommission": active_total_comm,
                "directCommission": active_direct_comm,
                "referralCommission": active_ref_comm,
                "netPayableToNvms": net_payable_to_nvms,
                "nvmsOwesOrganizer": nvms_owes_organizer,
            },
        }), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/organizer/approve_cash", methods=["POST"])
def organizer_approve_cash():
    try:
        _ensure_db()
        data = _json_body()
        student_id = str(data.get("studentId") or "").strip()
        req_org = str(data.get("orgCode") or "").strip().upper()
        org_code = _require_organizer(req_org)
        if not org_code:
            return jsonify({"status": "unauthorized", "message": "🔒 Valid coordinator session required!"}), 401
        if not student_id:
            return jsonify({"status": "error", "message": "Missing student ID"}), 400

        st_doc = db.collection("students").document(student_id).get()
        if not st_doc.exists:
            return jsonify({"status": "error", "message": "Student not found"}), 404

        st_data = st_doc.to_dict()
        if str(st_data.get("orgCode") or "").strip().upper() != org_code:
            return jsonify({"status": "unauthorized", "message": "Student does not belong to your school"}), 403
        if str(st_data.get("paymentMode") or "").strip().lower() not in ("offline", "cash"):
            return jsonify({"status": "error", "message": "Only offline/cash registrations can be approved by coordinator"}), 400

        db.collection("students").document(student_id).update({
            "paymentVerified": True,
            "paymentStatus": "Approved",
            "cashApprovedAt": firestore.SERVER_TIMESTAMP,
        })
        db.collection("organizers").document(org_code).set({"manualSettled": False}, merge=True)
        return jsonify({"status": "success", "message": "Cash approved"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/organizer/submit_settlement", methods=["POST"])
def organizer_submit_settlement():
    try:
        _ensure_db()
        data = _json_body()
        req_org = str(data.get("orgCode") or "").strip().upper()
        org_code = _require_organizer(req_org)
        if not org_code:
            return jsonify({"status": "unauthorized", "message": "🔒 Valid coordinator session required!"}), 401

        utr = "".join(ch for ch in str(data.get("utrNumber") or "").strip().upper() if ch.isalnum())
        amount = float(data.get("amount") or 0)
        if not utr or len(utr) < 6 or amount <= 0:
            return jsonify({"status": "error", "message": "Valid UTR number and amount required"}), 400

        utr_lock_ref = db.collection("settlement_utr_locks").document(utr)
        settlement_ref = db.collection("settlements").document()
        transaction = db.transaction()

        @firestore.transactional
        def _settle_tx(tx):
            if utr_lock_ref.get(transaction=tx).exists:
                return False
            tx.set(utr_lock_ref, {
                "utrNumber": utr,
                "orgCode": org_code,
                "createdAt": firestore.SERVER_TIMESTAMP,
            })
            tx.set(settlement_ref, {
                "orgCode": org_code,
                "utrNumber": utr,
                "amount": amount,
                "status": "pending",
                "timestamp": firestore.SERVER_TIMESTAMP,
            })
            return True

        if not _settle_tx(transaction):
            return jsonify({"status": "error", "message": "Duplicate UTR number already submitted!"}), 409

        return jsonify({"status": "success", "message": "Submitted"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/organizer/request_payout", methods=["POST"])
def organizer_request_payout():
    try:
        _ensure_db()
        data = _json_body()
        req_org = str(data.get("orgCode") or "").strip().upper()
        org_code = _require_organizer(req_org)
        if not org_code:
            return jsonify({"status": "unauthorized", "message": "🔒 Valid coordinator session required!"}), 401

        upi_id = str(data.get("upiId") or data.get("payoutUpi") or data.get("upi") or "").strip()
        amount = float(data.get("amount") or 0)
        if "@" not in upi_id or amount <= 0:
            return jsonify({"status": "error", "message": "Valid UPI ID and amount required"}), 400

        org_ref = db.collection("organizers").document(org_code)
        org_raw = org_ref.get().to_dict() or {}
        cfg_doc = db.collection("settings").document("portal_config").get()
        g_cfg = cfg_doc.to_dict() if cfg_doc.exists else {}

        students = []
        seen = set()
        for f in ["orgCode", "schoolCode"]:
            for s_doc in db.collection("students").where(f, "==", org_code).stream():
                if s_doc.id not in seen:
                    seen.add(s_doc.id)
                    students.append(s_doc.to_dict())

        totals = _compute_org_ledger_totals(org_code, org_raw, students, g_cfg)
        settled_ref_base = int(org_raw.get("settledRefCommBase", 0) or 0)
        available_ref_comm = max(0, int(totals["total_ref_comm"]) - settled_ref_base)

        if available_ref_comm <= 0 or amount > available_ref_comm:
            return jsonify({
                "status": "error",
                "message": f"Requested payout exceeds available referral commission (₹{available_ref_comm}).",
            }), 400

        org_ref.set({
            "upiId": upi_id,
            "payoutUpi": upi_id,
        }, merge=True)

        db.collection("payouts").document().set({
            "orgCode": org_code,
            "upiId": upi_id,
            "payoutUpi": upi_id,
            "amount": amount,
            "status": "pending",
            "timestamp": firestore.SERVER_TIMESTAMP,
        })

        updated_org = _sanitize_org_profile(org_code, org_ref.get().to_dict() or {})
        return jsonify({
            "status": "success",
            "message": "Requested",
            "upiId": upi_id,
            "payoutUpi": upi_id,
            "data": updated_org,
        }), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


# ==========================================================================
# 7. CHAT & QUESTION BANK ROUTERS
# ==========================================================================
@app.route("/api/admin/queries", methods=["GET"])
def get_queries():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        queries = [{**doc.to_dict(), "ticketId": doc.id} for doc in db.collection("supportTickets").stream()]
        return jsonify({"status": "success", "queries": queries}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/query_messages", methods=["GET"])
def get_query_messages():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        ticket_id = str(request.args.get("ticketId") or "").strip()
        if not ticket_id:
            return jsonify({"status": "error", "message": "Missing ticketId"}), 400
        msgs = [
            doc.to_dict()
            for doc in db.collection("supportTickets").document(ticket_id).collection("messages").order_by("createdAt").stream()
        ]
        return jsonify({"status": "success", "messages": msgs}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/reply_query", methods=["POST"])
def reply_query():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        t_id = str(data.get("ticketId") or "").strip()
        org_code = str(data.get("orgCode") or "").strip().upper()
        msg = str(data.get("message") or "").strip()
        if not t_id:
            return jsonify({"status": "error", "message": "Missing ticketId"}), 400
        if not msg and not str(data.get("imageUrl") or "").strip():
            return jsonify({"status": "error", "message": "Message is required"}), 400

        ticket_update = {"lastMessage": msg, "updatedAt": firestore.SERVER_TIMESTAMP}
        if org_code:
            ticket_update["orgCode"] = org_code
            ticket_update["senderName"] = f"Coordinator ({org_code})"

        db.collection("supportTickets").document(t_id).set(ticket_update, merge=True)
        db.collection("supportTickets").document(t_id).collection("messages").add({
            "text": msg,
            "imageUrl": str(data.get("imageUrl") or "").strip(),
            "isAdmin": True,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })
        return jsonify({"status": "success", "message": "Replied", "ticketId": t_id}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/organizer/send_query", methods=["POST"])
def organizer_send_query():
    try:
        _ensure_db()
        data = _json_body()
        req_org = str(data.get("orgCode") or "").strip().upper()
        org_code = _require_organizer(req_org)
        if not org_code:
            return jsonify({"status": "unauthorized", "message": "🔒 Valid coordinator session required!"}), 401

        t_id = f"TICKET_{org_code}"
        msg_text = str(data.get("message") or "").strip()
        image_url = str(data.get("imageUrl") or "").strip()
        sender_name = str(data.get("senderName") or f"Coordinator ({org_code})").strip()

        if not msg_text and not image_url:
            return jsonify({"status": "error", "message": "Message or image is required"}), 400

        db.collection("supportTickets").document(t_id).set({
            "orgCode": org_code,
            "senderName": sender_name,
            "lastMessage": msg_text or "[Attachment]",
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }, merge=True)

        db.collection("supportTickets").document(t_id).collection("messages").add({
            "text": msg_text,
            "imageUrl": image_url,
            "senderName": sender_name,
            "isAdmin": False,
            "createdAt": firestore.SERVER_TIMESTAMP,
        })

        return jsonify({"status": "success", "message": "Query sent", "ticketId": t_id}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/organizer/query_messages", methods=["POST"])
def organizer_get_query_messages():
    try:
        _ensure_db()
        data = _json_body()
        req_org = str(data.get("orgCode") or "").strip().upper()
        org_code = _require_organizer(req_org)
        if not org_code:
            return jsonify({"status": "unauthorized", "message": "🔒 Valid coordinator session required!"}), 401

        t_id = f"TICKET_{org_code}"
        msgs = [
            doc.to_dict()
            for doc in db.collection("supportTickets").document(t_id).collection("messages").order_by("createdAt").stream()
        ]
        return jsonify({"status": "success", "ticketId": t_id, "messages": msgs}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/questions", methods=["GET"])
def get_all_questions():
    if not (_require_admin() or _require_organizer()):
        return jsonify({"status": "unauthorized", "message": "🔒 Admin or organizer session required!"}), 401
    try:
        _ensure_db()
        cls_filter = str(request.args.get("classGroup") or request.args.get("class") or "").strip().lower()
        sub_filter = _normalize_subject_name(request.args.get("subject") or "")

        questions = []
        for doc in db.collection("questions").stream():
            qd = doc.to_dict() or {}
            qd["id"] = doc.id
            qd["questionId"] = doc.id
            qd["subject"] = _display_subject_name(qd.get("subject") or "General")
            qd["marks"] = _clean_number(_get_question_positive_marks(qd), 1.0)

            if cls_filter:
                q_cls = str(qd.get("classGroup") or qd.get("classRange") or qd.get("targetClass") or "").strip().lower()
                if cls_filter not in q_cls:
                    continue
            if sub_filter and _normalize_subject_name(qd.get("subject") or "") != sub_filter:
                continue

            questions.append(qd)

        return jsonify({"status": "success", "questions": questions}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/add_question", methods=["POST"])
def admin_add_question():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        q_text = str(data.get("question") or data.get("questionText") or "").strip()
        opt_a = str(data.get("optionA") or "").strip()
        opt_b = str(data.get("optionB") or "").strip()
        opt_c = str(data.get("optionC") or "").strip()
        opt_d = str(data.get("optionD") or "").strip()
        correct_opt = str(data.get("correctOption") or "A").strip().upper()
        pos_marks = _clean_number(_get_question_positive_marks(data), 1.0)
        neg_marking = max(0.0, min(20.0, float(data.get("negativeMarking") or 0)))

        if not q_text or not opt_a or not opt_b or not opt_c or not opt_d:
            return jsonify({"status": "error", "message": "Question text and all 4 options are required"}), 400
        if correct_opt not in ("A", "B", "C", "D"):
            return jsonify({"status": "error", "message": "Correct option must be A, B, C, or D"}), 400

        cls_val = str(data.get("classGroup") or data.get("classRange") or data.get("targetClass") or "6").strip()
        sub_val = _display_subject_name(data.get("subject") or "General")
        stream_val = str(data.get("stream") or "").strip()

        q_payload = {
            "question": q_text,
            "questionText": q_text,
            "optionA": opt_a,
            "optionB": opt_b,
            "optionC": opt_c,
            "optionD": opt_d,
            "correctOption": correct_opt,
            "marks": pos_marks,
            "negativeMarking": neg_marking,
            "classGroup": cls_val,
            "classRange": cls_val,
            "targetClass": cls_val,
            "subject": sub_val,
            "stream": stream_val,
            "createdAt": firestore.SERVER_TIMESTAMP,
        }
        doc_ref = db.collection("questions").document()
        doc_ref.set(q_payload)
        return jsonify({
            "status": "success",
            "id": doc_ref.id,
            "questionId": doc_ref.id,
            "question": {**q_payload, "id": doc_ref.id, "questionId": doc_ref.id, "createdAt": None},
            "message": "Question added",
        }), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/admin/delete_question", methods=["POST"])
def admin_delete_question():
    if not _require_admin():
        return jsonify({"status": "unauthorized", "message": "🔒 Admin token required!"}), 401
    try:
        _ensure_db()
        data = _json_body()
        q_id = str(data.get("id") or data.get("questionId") or "").strip()
        if not q_id:
            return jsonify({"status": "error", "message": "Missing question ID"}), 400
        db.collection("questions").document(q_id).delete()
        return jsonify({"status": "success", "message": "Question deleted"}), 200
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port, debug=False)
