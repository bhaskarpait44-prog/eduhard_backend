'use strict';

const PDFDocument = require('pdfkit');

const PAGE = {
  left: 40,
  right: 555,
  top: 42,
  bottom: 782,
  width: 515,
};

const COLS = {
  idx:      { x: 46,  width: 20,  align: 'left' },
  name:     { x: 68,  width: 148, align: 'left' },
  code:     { x: 222, width: 148, align: 'left' },
  type:     { x: 376, width: 52,  align: 'left' },
  category: { x: 432, width: 50,  align: 'left' },
  marks:    { x: 484, width: 65,  align: 'right' },
};

function formatMark(value) {
  if (value === null || value === undefined || value === '') return '0';
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value);
  return Number.isInteger(num) ? String(num) : String(Number(num.toFixed(2)));
}

function formatStreamLabel(stream) {
  if (!stream || stream === 'regular') return '';
  return ` — ${stream.charAt(0).toUpperCase()}${stream.slice(1)}`;
}

function formatSubjectType(subjectType) {
  if (!subjectType) return '--';
  return subjectType.charAt(0).toUpperCase() + subjectType.slice(1);
}

function getMarksBreakdown(sub) {
  if (sub.subject_type !== 'both') return null;
  if (
    sub.theory_total_marks == null ||
    sub.theory_passing_marks == null ||
    sub.practical_total_marks == null ||
    sub.practical_passing_marks == null
  ) {
    return null;
  }
  return `T ${formatMark(sub.theory_total_marks)}/${formatMark(sub.theory_passing_marks)} · P ${formatMark(sub.practical_total_marks)}/${formatMark(sub.practical_passing_marks)}`;
}

function measureRowHeight(doc, sub) {
  const name = sub.name || '--';
  const code = sub.code || '--';
  const breakdown = getMarksBreakdown(sub);

  doc.font('Helvetica').fontSize(8.5);
  const nameH = doc.heightOfString(name, { width: COLS.name.width });

  doc.font('Helvetica').fontSize(7.8);
  const codeH = doc.heightOfString(code, { width: COLS.code.width });

  const minMarksH = breakdown ? 20 : 11;
  const contentH = Math.max(nameH, codeH, minMarksH);
  return Math.max(22, Math.ceil(contentH) + 10);
}

function drawDocumentHeader(doc, { schoolName, subtitle, statsText, dateStr }) {
  // Top accent bar
  doc
    .rect(PAGE.left, 28, PAGE.width, 3.5)
    .fill('#4f46e5');

  doc
    .font('Helvetica-Bold')
    .fontSize(17)
    .fillColor('#0f172a')
    .text(schoolName, PAGE.left, 40, { width: PAGE.width, align: 'center' });

  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor('#475569')
    .text(subtitle, PAGE.left, doc.y + 2, { width: PAGE.width, align: 'center' });

  const barY = doc.y + 10;
  doc
    .roundedRect(PAGE.left, barY, PAGE.width, 22, 4)
    .fillAndStroke('#f8fafc', '#e2e8f0');

  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .fillColor('#334155')
    .text(statsText, PAGE.left + 10, barY + 7, { width: 340, lineBreak: false });

  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor('#64748b')
    .text(`Generated ${dateStr}`, PAGE.left + 350, barY + 7, {
      width: PAGE.width - 360,
      align: 'right',
      lineBreak: false,
    });

  return barY + 34;
}

function drawClassHeader(doc, y, { title, classSubjects, isContinued = false }) {
  const headerTitle = isContinued ? `${title} (Continued)` : title;
  const coreCount = classSubjects.filter((s) => s.is_core).length;
  const optionalCount = classSubjects.length - coreCount;
  const countLabel = classSubjects.length === 0
    ? 'No subjects'
    : `${classSubjects.length} subject${classSubjects.length === 1 ? '' : 's'} (${coreCount} Core${optionalCount > 0 ? `, ${optionalCount} Optional` : ''})`;

  doc
    .roundedRect(PAGE.left, y, PAGE.width, 22, 4)
    .fill('#eef2ff');

  doc
    .rect(PAGE.left, y, 3.5, 22)
    .fill('#4f46e5');

  doc
    .font('Helvetica-Bold')
    .fontSize(10)
    .fillColor('#1e1b4b')
    .text(headerTitle, PAGE.left + 10, y + 6, { width: 300, lineBreak: false });

  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor('#4338ca')
    .text(countLabel, PAGE.left + 310, y + 6.5, {
      width: PAGE.width - 320,
      align: 'right',
      lineBreak: false,
    });

  return y + 24;
}

function drawTableHeader(doc, y) {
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
  const textY = y + 5.5;

  doc.text('#', COLS.idx.x, textY, { width: COLS.idx.width, lineBreak: false });
  doc.text('Subject Name', COLS.name.x, textY, { width: COLS.name.width, lineBreak: false });
  doc.text('Code', COLS.code.x, textY, { width: COLS.code.width, lineBreak: false });
  doc.text('Type', COLS.type.x, textY, { width: COLS.type.width, lineBreak: false });
  doc.text('Category', COLS.category.x, textY, { width: COLS.category.width, lineBreak: false });
  doc.text('Total / Pass', COLS.marks.x, textY, {
    width: COLS.marks.width,
    align: COLS.marks.align,
    lineBreak: false,
  });

  return y + 19;
}

