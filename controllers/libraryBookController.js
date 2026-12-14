'use strict';

const sequelize = require('../config/database');
const { recordLibraryAudit } = require('../utils/libraryReservationHelper');
const { diffFields } = require('../utils/writeAuditLog');

const normalizeIsbn = (raw) => {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const cleaned = String(raw).replace(/[\s-]+/g, '').trim();
  return cleaned || null;
};

exports.getBooks = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const { page = 1, limit = 20, search, category, availability } = req.query;
    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const offset = (pageNum - 1) * limitNum;

    let whereClause = 'WHERE school_id = :schoolId AND is_deleted = false';
    const replacements = { schoolId, limit: limitNum, offset };

    const cleanSearch = typeof search === 'string' ? search.trim() : '';
    if (cleanSearch) {
      whereClause += ` AND (
        title ILIKE :search
        OR author ILIKE :search
        OR COALESCE(isbn, '') ILIKE :search
        OR COALESCE(publisher, '') ILIKE :search
        OR COALESCE(shelf_location, '') ILIKE :search
      )`;
      replacements.search = `%${cleanSearch}%`;
    }

    if (category) {
      whereClause += ` AND category = :category`;
      replacements.category = category;
    }

    if (availability === 'available') {
      whereClause += ` AND available_copies > 0`;
    } else if (availability === 'out_of_stock') {
      whereClause += ` AND available_copies = 0`;
    }

    const [books] = await sequelize.query(`
      SELECT * FROM library_books
      ${whereClause}
      ORDER BY title ASC
      LIMIT :limit OFFSET :offset
    `, { replacements });

    const [[{ count }]] = await sequelize.query(`
      SELECT COUNT(*)::int AS count FROM library_books
      ${whereClause}
    `, { replacements });

    res.ok({
      books,
      total: count,
      page: pageNum,
      totalPages: Math.max(Math.ceil(count / limitNum), 1)
    });
  } catch (err) { next(err); }
};

exports.getBook = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [books] = await sequelize.query(`
      SELECT * FROM library_books
      WHERE id = :id AND school_id = :schoolId AND is_deleted = false
    `, { replacements: { id, schoolId } });

    if (books.length === 0) return res.fail('Book not found', [], 404);
    const book = books[0];

    const [recentIssues] = await sequelize.query(`
      SELECT li.*, 
             CASE 
               WHEN li.borrower_type = 'student' THEN CONCAT(s.first_name, ' ', s.last_name)
               WHEN li.borrower_type = 'teacher' THEN CONCAT(t.first_name, ' ', t.last_name)
               ELSE u.name 
             END AS borrower_name,
             CASE
               WHEN li.borrower_type = 'student' THEN s.admission_no
               WHEN li.borrower_type = 'teacher' THEN t.email
               ELSE u.email
             END AS borrower_identifier
      FROM library_issues li
      LEFT JOIN students s ON s.id = li.borrower_id AND li.borrower_type = 'student'
      LEFT JOIN teachers t ON t.id = li.borrower_id AND li.borrower_type = 'teacher'
      LEFT JOIN users u ON u.id = li.borrower_id AND li.borrower_type = 'staff'
      WHERE li.book_id = :id AND li.school_id = :schoolId AND li.status != 'returned'
      ORDER BY li.issue_date DESC
      LIMIT 10
    `, { replacements: { id, schoolId } });

    book.issues = recentIssues;

    res.ok(book);
  } catch (err) { next(err); }
};

