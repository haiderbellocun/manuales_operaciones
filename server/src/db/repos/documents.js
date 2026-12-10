import { pool, query } from '../pool.js';
import { isAdministrator } from '../../config/accessRoles.js';
import { mapDocument, mapFile, today } from '../mapper.js';
import { logActivity } from './catalog.js';
import { areaNotInactiveSql, documentCodePrefix, validateAreaCoordination } from '../areaRules.js';
import {
  APPROVER_ROLE_IDS,
  REVIEWER_ROLE_IDS,
} from '../../config/workflowRoles.js';
import { addDocumentScope, parseVisibleToAll } from '../documentScope.js';
import {
  GENERAL_COORDINATION_AREA_ID,
  OPERATION_ACADEMIC_AREA_ID,
  isGeneralCoordinationArea,
} from '../../config/areas.js';

const OPERATION_ACADEMIC_FULL_ROLE_ID = 8;

function assertDocumentAreaActive(doc) {
  if (doc?.areaInactive || doc?.area_inactive) {
    const error = new Error('El documento pertenece a un area inactiva y solo se puede consultar.');
    error.statusCode = 409;
    throw error;
  }
}

export function assertDocumentActive(doc) {
  assertDocumentAreaActive(doc);
  if (doc?.withdrawnAt || doc?.withdrawn_at) {
    const error = new Error('Restaura el documento en la biblioteca antes de modificarlo.');
    error.statusCode = 409;
    throw error;
  }
}

