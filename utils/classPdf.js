'use strict';

const PDFDocument = require('pdfkit');

const PAGE = {
  left: 40,
  right: 555,
  top: 40,
  bottom: 782,
  width: 515,
};

function formatClassTitle(cls) {
  if (!cls) return 'Class';
  if (cls.display_name) return cls.display_name;
  const streamSuffix = cls.stream && cls.stream !== 'regular'
    ? ` (${cls.stream.charAt(0).toUpperCase()}${cls.stream.slice(1)})`
    : '';
  return `${cls.name || 'Class'}${streamSuffix}`;
}

function formatDateLabel() {
  return new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function drawDocumentHeader(doc, { school, title, subtitle, statsLeft, dateStr }) {
  doc
    .rect(PAGE.left, 26, PAGE.width, 3.5)
    .fill('#4f46e5');

  doc
    .font('Helvetica-Bold')
    .fontSize(16.5)
    .fillColor('#0f172a')
    .text((school?.name || 'School').toUpperCase(), PAGE.left, 38, {
      width: PAGE.width,
      align: 'center',
    });

  const metaParts = [school?.address, school?.phone ? `Tel: ${school.phone}` : null].filter(Boolean);
  if (metaParts.length > 0) {
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#64748b')
      .text(metaParts.join('  •  '), PAGE.left, doc.y + 1, {
        width: PAGE.width,
        align: 'center',
      });
  }

  doc
    .font('Helvetica-Bold')
    .fontSize(11.5)
    .fillColor('#4f46e5')
    .text(title, PAGE.left, doc.y + 5, {
      width: PAGE.width,
      align: 'center',
    });

  if (subtitle) {
    doc
      .font('Helvetica')
      .fontSize(8.5)
      .fillColor('#475569')
      .text(subtitle, PAGE.left, doc.y + 1, {
        width: PAGE.width,
        align: 'center',
      });
  }

  const barY = doc.y + 8;
  doc
    .roundedRect(PAGE.left, barY, PAGE.width, 22, 4)
    .fillAndStroke('#f8fafc', '#e2e8f0');

  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .fillColor('#334155')
    .text(statsLeft, PAGE.left + 10, barY + 7, { width: 350, lineBreak: false });

  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor('#64748b')
    .text(`Generated ${dateStr}`, PAGE.left + 360, barY + 7, {
      width: PAGE.width - 370,
      align: 'right',
      lineBreak: false,
    });

  return barY + 32;
}

function drawFooters(doc, { schoolName, label, dateStr }) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const oldBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    doc
      .moveTo(PAGE.left, 796)
      .lineTo(PAGE.right, 796)
      .lineWidth(0.6)
      .strokeColor('#e2e8f0')
      .stroke();

    doc
      .font('Helvetica')
      .fontSize(7.8)
      .fillColor('#94a3b8')
      .text(`${schoolName} • ${label}`, PAGE.left, 804, {
        width: 260,
        lineBreak: false,
      });

    doc
      .font('Helvetica')
      .fontSize(7.8)
      .fillColor('#94a3b8')
      .text(`Generated on ${dateStr}  •  Page ${i + 1} of ${range.count}`, PAGE.left + 260, 804, {
        width: PAGE.width - 260,
        align: 'right',
        lineBreak: false,
      });

    doc.page.margins.bottom = oldBottom;
  }
}

/**
 * Streams a 2-column student & subject card PDF for a class.
 */
