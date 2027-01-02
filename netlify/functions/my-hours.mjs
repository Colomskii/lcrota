import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

const app = getApps()[0] || initializeApp({
  credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON))
});
const db = getFirestore(app);
const auth = getAuth(app);

function reply(statusCode, data = {}) {
  return { statusCode, headers: {
    "Content-Type": "application/json", "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff"
  }, body: JSON.stringify(data) };
}

async function account(uid) {
  const profile = (await db.collection("users").doc(uid).get()).data();
  const id = profile?.employeeId;
  if (typeof id !== "string" || !id || id.includes("/") ||
      profile.accountEnabled !== true || profile.mustChangePassword ||
      !["staff","senior","editor"].includes(profile.role) ||
      ["developer","admin"].includes(String(profile.username).toLowerCase())) return null;
  const employee = (await db.collection("employees").doc(id).get()).data();
  if (employee?.authUid !== uid || employee.archived || employee.active === false ||
      employee.accountEnabled !== true || employee.mustChangePassword ||
      ["admin","developer"].includes(employee.accountRole)) return null;
  return { ...employee, id };
}

// No client-supplied employee, period or query filters.
export async function handler(event) {
  if (event.httpMethod !== "POST") return reply(405);
  const token = /^Bearer (\S+)$/i.exec(event.headers?.authorization || event.headers?.Authorization || "")?.[1];
  if (!token) return reply(401);
  let identity;
  try { identity = await auth.verifyIdToken(token, true); }
  catch { return reply(401); }
  if (["editor@longcroft.local","viewer@longcroft.local","developer@longcroft.internal"].includes(identity.email?.toLowerCase())) return reply(403);
  try {
    const employee = await account(identity.uid);
    if (!employee) return reply(403);
    const period = currentPeriod(new Date());
    const result = await calculate(employee, period);
    if ((await account(identity.uid))?.id !== employee.id) return reply(403);
    return reply(200, { ...period, row: result });
  } catch (error) {
    console.error("Personal hours unavailable", error.code || error.name);
    return reply(503);
  }
}

function currentPeriod(now) {
  const [day,month,year] = new Intl.DateTimeFormat("en-GB",{ timeZone:"Europe/London" })
    .format(now).split("/").map(Number);
  const startMonth = month - (day >= 20 ? 1 : 2);
  return { start: toDateId(new Date(year,startMonth,20)), end: toDateId(new Date(year,startMonth+1,19)) };
}

async function records(query) {
  return (await query.get()).docs.map(d => ({ ...d.data(), id:d.id }));
}

