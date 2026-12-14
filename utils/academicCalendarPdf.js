'use strict';

const PDFDocument = require('pdfkit');

const PAGE = {
  left: 32,
  right: 563,
  top: 28,
  bottom: 778,
  width: 531, // 595.28 - 64
};

const CATEGORIES = {
  national_holiday: { key: 'national_holiday', label: 'National Holiday', color: '#dc2626', bg: '#fef2f2', border: '#fecaca', priority: 10 },
  regional_holiday: { key: 'regional_holiday', label: 'Regional Holiday', color: '#0d9488', bg: '#f0fdfa', border: '#99f6e4', priority: 9 },
  holiday:          { key: 'holiday',          label: 'School Holiday',   color: '#16a34a', bg: '#f0fdf4', border: '#bbf7d0', priority: 8 },
  exam:             { key: 'exam',             label: 'Exam / Result',    color: '#ea580c', bg: '#fff7ed', border: '#fed7aa', priority: 11 },
  fee_deadline:     { key: 'fee_deadline',     label: 'Fee Deadline',     color: '#d97706', bg: '#fffbeb', border: '#fde68a', priority: 7 },
  meeting:          { key: 'meeting',          label: 'Meeting / PTM',    color: '#2563eb', bg: '#eff6ff', border: '#bfdbfe', priority: 6 },
  sports:           { key: 'sports',           label: 'Sports',           color: '#7c3aed', bg: '#f5f3ff', border: '#ddd6fe', priority: 5 },
  cultural:         { key: 'cultural',         label: 'Cultural',         color: '#db2777', bg: '#fdf2f8', border: '#fbcfe8', priority: 4 },
  other:            { key: 'other',            label: 'Other',            color: '#475569', bg: '#f8fafc', border: '#cbd5e1', priority: 3 },
};

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const MONTH_HEADER_PALETTE = [
  '#3730a3', '#4338ca', '#4f46e5', '#0f766e',
  '#0369a1', '#1d4ed8', '#6d28d9', '#be185d',
  '#b45309', '#047857', '#334155', '#4f46e5',
];

function getCategoryStyle(ev) {
  const type = ev?.event_type;
  const holidayType = ev?.holiday_type;
  const title = String(ev?.title || '').toLowerCase();

  if (type === 'exam' || type === 'result') return CATEGORIES.exam;
  if (type === 'fee_deadline') return CATEGORIES.fee_deadline;
  if (type === 'meeting') return CATEGORIES.meeting;
  if (type === 'sports') return CATEGORIES.sports;
  if (type === 'cultural') return CATEGORIES.cultural;

  if (type === 'holiday') {
    if (
      holidayType === 'national' ||
      title.includes('republic day') ||
      title.includes('independence day') ||
      title.includes('gandhi jayanti')
    ) {
      return CATEGORIES.national_holiday;
    }
    if (holidayType === 'regional') {
      return CATEGORIES.regional_holiday;
    }
    return CATEGORIES.holiday;
  }

  return CATEGORIES.other;
}

function toIsoDate(val) {
  if (!val) return '';
  if (typeof val === 'string') return val.slice(0, 10);
  const d = new Date(val);
  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function parseUtcDate(str) {
  const iso = toIsoDate(str);
  if (!iso || iso.length < 10) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  return isNaN(d.getTime()) ? null : d;
}

function formatReadableDate(str, { includeWeekday = false, shortYear = false } = {}) {
  const d = parseUtcDate(str);
  if (!d) return String(str || '');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = months[d.getUTCMonth()];
  const yr = shortYear ? String(d.getUTCFullYear()).slice(-2) : d.getUTCFullYear();
  const base = `${day} ${mon} ${yr}`;
  return includeWeekday ? `${base} (${WEEKDAY_SHORT[d.getUTCDay()]})` : base;
}

function formatTime12(timeStr) {
  if (!timeStr) return '';
  const parts = String(timeStr).split(':');
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1] || '0', 10);
  if (isNaN(h) || isNaN(m)) return String(timeStr);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

