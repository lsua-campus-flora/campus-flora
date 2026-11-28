// Field measurement arithmetic. Pure functions: no I/O, no DOM, usable in the
// browser and in Node tests. Every function returns raw inputs alongside its
// result so the server can store them and recompute later.
//
// Scientific status: these formulas are standard trigonometry and geometry.
// Phone-sensor accuracy is NOT validated; camera-assisted results are always
// labelled provisional estimates until the G2 field comparison is done.

export const BREAST_HEIGHT_M = 1.37;
export const STEEP_TOP_ANGLE_DEG = 60;

const DEG = Math.PI / 180;

function assertFiniteNumber(name, v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${name} must be a finite number`);
  }
}

/** Round to a fixed number of decimals without floating-point surprises. */
export function round(v, decimals = 1) {
  const f = 10 ** decimals;
  return Math.round((v + Number.EPSILON) * f) / f;
}

/** DBH (cm) from a tape circumference (cm): d = C / π. Recorded to 0.1 cm. */
export function dbhFromCircumference(circumferenceCm) {
  assertFiniteNumber('circumferenceCm', circumferenceCm);
  if (circumferenceCm <= 0) throw new RangeError('circumference must be > 0');
  return {
    value: round(circumferenceCm / Math.PI, 1),
    unit_of_measure: 'cm',
    method: 'tape_circumference',
    raw_inputs: { tape_type: 'circumference', reading: circumferenceCm }
  };
}

/**
 * Equivalent single-stem diameter for a multistem tree: √(Σ dᵢ²).
 * This is a COMPUTED ESTIMATE (provenance class C), never a measurement.
 */
export function equivalentStemDiameter(stemDbhsCm) {
  if (!Array.isArray(stemDbhsCm) || stemDbhsCm.length === 0) {
    throw new TypeError('stemDbhsCm must be a non-empty array');
  }
  stemDbhsCm.forEach((d, i) => {
    assertFiniteNumber(`stem ${i + 1}`, d);
    if (d <= 0) throw new RangeError(`stem ${i + 1} must be > 0`);
  });
  const value = Math.sqrt(stemDbhsCm.reduce((s, d) => s + d * d, 0));
  return { value: round(value, 1), unit: 'cm', provenance: 'C', method: 'sqrt_sum_of_squares', inputs: [...stemDbhsCm] };
}

/**
 * Tree height by the tangent method.
 * Angles are measured from horizontal at the observer's eye: positive up,
 * negative down. H = d · (tan θtop − tan θbase), where d is the HORIZONTAL
 * distance from the observer to the trunk.
 *
 * If the baseline was taped along a slope, pass slopeDeg and the slope
 * distance is converted: d = s · cos(slope).
 *
 * Uncertainty (1σ) by first-order propagation:
 *   σH² = (Δtan · σd)² + (d·sec²θtop · σθ)² + (d·sec²θbase · σθ)²
 * angleSigmaDeg must come from a device calibration check; it is required so
 * nobody silently assumes a phone is accurate.
 */
export function clinometerHeight({
  angleTopDeg,
  angleBaseDeg,
  baselineM,
  baselineMethod,
  slopeDeg = 0,
  angleSigmaDeg,
  baselineSigmaM
}) {
  assertFiniteNumber('angleTopDeg', angleTopDeg);
  assertFiniteNumber('angleBaseDeg', angleBaseDeg);
  assertFiniteNumber('baselineM', baselineM);
  assertFiniteNumber('slopeDeg', slopeDeg);
  assertFiniteNumber('angleSigmaDeg', angleSigmaDeg);
  assertFiniteNumber('baselineSigmaM', baselineSigmaM);
  if (!['taped', 'paced', 'slope_corrected'].includes(baselineMethod)) {
    throw new RangeError('baselineMethod must be taped, paced or slope_corrected');
  }
  if (baselineM <= 0) throw new RangeError('baseline must be > 0');
  if (angleTopDeg <= angleBaseDeg) throw new RangeError('top angle must be above base angle');
  if (Math.abs(angleTopDeg) >= 89 || Math.abs(angleBaseDeg) >= 89) {
    throw new RangeError('angles must be within ±89°');
  }
  if (Math.abs(slopeDeg) >= 60) throw new RangeError('slope must be within ±60°');
  if (angleSigmaDeg < 0 || baselineSigmaM < 0) throw new RangeError('sigmas must be ≥ 0');

  const d = baselineM * Math.cos(slopeDeg * DEG);
  const tTop = Math.tan(angleTopDeg * DEG);
  const tBase = Math.tan(angleBaseDeg * DEG);
  const dTan = tTop - tBase;
  const height = d * dTan;

  const sec2 = (a) => 1 / Math.cos(a * DEG) ** 2;
  const sTheta = angleSigmaDeg * DEG;
  const sigmaD = baselineSigmaM * Math.cos(slopeDeg * DEG);
  const sigma = Math.sqrt(
    (dTan * sigmaD) ** 2 + (d * sec2(angleTopDeg) * sTheta) ** 2 + (d * sec2(angleBaseDeg) * sTheta) ** 2
  );

  const flags = [];
  if (angleTopDeg > STEEP_TOP_ANGLE_DEG) flags.push('steep_top_angle');
  if (baselineMethod === 'paced') flags.push('paced_baseline');

  return {
    value: round(height, 1),
    uncertainty: round(sigma, 1),
    unit_of_measure: 'm',
    method: 'phone_clinometer_tangent',
    quality_class_suggested: baselineMethod === 'paced' || flags.includes('steep_top_angle') ? 'C' : 'B',
    label: 'estimate',
    flags,
    raw_inputs: {
      angle_top_deg: angleTopDeg,
      angle_base_deg: angleBaseDeg,
      baseline_m: baselineM,
      baseline_method: baselineMethod,
      slope_deg: slopeDeg,
      angle_sigma_deg: angleSigmaDeg,
      baseline_sigma_m: baselineSigmaM
    }
  };
}

/**
 * Device pitch (degrees above horizontal) from a DeviceOrientationEvent beta
 * when the phone is held upright in portrait, camera facing the tree.
 * beta = 90 means upright → pitch 0. Returns null when unusable.
 */
export function pitchFromBeta(beta, gamma = 0) {
  return cameraPitch(beta, gamma);
}

/**
 * Elevation of the rear camera's line of sight above the horizon, in degrees,
 * from DeviceOrientation beta/gamma. Uses the full rotation, so it is the same
 * in portrait, landscape or with the phone rolled sideways, and has no jump at
 * beta = 90 where iOS flips gamma between -90 and +90 (seen on a real iPhone).
 * Rear camera = device -z; its world vertical component is -cos(beta)cos(gamma).
 */
export function cameraPitch(beta, gamma = 0) {
  if (typeof beta !== 'number' || !Number.isFinite(beta)) return null;
  const g = typeof gamma === 'number' && Number.isFinite(gamma) ? gamma : 0;
  const r = Math.PI / 180;
  const pitch = Math.asin(Math.max(-1, Math.min(1, -Math.cos(beta * r) * Math.cos(g * r)))) / r;
  if (pitch <= -89 || pitch >= 89) return null;
  return Math.round(pitch * 1e6) / 1e6 + 0; // +0 normalises -0
}

/** Median of the recent readings: steadier than the single reading at the moment of the tap. */
export function steadyPitch(readings) {
  const v = readings.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (v.length < 3) return null;
  const m = v[Math.floor(v.length / 2)];
  const spread = v[v.length - 1] - v[0];
  return { pitch: m, spread_deg: Math.round(spread * 100) / 100, n: v.length };
}

/**
 * Out-of-range and consistency flags (flags, never rejections). Thresholds
 * are the G0 brief defaults (D-9) and are passed in so a later owner change
 * needs no code edit.
 */
export const DEFAULT_RANGE_RULES = Object.freeze({
  dbhMaxCm: 250,
  heightMaxM: 45,
  dbhDecreaseFlagCm: 2
});

export function rangeFlags({ dbhCm, heightM, previousDbhCm } = {}, rules = DEFAULT_RANGE_RULES) {
  const flags = [];
  if (dbhCm != null) {
    if (dbhCm > rules.dbhMaxCm) flags.push('dbh_above_max');
    if (previousDbhCm != null && previousDbhCm - dbhCm > rules.dbhDecreaseFlagCm) flags.push('dbh_decreased');
  }
  if (heightM != null && heightM > rules.heightMaxM) flags.push('height_above_max');
  return flags;
}

/**
 * Size class of a Tree record, COMPUTED from measurements (D-27 revision:
 * anyone may record any tree; size is an attribute, not a gate).
 *   seedling: height < 1.37 m (DBH cannot be measured)
 *   sapling:  height >= 1.37 m and largest stem DBH < 2.5 cm
 *   tree:     largest stem DBH >= 2.5 cm (i-Tree complete-inventory cutoff)
 *   unknown:  not enough measurements yet
 * The 2.5 cm cutoff is a parameter so exports can follow other standards.
 */
export function sizeClass({ heightM = null, maxDbhCm = null } = {}, saplingMaxDbhCm = 2.5) {
  if (maxDbhCm != null) return maxDbhCm >= saplingMaxDbhCm ? 'tree' : 'sapling';
  if (heightM != null) return heightM < BREAST_HEIGHT_M ? 'seedling' : 'unknown';
  return 'unknown';
}