function streamClassCardsPdf(res, { school, cls, session, sectionLabel, rows, filename }) {
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: PAGE.top, left: PAGE.left, right: 40, bottom: 40 },
    bufferPages: true,
  });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  doc.pipe(res);

  const classTitle = formatClassTitle(cls);
  const dateStr = formatDateLabel();

  let currentY = drawDocumentHeader(doc, {
    school,
    title: `${classTitle} — Student & Subject Cards`,
    subtitle: `Academic Session: ${session?.name || 'Current'}`,
    statsLeft: `${rows.length} Student${rows.length === 1 ? '' : 's'}  •  ${sectionLabel}`,
    dateStr,
  });

  if (!rows.length) {
    doc
      .font('Helvetica-Oblique')
      .fontSize(11)
      .fillColor('#64748b')
      .text('No enrolled students found for this class in the selected session.', PAGE.left, currentY + 30, {
        width: PAGE.width,
        align: 'center',
      });
    drawFooters(doc, { schoolName: school?.name || 'School', label: classTitle, dateStr });
    doc.end();
    return;
  }

  const colGap = 15;
  const cardWidth = (PAGE.width - colGap) / 2; // 250pt
  const cardHeight = 132;
  const rowGap = 12;
  const subjectCapacity = 10;

  for (let i = 0; i < rows.length; i += 2) {
    if (currentY + cardHeight > PAGE.bottom) {
      doc.addPage();
      currentY = PAGE.top;
    }

    const pair = [rows[i], rows[i + 1]].filter(Boolean);
    pair.forEach((row, colIdx) => {
      const cardIndex = i + colIdx;
      const x = PAGE.left + colIdx * (cardWidth + colGap);
      const y = currentY;

      const studentName = `${row.first_name || ''} ${row.last_name || ''}`.trim() || 'Student';
      const rollText = row.roll_number || '--';
      const secText = row.section_name ? `Sec ${row.section_name}` : '';
      const badgeText = [secText, `Roll ${rollText}`].filter(Boolean).join(' · ');

      const subjectList = Array.isArray(row.subjects) ? row.subjects.filter(Boolean) : [];
      const visibleSubjects = subjectList.slice(0, subjectCapacity);
      const remainingSubjects = Math.max(0, subjectList.length - subjectCapacity);

      // Card container
      doc
        .roundedRect(x, y, cardWidth, cardHeight, 7)
        .lineWidth(0.8)
        .fillAndStroke('#ffffff', '#cbd5e1');

      // Card header bar
      doc
        .roundedRect(x, y, cardWidth, 25, 7)
        .fill('#eef2ff');
      doc
        .rect(x, y + 18, cardWidth, 7)
        .fill('#eef2ff');
      doc
        .rect(x, y + 4, 3.5, 18)
        .fill('#4f46e5');

      doc
        .font('Helvetica-Bold')
        .fontSize(9.2)
        .fillColor('#1e1b4b')
        .text(`${cardIndex + 1}. ${studentName}`, x + 9, y + 7.5, {
          width: 145,
          ellipsis: true,
          lineBreak: false,
        });

      doc
        .font('Helvetica-Bold')
        .fontSize(7.5)
        .fillColor('#4338ca')
        .text(badgeText, x + 156, y + 8.5, {
          width: cardWidth - 165,
          align: 'right',
          lineBreak: false,
        });

      // Admission & Parent line
      doc
        .font('Helvetica-Bold')
        .fontSize(7.5)
        .fillColor('#334155')
        .text(`Adm: ${row.admission_no || '--'}`, x + 9, y + 31, {
          width: 105,
          lineBreak: false,
        });

      if (row.father_name) {
        doc
          .font('Helvetica')
          .fontSize(7.5)
          .fillColor('#64748b')
          .text(row.father_name, x + 116, y + 31, {
            width: cardWidth - 125,
            align: 'right',
            ellipsis: true,
            lineBreak: false,
          });
      }

      doc
        .moveTo(x + 9, y + 43)
        .lineTo(x + cardWidth - 9, y + 43)
        .lineWidth(0.5)
        .strokeColor('#e2e8f0')
        .stroke();

      // Subjects title
      doc
        .font('Helvetica-Bold')
        .fontSize(7.5)
        .fillColor('#1d4ed8')
        .text(`Subjects (${subjectList.length})`, x + 9, y + 49, {
          width: 140,
          lineBreak: false,
        });

      if (remainingSubjects > 0) {
        doc
          .font('Helvetica-Oblique')
          .fontSize(7)
          .fillColor('#64748b')
          .text(`+${remainingSubjects} more`, x + 150, y + 49, {
            width: cardWidth - 159,
            align: 'right',
            lineBreak: false,
          });
      }

      if (!visibleSubjects.length) {
        doc
          .font('Helvetica-Oblique')
          .fontSize(8)
          .fillColor('#94a3b8')
          .text('No subjects assigned', x + 9, y + 65, { width: cardWidth - 18 });
      } else {
        const subColWidth = (cardWidth - 24) / 2; // 113pt
        visibleSubjects.forEach((subject, subIdx) => {
          const sCol = Math.floor(subIdx / 5); // 0 or 1
          const sRow = subIdx % 5;
          const sx = x + 9 + sCol * (subColWidth + 6);
          const sy = y + 62 + sRow * 12.5;
          doc
            .font('Helvetica')
            .fontSize(7.6)
            .fillColor('#334155')
            .text(`${subIdx + 1}. ${subject}`, sx, sy, {
              width: subColWidth,
              ellipsis: true,
              lineBreak: false,
            });
        });
      }
    });

    currentY += cardHeight + rowGap;
  }

  drawFooters(doc, {
    schoolName: school?.name || 'School',
    label: `${classTitle} Cards`,
    dateStr,
  });
  doc.end();
}