function formatGeneratedDate() {
  return new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatWorkingDaysSummary(workingDays) {
  if (!workingDays) return 'Mon – Sat (Sunday Off)';
  const workingLabels = DAY_KEYS
    .map((key, idx) => (workingDays[key] ? WEEKDAY_SHORT[idx] : null))
    .filter(Boolean);
  const offLabels = DAY_KEYS
    .map((key, idx) => (!workingDays[key] ? WEEKDAY_SHORT[idx] : null))
    .filter(Boolean);

  if (workingLabels.length === 0) return 'Custom schedule';
  if (offLabels.length === 0) return 'All 7 Days';
  return `${workingLabels.join(', ')} (${offLabels.join(', ')} Off)`;
}

function getSessionMonths(session, selectedMonth, selectedYear) {
  if (selectedMonth && selectedYear) {
    return [{ year: parseInt(selectedYear, 10), month: parseInt(selectedMonth, 10) - 1 }];
  }

  const start = parseUtcDate(session?.start_date) || parseUtcDate('2026-03-01');
  const end = parseUtcDate(session?.end_date) || parseUtcDate('2027-02-28');

  const months = [];
  let y = start.getUTCFullYear();
  let m = start.getUTCMonth();
  const endY = end.getUTCFullYear();
  const endM = end.getUTCMonth();

  while (y < endY || (y === endY && m <= endM)) {
    months.push({ year: y, month: m });
    m += 1;
    if (m > 11) {
      m = 0;
      y += 1;
    }
    if (months.length >= 24) break;
  }

  return months.length > 0 ? months : [{ year: 2026, month: 3 }];
}

function buildEventsMap(events) {
  const map = {};
  (events || []).forEach((ev) => {
    const start = parseUtcDate(ev.start_date);
    const end = parseUtcDate(ev.end_date || ev.start_date) || start;
    if (!start || !end) return;

    const curr = new Date(start);
    let safety = 0;
    while (curr <= end && safety < 400) {
      const key = curr.toISOString().slice(0, 10);
      if (!map[key]) map[key] = [];
      map[key].push(ev);
      curr.setUTCDate(curr.getUTCDate() + 1);
      safety += 1;
    }
  });
  return map;
}

function drawDocumentHeader(doc, { school, session, viewTitle, statsText, filterText }) {
  // Top Indigo accent strip
  doc.rect(PAGE.left, 24, PAGE.width, 3.5).fill('#4f46e5');

  const schoolName = (school?.name || 'Academic Institution').toUpperCase();
  doc
    .font('Helvetica-Bold')
    .fontSize(schoolName.length > 34 ? 14 : 16)
    .fillColor('#0f172a')
    .text(schoolName, PAGE.left, 35, { width: PAGE.width, align: 'center' });

  const metaParts = [
    school?.address || null,
    school?.phone ? `Tel: ${school.phone}` : null,
    school?.email || null,
  ].filter(Boolean);

  if (metaParts.length > 0) {
    doc
      .font('Helvetica')
      .fontSize(7.8)
      .fillColor('#64748b')
      .text(metaParts.join('   •   '), PAGE.left, doc.y + 1.5, {
        width: PAGE.width,
        align: 'center',
      });
  }

  const sessionRange = session?.start_date && session?.end_date
    ? `${formatReadableDate(session.start_date)} – ${formatReadableDate(session.end_date)}`
    : '';

  doc
    .font('Helvetica-Bold')
    .fontSize(11)
    .fillColor('#4f46e5')
    .text(`ACADEMIC CALENDAR ${session?.name ? `(${session.name})` : ''} — ${viewTitle}`, PAGE.left, doc.y + 5, {
      width: PAGE.width,
      align: 'center',
    });

  const subParts = [sessionRange ? `Session Period: ${sessionRange}` : null, filterText || null].filter(Boolean);
  if (subParts.length > 0) {
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#475569')
      .text(subParts.join('   |   '), PAGE.left, doc.y + 1.5, {
        width: PAGE.width,
        align: 'center',
      });
  }

  const barY = doc.y + 7;
  doc.roundedRect(PAGE.left, barY, PAGE.width, 22, 4).fillAndStroke('#f8fafc', '#e2e8f0');

  doc
    .font('Helvetica-Bold')
    .fontSize(7.8)
    .fillColor('#1e293b')
    .text(statsText, PAGE.left + 10, barY + 6.5, { width: 375, lineBreak: false, ellipsis: true });

  doc
    .font('Helvetica')
    .fontSize(7.5)
    .fillColor('#64748b')
    .text(`Generated: ${formatGeneratedDate()}`, PAGE.left + 385, barY + 6.5, {
      width: PAGE.width - 395,
      align: 'right',
    });

  return barY + 28;
}

function drawLegendStrip(doc, y, usedCategoryKeys) {
  const legendOrder = [
    CATEGORIES.national_holiday,
    CATEGORIES.regional_holiday,
    CATEGORIES.holiday,
    CATEGORIES.exam,
    CATEGORIES.fee_deadline,
    CATEGORIES.meeting,
    CATEGORIES.sports,
    CATEGORIES.cultural,
    CATEGORIES.other,
  ].filter((cat) => (usedCategoryKeys.size === 0 ? ['national_holiday', 'holiday', 'exam', 'meeting'].includes(cat.key) : usedCategoryKeys.has(cat.key)));

  // Always show core categories even if some are currently 0 so readers understand the grid key
  const items = legendOrder.length >= 4
    ? legendOrder
    : [CATEGORIES.national_holiday, CATEGORIES.holiday, CATEGORIES.exam, CATEGORIES.meeting, CATEGORIES.cultural];

  doc.roundedRect(PAGE.left, y, PAGE.width, 22, 4).fillAndStroke('#ffffff', '#e2e8f0');

  doc
    .font('Helvetica-Bold')
    .fontSize(7)
    .fillColor('#475569')
    .text('LEGEND:', PAGE.left + 10, y + 7.5);

  let cx = PAGE.left + 54;
  items.forEach((cat) => {
    doc.font('Helvetica-Bold').fontSize(7);
    const labelW = doc.widthOfString(cat.label);
    const itemW = 14 + labelW + 10;
    if (cx + itemW > PAGE.right - 6) return;

    doc.circle(cx + 4, y + 11, 3.8).fill(cat.color);
    doc.fillColor('#334155').text(cat.label, cx + 11, y + 7.5, { lineBreak: false });
    cx += itemW;
  });

  // Weekend Sunday indicator on far right
  const sunW = 78;
  if (cx + sunW <= PAGE.right - 6) {
    doc.roundedRect(PAGE.right - sunW - 8, y + 6, 10, 10, 2).fill('#fef2f2');
    doc.font('Helvetica-Bold').fontSize(6.5).fillColor('#dc2626').text('S', PAGE.right - sunW - 8, y + 8, { width: 10, align: 'center' });
    doc.font('Helvetica').fontSize(7).fillColor('#64748b').text('Sunday Off', PAGE.right - sunW + 5, y + 7.5);
  }

  return y + 29;
}

function drawMiniMonthCard(doc, { year, month, x, y, width, height, eventsMap, workingDays, headerColor }) {
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const headerH = 18;
  const wkH = 13;

  // Card background + border
  doc.roundedRect(x, y, width, height, 5).fillAndStroke('#ffffff', '#e2e8f0');

  // Top rounded-looking header strip
  doc.save();
  doc.roundedRect(x, y, width, headerH + 4, 5).clip();
  doc.rect(x, y, width, headerH).fill(headerColor);
  doc.restore();

  // Count events inside this month
  const totalDays = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  let monthEventCount = 0;
  for (let d = 1; d <= totalDays; d += 1) {
    const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (eventsMap[key]?.length) monthEventCount += eventsMap[key].length;
  }

  doc
    .font('Helvetica-Bold')
    .fontSize(7.8)
    .fillColor('#ffffff')
    .text(`${monthNames[month].toUpperCase()} ${year}`, x + 8, y + 5, { width: width - 38, lineBreak: false });

  if (monthEventCount > 0) {
    doc.save();
    doc.fillOpacity(0.22);
    doc.roundedRect(x + width - 26, y + 3.5, 20, 11, 5.5).fill('#ffffff');
    doc.restore();
    doc
      .font('Helvetica-Bold')
      .fontSize(6.5)
      .fillColor('#ffffff')
      .text(String(monthEventCount), x + width - 26, y + 5.5, { width: 20, align: 'center' });
  }

  // Weekday header (Sun..Sat matching app UI)
  const colW = (width - 8) / 7;
  const gridLeft = x + 4;
  const wkY = y + headerH + 3;
  const wkLetters = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

  wkLetters.forEach((letter, idx) => {
    const isOffDay = workingDays ? !workingDays[DAY_KEYS[idx]] : idx === 0;
    doc
      .font('Helvetica-Bold')
      .fontSize(6.5)
      .fillColor(isOffDay ? '#dc2626' : '#64748b')
      .text(letter, gridLeft + idx * colW, wkY, { width: colW, align: 'center' });
  });

  doc.moveTo(x + 4, wkY + wkH - 2).lineTo(x + width - 4, wkY + wkH - 2).strokeColor('#f1f5f9').lineWidth(0.6).stroke();

  // Day grid (6 rows max, clean spacing so circles never overlap)
  const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay(); // 0=Sun..6=Sat
  const rowsTop = wkY + wkH;
  const rowH = (height - (rowsTop - y) - 4) / 6;

  let dayNum = 1;
  let row = 0;

  while (dayNum <= totalDays) {
    for (let col = 0; col < 7; col += 1) {
      if ((row === 0 && col < firstDow) || dayNum > totalDays) continue;

      const cellX = gridLeft + col * colW;
      const cellY = rowsTop + row * rowH;
      const dateKey = `${year}-${String(month + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
      const dayEvents = eventsMap[dateKey] || [];
      const isOffDay = workingDays ? !workingDays[DAY_KEYS[col]] : col === 0;

      if (dayEvents.length > 0) {
        // Pick highest priority category for day circle
        const sortedCats = [...dayEvents].sort((a, b) => getCategoryStyle(b).priority - getCategoryStyle(a).priority);
        const primaryCat = getCategoryStyle(sortedCats[0]);
        const cx = cellX + colW / 2;
        const cy = cellY + rowH / 2;

        doc.circle(cx, cy, 5.8).fill(primaryCat.color);
        if (dayEvents.length > 1) {
          doc.circle(cx + 5.2, cy - 4.5, 1.8).fill('#0f172a');
        }
        doc
          .font('Helvetica-Bold')
          .fontSize(6.5)
          .fillColor('#ffffff')
          .text(String(dayNum), cellX, cy - 3.2, { width: colW, align: 'center' });
      } else {
        if (isOffDay) {
          doc.roundedRect(cellX + 2, cellY + 1.5, colW - 4, rowH - 3, 2.5).fill('#fef2f2');
        }
        doc
          .font(isOffDay ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(6.5)
          .fillColor(isOffDay ? '#dc2626' : '#334155')
          .text(String(dayNum), cellX, cellY + rowH / 2 - 3.2, { width: colW, align: 'center' });
      }

      dayNum += 1;
    }
    row += 1;
  }
}

function drawSessionOverviewCard(doc, { x, y, width, height, session, events, workingDays }) {
  doc.roundedRect(x, y, width, height, 5).fillAndStroke('#f8fafc', '#e2e8f0');

  doc.save();
  doc.roundedRect(x, y, width, 22, 5).clip();
  doc.rect(x, y, width, 18).fill('#0f172a');
  doc.restore();

  doc
    .font('Helvetica-Bold')
    .fontSize(7.5)
    .fillColor('#ffffff')
    .text('SESSION SUMMARY', x + 8, y + 5, { width: width - 16 });

  const holidayRows = events.filter((e) => e.event_type === 'holiday');
  const nationalCnt = holidayRows.filter((e) => getCategoryStyle(e).key === 'national_holiday').length;
  const regionalCnt = holidayRows.filter((e) => getCategoryStyle(e).key === 'regional_holiday').length;
  const schoolHolCnt = holidayRows.length - nationalCnt - regionalCnt;
  const holBreakdown = [
    nationalCnt > 0 ? `${nationalCnt} National` : null,
    regionalCnt > 0 ? `${regionalCnt} Regional` : null,
    schoolHolCnt > 0 ? `${schoolHolCnt} School` : null,
  ].filter(Boolean).join(', ');
  const academicEventsCnt = events.length - holidayRows.length;

  const lines = [
    { label: 'Working Schedule', value: formatWorkingDaysSummary(workingDays) },
    { label: 'Total Holidays', value: holBreakdown ? `${holidayRows.length} (${holBreakdown})` : String(holidayRows.length) },
    { label: 'Academic Events', value: `${academicEventsCnt} scheduled` },
    { label: 'Session Dates', value: session?.start_date && session?.end_date ? `${formatReadableDate(session.start_date, { shortYear: true })} – ${formatReadableDate(session.end_date, { shortYear: true })}` : 'N/A' },
  ];

  let ly = y + 26;
  lines.forEach((item) => {
    doc.font('Helvetica-Bold').fontSize(6.5).fillColor('#64748b').text(item.label.toUpperCase(), x + 8, ly, { width: width - 16 });
    doc.font('Helvetica-Bold').fontSize(7.4).fillColor('#0f172a').text(item.value, x + 8, ly + 8.5, { width: width - 16, lineBreak: false, ellipsis: true });
    ly += 25;
  });
}

function drawLargeSingleMonth(doc, { year, month, startY, eventsMap, workingDays }) {
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const x = PAGE.left;
  const width = PAGE.width;
  const headerH = 26;
  const wkH = 18;
  const totalH = 384;

  doc.roundedRect(x, startY, width, totalH, 6).fillAndStroke('#ffffff', '#cbd5e1');
  doc.save();
  doc.roundedRect(x, startY, width, headerH + 4, 6).clip();
  doc.rect(x, startY, width, headerH).fill('#3730a3');
  doc.restore();

  doc
    .font('Helvetica-Bold')
    .fontSize(11)
    .fillColor('#ffffff')
    .text(`${monthNames[month].toUpperCase()} ${year}`, x, startY + 7.5, { width, align: 'center' });

  const colW = width / 7;
  WEEKDAY_SHORT.forEach((wk, i) => {
    const isOff = workingDays ? !workingDays[DAY_KEYS[i]] : i === 0;
    doc
      .font('Helvetica-Bold')
      .fontSize(8)
      .fillColor(isOff ? '#dc2626' : '#475569')
      .text(wk.toUpperCase(), x + i * colW, startY + headerH + 5, { width: colW, align: 'center' });
  });

  const gridTop = startY + headerH + wkH;
  const cellH = (totalH - headerH - wkH) / 6;
  const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const totalDays = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

  let dayNum = 1;
  for (let row = 0; row < 6; row += 1) {
    for (let col = 0; col < 7; col += 1) {
      const cellX = x + col * colW;
      const cellY = gridTop + row * cellH;
      const isOff = workingDays ? !workingDays[DAY_KEYS[col]] : col === 0;

      if (isOff) {
        doc.rect(cellX, cellY, colW, cellH).fill('#fef2f2');
      }
      doc.rect(cellX, cellY, colW, cellH).strokeColor('#e2e8f0').lineWidth(0.5).stroke();

      if ((row === 0 && col < firstDow) || dayNum > totalDays) continue;

      const dateKey = `${year}-${String(month + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
      const dayEvents = eventsMap[dateKey] || [];

      doc
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .fillColor(isOff ? '#dc2626' : '#1e293b')
        .text(String(dayNum), cellX + 4, cellY + 4, { width: colW - 8, align: 'right' });

      let pillY = cellY + 17;
      dayEvents.slice(0, 3).forEach((ev) => {
        const cat = getCategoryStyle(ev);
        doc.roundedRect(cellX + 3, pillY, colW - 6, 10.5, 2).fill(cat.color);
        doc
          .font('Helvetica-Bold')
          .fontSize(5.5)
          .fillColor('#ffffff')
          .text(ev.title || '', cellX + 5, pillY + 2.2, { width: colW - 10, height: 8, ellipsis: true, lineBreak: false });
        pillY += 12;
      });
      if (dayEvents.length > 3) {
        doc
          .font('Helvetica-Bold')
          .fontSize(5.5)
          .fillColor('#64748b')
          .text(`+${dayEvents.length - 3} more`, cellX + 4, pillY, { width: colW - 8 });
      }

      dayNum += 1;
    }
  }

  return startY + totalH + 14;
}

function drawEventsScheduleTable(doc, { events, startY, school, session, viewTitle, filterText, statsText }) {
  const COLS = {
    mon:      { x: PAGE.left + 6,   w: 38 },
    date:     { x: PAGE.left + 50,  w: 112 },
    title:    { x: PAGE.left + 168, w: 170 },
    category: { x: PAGE.left + 344, w: 86 },
    details:  { x: PAGE.left + 436, w: 89 },
  };

  const drawTableHeader = (y) => {
    doc.roundedRect(PAGE.left, y, PAGE.width, 20, 3).fill('#0f172a');
    doc.font('Helvetica-Bold').fontSize(7.2).fillColor('#ffffff');
    doc.text('MONTH', COLS.mon.x, y + 6.5, { width: COLS.mon.w });
    doc.text('DATE & DAY', COLS.date.x, y + 6.5, { width: COLS.date.w });
    doc.text('EVENT / HOLIDAY', COLS.title.x, y + 6.5, { width: COLS.title.w });
    doc.text('CATEGORY', COLS.category.x, y + 6.5, { width: COLS.category.w });
    doc.text('AUDIENCE & TIME', COLS.details.x, y + 6.5, { width: COLS.details.w });
    return y + 20;
  };

  let tableY = drawTableHeader(startY);

  if (!events || events.length === 0) {
    doc
      .font('Helvetica-Oblique')
      .fontSize(9)
      .fillColor('#64748b')
      .text('No holidays or events scheduled for the selected filters.', PAGE.left + 6, tableY + 14);
    return tableY + 34;
  }

  const sorted = [...events].sort((a, b) => toIsoDate(a.start_date).localeCompare(toIsoDate(b.start_date)));
  const monthsShort = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

  sorted.forEach((ev, idx) => {
    const startStr = toIsoDate(ev.start_date);
    const endStr = toIsoDate(ev.end_date || ev.start_date) || startStr;
    const sd = parseUtcDate(startStr);
    const monthCode = sd ? monthsShort[sd.getUTCMonth()] : '---';
    const mColor = sd ? MONTH_HEADER_PALETTE[sd.getUTCMonth()] : '#475569';

    const dateText = startStr === endStr
      ? formatReadableDate(startStr, { includeWeekday: true })
      : `${formatReadableDate(startStr)} – ${formatReadableDate(endStr)}`;

    const titleStr = String(ev.title || 'Untitled');
    const descStr = ev.description ? String(ev.description).trim() : '';

    doc.font('Helvetica-Bold').fontSize(8.2);
    const titleH = doc.heightOfString(titleStr, { width: COLS.title.w });
    let descH = 0;
    if (descStr) {
      doc.font('Helvetica').fontSize(7.1);
      descH = Math.min(22, doc.heightOfString(descStr, { width: COLS.title.w }));
    }

    const audLabel = ev.audience ? `${ev.audience.charAt(0).toUpperCase()}${ev.audience.slice(1)}` : 'Everyone';
    const classLabel = ev.target_class_name ? ` (${ev.target_class_name})` : '';
    const timeLabel = ev.is_all_day
      ? 'All Day'
      : `${formatTime12(ev.start_time)}${ev.end_time ? ` – ${formatTime12(ev.end_time)}` : ''}`;
    const detailStr = `${audLabel}${classLabel}\n${timeLabel}`;

    doc.font('Helvetica').fontSize(7.2);
    const detailH = doc.heightOfString(detailStr, { width: COLS.details.w });

    const rowHeight = Math.max(26, Math.ceil(Math.max(titleH + (descH ? descH + 2 : 0), detailH)) + 10);

    if (tableY + rowHeight > PAGE.bottom) {
      doc.addPage();
      const nextY = drawDocumentHeader(doc, { school, session, viewTitle, statsText, filterText });
      tableY = drawTableHeader(nextY + 4);
    }

    if (idx % 2 === 1) {
      doc.rect(PAGE.left, tableY, PAGE.width, rowHeight).fill('#f8fafc');
    }

    // Month pill
    doc.roundedRect(COLS.mon.x, tableY + 6, 32, 14, 3).fill(mColor);
    doc
      .font('Helvetica-Bold')
      .fontSize(7)
      .fillColor('#ffffff')
      .text(monthCode, COLS.mon.x, tableY + 9.5, { width: 32, align: 'center' });

    // Date & Day
    doc
      .font('Helvetica-Bold')
      .fontSize(7.7)
      .fillColor('#0f172a')
      .text(dateText, COLS.date.x, tableY + 6, { width: COLS.date.w });

    // Title & Description
    doc
      .font('Helvetica-Bold')
      .fontSize(8.2)
      .fillColor('#0f172a')
      .text(titleStr, COLS.title.x, tableY + 5.5, { width: COLS.title.w });

    if (descStr) {
      doc
        .font('Helvetica')
        .fontSize(7.1)
        .fillColor('#64748b')
        .text(descStr, COLS.title.x, tableY + 6 + titleH + 1, { width: COLS.title.w, height: 22, ellipsis: true });
    }

    // Category pill
    const cat = getCategoryStyle(ev);
    doc.roundedRect(COLS.category.x, tableY + 6, COLS.category.w - 4, 14, 7).fillAndStroke(cat.bg, cat.border);
    doc
      .font('Helvetica-Bold')
      .fontSize(6.6)
      .fillColor(cat.color)
      .text(cat.label, COLS.category.x + 2, tableY + 9.5, { width: COLS.category.w - 8, align: 'center', lineBreak: false });

    // Audience & Time
    doc
      .font('Helvetica')
      .fontSize(7.2)
      .fillColor('#334155')
      .text(detailStr, COLS.details.x, tableY + 5.5, { width: COLS.details.w });

    doc
      .moveTo(PAGE.left, tableY + rowHeight)
      .lineTo(PAGE.right, tableY + rowHeight)
      .strokeColor('#e2e8f0')
      .lineWidth(0.5)
      .stroke();

    tableY += rowHeight;
  });

  return tableY;
}

function drawPageFooters(doc, school, session) {
  const range = doc.bufferedPageRange();
  const total = range.count;

  for (let i = 0; i < total; i += 1) {
    doc.switchToPage(i);
    const oldMargins = doc.page.margins;
    doc.page.margins = { top: 0, bottom: 0, left: 0, right: 0 };

    doc.moveTo(PAGE.left, 792).lineTo(PAGE.right, 792).strokeColor('#cbd5e1').lineWidth(0.6).stroke();

    const leftFooter = [
      school?.name || 'Academic Calendar',
      session?.name ? `Session ${session.name}` : null,
      'Note: Dates are subject to school administrative notifications.',
    ].filter(Boolean).join('  •  ');

    doc
      .font('Helvetica')
      .fontSize(7)
      .fillColor('#64748b')
      .text(leftFooter, PAGE.left, 800, { width: 430, lineBreak: false, ellipsis: true });

    doc
      .font('Helvetica-Bold')
      .fontSize(7.5)
      .fillColor('#334155')
      .text(`Page ${i + 1} of ${total}`, PAGE.right - 90, 800, { width: 90, align: 'right' });

    doc.page.margins = oldMargins;
  }
}

/**
 * Generates an improved A4 Academic Calendar PDF (Calendar Grid + Complete Schedule Appendix or List View).
 */
async function generateAcademicCalendarPdf(data) {
  const {
    school = {},
    session = {},
    events = [],
    workingDays = null,
    viewType = 'calendar',
    selectedMonth,
    selectedYear,
    filters = {},
  } = data;

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: PAGE.left, size: 'A4', bufferPages: true });
      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', (err) => reject(err));

      const holidayCount = events.filter((e) => e.event_type === 'holiday').length;
      const eventCount = events.length - holidayCount;
      const statsText = `Total: ${events.length}   •   Holidays: ${holidayCount}   •   Events: ${eventCount}   •   Working: ${formatWorkingDaysSummary(workingDays)}`;

      const filterParts = [];
      if (filters.event_type) filterParts.push(`Type: ${filters.event_type.replaceAll('_', ' ')}`);
      if (filters.audience) filterParts.push(`Audience: ${filters.audience}`);
      const filterText = filterParts.length > 0 ? `Filters: ${filterParts.join(', ')}` : '';

      const eventsMap = buildEventsMap(events);
      const usedCategories = new Set(events.map((e) => getCategoryStyle(e).key));

      if (viewType === 'calendar') {
        const sessionMonths = getSessionMonths(session, selectedMonth, selectedYear);

        if (selectedMonth && selectedYear) {
          const { year, month } = sessionMonths[0];
          let y = drawDocumentHeader(doc, { school, session, viewTitle: 'MONTHLY CALENDAR', statsText, filterText });
          y = drawLegendStrip(doc, y, usedCategories);
          y = drawLargeSingleMonth(doc, { year, month, startY: y, eventsMap, workingDays });

          doc
            .font('Helvetica-Bold')
            .fontSize(9.5)
            .fillColor('#0f172a')
            .text('SCHEDULE FOR THIS MONTH', PAGE.left, y);
          drawEventsScheduleTable(doc, {
            events,
            startY: y + 14,
            school,
            session,
            viewTitle: 'MONTHLY SCHEDULE',
            filterText,
            statsText,
          });
        } else {
          // Page 1+: Full Session Grid (up to 12 month slots per page in 3x4 grid)
          let y = drawDocumentHeader(doc, { school, session, viewTitle: 'SESSION OVERVIEW', statsText, filterText });
          y = drawLegendStrip(doc, y, usedCategories);

          const colGap = 11;
          const rowGap = 10;
          const colW = (PAGE.width - colGap * 2) / 3;
          const availableH = 770 - y;
          const rowH = Math.min(138, Math.floor((availableH - rowGap * 3) / 4));

          sessionMonths.forEach((slot, idx) => {
            if (idx > 0 && idx % 12 === 0) {
              doc.addPage();
              const nextY = drawDocumentHeader(doc, { school, session, viewTitle: 'SESSION OVERVIEW (CONT.)', statsText, filterText });
              y = drawLegendStrip(doc, nextY, usedCategories);
            }
            const pageSlotIdx = idx % 12;
            const colIdx = pageSlotIdx % 3;
            const rowIdx = Math.floor(pageSlotIdx / 3);
            const cardX = PAGE.left + colIdx * (colW + colGap);
            const cardY = y + rowIdx * (rowH + rowGap);

            drawMiniMonthCard(doc, {
              year: slot.year,
              month: slot.month,
              x: cardX,
              y: cardY,
              width: colW,
              height: rowH,
              eventsMap,
              workingDays,
              headerColor: MONTH_HEADER_PALETTE[slot.month % MONTH_HEADER_PALETTE.length],
            });
          });

          // If the last grid page has an open 12th slot (e.g. 11-month session like Mar-Jan), place the Session Summary card there
          if (sessionMonths.length % 12 !== 0) {
            const summaryIdx = sessionMonths.length % 12;
            const colIdx = summaryIdx % 3;
            const rowIdx = Math.floor(summaryIdx / 3);
            drawSessionOverviewCard(doc, {
              x: PAGE.left + colIdx * (colW + colGap),
              y: y + rowIdx * (rowH + rowGap),
              width: colW,
              height: rowH,
              session,
              events,
              workingDays,
            });
          }

          // Page 2+: Complete Chronological Schedule Appendix (all Holidays + Events)
          doc.addPage();
          const schedY = drawDocumentHeader(doc, { school, session, viewTitle: 'SCHEDULE OF HOLIDAYS & EVENTS', statsText, filterText });
          drawEventsScheduleTable(doc, {
            events,
            startY: schedY + 4,
            school,
            session,
            viewTitle: 'SCHEDULE OF HOLIDAYS & EVENTS',
            filterText,
            statsText,
          });
        }
      } else {
        // List View Table
        const y = drawDocumentHeader(doc, { school, session, viewTitle: 'SCHEDULE LIST VIEW', statsText, filterText });
        drawEventsScheduleTable(doc, {
          events,
          startY: y + 4,
          school,
          session,
          viewTitle: 'SCHEDULE LIST VIEW',
          filterText,
          statsText,
        });
      }

      drawPageFooters(doc, school, session);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = { generateAcademicCalendarPdf };