exports.createBook = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const { title, author, publisher, isbn, category, total_copies, shelf_location, publication_year, description, digital_url, cover_image_url } = req.body;

    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    const cleanAuthor = typeof author === 'string' ? author.trim() : '';
    const cleanIsbn = normalizeIsbn(isbn);
    const copies = parseInt(total_copies, 10);

    if (!cleanTitle) return res.fail('Book title is required.', [], 422);
    if (!cleanAuthor) return res.fail('Author is required.', [], 422);
    if (Number.isNaN(copies) || copies < 0) return res.fail('Total copies must be 0 or greater.', [], 422);

    if (cleanIsbn) {
      const [[existing]] = await sequelize.query(`
        SELECT id FROM library_books
        WHERE school_id = :schoolId AND REPLACE(REPLACE(COALESCE(isbn, ''), '-', ''), ' ', '') = :isbn AND is_deleted = false
        LIMIT 1
      `, { replacements: { schoolId, isbn: cleanIsbn } });

      if (existing) {
        return res.fail(`A book with ISBN ${cleanIsbn} already exists in this school catalog.`, [], 409);
      }
    }

    const [book] = await sequelize.query(`
      INSERT INTO library_books (
        school_id, title, author, publisher, isbn, category, 
        total_copies, available_copies, shelf_location, 
        publication_year, description, digital_url, cover_image_url, created_at, updated_at
      ) VALUES (
        :schoolId, :title, :author, :publisher, :isbn, :category, 
        :total_copies, :total_copies, :shelf_location, 
        :publication_year, :description, :digital_url, :cover_image_url, NOW(), NOW()
      ) RETURNING *
    `, { replacements: { 
      schoolId, 
      title: cleanTitle, 
      author: cleanAuthor, 
      publisher: typeof publisher === 'string' && publisher.trim() ? publisher.trim() : null, 
      isbn: cleanIsbn, 
      category: category || 'other', 
      total_copies: copies, 
      shelf_location: typeof shelf_location === 'string' && shelf_location.trim() ? shelf_location.trim() : null, 
      publication_year: parseInt(publication_year, 10) || null, 
      description: typeof description === 'string' && description.trim() ? description.trim() : null, 
      digital_url: typeof digital_url === 'string' && digital_url.trim() ? digital_url.trim() : null, 
      cover_image_url: typeof cover_image_url === 'string' && cover_image_url.trim() ? cover_image_url.trim() : null
    } });

    await recordLibraryAudit(req, {
      tableName: 'library_books',
      recordId: book[0].id,
      changes: { field: 'created', oldValue: null, newValue: `${book[0].title} (${copies} copies)` },
      reason: 'Added new book to library catalog',
    });

    res.ok(book[0], 'Book added to catalog.', 201);
  } catch (err) { next(err); }
};

exports.updateBook = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;
    const { title, author, publisher, isbn, category, total_copies, shelf_location, publication_year, description, digital_url, cover_image_url } = req.body;

    const [books] = await sequelize.query(`
      SELECT * FROM library_books WHERE id = :id AND school_id = :schoolId AND is_deleted = false
    `, { replacements: { id, schoolId } });

    if (books.length === 0) return res.fail('Book not found', [], 404);
    const book = books[0];

    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    const cleanAuthor = typeof author === 'string' ? author.trim() : '';
    const cleanIsbn = normalizeIsbn(isbn);
    const requestedTotal = parseInt(total_copies, 10);

    if (!cleanTitle) return res.fail('Book title is required.', [], 422);
    if (!cleanAuthor) return res.fail('Author is required.', [], 422);
    if (Number.isNaN(requestedTotal) || requestedTotal < 0) {
      return res.fail('Total copies must be 0 or greater.', [], 422);
    }

    if (cleanIsbn && cleanIsbn !== normalizeIsbn(book.isbn)) {
      const [[existing]] = await sequelize.query(`
        SELECT id FROM library_books
        WHERE school_id = :schoolId AND REPLACE(REPLACE(COALESCE(isbn, ''), '-', ''), ' ', '') = :isbn AND is_deleted = false AND id != :id
        LIMIT 1
      `, { replacements: { schoolId, isbn: cleanIsbn, id } });

      if (existing) {
        return res.fail(`Another book with ISBN ${cleanIsbn} already exists in this school catalog.`, [], 409);
      }
    }

    const diff = requestedTotal - book.total_copies;
    const newAvailable = book.available_copies + diff;

    if (newAvailable < 0) {
      return res.fail(`Total copies cannot be less than currently issued copies. (Current issued: ${book.total_copies - book.available_copies})`, [], 400);
    }

    const [updatedBook] = await sequelize.query(`
      UPDATE library_books SET
        title = :title, author = :author, publisher = :publisher, 
        isbn = :isbn, category = :category, total_copies = :total_copies, 
        available_copies = :available_copies, shelf_location = :shelf_location, 
        publication_year = :publication_year, description = :description, 
        digital_url = :digital_url, cover_image_url = :cover_image_url,
        updated_at = NOW()
      WHERE id = :id AND school_id = :schoolId
      RETURNING *
    `, { replacements: { 
      id, schoolId, 
      title: cleanTitle, 
      author: cleanAuthor, 
      publisher: typeof publisher === 'string' && publisher.trim() ? publisher.trim() : null, 
      isbn: cleanIsbn, 
      category: category || book.category, 
      total_copies: requestedTotal, 
      available_copies: newAvailable,
      shelf_location: typeof shelf_location === 'string' && shelf_location.trim() ? shelf_location.trim() : null, 
      publication_year: parseInt(publication_year, 10) || null, 
      description: typeof description === 'string' && description.trim() ? description.trim() : null, 
      digital_url: typeof digital_url === 'string' && digital_url.trim() ? digital_url.trim() : null, 
      cover_image_url: typeof cover_image_url === 'string' && cover_image_url.trim() ? cover_image_url.trim() : null
    } });

    const changes = diffFields(book, updatedBook[0], ['title', 'author', 'isbn', 'category', 'total_copies', 'available_copies', 'shelf_location']);
    if (changes.length > 0) {
      await recordLibraryAudit(req, {
        tableName: 'library_books',
        recordId: updatedBook[0].id,
        changes,
        reason: 'Updated library book details',
      });
    }

    res.ok(updatedBook[0], 'Book updated.');
  } catch (err) { next(err); }
};