function drawSubjectRow(doc, y, sub, index, rowHeight) {
  if (index % 2 === 1) {
    doc.rect(PAGE.left, y, PAGE.width, rowHeight).fill('#f8fafc');
  }

  const textY = y + 6;
  const name = sub.name || '--';
  const code = sub.code || '--';
  const type = formatSubjectType(sub.subject_type);
  const category = sub.is_core ? 'Core' : 'Optional';
  const marks = `${formatMark(sub.combined_total_marks)} / ${formatMark(sub.combined_passing_marks)}`;
  const breakdown = getMarksBreakdown(sub);

  doc.font('Helvetica').fontSize(8).fillColor('#64748b');
  doc.text(String(index + 1), COLS.idx.x, textY, { width: COLS.idx.width, lineBreak: false });

  doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#0f172a');
  doc.text(name, COLS.name.x, textY, { width: COLS.name.width });

  doc.font('Helvetica').fontSize(7.8).fillColor('#475569');
  doc.text(code, COLS.code.x, textY + 0.5, { width: COLS.code.width });

  doc.font('Helvetica').fontSize(8).fillColor('#334155');
  doc.text(type, COLS.type.x, textY, { width: COLS.type.width, lineBreak: false });

  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .fillColor(sub.is_core ? '#1d4ed8' : '#b45309')
    .text(category, COLS.category.x, textY, { width: COLS.category.width, lineBreak: false });

  doc
    .font('Helvetica-Bold')
    .fontSize(8.5)
    .fillColor('#0f172a')
    .text(marks, COLS.marks.x, textY, {
      width: COLS.marks.width,
      align: COLS.marks.align,
      lineBreak: false,
    });

  if (breakdown) {
    doc
      .font('Helvetica')
      .fontSize(6.8)
      .fillColor('#64748b')
      .text(breakdown, COLS.marks.x - 15, textY + 10.5, {
        width: COLS.marks.width + 15,
        align: 'right',
        lineBreak: false,
      });
  }

  doc
    .moveTo(PAGE.left, y + rowHeight)
    .lineTo(PAGE.right, y + rowHeight)
    .lineWidth(0.5)
    .strokeColor('#e2e8f0')
    .stroke();

  return y + rowHeight;
}

function drawFooters(doc, { schoolName, dateStr }) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const oldBottomMargin = doc.page.margins.bottom;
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
      .text(`${schoolName} • Subject Catalog`, PAGE.left, 804, {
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

    doc.page.margins.bottom = oldBottomMargin;
  }
}

/**
 * Streams a formatted Subject Catalog PDF (all classes or single class) to `res`.
 */
function streamSubjectsPdf(res, { schoolName, classes, subjectsByClassId, isAllClasses, filename }) {
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: PAGE.top, left: PAGE.left, right: 40, bottom: 42 },
    bufferPages: true,
  });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  doc.pipe(res);

  const dateStr = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

  const allSubjects = classes.flatMap((c) => subjectsByClassId.get(c.id) || []);
  const totalCore = allSubjects.filter((s) => s.is_core).length;
  const totalOptional = allSubjects.length - totalCore;

  const firstClass = classes[0];
  const singleTitle = firstClass
    ? `${firstClass.name}${formatStreamLabel(firstClass.stream)}`
    : 'Class';

  const subtitle = isAllClasses
    ? 'Subject Catalog — All Classes'
    : `Subject Catalog — ${singleTitle}`;

  const statsText = isAllClasses
    ? `${classes.length} Classes  •  ${allSubjects.length} Subjects (${totalCore} Core, ${totalOptional} Optional)`
    : `${allSubjects.length} Subject${allSubjects.length === 1 ? '' : 's'} (${totalCore} Core, ${totalOptional} Optional)`;

  let currentY = drawDocumentHeader(doc, {
    schoolName: schoolName || 'School',
    subtitle,
    statsText,
    dateStr,
  });

  const usablePageHeight = PAGE.bottom - PAGE.top;

  for (let i = 0; i < classes.length; i++) {
    const cls = classes[i];
    const classSubjects = subjectsByClassId.get(cls.id) || [];
    const classTitle = `${cls.name}${formatStreamLabel(cls.stream)}`;

    const rowHeights = classSubjects.map((sub) => measureRowHeight(doc, sub));
    const tableContentHeight = classSubjects.length === 0
      ? 24
      : rowHeights.reduce((sum, h) => sum + h, 0);
    const sectionHeaderHeight = isAllClasses ? 24 : 0;
    const blockHeight = sectionHeaderHeight + 19 + tableContentHeight + 12;

    // Keep-together: if the entire class block fits on one page but not in remaining space, move to next page.
    if (isAllClasses) {
      if (currentY + blockHeight > PAGE.bottom && blockHeight <= usablePageHeight) {
        doc.addPage();
        currentY = PAGE.top;
      } else if (currentY + sectionHeaderHeight + 19 + 24 > PAGE.bottom) {
        doc.addPage();
        currentY = PAGE.top;
      }
      currentY = drawClassHeader(doc, currentY, { title: classTitle, classSubjects });
    }

    currentY = drawTableHeader(doc, currentY);

    if (classSubjects.length === 0) {
      doc
        .font('Helvetica-Oblique')
        .fontSize(8.5)
        .fillColor('#94a3b8')
        .text('No subjects configured for this class.', PAGE.left + 8, currentY + 7);
      currentY += 26;
    } else {
      for (let r = 0; r < classSubjects.length; r++) {
        const sub = classSubjects[r];
        const rowH = rowHeights[r];

        if (currentY + rowH > PAGE.bottom) {
          doc.addPage();
          currentY = PAGE.top;
          if (isAllClasses) {
            currentY = drawClassHeader(doc, currentY, {
              title: classTitle,
              classSubjects,
              isContinued: true,
            });
          }
          currentY = drawTableHeader(doc, currentY);
        }

        currentY = drawSubjectRow(doc, currentY, sub, r, rowH);
      }
    }

    currentY += 14;
  }

  drawFooters(doc, { schoolName: schoolName || 'School', dateStr });
  doc.end();
}

module.exports = { streamSubjectsPdf };
