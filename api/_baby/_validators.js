const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,128}$/;

export function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * Current YYYY-MM-DD in Asia/Ho_Chi_Minh (UTC+7) so Vietnam users after midnight
 * local time are not rejected by UTC date comparisons.
 */
export function getVietnamTodayIso() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

export function isValidCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_REGEX.test(value)) {
    return false;
  }
  const [yStr, mStr, dStr] = value.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (y < 2020 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const utc = new Date(Date.UTC(y, m - 1, d));
  return utc.getUTCFullYear() === y && utc.getUTCMonth() + 1 === m && utc.getUTCDate() === d;
}

export function isDateNotInFuture(value) {
  return isValidCalendarDate(value) && value <= getVietnamTodayIso();
}

export function readTrimmedString(value, minLen, maxLen) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    return null;
  }
  return trimmed;
}

export function readOptionalString(value, maxLen) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    return undefined;
  }
  return trimmed.length === 0 ? null : trimmed;
}

export function readOptionalNumber(value, min, max, integerOnly = false) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  if (integerOnly && !Number.isInteger(value)) {
    return undefined;
  }
  if (value < min || value > max) {
    return undefined;
  }
  return value;
}

export function readQueryString(req, key) {
  const val = req?.query?.[key];
  if (typeof val === 'string') {
    return val.trim();
  }
  if (Array.isArray(val) && typeof val[0] === 'string') {
    return val[0].trim();
  }
  if (typeof req?.url === 'string' && req.url.includes('?')) {
    const params = new URLSearchParams(req.url.split('?')[1]);
    return (params.get(key) || '').trim();
  }
  return '';
}

export function validateProfileCreate(body) {
  if (!isPlainObject(body)) return { ok: false, error: 'invalid_body' };

  const nickname = readTrimmedString(body.nickname, 1, 40);
  if (!nickname) return { ok: false, error: 'invalid_nickname' };

  const status = body.status;
  if (status !== 'expecting' && status !== 'born') {
    return { ok: false, error: 'invalid_status' };
  }

  const dueDate = body.dueDate === undefined || body.dueDate === null || body.dueDate === '' ? null : body.dueDate;
  if (dueDate !== null && !isValidCalendarDate(dueDate)) {
    return { ok: false, error: 'invalid_due_date' };
  }

  const birthDate = body.birthDate === undefined || body.birthDate === null || body.birthDate === '' ? null : body.birthDate;
  if (birthDate !== null && !isDateNotInFuture(birthDate)) {
    return { ok: false, error: 'invalid_birth_date' };
  }

  if (status === 'expecting' && !dueDate) {
    return { ok: false, error: 'due_date_required' };
  }
  if (status === 'born' && !birthDate) {
    return { ok: false, error: 'birth_date_required' };
  }

  const gender = body.gender ?? 'unspecified';
  if (gender !== 'male' && gender !== 'female' && gender !== 'unspecified') {
    return { ok: false, error: 'invalid_gender' };
  }

  const birthWeightG = readOptionalNumber(body.birthWeightG, 300, 8000, true);
  if (birthWeightG === undefined) return { ok: false, error: 'invalid_birth_weight' };

  const birthHeightCm = readOptionalNumber(body.birthHeightCm, 20, 80, false);
  if (birthHeightCm === undefined) return { ok: false, error: 'invalid_birth_height' };

  return {
    ok: true,
    data: {
      nickname,
      status,
      due_date: dueDate,
      birth_date: birthDate,
      gender,
      birth_weight_g: birthWeightG,
      birth_height_cm: birthHeightCm,
      consentNd13: body.consentNd13 === true,
    },
  };
}