exports.deleteBook = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[activeCheck]] = await sequelize.query(`
      SELECT COUNT(*)::int AS active_count
      FROM library_issues
      WHERE book_id = :id AND school_id = :schoolId AND status != 'returned'
    `, { replacements: { id, schoolId } });

    if (activeCheck && activeCheck.active_count > 0) {
      return res.fail(`Cannot delete this book while ${activeCheck.active_count} copy/copies are currently issued.`, [], 400);
    }

    const [result] = await sequelize.query(`
      UPDATE library_books SET is_deleted = true, updated_at = NOW()
      WHERE id = :id AND school_id = :schoolId AND is_deleted = false
      RETURNING id
    `, { replacements: { id, schoolId } });

    if (result.length === 0) return res.fail('Book not found', [], 404);

    await recordLibraryAudit(req, {
      tableName: 'library_books',
      recordId: parseInt(id, 10),
      changes: { field: 'is_deleted', oldValue: false, newValue: true },
      reason: 'Soft-deleted book from library catalog',
    });

    res.ok(null, 'Book deleted from catalog.');
  } catch (err) { next(err); }
};

exports.searchBorrowers = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const type = req.query.type === 'staff' ? 'staff' : 'student';
    const cleanSearch = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const limitNum = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 50);

    if (cleanSearch.length < 2) {
      return res.ok({ borrowers: [] });
    }

    const pattern = `%${cleanSearch}%`;

    if (type === 'student') {
      const [students] = await sequelize.query(`
        SELECT id, CONCAT(first_name, ' ', last_name) AS name, admission_no AS identifier
        FROM students
        WHERE school_id = :schoolId AND is_deleted = false AND is_active = true
          AND (
            first_name ILIKE :pattern
            OR last_name ILIKE :pattern
            OR CONCAT(first_name, ' ', last_name) ILIKE :pattern
            OR admission_no ILIKE :pattern
          )
        ORDER BY first_name ASC, last_name ASC
        LIMIT :limit
      `, { replacements: { schoolId, pattern, limit: limitNum } });

      return res.ok({
        borrowers: students.map((s) => ({
          id: s.id,
          name: s.name,
          role: 'student',
          borrower_type: 'student',
          identifier: s.identifier,
        })),
      });
    }

    const [staff] = await sequelize.query(`
      SELECT id, name, role::text AS role, email AS identifier, 'staff' AS borrower_type
      FROM users
      WHERE school_id = :schoolId AND is_deleted = false AND is_active = true
        AND role IN ('admin', 'accountant', 'librarian', 'receptionist', 'staff')
        AND (name ILIKE :pattern OR email ILIKE :pattern OR COALESCE(employee_id, '') ILIKE :pattern)
      UNION ALL
      SELECT id, CONCAT(first_name, ' ', last_name) AS name, 'teacher' AS role, email AS identifier, 'teacher' AS borrower_type
      FROM teachers
      WHERE school_id = :schoolId AND is_deleted = false AND is_active = true
        AND (first_name ILIKE :pattern OR last_name ILIKE :pattern OR CONCAT(first_name, ' ', last_name) ILIKE :pattern OR email ILIKE :pattern)
      ORDER BY name ASC
      LIMIT :limit
    `, { replacements: { schoolId, pattern, limit: limitNum } });

    return res.ok({ borrowers: staff });
  } catch (err) { next(err); }
};