async function calculate(employee, {start, end}) {
  const employees = [employee];
  const first = payrollWeekIdForDate(start);
  const last = toDateId(addDays(payrollWeekIdForDate(end),6));
  const weeks = [];
  for (let w = first; w <= end; w = toDateId(addDays(w,7))) weeks.push(w);
  const leave = name => records(db.collection(name).where("endDate",">=",first)
    .select("startDate","endDate","staffName","leaveHoursByDate"));
  const [link, names, baseVersions, liveLeave, oldLeave, changes, sicknessAbsences] = await Promise.all([
    db.doc("management/adminLink").get(),
    records(db.collection("employees").select("displayName","aliases")),
    records(db.collection("baseTemplateVersions").select("effectiveFrom","patternLength")),
    leave("annualLeave"), leave("annualLeaveArchive"),
    records(db.collection("payrollAdjustments").where("date",">=",start).where("date","<=",end)
      .select("date","hours","type","employeeId","employees")),
    records(db.collection("sicknessAbsences").where("employeeId","==",employee.id)
      .select("employeeId","startDate","endDate","absenceHoursByDate"))
  ]);
  const salary = managerCalendar(link.data());
  if (salary.covers(employee.id,start,end)) return null;
  // Do not assign ambiguous aliases to the logged-in employee.
  const own = new Set([employee.displayName,...(employee.aliases || [])].map(normalisePayrollName).filter(Boolean));
  if (!own.size || names.some(e => e.id !== employee.id &&
      [e.displayName,...(e.aliases || [])].some(n => own.has(normalisePayrollName(n))))) throw new Error("Ambiguous employee");
  function resolvePayrollEmployee(name) {
    return own.has(normalisePayrollName(name)) ? employee : null;
  }
  const annualLeave = [...liveLeave,...oldLeave].filter(l => l.startDate && l.startDate <= last && resolvePayrollEmployee(l.staffName));
  const payrollAdjustments = changes.filter(c => c.type !== "actualHoursOverride" && Number.isFinite(Number(c.hours)));
  const actualHoursOverrides = changes.filter(c => c.type === "actualHoursOverride" && c.employeeId === employee.id && Number.isFinite(Number(c.hours)));
  const cache = new Map();
  function getBaseRotaForWeek(w) {
    const version = findApplicableBaseVersion(w, baseVersions.filter(v => v.effectiveFrom));
    const path = version ? 'baseTemplateVersions/'+version.id+'/'+
      (getTemplateWeekForCalendarWeek(w,version) === 2 ? "week2Shifts" : "shifts") : "baseTemplate/originalPattern/shifts";
    if (!cache.has(path)) cache.set(path, db.collection(path).get().then(snapshotToRota));
    return cache.get(path);
  }
  const resolved = await Promise.all(weeks.map(async w => {
    const live = db.collection("rotaWeeks").doc(w);
    const [archive, week, base] = await Promise.all([
      db.collection("rotaArchive").doc(w).get(), live.get(), getBaseRotaForWeek(w)
    ]);
    if (archive.exists) {
      const days = archive.data().days;
      if (days?.length !== 7) throw new Error("Incomplete archive");
      return days;
    }
    if (!week.exists || ["draft","archived"].includes(week.data().status)) throw new Error("Week unavailable");
    const overrides = {};
    for (const o of await records(live.collection("overrides"))) {
      if (o.active !== false) (overrides[o.dayIndex] ??= {})[o.shift] = o;
    }
    return buildFlattenedArchiveDays(w,base,overrides);
  }));
  const days = resolved.flat().filter(d => d.date >= start && d.date <= end);
  const { contractedHoursByEmployee, annualLeaveHoursByEmployee } = await buildPayrollContractAndLeaveHours(start,end,employees);
  const [row] = buildPayrollPreviewFromDays(days,start,end,employees,contractedHoursByEmployee,
    annualLeaveHoursByEmployee,getAdjustmentHoursForPeriod(start,end,employees),
    getActualHoursOverridesForPeriod(start,end),sicknessHoursForPeriod(start,end)).rows;
  const fields = ["shiftsWorked","workedHours","rotaWorkedHours","annualLeaveHours","sicknessHours",
    "adjustmentHours","accountedHours","contractedHours","varianceHours"];
  if (!row || fields.some(k => !Number.isFinite(row[k]))) throw new Error("Invalid hours");
  return { displayName: employee.displayName, overridden: !!row.actualHoursOverrideDates.length,
    ...Object.fromEntries(fields.map(k => [k,row[k]])) };

  // Mirrors the admin calculator in src/App.jsx. Keep payroll rule changes in sync.
  function getVersionPatternLength(version) {
    return Number(version?.patternLength) === 2 ? 2 : 1;
  }

  function getTemplateWeekForCalendarWeek(weekId, version) {
    if (getVersionPatternLength(version) !== 2) return 1;

    const start = parseLocalDate(version.effectiveFrom);
    const target = parseLocalDate(weekId);
    const weeksSinceStart = Math.round((target - start) / (7 * 24 * 60 * 60 * 1000));

    return Math.abs(weeksSinceStart % 2) === 0 ? 1 : 2;
  }

  function findApplicableBaseVersion(weekId, versions = baseVersions) {
    return [...versions]
      .filter((version) => version.effectiveFrom <= weekId)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0] || null;
  }
  function sicknessHoursForPeriod(startDate, endDate) {
    const totals = new Map();
    sicknessAbsences.forEach((record) => {

      Object.entries(record.absenceHoursByDate || {}).forEach(([date, value]) => {
        if (date < startDate || date > endDate || salary.covers(record.employeeId, date)) return;
        totals.set(record.employeeId, (totals.get(record.employeeId) || 0) + Number(value || 0));
      });
    });
    return totals;
  }

  function getActualHoursOverridesForPeriod(startDate, endDate) {
    const result = new Map();
    actualHoursOverrides
      .filter((item) => !salary.covers(item.employeeId, item.date) && item.date >= startDate && item.date <= endDate)
      .forEach((item) => result.set(`${item.employeeId}|${item.date}`, Number(item.hours || 0)));
    return result;
  }

  function getAdjustmentHoursForPeriod(startDate, endDate, employeeList = employees) {
    const totals = new Map(employeeList.filter(e => !salary.covers(e.id, startDate, endDate)).map((employee) => [employee.id, 0]));
    payrollAdjustments
      .filter((adjustment) => adjustment.date >= startDate && adjustment.date <= endDate)
      .forEach((adjustment) => {
        (adjustment.employees || []).forEach((selected) => {
          if (!totals.has(selected.employeeId) || salary.covers(selected.employeeId, adjustment.date)) return;
          totals.set(selected.employeeId, (totals.get(selected.employeeId) || 0) + Number(adjustment.hours || 0));
        });
      });
    return totals;
  }

  function buildPayrollPreviewFromDays(
    days, startDate, endDate,
    employeeList = employees,
    contractedHoursByEmployee = new Map(),
    annualLeaveHoursByEmployee = new Map(),
    adjustmentHoursByEmployee = new Map(),
    actualHoursOverrideMap = new Map(),
    sicknessHoursByEmployee = new Map()
  ) {
    const totals = new Map();
    const unmatched = new Set();

    employeeList.forEach((employee) => {
      if (salary.covers(employee.id, startDate, endDate)) return;
      const weeklyContractedHours = Number(employee.contractedHours || 0);
      totals.set(employee.id, {
        employeeId: employee.id,
        displayName: employee.displayName,
        weeklyContractedHours,
        contractedHours: Number(
          contractedHoursByEmployee.get(employee.id) ?? weeklyContractedHours
        ),
        sicknessHours: Number(sicknessHoursByEmployee.get(employee.id) || 0),
        annualLeaveHours: Number(
          annualLeaveHoursByEmployee.get(employee.id) ?? 0
        ),
        active: employee.active !== false,
        adjustmentHours: Number(adjustmentHoursByEmployee.get(employee.id) ?? 0),
        workedHours: 0,
        rotaWorkedHours: 0,
        shiftsWorked: 0,
        shiftBreakdown: [],
        dailyWorkedHours: {},
        actualHoursOverrideDates: [],
      });
    });

    days.forEach((day) => {
      (day.shifts || []).forEach((shiftData) => {
        const shiftHours = PAYROLL_SHIFT_HOURS[shiftData.shift];
        if (!Number.isFinite(shiftHours)) return;

        (shiftData.staff || []).forEach((staffName) => {
          const employee = resolvePayrollEmployee(staffName, employeeList);

          if (!employee) {
            if (staffName?.trim()) unmatched.add(staffName.trim());
            return;
          }

          if (salary.covers(employee.id, day.date)) return;
          const current = totals.get(employee.id);
          current.workedHours += shiftHours;
          current.rotaWorkedHours += shiftHours;
          current.dailyWorkedHours[day.date] = (current.dailyWorkedHours[day.date] || 0) + shiftHours;
          current.shiftsWorked += 1;
          current.shiftBreakdown.push({
            dayName: day.dayName,
            date: day.date,
            shift: shiftData.shift,
            hours: shiftHours,
            rotaName: staffName,
          });
        });
      });
    });

    totals.forEach((row) => {
      Object.keys(row.dailyWorkedHours).forEach((date) => {
        const key = `${row.employeeId}|${date}`;
        if (!actualHoursOverrideMap.has(key)) return;
        const rotaHoursForDate = Number(row.dailyWorkedHours[date] || 0);
        const actualHoursForDate = Number(actualHoursOverrideMap.get(key) || 0);
        row.workedHours += actualHoursForDate - rotaHoursForDate;
        row.actualHoursOverrideDates.push({ date, rotaHours: rotaHoursForDate, actualHours: actualHoursForDate });
      });
      actualHoursOverrideMap.forEach((actualHoursForDate, key) => {
        const [employeeId, date] = key.split("|");
        if (employeeId !== row.employeeId || Object.prototype.hasOwnProperty.call(row.dailyWorkedHours, date)) return;
        row.workedHours += Number(actualHoursForDate || 0);
        row.actualHoursOverrideDates.push({ date, rotaHours: 0, actualHours: Number(actualHoursForDate || 0) });
      });
    });

    const rows = Array.from(totals.values())
      .map((row) => ({
        ...row,
        accountedHours: row.workedHours + row.annualLeaveHours + row.adjustmentHours,
        varianceHours:
          row.workedHours + row.annualLeaveHours + row.adjustmentHours - row.contractedHours,
      }))
      .filter((row) => row.active || row.workedHours > 0 || row.sicknessHours > 0)
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    return {
      rows,
      unmatchedNames: Array.from(unmatched).sort((a, b) => a.localeCompare(b)),
    };
  }

  function annualLeaveCoversDate(leave, dateId) {
    return (
      leave?.startDate &&
      leave?.endDate &&
      leave.startDate <= dateId &&
      leave.endDate >= dateId
    );
  }

  function contractHoursForDate(employee, dateId) {
    const history = Array.isArray(employee.contractHistory) ? employee.contractHistory : [];
    const effective = history.filter((item) => item.effectiveFrom <= dateId)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
    return Number(effective?.hours ?? employee.baselineContractedHours ?? employee.contractedHours ?? 0);
  }

  function payrollWeekIdForDate(dateId) {
    const day = parseLocalDate(dateId).getDay() || 7;
    return toDateId(addDays(dateId, -(day - 1)));
  }

  function payrollWeekContractHours(employee, weekId) {
    // The same day-effective, 1/7-per-day rule used for complete payroll weeks.
    // This also handles contracts that change in the middle of a calendar week.
    let hours = 0;
    for (let index = 0; index < 7; index += 1) {
      const dateId = toDateId(addDays(weekId, index));
      hours += Math.max(0, contractHoursForDate(employee, dateId)) / 7;
    }
    return hours;
  }

  async function buildPayrollContractAndLeaveHours(
    startDate,
    endDate,
    employeeList = employees
  ) {
    const contractedHoursByEmployee = new Map();
    const annualLeaveHoursByEmployee = new Map();
    const payrollAnnualLeave = annualLeave;
    const baseRotaCache = new Map();
    const startWeekId = payrollWeekIdForDate(startDate);
    const endWeekId = payrollWeekIdForDate(endDate);
    const lastCoveredDate = toDateId(addDays(endWeekId, 6));

    employeeList.forEach((employee) => {
      if (salary.covers(employee.id, startDate, endDate)) return;
      contractedHoursByEmployee.set(employee.id, 0);
      annualLeaveHoursByEmployee.set(employee.id, 0);
    });

    // Read every calendar week that intersects the payroll period, once.
    // Full-week context is necessary for a real weekly cap: capping each
    // partial pay-period fragment independently can exceed the same weekly
    // contract across two adjacent payroll periods.
    for (let weekId = startWeekId; weekId <= endWeekId;
      weekId = toDateId(addDays(weekId, 7))) {
      baseRotaCache.set(weekId, await getBaseRotaForWeek(weekId));
    }

    // A/L is accumulated BY CALENDAR WEEK, not for the payroll period as a
    // whole. Confirmed daily values take precedence over legacy base-derived
    // values, and each calendar week has its own effective contractual cap.
    const leaveByEmployee = new Map();
    const confirmedDates = new Set();
    function creditLeave(employeeId, dateId, hours, source) {
      if (dateId < startWeekId || dateId > lastCoveredDate ||
          !Number.isFinite(hours) || hours <= 0) return;
      let weeksForEmployee = leaveByEmployee.get(employeeId);
      if (!weeksForEmployee) {
        weeksForEmployee = new Map();
        leaveByEmployee.set(employeeId, weeksForEmployee);
      }
      const weekId = payrollWeekIdForDate(dateId);
      let dates = weeksForEmployee.get(weekId);
      if (!dates) {
        dates = new Map();
        weeksForEmployee.set(weekId, dates);
      }
      const old = dates.get(dateId) || { confirmed: 0, legacy: 0 };
      dates.set(dateId, { ...old, [source]: old[source] + hours });
    }

    // Confirmed A/L may include dates just outside the selected range but
    // INSIDE the same Monday-Sunday week. Include those in the weekly cap,
    // then credit only the dates belonging to this payroll period.
    payrollAnnualLeave.forEach((leave) => {
      if (!leave?.leaveHoursByDate) return;
      const employee = resolvePayrollEmployee(leave.staffName, employeeList);
      if (!employee) return;
      Object.entries(leave.leaveHoursByDate).forEach(([dateId, rawHours]) => {
        if (dateId < startWeekId || dateId > lastCoveredDate || salary.covers(employee.id, dateId)) return;
        confirmedDates.add(`${employee.id}|${dateId}`);
        creditLeave(employee.id, dateId, Number(rawHours), "confirmed");
      });
    });

    // Older A/L records do not have confirmed daily values: fall back to
    // that day's Base Rota shifts. Never add inferred hours on a date with
    // an explicit modern record (even if its approved hours are zero).
    for (let weekId = startWeekId; weekId <= endWeekId;
      weekId = toDateId(addDays(weekId, 7))) {
      const baseRota = baseRotaCache.get(weekId) || {};
      for (let dayIndex = 1; dayIndex <= 7; dayIndex += 1) {
        const dateId = toDateId(addDays(weekId, dayIndex - 1));
        SHIFTS.forEach((shift) => {
          const shiftHours = PAYROLL_SHIFT_HOURS[shift];
          if (!Number.isFinite(shiftHours)) return;
          const baseStaff = baseRota?.[dayIndex]?.[shift]?.staff || [];
          baseStaff.forEach((staffName) => {
            const employee = resolvePayrollEmployee(staffName, employeeList);
            if (!employee || salary.covers(employee.id, dateId) || confirmedDates.has(`${employee.id}|${dateId}`)) return;
            const onLeave = payrollAnnualLeave.some((leave) =>
              !leave?.leaveHoursByDate &&
              resolvePayrollEmployee(leave.staffName, employeeList)?.id === employee.id &&
              annualLeaveCoversDate(leave, dateId)
            );
            if (onLeave) creditLeave(employee.id, dateId, shiftHours, "legacy");
          });
        });
      }
    }

    // Complete Monday-Sunday weeks use the registered weekly contract.
    // Partial weeks use deterministic shift-by-shift allocation over the
    // ENTIRE calendar week, Monday through Sunday, in SHIFTS order. Each
    // eligible Base Rota shift receives up to its actual whole shift hours,
    // stopping once the weekly contract is used up. This avoids artificial
    // decimal hours from proportional allocation and ensures the same shift
    // has the same allocation in adjacent payroll periods. A dated contract
    // change partway through a week can still produce a fractional weekly
    // allowance because payrollWeekContractHours prorates by calendar day;
    // that separate, existing rule is deliberately preserved.
    employeeList.forEach((employee) => {
      if (salary.covers(employee.id, startDate, endDate)) return;
      let contractedTotal = 0;
      let annualLeaveTotal = 0;
      for (let weekId = startWeekId; weekId <= endWeekId;
        weekId = toDateId(addDays(weekId, 7))) {
        const weekEndId = toDateId(addDays(weekId, 6));
        const weeklyContract = payrollWeekContractHours(employee, weekId);
        // Treat a handover like a partial payroll week. Only hourly base
        // shifts consume the weekly cap, even when payroll spans the full week.
        const completeWeek = weekId >= startDate && weekEndId <= endDate &&
          !salary.overlaps(employee.id, weekId, weekEndId);

        if (completeWeek) {
          contractedTotal += weeklyContract;
        } else {
          const baseRota = baseRotaCache.get(weekId) || {};
          // Remove binary floating-point noise from the seven daily sevenths
          // (e.g. 16/7 * 7 = 15.999999999999996). Retain genuine fractions
          // from a midweek contract change or an explicitly fractional contract.
          let remainingWeeklyContract = Math.max(0, Math.round(weeklyContract * 1e8) / 1e8);
          for (let dayIndex = 1; dayIndex <= 7 && remainingWeeklyContract > 0; dayIndex += 1) {
            const dateId = toDateId(addDays(weekId, dayIndex - 1));
            // Bank/zero-hours dates cannot generate contractual hours.
            if (salary.covers(employee.id, dateId) || contractHoursForDate(employee, dateId) <= 0) continue;
            for (const shift of SHIFTS) {
              if (remainingWeeklyContract <= 0) break;
              const shiftHours = PAYROLL_SHIFT_HOURS[shift];
              if (!Number.isFinite(shiftHours) || shiftHours <= 0) continue;
              const baseStaff = baseRota?.[dayIndex]?.[shift]?.staff || [];
              if (!baseStaff.some((name) =>
                resolvePayrollEmployee(name, employeeList)?.id === employee.id)) continue;

              // This allocation is stable regardless of the date range being
              // calculated. For normal integer contracts, every allocation
              // is a whole hour; only a fractional contractual entitlement
              // (e.g. a midweek contract change) can leave a fraction.
              const allocatedHours = Math.min(shiftHours, remainingWeeklyContract);
              if (dateId >= startDate && dateId <= endDate) contractedTotal += allocatedHours;
              remainingWeeklyContract = Math.max(0, remainingWeeklyContract - allocatedHours);
            }
          }
        }

        const leaveDates = leaveByEmployee.get(employee.id)?.get(weekId);
        if (!leaveDates) continue;
        const dates = [...leaveDates.entries()];
        const confirmedTotal = dates.reduce((sum, [, hours]) => sum + hours.confirmed, 0);
        const legacyTotal = dates.reduce((sum, [, hours]) => sum + hours.legacy, 0);

        // A zero-hours worker may have separately accrued, explicitly
        // approved paid leave. Do not fabricate leave from their Base Rota;
        // retain confirmed paid hours because a zero-hours contract is not
        // evidence of zero statutory holiday entitlement.
        const confirmedAllowance = weeklyContract > 0
          ? Math.min(confirmedTotal, weeklyContract)
          : confirmedTotal;
        const legacyAllowance = weeklyContract > 0
          ? Math.min(legacyTotal, Math.max(0, weeklyContract - confirmedAllowance))
          : 0;
        const confirmedFactor = confirmedTotal > 0 ? confirmedAllowance / confirmedTotal : 0;
        const legacyFactor = legacyTotal > 0 ? legacyAllowance / legacyTotal : 0;

        dates.forEach(([dateId, hours]) => {
          if (dateId < startDate || dateId > endDate) return;
          annualLeaveTotal += hours.confirmed * confirmedFactor + hours.legacy * legacyFactor;
        });
      }
      contractedHoursByEmployee.set(employee.id, contractedTotal);
      annualLeaveHoursByEmployee.set(employee.id, annualLeaveTotal);
    });

    return { contractedHoursByEmployee, annualLeaveHoursByEmployee };
  }

  function buildFlattenedArchiveDays(weekId, baseRota, overrideData, dayNotes = {}) {
    return DAYS.map((day) => ({
      dayIndex: day.dayIndex,
      dayName: day.name,
      date: toDateId(addDays(weekId, day.dayIndex - 1)),
      dayNote: dayNotes?.[day.dayIndex] || dayNotes?.[String(day.dayIndex)] || "",
      shifts: SHIFTS.map((shift, sortOrder) => {
        const override = overrideData?.[day.dayIndex]?.[shift];
        const baseStaff = baseRota?.[day.dayIndex]?.[shift]?.staff || [];

        return {
          shift,
          sortOrder,
          staff: override?.staff ?? baseStaff,
          vacantSlots: Number(override?.vacantSlots ?? baseRota?.[day.dayIndex]?.[shift]?.vacantSlots ?? 0),
          note: override?.note || "",
        };
      }),
    }));
  }

}
function managerCalendar(link) {
  const periods = [];
  if (link?.current) {
    const uk = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit"
    });
    // The last change on a date determines that whole rota day's designation.
    const changes = new Map();
    for (const event of [...link.history, link.current]) {
      const [day, month, year] = uk.format(event.changedAt.toDate()).split("/");
      changes.set(`${year}-${month}-${day}`, event.employeeId);
    }
    for (const [date, id] of changes) {
      const last = periods[periods.length - 1];
      if (last && !last.until) {
        if (last.id === id) continue;
        last.until = date;
      }
      if (id) periods.push({ id, start: date, until: "" });
    }
  }
  function covers(id, start, end = start) {
    return periods.some(p => p.id === id && p.start <= start && (!p.until || end < p.until));
  }
  function overlaps(id, start, end) {
    return periods.some(p => p.id === id && p.start <= end && (!p.until || start < p.until));
  }
  // Split a sickness episode at each boundary, keeping only hourly segments.
  function sicknessSegments(record) {
    const { employeeId, startDate, endDate } = record;
    if (!overlaps(employeeId, startDate, endDate)) return [record];
    const segments = [];
    let cursor = startDate;
    function append(end) {
      if (end < cursor) return;
      const entries = Object.entries(record.absenceHoursByDate || {})
        .filter(([day]) => day >= cursor && day <= end);
      segments.push({ ...record, startDate: cursor, endDate: end, hourlySegment: true,
        absenceHoursByDate: Object.fromEntries(entries) });
    }
    for (const p of periods) {
      if (p.id !== employeeId || p.start > endDate || (p.until && p.until <= cursor)) continue;
      if (p.start > cursor) append(toDateId(addDays(p.start, -1)));
      if (!p.until || p.until > endDate) return segments;
      cursor = p.until;
    }
    append(endDate);
    return segments;
  }
  return { covers, overlaps, sicknessSegments };
}