export function validateProfilePatch(body) {
  if (!isPlainObject(body) || !isUuid(body.childId)) {
    return { ok: false, error: 'invalid_child_id' };
  }
  const patch = {};

  if (body.nickname !== undefined) {
    const nickname = readTrimmedString(body.nickname, 1, 40);
    if (!nickname) return { ok: false, error: 'invalid_nickname' };
    patch.nickname = nickname;
  }
  if (body.status !== undefined) {
    if (body.status !== 'expecting' && body.status !== 'born') {
      return { ok: false, error: 'invalid_status' };
    }
    patch.status = body.status;
  }
  if (body.dueDate !== undefined) {
    if (body.dueDate !== null && !isValidCalendarDate(body.dueDate)) {
      return { ok: false, error: 'invalid_due_date' };
    }
    patch.due_date = body.dueDate;
  }
  if (body.birthDate !== undefined) {
    if (body.birthDate !== null && !isDateNotInFuture(body.birthDate)) {
      return { ok: false, error: 'invalid_birth_date' };
    }
    patch.birth_date = body.birthDate;
  }
  if (body.gender !== undefined) {
    if (body.gender !== 'male' && body.gender !== 'female' && body.gender !== 'unspecified') {
      return { ok: false, error: 'invalid_gender' };
    }
    patch.gender = body.gender;
  }
  if (body.birthWeightG !== undefined) {
    const w = readOptionalNumber(body.birthWeightG, 300, 8000, true);
    if (w === undefined) return { ok: false, error: 'invalid_birth_weight' };
    patch.birth_weight_g = w;
  }
  if (body.birthHeightCm !== undefined) {
    const h = readOptionalNumber(body.birthHeightCm, 20, 80, false);
    if (h === undefined) return { ok: false, error: 'invalid_birth_height' };
    patch.birth_height_cm = h;
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: 'empty_patch' };
  }

  return { ok: true, childId: body.childId, patch };
}

export function validateGrowthPayload(body, isPatch = false) {
  if (!isPlainObject(body)) return { ok: false, error: 'invalid_body' };
  if (isPatch && !isUuid(body.id)) return { ok: false, error: 'invalid_id' };
  if (!isPatch && !isUuid(body.childId)) return { ok: false, error: 'invalid_child_id' };

  const out = {};
  if (body.measuredAt !== undefined || !isPatch) {
    if (!isDateNotInFuture(body.measuredAt)) return { ok: false, error: 'invalid_measured_at' };
    out.measured_at = body.measuredAt;
  }
  if (body.weightKg !== undefined) {
    const v = readOptionalNumber(body.weightKg, 0.3, 30, false);
    if (v === undefined) return { ok: false, error: 'invalid_weight_kg' };
    out.weight_kg = v;
  }
  if (body.heightCm !== undefined) {
    const v = readOptionalNumber(body.heightCm, 20, 120, false);
    if (v === undefined) return { ok: false, error: 'invalid_height_cm' };
    out.height_cm = v;
  }
  if (body.headCircumferenceCm !== undefined) {
    const v = readOptionalNumber(body.headCircumferenceCm, 20, 65, false);
    if (v === undefined) return { ok: false, error: 'invalid_head_circumference_cm' };
    out.head_circumference_cm = v;
  }
  if (body.note !== undefined) {
    const note = readOptionalString(body.note, 300);
    if (note === undefined) return { ok: false, error: 'invalid_note' };
    out.note = note;
  }

  if (!isPatch) {
    if (out.weight_kg == null && out.height_cm == null && out.head_circumference_cm == null) {
      return { ok: false, error: 'measurement_required' };
    }
    out.child_id = body.childId;
  } else if (Object.keys(out).length === 0) {
    return { ok: false, error: 'empty_patch' };
  }

  return { ok: true, id: body.id, data: out };
}

export function validateVaccinePayload(body, isPatch = false) {
  if (!isPlainObject(body)) return { ok: false, error: 'invalid_body' };
  if (isPatch && !isUuid(body.id)) return { ok: false, error: 'invalid_id' };
  if (!isPatch && !isUuid(body.childId)) return { ok: false, error: 'invalid_child_id' };

  const out = {};
  if (body.vaccineCode !== undefined || !isPatch) {
    const code = readTrimmedString(body.vaccineCode, 1, 64);
    if (!code) return { ok: false, error: 'invalid_vaccine_code' };
    out.vaccine_code = code;
  }
  if (body.customName !== undefined) {
    const customName = readOptionalString(body.customName, 80);
    if (customName === undefined) return { ok: false, error: 'invalid_custom_name' };
    out.custom_name = customName;
  }
  if (body.category !== undefined || !isPatch) {
    if (!['tcmr', 'service', 'custom'].includes(body.category)) {
      return { ok: false, error: 'invalid_category' };
    }
    out.category = body.category;
  }
  if (body.doseNo !== undefined) {
    const doseNo = readOptionalNumber(body.doseNo, 1, 10, true);
    if (doseNo === undefined || doseNo === null) return { ok: false, error: 'invalid_dose_no' };
    out.dose_no = doseNo;
  } else if (!isPatch) {
    out.dose_no = 1;
  }
  if (body.status !== undefined || !isPatch) {
    if (!['scheduled', 'done', 'skipped'].includes(body.status)) {
      return { ok: false, error: 'invalid_status' };
    }
    out.status = body.status;
  }
  if (body.scheduledDate !== undefined) {
    if (body.scheduledDate !== null && !isValidCalendarDate(body.scheduledDate)) {
      return { ok: false, error: 'invalid_scheduled_date' };
    }
    out.scheduled_date = body.scheduledDate;
  }
  if (body.doneAt !== undefined) {
    if (body.doneAt !== null && !isDateNotInFuture(body.doneAt)) {
      return { ok: false, error: 'invalid_done_at' };
    }
    out.done_at = body.doneAt;
  }
  if (body.location !== undefined) {
    const loc = readOptionalString(body.location, 120);
    if (loc === undefined) return { ok: false, error: 'invalid_location' };
    out.location = loc;
  }
  if (body.note !== undefined) {
    const note = readOptionalString(body.note, 300);
    if (note === undefined) return { ok: false, error: 'invalid_note' };
    out.note = note;
  }

  if (!isPatch) {
    out.child_id = body.childId;
  } else if (Object.keys(out).length === 0) {
    return { ok: false, error: 'empty_patch' };
  }

  return { ok: true, id: body.id, data: out };
}