exports.previewImportBooks = async (req, res, next) => {
  try {
    const { rows } = req.body;
    const schoolId = req.user.school_id;
    const results = [];
    const summary = { total: rows.length, valid: 0, invalid: 0 };

    // Get existing ISBNs to check for duplicates in the file vs database
    const [existingBooks] = await sequelize.query(`
      SELECT isbn FROM library_books WHERE school_id = :schoolId AND is_deleted = false AND isbn IS NOT NULL
    `, { replacements: { schoolId } });
    const existingIsbns = new Set(existingBooks.map(b => b.isbn));
    const isbnsInFile = new Set();

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const errors = [];
      const data = {
        title: row.title?.trim(),
        author: row.author?.trim(),
        publisher: row.publisher?.trim(),
        isbn: row.isbn?.trim() || null,
        category: row.category?.trim(),
        total_copies: parseInt(row.total_copies) || 1,
        shelf_location: row.shelf_location?.trim(),
        publication_year: row.publication_year?.trim(),
        description: row.description?.trim(),
        digital_url: row.digital_url?.trim() || null,
        cover_image_url: row.cover_image_url?.trim() || null
      };

      if (!data.title) errors.push('Title is required');
      if (!data.author) errors.push('Author is required');
      
      if (data.isbn) {
        if (existingIsbns.has(data.isbn)) {
          errors.push(`ISBN ${data.isbn} already exists in database`);
        }
        if (isbnsInFile.has(data.isbn)) {
          errors.push(`Duplicate ISBN ${data.isbn} in file`);
        }
        isbnsInFile.add(data.isbn);
      }

      const is_valid = errors.length === 0;
      if (is_valid) summary.valid++;
      else summary.invalid++;

      results.push({
        row_number: i + 1,
        data,
        is_valid,
        errors
      });
    }

    res.ok({ results, summary });
  } catch (err) { next(err); }
};

exports.confirmImportBooks = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const { rows } = req.body;
    const schoolId = req.user.school_id;
    let successCount = 0;

    // Re-validate: ensure required fields and no ISBN duplicates (server-side guard)
    const missingFields = rows.filter(r => !r.title || !r.author);
    if (missingFields.length > 0) {
      await t.rollback();
      return res.fail(`${missingFields.length} row(s) are missing required fields (title, author).`, [], 400);
    }

    const isbnsToInsert = rows.map(r => r.isbn).filter(Boolean);
    if (isbnsToInsert.length > 0) {
      const [existingBooks] = await sequelize.query(
        `SELECT isbn FROM library_books WHERE school_id = :schoolId AND is_deleted = false AND isbn = ANY(:isbns)`,
        { replacements: { schoolId, isbns: isbnsToInsert }, transaction: t }
      );
      if (existingBooks.length > 0) {
        await t.rollback();
        const dupes = existingBooks.map(b => b.isbn).join(', ');
        return res.fail(`Import rejected: duplicate ISBN(s) found in catalog: ${dupes}`, [], 400);
      }
    }

    for (const row of rows) {
      await sequelize.query(`
        INSERT INTO library_books (
          school_id, title, author, publisher, isbn, category, 
          total_copies, available_copies, shelf_location, 
          publication_year, description, digital_url, cover_image_url, created_at, updated_at
        ) VALUES (
          :schoolId, :title, :author, :publisher, :isbn, :category, 
          :total_copies, :total_copies, :shelf_location, 
          :publication_year, :description, :digital_url, :cover_image_url, NOW(), NOW()
        )
      `, { 
        replacements: { 
          schoolId, ...row
        },
        transaction: t
      });
      successCount++;
    }

    await t.commit();
    res.ok({ successCount }, `${successCount} books imported successfully.`);
  } catch (err) {
    await t.rollback();
    next(err);
  }
};

const https = require('https');

