'use strict';

const PDFDocument = require('pdfkit');
const { listScanners, scanWithWia } = require('../utils/wiaScanner');

exports.getDevices = async (req, res, next) => {
  try {
    const result = await listScanners();
    return res.ok(result, 'Scanner devices retrieved.');
  } catch (err) {
    next(err);
  }
};

exports.scanDocument = async (req, res, next) => {
  try {
    const {
      deviceId = '',
      dpi = 300,
      colorMode = 'color',
      source = 'flatbed',
      paperSize = 'a4',
      format = 'jpeg',
      useNativeDialog = false,
    } = req.body || {};

    const result = await scanWithWia({
      deviceId,
      dpi,
      colorMode,
      source,
      paperSize,
      format,
      useNativeDialog: Boolean(useNativeDialog),
    });

    return res.ok(
      {
        dataUrl: result.dataUrl,
        mimeType: result.mimeType,
        size: result.size,
        width: result.width,
        height: result.height,
        dpi: result.dpi,
        deviceName: result.deviceName,
      },
      'Document scanned successfully.'
    );
  } catch (err) {
    return res.fail(err.message || 'Failed to scan document.', [], err.status || 422);
  }
};

exports.imagesToPdf = async (req, res, next) => {
  try {
    const files = req.files || [];
    if (!Array.isArray(files) || files.length === 0) {
      return res.fail('At least one scanned image page is required.', [], 400);
    }

    const pdfBuffer = await new Promise((resolve, reject) => {
      const doc = new PDFDocument({ autoFirstPage: false, compress: true });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      for (const file of files) {
        doc.addPage({ size: 'A4', margin: 20 });
        doc.image(file.buffer, 20, 20, {
          fit: [doc.page.width - 40, doc.page.height - 40],
          align: 'center',
          valign: 'center',
        });
      }

      doc.end();
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="scanned-document.pdf"');
    return res.send(pdfBuffer);
  } catch (err) {
    next(err);
  }
};