export function validateMilestonePut(body) {
  if (!isPlainObject(body) || !isUuid(body.childId)) {
    return { ok: false, error: 'invalid_child_id' };
  }
  const milestoneKey = readTrimmedString(body.milestoneKey, 1, 80);
  if (!milestoneKey) return { ok: false, error: 'invalid_milestone_key' };

  const ageBand = body.ageBand ?? '0-12m';
  if (!['0-12m', '1-3y', '3-6y', '6-12y', '12-18y'].includes(ageBand)) {
    return { ok: false, error: 'invalid_age_band' };
  }
  if (!['pending', 'achieved', 'concern'].includes(body.status)) {
    return { ok: false, error: 'invalid_status' };
  }
  const achievedAt = body.achievedAt ?? null;
  if (achievedAt !== null && !isDateNotInFuture(achievedAt)) {
    return { ok: false, error: 'invalid_achieved_at' };
  }
  const note = readOptionalString(body.note, 300);
  if (note === undefined) return { ok: false, error: 'invalid_note' };

  return {
    ok: true,
    data: {
      child_id: body.childId,
      age_band: ageBand,
      milestone_key: milestoneKey,
      status: body.status,
      achieved_at: achievedAt,
      note,
    },
  };
}

export function validateFoodPayload(body, isPatch = false) {
  if (!isPlainObject(body)) return { ok: false, error: 'invalid_body' };
  if (isPatch && !isUuid(body.id)) return { ok: false, error: 'invalid_id' };
  if (!isPatch && !isUuid(body.childId)) return { ok: false, error: 'invalid_child_id' };

  const out = {};
  if (body.foodKey !== undefined) {
    const foodKey = readOptionalString(body.foodKey, 64);
    if (foodKey === undefined) return { ok: false, error: 'invalid_food_key' };
    out.food_key = foodKey;
  }
  if (body.foodName !== undefined || !isPatch) {
    const foodName = readTrimmedString(body.foodName, 1, 80);
    if (!foodName) return { ok: false, error: 'invalid_food_name' };
    out.food_name = foodName;
  }
  if (body.firstTriedAt !== undefined || !isPatch) {
    if (!isDateNotInFuture(body.firstTriedAt)) return { ok: false, error: 'invalid_first_tried_at' };
    out.first_tried_at = body.firstTriedAt;
  }
  if (body.reaction !== undefined || !isPatch) {
    if (!['ok', 'mild', 'allergy'].includes(body.reaction)) {
      return { ok: false, error: 'invalid_reaction' };
    }
    out.reaction = body.reaction;
  }
  if (body.preference !== undefined) {
    if (!['love', 'neutral', 'reject'].includes(body.preference)) {
      return { ok: false, error: 'invalid_preference' };
    }
    out.preference = body.preference;
  } else if (!isPatch) {
    out.preference = 'neutral';
  }
  if (body.note !== undefined) {
    const note = readOptionalString(body.note, 300);
    if (note === undefined) return { ok: false, error: 'invalid_note' };
    out.note = note;
  }

  if (!isPatch) {
    out.child_id = body.childId;
  } else if (Object.keys(out).length === 0) {
    return { ok: false, error: 'empty_patch' };
  }

  return { ok: true, id: body.id, data: out };
}

export function validateInviteToken(body) {
  if (!isPlainObject(body) || typeof body.token !== 'string') {
    return null;
  }
  const token = body.token.trim();
  return TOKEN_REGEX.test(token) ? token : null;
}