const ROSTER_COLS = {
  idx:    { x: 46,  width: 26 },
  adm:    { x: 74,  width: 98 },
  roll:   { x: 176, width: 40 },
  name:   { x: 220, width: 160 },
  sec:    { x: 384, width: 36 },
  parent: { x: 424, width: 125 },
};

function drawRosterSectionHeader(doc, y, sectionName, count, isContinued = false) {
  const title = isContinued
    ? `Section ${sectionName} (Continued)`
    : `Section ${sectionName}`;

  doc
    .roundedRect(PAGE.left, y, PAGE.width, 20, 4)
    .fill('#eef2ff');
  doc
    .rect(PAGE.left, y, 3.5, 20)
    .fill('#4f46e5');

  doc
    .font('Helvetica-Bold')
    .fontSize(9.5)
    .fillColor('#1e1b4b')
    .text(title, PAGE.left + 10, y + 5.5, { width: 300, lineBreak: false });

  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor('#4338ca')
    .text(`${count} student${count === 1 ? '' : 's'}`, PAGE.left + 320, y + 6, {
      width: PAGE.width - 330,
      align: 'right',
      lineBreak: false,
    });

  return y + 22;
}

function drawRosterTableHeader(doc, y) {
  doc
    .rect(PAGE.left, y, PAGE.width, 19)
    .fill('#f8fafc');
  doc
    .moveTo(PAGE.left, y + 19)
    .lineTo(PAGE.right, y + 19)
    .lineWidth(0.8)
    .strokeColor('#cbd5e1')
    .stroke();

  doc.font('Helvetica-Bold').fontSize(7.8).fillColor('#475569');
  const ty = y + 5.5;
  doc.text('#', ROSTER_COLS.idx.x, ty, { width: ROSTER_COLS.idx.width, lineBreak: false });
  doc.text('Admission No.', ROSTER_COLS.adm.x, ty, { width: ROSTER_COLS.adm.width, lineBreak: false });
  doc.text('Roll', ROSTER_COLS.roll.x, ty, { width: ROSTER_COLS.roll.width, lineBreak: false });
  doc.text('Student Name', ROSTER_COLS.name.x, ty, { width: ROSTER_COLS.name.width, lineBreak: false });
  doc.text('Sec', ROSTER_COLS.sec.x, ty, { width: ROSTER_COLS.sec.width, lineBreak: false });
  doc.text('Parent Name', ROSTER_COLS.parent.x, ty, { width: ROSTER_COLS.parent.width, lineBreak: false });

  return y + 19;
}

/**
 * Streams a formatted Class Student Roster (table) PDF.
 */