const SHIFTS = ["Manager\n9am-5pm", "9am-5pm", "5pm-10pm", "10pm-9am"];

const PAYROLL_SHIFT_HOURS = {
  "Manager\n9am-5pm": 8,
  "9am-5pm": 8,
  "5pm-10pm": 5,
  "10pm-9am": 11,
};

const DAYS = [
  { dayIndex: 1, name: "Monday" },
  { dayIndex: 2, name: "Tuesday" },
  { dayIndex: 3, name: "Wednesday" },
  { dayIndex: 4, name: "Thursday" },
  { dayIndex: 5, name: "Friday" },
  { dayIndex: 6, name: "Saturday" },
  { dayIndex: 7, name: "Sunday" },
];

function parseLocalDate(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function addDays(dateString, days) {
  const date = parseLocalDate(dateString);
  date.setDate(date.getDate() + days);
  return date;
}
function toDateId(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
function stripShadow(name) {
  return String(name || "").trim().replace(/\s*\(Shadow\)$/i, "").trim();
}
  function snapshotToRota(snapshot) {
    const rotaData = {};

    snapshot.forEach((shiftDoc) => {
      const data = shiftDoc.data();

      if (!rotaData[data.dayIndex]) {
        rotaData[data.dayIndex] = {};
      }

      rotaData[data.dayIndex][data.shift] = {
        staff: data.staff || [],
        vacantSlots: Math.max(0, Number(data.vacantSlots) || 0),
        id: shiftDoc.id,
      };
    });

    return rotaData;
  }

  function normalisePayrollName(name) {
    return stripShadow(name).replace(/\s+/g, " ").toLowerCase();
  }