const httpGetJson = (url) => {
  return new Promise((resolve, reject) => {
    const options = {
      headers: {
        'User-Agent': 'EduCore-Library-Portal/1.0 (contact: admin@eduhard.com)'
      }
    };
    https.get(url, options, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(JSON.parse(data));
          } else {
            resolve(null); // Resolve with null on non-200 status to allow fallbacks
          }
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', (err) => {
      reject(err);
    });
  });
};

const isbnCache = new Map();
const setCache = (key, value) => {
  if (isbnCache.size > 500) {
    const firstKey = isbnCache.keys().next().value;
    isbnCache.delete(firstKey);
  }
  isbnCache.set(key, value);
};

exports.lookupISBN = async (req, res, next) => {
  try {
    const { isbn } = req.params;
    const cleanIsbn = isbn.replace(/[- ]/g, '').trim();
    if (!cleanIsbn) {
      return res.fail('Invalid ISBN.', [], 400);
    }

    // 1. Check in-memory cache first (0ms, instant!)
    if (isbnCache.has(cleanIsbn)) {
      return res.ok(isbnCache.get(cleanIsbn));
    }

    // 2. Check local database catalog next (~2ms, extremely fast!)
    const [[localBook]] = await sequelize.query(`
      SELECT title, author, publisher, publication_year, cover_image_url, description, category
      FROM library_books
      WHERE school_id = :schoolId AND is_deleted = false AND REPLACE(REPLACE(COALESCE(isbn, ''), '-', ''), ' ', '') = :cleanIsbn
      LIMIT 1
    `, { replacements: { schoolId: req.user.school_id, cleanIsbn } });

    if (localBook) {
      const bookData = {
        source: 'local_catalog',
        title: localBook.title || '',
        author: localBook.author || '',
        publisher: localBook.publisher || '',
        publication_year: localBook.publication_year || null,
        cover_image_url: localBook.cover_image_url || '',
        description: localBook.description || '',
        category: localBook.category || 'other'
      };
      setCache(cleanIsbn, bookData);
      return res.ok(bookData);
    }

    // 3. Fetch from external APIs in parallel (approx. 200ms - 400ms instead of 1000ms+)
    const openLibraryUrl = `https://openlibrary.org/api/books?bibkeys=ISBN:${cleanIsbn}&format=json&jscmd=data`;
    const googleBooksUrl = `https://www.googleapis.com/books/v1/volumes?q=isbn:${cleanIsbn}`;

    const [olData, gbData] = await Promise.all([
      httpGetJson(openLibraryUrl).catch(err => {
        console.error('[Lookup] OpenLibrary error:', err.message);
        return null;
      }),
      httpGetJson(googleBooksUrl).catch(err => {
        console.error('[Lookup] GoogleBooks error:', err.message);
        return null;
      })
    ]);

    // Parse Open Library
    const bookKey = `ISBN:${cleanIsbn}`;
    if (olData && olData[bookKey]) {
      const info = olData[bookKey];
      const bookData = {
        source: 'open_library',
        title: info.title || '',
        author: info.authors?.map(a => a.name).join(', ') || '',
        publisher: info.publishers?.map(p => p.name).join(', ') || '',
        publication_year: info.publish_date ? parseInt(info.publish_date.match(/\d{4}/)?.[0], 10) || null : null,
        cover_image_url: info.cover?.large || info.cover?.medium || info.cover?.small || '',
        description: info.notes || ''
      };
      setCache(cleanIsbn, bookData);
      return res.ok(bookData);
    }

    // Parse Google Books fallback
    if (gbData && gbData.items && gbData.items.length > 0) {
      const info = gbData.items[0].volumeInfo;
      const bookData = {
        source: 'google_books',
        title: info.title || '',
        author: info.authors?.join(', ') || '',
        publisher: info.publisher || '',
        publication_year: info.publishedDate ? parseInt(info.publishedDate.match(/\d{4}/)?.[0], 10) || null : null,
        cover_image_url: info.imageLinks?.thumbnail || '',
        description: info.description || ''
      };
      setCache(cleanIsbn, bookData);
      return res.ok(bookData);
    }

    return res.fail('No book found for this ISBN. You can still enter details manually.', [], 404);
  } catch (err) {
    next(err);
  }
};