function streamClassRosterPdf(res, { school, cls, session, sectionLabel, rows, filename }) {
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: PAGE.top, left: PAGE.left, right: 40, bottom: 40 },
    bufferPages: true,
  });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  doc.pipe(res);

  const classTitle = formatClassTitle(cls);
  const dateStr = formatDateLabel();

  let currentY = drawDocumentHeader(doc, {
    school,
    title: `${classTitle} — Student Roster`,
    subtitle: `Academic Session: ${session?.name || 'Current'}`,
    statsLeft: `${rows.length} Student${rows.length === 1 ? '' : 's'}  •  ${sectionLabel}`,
    dateStr,
  });

  if (!rows.length) {
    doc
      .font('Helvetica-Oblique')
      .fontSize(11)
      .fillColor('#64748b')
      .text('No active enrollments found for this class in the selected session.', PAGE.left, currentY + 30, {
        width: PAGE.width,
        align: 'center',
      });
    drawFooters(doc, { schoolName: school?.name || 'School', label: `${classTitle} Roster`, dateStr });
    doc.end();
    return;
  }

  // Group by section when multiple sections exist
  const sectionGroups = [];
  const groupMap = new Map();
  rows.forEach((r) => {
    const secKey = r.section_name || 'Unassigned';
    if (!groupMap.has(secKey)) {
      const grp = { sectionName: secKey, items: [] };
      groupMap.set(secKey, grp);
      sectionGroups.push(grp);
    }
    groupMap.get(secKey).items.push(r);
  });

  const showSectionBars = sectionGroups.length > 1;
  const rowHeight = 22;

  sectionGroups.forEach((group) => {
    if (showSectionBars) {
      if (currentY + 22 + 19 + rowHeight > PAGE.bottom) {
        doc.addPage();
        currentY = PAGE.top;
      }
      currentY = drawRosterSectionHeader(doc, currentY, group.sectionName, group.items.length);
    }

    currentY = drawRosterTableHeader(doc, currentY);

    group.items.forEach((row, idx) => {
      if (currentY + rowHeight > PAGE.bottom) {
        doc.addPage();
        currentY = PAGE.top;
        if (showSectionBars) {
          currentY = drawRosterSectionHeader(doc, currentY, group.sectionName, group.items.length, true);
        }
        currentY = drawRosterTableHeader(doc, currentY);
      }

      if (idx % 2 === 1) {
        doc.rect(PAGE.left, currentY, PAGE.width, rowHeight).fill('#f8fafc');
      }

      const fullName = `${row.first_name || ''} ${row.last_name || ''}`.trim() || '--';
      const parentName = row.father_name || '--';
      const ty = currentY + 6.5;

      doc.font('Helvetica').fontSize(8).fillColor('#64748b');
      doc.text(String(idx + 1), ROSTER_COLS.idx.x, ty, { width: ROSTER_COLS.idx.width, lineBreak: false });

      doc.font('Helvetica').fontSize(8).fillColor('#334155');
      doc.text(row.admission_no || '--', ROSTER_COLS.adm.x, ty, { width: ROSTER_COLS.adm.width, lineBreak: false });

      doc.font('Helvetica-Bold').fontSize(8).fillColor('#1e1b4b');
      doc.text(row.roll_number || '--', ROSTER_COLS.roll.x, ty, { width: ROSTER_COLS.roll.width, lineBreak: false });

      doc.font('Helvetica-Bold').fontSize(8.2).fillColor('#0f172a');
      doc.text(fullName, ROSTER_COLS.name.x, ty, { width: ROSTER_COLS.name.width, ellipsis: true, lineBreak: false });

      doc.font('Helvetica').fontSize(8).fillColor('#475569');
      doc.text(row.section_name || '--', ROSTER_COLS.sec.x, ty, { width: ROSTER_COLS.sec.width, lineBreak: false });

      doc.font('Helvetica').fontSize(7.8).fillColor('#475569');
      doc.text(parentName, ROSTER_COLS.parent.x, ty + 0.5, { width: ROSTER_COLS.parent.width, ellipsis: true, lineBreak: false });

      doc
        .moveTo(PAGE.left, currentY + rowHeight)
        .lineTo(PAGE.right, currentY + rowHeight)
        .lineWidth(0.5)
        .strokeColor('#e2e8f0')
        .stroke();

      currentY += rowHeight;
    });

    currentY += 12;
  });

  drawFooters(doc, {
    schoolName: school?.name || 'School',
    label: `${classTitle} Roster`,
    dateStr,
  });
  doc.end();
}

module.exports = {
  formatClassTitle,
  streamClassCardsPdf,
  streamClassRosterPdf,
};