async function withActiveDocument(docId, operation) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT withdrawn_at, NOT ${areaNotInactiveSql('documents.area_id')} AS area_inactive FROM documents WHERE id = $1 FOR UPDATE`, [Number(docId)]);
    if (!rows[0]) {
      const error = new Error('Documento no encontrado.');
      error.statusCode = 404;
      throw error;
    }
    assertDocumentActive(rows[0]);
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function filterDocumentRelations(rows, auth) {
  if (isAdministrator(auth)) return;
  const relatedIds = [...new Set(rows.flatMap(row => row.related || []).map(Number))]
    .filter(id => Number.isInteger(id) && id > 0);
  if (!relatedIds.length) return;
  const conditions = ['documents.id = ANY($1::int[])'];
  const params = [relatedIds];
  addDocumentScope(conditions, params, auth);
  const result = await query(`SELECT id FROM documents WHERE ${conditions.join(' AND ')}`, params);
  const visibleIds = new Set(result.rows.map(row => Number(row.id)));
  for (const row of rows) row.related = (row.related || []).filter(id => visibleIds.has(Number(id)));
}

export async function setDocumentWithdrawal(id, auth, withdraw, reason = '') {
  if (!isAdministrator(auth)) {
    const error = new Error('Solo el administrador general puede retirar o restaurar documentos.');
    error.statusCode = 403;
    throw error;
  }
  const docId = Number(id);
  if (!Number.isSafeInteger(docId) || docId <= 0) {
    const error = new Error('Documento no encontrado.');
    error.statusCode = 404;
    throw error;
  }
  if (typeof reason !== 'string' || reason.trim().length > 1000) {
    const error = new Error('El motivo debe ser un texto de hasta 1000 caracteres.');
    error.statusCode = 400;
    throw error;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT *, NOT ${areaNotInactiveSql('documents.area_id')} AS area_inactive FROM documents WHERE id = $1 FOR UPDATE`, [docId]);
    const document = rows[0];
    if (!document) {
      const error = new Error('Documento no encontrado.');
      error.statusCode = 404;
      throw error;
    }
    assertDocumentAreaActive(document);
    if (Boolean(document.withdrawn_at) !== withdraw) {
      const action = withdraw ? 'Retiro el documento de la biblioteca' : 'Restauro el documento en la biblioteca';
      const eventType = withdraw ? 'document_withdrawn' : 'document_restored';
      const withdrawalReason = withdraw ? reason.trim() : document.withdrawal_reason;
      await client.query(`
        UPDATE documents
        SET withdrawn_at = CASE WHEN $2 THEN NOW() ELSE NULL END,
            withdrawn_by = CASE WHEN $2 THEN $3::int ELSE NULL END,
            withdrawal_reason = CASE WHEN $2 THEN $4::text ELSE NULL END,
            updated = CURRENT_DATE
        WHERE id = $1
      `, [docId, withdraw, auth.id, reason.trim() || null]);
      await client.query(`
        INSERT INTO document_history (doc_id, version, history_date, by_person_id, note)
        VALUES ($1, $2, CURRENT_DATE, NULL, $3)
      `, [docId, document.version, `${action} (${auth.name || auth.email || auth.id})${withdraw && reason.trim() ? ': ' + reason.trim() : ''}`]);
      await client.query(`
        INSERT INTO activity_log (who_user_id, action, doc_id, when_text, event_type, details)
        VALUES ($1, $2, $3, 'Ahora', $4, $5::jsonb)
      `, [auth.id, action, docId, eventType, JSON.stringify({
        reason: withdrawalReason || null,
        state: document.state,
        previousWithdrawnAt: document.withdrawn_at || null,
        previousWithdrawnBy: document.withdrawn_by || null,
      })]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return getDocument(docId, auth);
}

async function getHistory(docId) {
  const { rows } = await query(
    'SELECT * FROM document_history WHERE doc_id = $1 ORDER BY id',
    [docId],
  );
  return rows;
}

async function getVersions(docId) {
  const { rows } = await query(
    'SELECT * FROM document_versions WHERE doc_id = $1 ORDER BY created_at DESC, id DESC',
    [docId],
  );
  return rows;
}

async function getActivity(docId) {
  const { rows } = await query(`
    SELECT al.*, COALESCE(u.name, p.name) AS who_name
    FROM activity_log al
    LEFT JOIN users u ON al.who_user_id = u.id
    LEFT JOIN people p ON al.who_person_id = p.id
    WHERE al.doc_id = $1
    ORDER BY al.created_at DESC, al.id DESC
    LIMIT 80
  `, [docId]);
  return rows;
}

async function getInfographicRow(docId) {
  const { rows } = await query(
    'SELECT * FROM document_infographics WHERE doc_id = $1',
    [Number(docId)],
  );
  return rows[0] || null;
}

async function getFavSet(userId) {
  const { rows } = await query(
    'SELECT doc_id FROM favorites WHERE user_id = $1',
    [userId],
  );
  return new Set(rows.map(r => r.doc_id));
}

function canCreateInArea(auth, areaId, coordinationId = null) {
  if (auth.perms?.administrar === true) return true;
  if (!auth.perms?.crear) return false;
  const role = Number(auth.role ?? auth.role_id);
  const authArea = auth.area ?? auth.area_id;
  if (isGeneralCoordinationArea(areaId)) {
    return Boolean(authArea)
      && Number(authArea) !== GENERAL_COORDINATION_AREA_ID
      && !coordinationId;
  }
  if (!authArea || Number(authArea) !== Number(areaId)) return false;
  const authCoordination = auth.coordination ?? auth.coordination_id;
  if (Number(areaId) === OPERATION_ACADEMIC_AREA_ID) {
    if (role === OPERATION_ACADEMIC_FULL_ROLE_ID) return true;
    return Boolean(authCoordination)
      && Boolean(coordinationId)
      && Number(authCoordination) === Number(coordinationId);
  }
  if (authCoordination && Number(authCoordination) !== Number(coordinationId || 0)) return false;
  return true;
}

async function mapDocumentById(id, userId) {
  const { rows } = await query(`
    SELECT d.*,
           COALESCE(
             (SELECT al.who_user_id
              FROM activity_log al
              WHERE al.doc_id = d.id AND al.event_type = 'document_created'
              ORDER BY al.id
              LIMIT 1),
             (SELECT df.uploaded_by FROM document_files df WHERE df.doc_id = d.id)
           ) AS creator_user_id
    FROM documents d
    WHERE d.id = $1
  `, [Number(id)]);
  if (!rows[0]) return null;
  const history = await getHistory(rows[0].id);
  const versions = await getVersions(rows[0].id);
  const activity = await getActivity(rows[0].id);
  const infographic = await getInfographicRow(rows[0].id);
  const { rows: favRows } = await query(
    'SELECT 1 FROM favorites WHERE user_id = $1 AND doc_id = $2',
    [userId, rows[0].id],
  );
  return mapDocument(rows[0], history, favRows.length > 0, versions, activity, infographic);
}

export function assertCanCreateInArea(auth, areaId, coordinationId = null) {
  if (!canCreateInArea(auth, areaId, coordinationId)) {
    const err = new Error('No tienes permisos para crear documentos en esta area.');
    err.statusCode = 403;
    throw err;
  }
}

export async function listDocuments(auth, filters = {}) {
  const { area, coordination, type, state, search } = filters;
  const pageNum = Math.max(1, parseInt(filters.page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(filters.limit, 10) || 50));

  const conditions = [];
  const params = [];
  addDocumentScope(conditions, params, auth);

  if (area) {
    const n = Number(area);
    params.push(n);
    conditions.push(`area_id = $${params.length}`);
  }
  if (coordination) {
    const n = Number(coordination);
    params.push(n);
    conditions.push(Number(area) === OPERATION_ACADEMIC_AREA_ID
      ? `(coordination_id = $${params.length} OR coordination_id IS NULL)`
      : `coordination_id = $${params.length}`);
  }
  if (type) {
    const n = Number(type);
    params.push(n);
    conditions.push(`type_id = $${params.length}`);
  }
  if (state) { params.push(state); conditions.push(`state = $${params.length}`); }
  if (search) {
    params.push(`%${search}%`);
    const n = params.length;
    conditions.push(`(name ILIKE $${n} OR document_number ILIKE $${n})`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const { rows: countRows } = await query(
    `SELECT COUNT(*)::int AS total FROM documents ${where}`,
    params,
  );
  const total = countRows[0].total;

  const offset = (pageNum - 1) * limitNum;
  const dataParams = [...params, limitNum, offset];
  const { rows } = await query(
    `SELECT documents.*, NOT ${areaNotInactiveSql('documents.area_id')} AS area_inactive,
            COALESCE(
              (SELECT al.who_user_id
               FROM activity_log al
               WHERE al.doc_id = documents.id AND al.event_type = 'document_created'
               ORDER BY al.id
               LIMIT 1),
              (SELECT df.uploaded_by FROM document_files df WHERE df.doc_id = documents.id)
            ) AS creator_user_id
     FROM documents ${where} ORDER BY created DESC, id
     LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams,
  );

  if (rows.length === 0) {
    return { data: [], total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 0 };
  }

  await filterDocumentRelations(rows, auth);
  const docIds = rows.map(r => r.id);
  const { rows: histRows } = await query(
    'SELECT * FROM document_history WHERE doc_id = ANY($1::int[]) ORDER BY id',
    [docIds],
  );
  const histByDoc = {};
  for (const h of histRows) {
    if (!histByDoc[h.doc_id]) histByDoc[h.doc_id] = [];
    histByDoc[h.doc_id].push(h);
  }

  const favs = await getFavSet(auth.id);
  const { rows: infographicRows } = await query(
    'SELECT * FROM document_infographics WHERE doc_id = ANY($1::int[])',
    [docIds],
  );
  const infographicByDoc = Object.fromEntries(
    infographicRows.map(infographic => [infographic.doc_id, infographic]),
  );
  const data = rows.map(row => mapDocument(
    row,
    histByDoc[row.id] || [],
    favs.has(row.id),
    [],
    [],
    infographicByDoc[row.id] || null,
  ));

  return { data, total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) };
}

export async function getDocument(id, auth) {
  const conditions = ['documents.id = $1'];
  const params = [Number(id)];
  addDocumentScope(conditions, params, auth);
  const { rows } = await query(`
    SELECT documents.*, NOT ${areaNotInactiveSql('documents.area_id')} AS area_inactive,
           COALESCE(
             (SELECT al.who_user_id
              FROM activity_log al
              WHERE al.doc_id = documents.id AND al.event_type = 'document_created'
              ORDER BY al.id
              LIMIT 1),
             (SELECT df.uploaded_by FROM document_files df WHERE df.doc_id = documents.id)
           ) AS creator_user_id
    FROM documents
    WHERE ${conditions.join(' AND ')}
  `, params);
  if (!rows[0]) return null;
  await filterDocumentRelations(rows, auth);
  const history = await getHistory(rows[0].id);
  const versions = await getVersions(rows[0].id);
  const activity = await getActivity(rows[0].id);
  const infographic = await getInfographicRow(rows[0].id);
  const { rows: favRows } = await query(
    'SELECT 1 FROM favorites WHERE user_id = $1 AND doc_id = $2',
    [auth.id, rows[0].id],
  );
  return mapDocument(rows[0], history, favRows.length > 0, versions, activity, infographic);
}

export async function createDocument(payload, areaObj, typeObj, coordinationObj = null) {
  const coordinationId = coordinationObj?.id || null;
  const codePrefix = documentCodePrefix(areaObj, coordinationObj);
  const countParams = [Number(payload.area)];
  let countSql = 'SELECT COUNT(*)::int AS n FROM documents WHERE area_id = $1';
  if (coordinationId) {
    countParams.push(coordinationId);
    countSql += ' AND coordination_id = $2';
  } else {
    countSql += ' AND coordination_id IS NULL';
  }
  const { rows: countRows } = await query(countSql, countParams);
  const seq = String(countRows[0].n + 1).padStart(3, '0');
  const now = today();

  const { rows } = await query(`
    INSERT INTO documents (
      area_id, coordination_id, type_id, document_number, name, version, state, owner_id,
      vigencia, views, description, tags, related, created, updated, visible_to_all
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,$11,$12,$13,$13,$14)
    RETURNING id
  `, [
    Number(payload.area),
    coordinationId,
    Number(payload.type),
    `${codePrefix}-${typeObj.abbreviation}-${seq}`,
    payload.name,
    payload.version || '1.0',
    'revision',
    Number(payload.owner),
    payload.vigencia || '-',
    payload.desc || '',
    JSON.stringify(typeof payload.tags === 'string'
      ? payload.tags.split(',').map(t => t.trim()).filter(Boolean)
      : (payload.tags || [])),
    JSON.stringify([]),
    now,
    isGeneralCoordinationArea(payload.area)
      || parseVisibleToAll(payload.visibleToAll ?? payload.visible_to_all),
  ]);
  const id = rows[0].id;

  await query(`
    INSERT INTO document_history (doc_id, version, history_date, by_person_id, note)
    VALUES ($1, $2, $3, $4, $5)
  `, [
    id,
    payload.version || '1.0',
    now,
    Number(payload.owner),
    payload.versionNote || 'Version inicial',
  ]);

  await logActivity(payload.userId, `Creo el documento "${payload.name}"`, id, {
    eventType: 'document_created',
    details: {
      name: payload.name,
      area: Number(payload.area),
      coordination: coordinationId,
      type: Number(payload.type),
      owner: Number(payload.owner),
      version: payload.version || '1.0',
    },
  });
  return mapDocumentById(id, payload.userId);
}

export async function reserveDocumentId() {
  const { rows } = await query(`
    SELECT nextval(pg_get_serial_sequence('documents', 'id'))::bigint AS id
  `);
  const id = Number(rows[0]?.id);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error('No se pudo reservar el ID del documento.');
    err.statusCode = 500;
    throw err;
  }
  return id;
}

export async function createDocumentWithFile(
  payload,
  areaObj,
  typeObj,
  coordinationObj,
  file,
  storedName,
  infographicFile,
  infographicStoredName,
  workflowAssignments,
) {
  const documentId = Number(payload.reservedDocumentId);
  if (!Number.isInteger(documentId) || documentId <= 0) {
    const err = new Error('El ID reservado del documento es obligatorio.');
    err.statusCode = 500;
    throw err;
  }
  const coordinationId = coordinationObj?.id || null;
  const codePrefix = documentCodePrefix(areaObj, coordinationObj);
  const now = today();
  const version = payload.version || '1.0';
  const initialState = payload.initialState === 'revision' ? 'revision' : 'borrador';
  const initialStage = initialState === 'revision' ? 'revision' : 'creacion';
  const initialAssignee = initialState === 'revision'
    ? workflowAssignments.reviewer
    : { id: Number(payload.userId), name: payload.userName || 'Responsable del documento' };
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const countParams = [Number(payload.area)];
    let countSql = 'SELECT COUNT(*)::int AS n FROM documents WHERE area_id = $1';
    if (coordinationId) {
      countParams.push(coordinationId);
      countSql += ' AND coordination_id = $2';
    } else {
      countSql += ' AND coordination_id IS NULL';
    }
    const { rows: countRows } = await client.query(countSql, countParams);
    const seq = String(countRows[0].n + 1).padStart(3, '0');
    const documentNumber = `${codePrefix}-${typeObj.abbreviation}-${seq}`;
    const tags = typeof payload.tags === 'string'
      ? payload.tags.split(',').map(tag => tag.trim()).filter(Boolean)
      : (payload.tags || []);
    const visibleToAll = isGeneralCoordinationArea(payload.area)
      || parseVisibleToAll(payload.visibleToAll ?? payload.visible_to_all);

    const { rows: documentRows } = await client.query(`
      INSERT INTO documents (
        id, area_id, coordination_id, type_id, document_number, name, version, state, owner_id,
        vigencia, views, description, tags, related, created, updated, visible_to_all
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11,$12,$13,$14,$14,$15)
      RETURNING *
    `, [
      documentId,
      Number(payload.area),
      coordinationId,
      Number(payload.type),
      documentNumber,
      payload.name,
      version,
      initialState,
      Number(payload.owner),
      payload.vigencia || '-',
      payload.desc || '',
      JSON.stringify(tags),
      JSON.stringify([]),
      now,
      visibleToAll,
    ]);
    const document = documentRows[0];

    const { rows: historyRows } = await client.query(`
      INSERT INTO document_history (doc_id, version, history_date, by_person_id, note)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [
      document.id,
      version,
      now,
      Number(payload.owner),
      payload.versionNote || 'Version inicial',
    ]);

    await client.query(`
      INSERT INTO document_files (
        doc_id, original_name, stored_name, mime_type, file_size, uploaded_by
      ) VALUES ($1, $2, $3, $4, $5, $6)
    `, [
      document.id,
      file.originalname,
      storedName,
      file.mimetype,
      file.size,
      Number(payload.userId),
    ]);

    const { rows: infographicRows } = await client.query(`
      INSERT INTO document_infographics (
        doc_id, original_name, stored_name, mime_type, file_size,
        document_version, uploaded_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
    `, [
      document.id,
      infographicFile.originalname,
      infographicStoredName,
      infographicFile.mimetype,
      infographicFile.size,
      version,
      Number(payload.userId),
    ]);

    await client.query(`
      INSERT INTO workflow_items (
        doc_id, stage, assignee, assignee_user_id, reviewer_user_id,
        approver_user_id, since_date, priority
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'media')
    `, [
      document.id,
      initialStage,
      initialAssignee.name,
      initialAssignee.id,
      workflowAssignments.reviewer.id,
      workflowAssignments.approver.id,
      now,
    ]);

    const when = new Date().toLocaleDateString('es-CO', {
      day: '2-digit', month: '2-digit', year: 'numeric',
    });
    await client.query(`
      INSERT INTO activity_log (
        who_user_id, action, doc_id, when_text, event_type, details
      ) VALUES
        ($1, $2, $3, $4, 'document_created', $5),
        ($1, 'Adjunto archivo al documento', $3, $4, 'file_uploaded', $6),
        ($1, 'Adjunto infografia al documento', $3, $4, 'infographic_uploaded', $7)
    `, [
      Number(payload.userId),
      `Creo el documento "${payload.name}"`,
      document.id,
      when,
      JSON.stringify({
        name: payload.name,
        area: Number(payload.area),
        coordination: coordinationId,
        type: Number(payload.type),
        owner: Number(payload.owner),
        version,
      }),
      JSON.stringify({
        originalName: file.originalname,
        storedName,
        mimeType: file.mimetype,
        size: file.size,
      }),
      JSON.stringify({
        originalName: infographicFile.originalname,
        storedName: infographicStoredName,
        mimeType: infographicFile.mimetype,
        size: infographicFile.size,
        documentVersion: version,
      }),
    ]);

    await client.query('COMMIT');
    return mapDocument(
      { ...document, creator_user_id: Number(payload.userId) },
      historyRows,
      false,
      [],
      [],
      infographicRows[0],
    );
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function normalizeTags(value) {
  if (Array.isArray(value)) {
    return value.map(t => String(t).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(',').map(t => t.trim()).filter(Boolean);
  }
  return [];
}

export async function updateDocument(doc, payload, auth) {
  assertDocumentActive(doc);
  if (doc.state !== 'borrador') {
    const err = new Error('Solo se pueden editar documentos en estado Borrador.');
    err.statusCode = 409;
    throw err;
  }
  await assertCanEditDocument(auth, doc);
  const name = String(payload.name ?? doc.name ?? '').trim();
  const ownerId = Number(payload.owner ?? doc.owner);
  if (!name) {
    const err = new Error('El nombre del documento es obligatorio.');
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isInteger(ownerId) || ownerId <= 0) {
    const err = new Error('El responsable del documento es obligatorio.');
    err.statusCode = 400;
    throw err;
  }

  const { rows: ownerRows } = await query('SELECT id FROM people WHERE id = $1', [ownerId]);
  if (!ownerRows[0]) {
    const err = new Error('Responsable invalido.');
    err.statusCode = 400;
    throw err;
  }

  const desc = String(payload.desc ?? payload.description ?? doc.desc ?? '').trim();
  const vigencia = String(payload.vigencia ?? doc.vigencia ?? '').trim();
  const tags = normalizeTags(payload.tags ?? doc.tags);
  const visibleToAll = isGeneralCoordinationArea(doc.area) || parseVisibleToAll(
    payload.visibleToAll ?? payload.visible_to_all,
    doc.visibleToAll === true,
  );
  const now = today();

  const { rows } = await query(`
    UPDATE documents
    SET name = $2,
        owner_id = $3,
        vigencia = NULLIF($4, ''),
        description = $5,
        tags = $6,
        updated = $7,
        visible_to_all = $8
    WHERE id = $1 AND withdrawn_at IS NULL AND state = 'borrador'
      AND ${areaNotInactiveSql('documents.area_id')}
    RETURNING id
  `, [
    doc.id,
    name,
    ownerId,
    vigencia,
    desc,
    JSON.stringify(tags),
    now,
    visibleToAll,
  ]);

  if (!rows[0]) {
    const err = new Error('Documento no encontrado.');
    err.statusCode = 404;
    throw err;
  }

  await query(`
    INSERT INTO document_history (doc_id, version, history_date, by_person_id, note)
    VALUES ($1, $2, $3, NULL, $4)
  `, [
    doc.id,
    doc.version,
    now,
    payload.note || 'Metadatos del documento actualizados',
  ]);
  await logActivity(auth.id, 'Actualizo metadatos del documento', doc.id, {
    eventType: 'document_updated',
    details: {
      previous: {
        name: doc.name,
        owner: doc.owner,
        vigencia: doc.vigencia,
        desc: doc.desc,
        tags: doc.tags,
      },
      next: { name, owner: ownerId, vigencia, desc, tags },
    },
  });
  return getDocument(doc.id, auth);
}

export async function toggleFavorite(userId, docId) {
  const numericDocIdValue = Number(docId);
  const { rows } = await query(
    'SELECT 1 FROM favorites WHERE user_id = $1 AND doc_id = $2',
    [userId, numericDocIdValue],
  );
  if (rows.length > 0) {
    await query('DELETE FROM favorites WHERE user_id = $1 AND doc_id = $2', [userId, numericDocIdValue]);
    return { fav: false };
  }
  await query('INSERT INTO favorites (user_id, doc_id) VALUES ($1, $2)', [userId, numericDocIdValue]);
  return { fav: true };
}

export async function createUpdateRequest(docId, userId, reason, detail) {
  const { rows } = await withActiveDocument(docId, client => client.query(`
    INSERT INTO update_requests (doc_id, user_id, reason, detail)
    VALUES ($1, $2, $3, $4)
    RETURNING id, created_at
  `, [Number(docId), userId, reason, detail]));
  await logActivity(userId, 'Solicito actualizacion del documento', Number(docId), {
    eventType: 'update_requested',
    details: { reason: reason || null, detail: detail || null },
  });
  return {
    ok: true,
    id: rows[0].id,
    docId: Number(docId),
    userId,
    reason,
    detail,
    createdAt: rows[0].created_at,
  };
}

export async function getFileMeta(docId) {
  const { rows } = await query('SELECT * FROM document_files WHERE doc_id = $1', [Number(docId)]);
  return mapFile(rows[0]);
}

export async function getInfographicMeta(docId) {
  const row = await getInfographicRow(docId);
  if (!row) return null;
  return {
    originalName: row.original_name,
    storedName: row.stored_name,
    mimeType: row.mime_type,
    size: Number(row.file_size),
    documentVersion: row.document_version,
    uploadedAt: row.uploaded_at,
    uploadedBy: row.uploaded_by,
  };
}

export async function upsertInfographic(doc, file, uploadedBy, storedName) {
  await withActiveDocument(doc.id, client => client.query(`
    INSERT INTO document_infographics (
      doc_id, original_name, stored_name, mime_type, file_size,
      document_version, uploaded_by
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (doc_id) DO UPDATE SET
      original_name = EXCLUDED.original_name,
      stored_name = EXCLUDED.stored_name,
      mime_type = EXCLUDED.mime_type,
      file_size = EXCLUDED.file_size,
      document_version = EXCLUDED.document_version,
      uploaded_at = NOW(),
      uploaded_by = EXCLUDED.uploaded_by
  `, [
    Number(doc.id),
    file.originalname,
    storedName,
    file.mimetype,
    file.size,
    doc.version,
    uploadedBy,
  ]));
  await logActivity(uploadedBy, 'Adjunto infografia al documento', Number(doc.id), {
    eventType: 'infographic_uploaded',
    details: {
      originalName: file.originalname,
      storedName,
      mimeType: file.mimetype,
      size: file.size,
      documentVersion: doc.version,
    },
  }).catch(() => {});
  return getInfographicMeta(doc.id);
}

export async function getVersionFileMeta(docId, versionId) {
  const { rows } = await query(
    'SELECT * FROM document_versions WHERE doc_id = $1 AND id = $2',
    [Number(docId), Number(versionId)],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    version: row.version,
    originalName: row.original_name,
    storedName: row.stored_name,
    mimeType: row.mime_type,
    size: row.file_size ? Number(row.file_size) : null,
    note: row.note,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export async function upsertFile(docId, file, uploadedBy, storedName) {
  await withActiveDocument(docId, client => client.query(`
    INSERT INTO document_files (doc_id, original_name, stored_name, mime_type, file_size, uploaded_by)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (doc_id) DO UPDATE SET
      original_name = EXCLUDED.original_name,
      stored_name = EXCLUDED.stored_name,
      mime_type = EXCLUDED.mime_type,
      file_size = EXCLUDED.file_size,
      uploaded_at = NOW(),
      uploaded_by = EXCLUDED.uploaded_by
  `, [
    Number(docId),
    file.originalname,
    storedName,
    file.mimetype,
    file.size,
    uploadedBy,
  ]));
  await logActivity(uploadedBy, 'Adjunto archivo al documento', Number(docId), {
    eventType: 'file_uploaded',
    details: {
      originalName: file.originalname,
      storedName,
      mimeType: file.mimetype,
      size: file.size,
    },
  }).catch(() => {});
  return getFileMeta(docId);
}

export function assertCanEditInArea(auth, areaId, coordinationId = null) {
  if (auth.perms?.administrar === true) return;
  if (!auth.perms?.editar) {
    const err = new Error('No tienes permisos para editar documentos.');
    err.statusCode = 403;
    throw err;
  }
  const authArea = auth.area ?? auth.area_id;
  if (!authArea || Number(authArea) !== Number(areaId)) {
    const err = new Error('No tienes permisos para editar documentos de esta area.');
    err.statusCode = 403;
    throw err;
  }

  const role = Number(auth.role ?? auth.role_id);
  if (
    Number(areaId) === OPERATION_ACADEMIC_AREA_ID
    && role === OPERATION_ACADEMIC_FULL_ROLE_ID
  ) {
    return;
  }

  const authCoordination = auth.coordination ?? auth.coordination_id;
  if (Number(areaId) === OPERATION_ACADEMIC_AREA_ID) {
    if (
      !authCoordination
      || Number(authCoordination) !== Number(coordinationId || 0)
    ) {
      const err = new Error('Solo puedes editar documentos de tu subcoordinacion.');
      err.statusCode = 403;
      throw err;
    }
    return;
  }

  if (authCoordination && Number(authCoordination) !== Number(coordinationId || 0)) {
    const err = new Error('No tienes permisos para editar documentos de esta coordinacion.');
    err.statusCode = 403;
    throw err;
  }
}

export async function assertCanEditDocument(auth, doc) {
  assertDocumentActive(doc);
  if (!isGeneralCoordinationArea(doc?.area)) {
    assertCanEditInArea(auth, doc?.area, doc?.coordination);
    return;
  }
  if (auth.perms?.administrar === true) return;
  if (!auth.perms?.editar) {
    const err = new Error('No tienes permisos para editar documentos.');
    err.statusCode = 403;
    throw err;
  }

  const { rows } = await query(`
    SELECT 1
    WHERE EXISTS (
      SELECT 1
      FROM activity_log al
      WHERE al.doc_id = $1
        AND al.who_user_id = $2
        AND al.event_type = 'document_created'
    ) OR EXISTS (
      SELECT 1
      FROM document_files df
      WHERE df.doc_id = $1
        AND df.uploaded_by = $2
    )
    LIMIT 1
  `, [Number(doc.id), Number(auth.id)]);
  if (!rows[0]) {
    const err = new Error('Solo el usuario que cargo el documento general puede editarlo o crear una nueva version.');
    err.statusCode = 403;
    throw err;
  }
}

async function findVersionWorkflowUser(client, roleIds, preferredUserId, areaId) {
  const { rows } = await client.query(`
    SELECT id, name
    FROM users
    WHERE role_id = ANY($1::int[])
      AND status = 'Activo'
      AND ($3::int IS NULL OR area_id = $3)
    ORDER BY
      CASE WHEN id = $2 THEN 0 ELSE 1 END,
      array_position($1::int[], role_id),
      id
    LIMIT 1
  `, [
    roleIds,
    preferredUserId ? Number(preferredUserId) : null,
    areaId ? Number(areaId) : null,
  ]);
  return rows[0] || null;
}

export async function createDocumentVersion(
  doc,
  payload,
  file,
  storedName,
  auth,
  infographicFile = null,
  infographicStoredName = null,
) {
  if (!['publicado', 'vencido', 'archivado'].includes(doc.state)) {
    const err = new Error('Solo puedes crear una nueva version desde un documento publicado, vencido o archivado.');
    err.statusCode = 409;
    throw err;
  }
  const now = today();
  const version = String(payload.version || '').trim();
  if (!version) {
    const err = new Error('La version es obligatoria.');
    err.statusCode = 400;
    throw err;
  }
  if (version === String(doc.version || '').trim()) {
    const err = new Error('La nueva version debe ser distinta de la version vigente.');
    err.statusCode = 409;
    throw err;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: currentRows } = await client.query(`SELECT withdrawn_at, NOT ${areaNotInactiveSql('documents.area_id')} AS area_inactive FROM documents WHERE id = $1 FOR UPDATE`, [doc.id]);
    assertDocumentActive(currentRows[0]);

    const { rows: existingVersion } = await client.query(
      'SELECT 1 FROM document_versions WHERE doc_id = $1 AND version = $2',
      [doc.id, version],
    );
    if (existingVersion.length) {
      const err = new Error('Ya existe una version registrada con ese numero.');
      err.statusCode = 409;
      throw err;
    }

    await client.query(`
      INSERT INTO document_versions (
        doc_id, version, original_name, stored_name, mime_type, file_size,
        note, created_at, created_by
      )
      SELECT
        df.doc_id, $2, df.original_name, df.stored_name, df.mime_type, df.file_size,
        $3, COALESCE(df.uploaded_at, NOW()), df.uploaded_by
      FROM document_files df
      WHERE df.doc_id = $1 AND df.stored_name IS NOT NULL
      ON CONFLICT (doc_id, version) DO UPDATE SET
        original_name = EXCLUDED.original_name,
        stored_name = EXCLUDED.stored_name,
        mime_type = EXCLUDED.mime_type,
        file_size = EXCLUDED.file_size,
        note = COALESCE(document_versions.note, EXCLUDED.note),
        created_at = EXCLUDED.created_at,
        created_by = EXCLUDED.created_by
    `, [
      doc.id,
      String(doc.version || '').trim(),
      `Version ${doc.version} preservada antes de crear la version ${version}`,
    ]);

    await client.query(`
      INSERT INTO document_files (doc_id, original_name, stored_name, mime_type, file_size, uploaded_by)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (doc_id) DO UPDATE SET
        original_name = EXCLUDED.original_name,
        stored_name = EXCLUDED.stored_name,
        mime_type = EXCLUDED.mime_type,
        file_size = EXCLUDED.file_size,
        uploaded_at = NOW(),
        uploaded_by = EXCLUDED.uploaded_by
    `, [
      doc.id,
      file.originalname,
      storedName,
      file.mimetype || 'application/octet-stream',
      file.size,
      auth.id,
    ]);

    if (infographicFile && infographicStoredName) {
      await client.query(`
        INSERT INTO document_infographics (
          doc_id, original_name, stored_name, mime_type, file_size,
          document_version, uploaded_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (doc_id) DO UPDATE SET
          original_name = EXCLUDED.original_name,
          stored_name = EXCLUDED.stored_name,
          mime_type = EXCLUDED.mime_type,
          file_size = EXCLUDED.file_size,
          document_version = EXCLUDED.document_version,
          uploaded_at = NOW(),
          uploaded_by = EXCLUDED.uploaded_by
      `, [
        doc.id,
        infographicFile.originalname,
        infographicStoredName,
        infographicFile.mimetype,
        infographicFile.size,
        version,
        auth.id,
      ]);
    }

    await client.query(`
      UPDATE documents
      SET version = $2,
          state = 'borrador',
          updated = $3,
          published_at = NULL,
          vigencia = COALESCE(NULLIF($4, ''), vigencia),
          description = COALESCE(NULLIF($5, ''), description)
      WHERE id = $1
    `, [
      doc.id,
      version,
      now,
      payload.vigencia || '',
      payload.desc || '',
    ]);

    await client.query(`
      INSERT INTO document_history (doc_id, version, history_date, by_person_id, note)
      VALUES ($1, $2, $3, NULL, $4)
    `, [
      doc.id,
      version,
      now,
      payload.note || 'Nueva version documental creada',
    ]);

    const { rows: previousWorkflowRows } = await client.query(`
      SELECT reviewer_user_id, approver_user_id
      FROM workflow_items
      WHERE doc_id = $1
      ORDER BY id DESC
      LIMIT 1
    `, [doc.id]);
    const previousWorkflow = previousWorkflowRows[0] || {};
    const workflowAreaId = isGeneralCoordinationArea(doc.area)
      ? (auth.area ?? auth.area_id ?? null)
      : doc.area;
    const reviewer = await findVersionWorkflowUser(
      client,
      REVIEWER_ROLE_IDS,
      previousWorkflow.reviewer_user_id,
      workflowAreaId,
    );
    const approver = await findVersionWorkflowUser(
      client,
      APPROVER_ROLE_IDS,
      previousWorkflow.approver_user_id,
      workflowAreaId,
    );

    const { rows: openWorkflow } = await client.query(
      'SELECT id FROM workflow_items WHERE doc_id = $1 AND completed_at IS NULL ORDER BY id DESC LIMIT 1',
      [doc.id],
    );
    if (openWorkflow[0]) {
      await client.query(`
        UPDATE workflow_items
        SET stage = 'creacion',
             assignee = $2,
             assignee_user_id = $3,
             reviewer_user_id = $4,
             approver_user_id = $5,
             since_date = $6,
             decision = 'new_version',
             comments = $7
         WHERE id = $1
      `, [
        openWorkflow[0].id,
        auth.name || auth.email,
        auth.id,
        reviewer?.id || null,
        approver?.id || null,
        now,
        payload.note || null,
      ]);
    } else {
      await client.query(`
        INSERT INTO workflow_items (
          doc_id, stage, assignee, assignee_user_id, reviewer_user_id,
          approver_user_id, since_date, priority, decision, comments
        )
        VALUES ($1, 'creacion', $2, $3, $4, $5, $6, 'media', 'new_version', $7)
      `, [
        doc.id,
        auth.name || auth.email,
        auth.id,
        reviewer?.id || null,
        approver?.id || null,
        now,
        payload.note || null,
      ]);
    }

    await client.query('COMMIT');
    await logActivity(auth.id, `Creo la version ${version} del documento`, doc.id, {
      eventType: 'version_created',
      details: {
        version,
        note: payload.note || null,
        originalName: file.originalname,
        storedName,
        size: file.size,
        infographic: infographicFile ? {
          originalName: infographicFile.originalname,
          storedName: infographicStoredName,
          mimeType: infographicFile.mimetype,
          size: infographicFile.size,
        } : null,
      },
    }).catch(() => {});
    return getDocument(doc.id, auth);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function addWorkflowItem(
  docId,
  assignee,
  assigneeUserId = null,
  reviewerUserId = null,
  approverUserId = null,
) {
  await query(`
    INSERT INTO workflow_items (
      doc_id, stage, assignee, assignee_user_id, reviewer_user_id,
      approver_user_id, since_date, priority
    )
    VALUES ($1, 'revision', $2, $3, $4, $5, $6, 'media')
  `, [
    Number(docId),
    assignee,
    assigneeUserId ? Number(assigneeUserId) : null,
    reviewerUserId ? Number(reviewerUserId) : null,
    approverUserId ? Number(approverUserId) : null,
    today(),
  ]);
}

export async function resolveRevisorName(revisorId) {
  const { rows: userRows } = await query('SELECT name FROM users WHERE id = $1', [Number(revisorId)]);
  if (userRows[0]) return userRows[0].name;
  const { rows: personRows } = await query('SELECT name FROM people WHERE id = $1', [Number(revisorId)]);
  return personRows[0]?.name || 'Revisor asignado';
}
