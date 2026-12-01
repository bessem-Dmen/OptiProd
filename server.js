const express = require('express');
const cors = require('cors');
const odbc = require('odbc');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const API_SECRET_TOKEN = process.env.OPTIPROD_API_TOKEN || '';

const SERVER_ROLE_PERMISSIONS = {
    ADMIN: ['READ', 'SYNC_ALL', 'ITEMS_WRITE', 'BOM_WRITE', 'MRP_EXEC', 'RECEIPT', 'DELIVERY', 'TRANSFER', 'ADJUSTMENT', 'RESET'],
    GESTION: ['READ', 'SYNC_ALL', 'ITEMS_WRITE', 'BOM_WRITE', 'MRP_EXEC', 'RECEIPT', 'DELIVERY', 'TRANSFER', 'ADJUSTMENT'],
    PRODUCTION: ['READ', 'BOM_WRITE', 'MRP_EXEC', 'RECEIPT'],
    ACHATS: ['READ', 'ITEMS_WRITE', 'RECEIPT'],
    VENTE: ['READ', 'DELIVERY'],
    TRANSFERT: ['READ', 'TRANSFER', 'RECEIPT', 'DELIVERY']
};

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Vérification côté serveur du jeton et des permissions selon le rôle déclaré
function authorizeServerAction(requiredPermission) {
    return (req, res, next) => {
        if (API_SECRET_TOKEN) {
            const providedToken = String(req.headers['x-api-token'] || '');
            if (providedToken !== API_SECRET_TOKEN) {
                return res.status(401).json({ ok: false, error: 'Jeton API invalide ou manquant côté serveur.' });
            }
        }
        const role = String(req.headers['x-user-role'] || 'ADMIN').toUpperCase();
        const allowed = SERVER_ROLE_PERMISSIONS[role];
        if (!allowed) {
            return res.status(403).json({ ok: false, error: `Rôle inconnu : ${role}` });
        }
        if (requiredPermission && !allowed.includes(requiredPermission)) {
            return res.status(403).json({
                ok: false,
                error: `Accès refusé côté serveur : le rôle ${role} ne dispose pas de la permission ${requiredPermission}.`
            });
        }
        req.authenticatedRole = role;
        next();
    };
}

// Manifeste PWA dynamique adapté automatiquement au domaine/protocole de déploiement (HTTP ou HTTPS)
app.get('/manifest.json', (req, res) => {
    const svgIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="36" fill="#0f172a"/><rect x="28" y="28" width="136" height="136" rx="24" fill="#4f46e5"/><path d="M56 124V72l28 18V72l28 18V64h24v60H56z" fill="#ffffff"/></svg>`;
    const iconDataUrl = `data:image/svg+xml;base64,${Buffer.from(svgIcon).toString('base64')}`;

    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.json({
        name: 'OptiProd MRP - Gestion Industrielle & SQL Server',
        short_name: 'OptiProd MRP',
        description: 'Nomenclatures multi-niveaux, MRP, Optimisation & Connexion Directe SQL Server',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#f3f4f6',
        theme_color: '#0f172a',
        icons: [
            {
                src: iconDataUrl,
                sizes: '192x192',
                type: 'image/svg+xml',
                purpose: 'any maskable'
            }
        ]
    });
});

// Service direct de l'application OptiProd MRP (index.html)
app.get('/', (req, res) => {
    try {
        const candidatePaths = [
            path.join(__dirname, 'index.html'),
            path.join(process.cwd(), 'index.html')
        ];
        const htmlPath = candidatePaths.find(p => fs.existsSync(p));
        if (!htmlPath) {
            return res.status(404).type('text/plain').send('Fichier index.html introuvable à côté de server.js.');
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.sendFile(htmlPath);
    } catch (err) {
        res.status(500).send(`Erreur de chargement de l'application : ${err.message}`);
    }
});

// Chaîne de connexion directe à SQL Server (configurable via variable d'environnement)
const CONNECTION_STRING =
    process.env.OPTIPROD_SQL_CONN ||
    'Driver={ODBC Driver 17 for SQL Server};Server=TAHWEEL-DZ-2\\SQLEXPRESS;Database=OptiProd_STK;Trusted_Connection=yes;TrustServerCertificate=yes;';

let poolPromise = null;

async function getPool() {
    if (!poolPromise) {
        poolPromise = odbc
            .pool(CONNECTION_STRING)
            .then(pool => {
                console.log('✅ Connecté à SQL Server via ODBC : TAHWEEL-DZ-2\\SQLEXPRESS (Base: OptiProd_STK)');
                return pool;
            })
            .catch(err => {
                poolPromise = null;
                console.error('❌ Erreur de connexion SQL Server ODBC :', err.message);
                throw err;
            });
    }
    return poolPromise;
}

function sqlStr(val) {
    return `N'${String(val ?? '').replace(/'/g, "''")}'`;
}

function sqlNum(val) {
    const n = Number(val);
    return isNaN(n) ? 0 : n;
}

app.get('/api/health', async (req, res) => {
    try {
        const pool = await getPool();
        const rows = await pool.query('SELECT DB_NAME() AS dbName, @@SERVERNAME AS serverName');
        res.json({ ok: true, server: rows[0] });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// Chargement complet des données depuis SQL Server (OptiProd_STK)
app.get('/api/load', authorizeServerAction('READ'), async (req, res) => {
    try {
        const pool = await getPool();

        const articleRows = await pool.query(`
            SELECT id, reference, designation, category, unit, stock_quantity, pmp_da, active
            FROM dbo.article
            WHERE active = 1
            ORDER BY id ASC
        `);

        const bomRows = await pool.query(`
            SELECT
                fin.reference AS parent_code,
                bv.version AS bom_version,
                comp.reference AS component_code,
                bl.quantity AS quantity,
                bl.scrap_rate AS scrap_rate
            FROM dbo.bom_line bl
            INNER JOIN dbo.bom_version bv ON bv.id = bl.bom_version_id
            INNER JOIN dbo.article fin ON fin.id = bv.finished_article_id
            INNER JOIN dbo.article comp ON comp.id = bl.component_article_id
            WHERE bv.active = 1
            ORDER BY fin.reference ASC, bl.id ASC
        `);

        const movRows = await pool.query(`
            SELECT
                sm.id,
                a.reference AS article_code,
                sm.movement_type,
                sm.quantity,
                sm.unit_cost_da,
                sm.reference,
                sm.warehouse_from,
                sm.warehouse_to,
                sm.client_operation_id,
                sm.created_at
            FROM dbo.stock_movement sm
            INNER JOIN dbo.article a ON a.id = sm.article_id
            ORDER BY sm.created_at DESC, sm.id DESC
        `);

        const items = (articleRows || []).map(r => ({
            code: String(r.reference || '').trim().toUpperCase(),
            name: String(r.designation || r.reference || '').trim(),
            category: String(r.category || 'MP').trim(),
            unit: String(r.unit || 'Unité').trim(),
            stock: Number(r.stock_quantity) || 0,
            price: Number(r.pmp_da) || 0
        }));

        const boms = {};
        const bomVersions = {};
        (bomRows || []).forEach(row => {
            const pCode = String(row.parent_code || '').trim().toUpperCase();
            const cCode = String(row.component_code || '').trim().toUpperCase();
            if (!pCode || !cCode) return;
            if (!boms[pCode]) boms[pCode] = [];
            boms[pCode].push({
                itemCode: cCode,
                qty: Number(row.quantity) || 0,
                scrapRate: Number(row.scrap_rate) || 0
            });
            if (row.bom_version) {
                bomVersions[pCode] = String(row.bom_version);
            }
        });

        const movements = (movRows || []).map(m => ({
            id: m.client_operation_id ? String(m.client_operation_id) : String(m.id),
            date: m.created_at ? new Date(m.created_at).toISOString() : new Date().toISOString(),
            type: String(m.movement_type || 'ADJUSTMENT').trim(),
            articleCode: String(m.article_code || '').trim().toUpperCase(),
            quantity: Number(m.quantity) || 0,
            unitCost: Number(m.unit_cost_da) || 0,
            reference: m.reference ? String(m.reference) : '',
            warehouseFrom: m.warehouse_from ? String(m.warehouse_from) : '',
            warehouseTo: m.warehouse_to ? String(m.warehouse_to) : '',
            role: 'ADMIN'
        }));

        res.json({
            ok: true,
            serverTimestamp: new Date().toISOString(),
            items,
            boms,
            bomVersions,
            movements
        });
    } catch (err) {
        console.error('Erreur lors du chargement depuis SQL Server :', err);
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.post('/api/sync', authorizeServerAction('SYNC_ALL'), async (req, res) => {
    const { items = [], boms = {}, bomVersions = {}, movements = [] } = req.body || {};
    let conn = null;

    try {
        // Validation structurelle côté serveur avant ouverture de transaction
        if (!Array.isArray(items) || !Array.isArray(movements)) {
            return res.status(400).json({ ok: false, error: 'Payload invalide : items et movements doivent être des tableaux.' });
        }
        const seenCodes = new Set();
        for (const it of items) {
            const c = String(it.code || '').trim().toUpperCase();
            if (!c || seenCodes.has(c)) {
                return res.status(400).json({ ok: false, error: `Référence article invalide ou en double : ${c}` });
            }
            seenCodes.add(c);
            if (Number(it.stock) < 0 || Number(it.price) < 0) {
                return res.status(400).json({ ok: false, error: `Stock ou prix négatif interdit pour ${c}` });
            }
        }

        const pool = await getPool();
        conn = await pool.connect();
        await conn.beginTransaction();

        // A. Synchronisation des Articles & Stocks (MERGE dbo.article + désactivation des articles supprimés)
        const activeReferences = [];
        for (const item of items) {
            const cleanRef = String(item.code || '').trim().toUpperCase();
            if (!cleanRef) continue;
            activeReferences.push(cleanRef);

            const ref = sqlStr(cleanRef);
            const desig = sqlStr(String(item.name || item.code || '').trim());
            const cat = sqlStr(String(item.category || 'MP').trim());
            const unit = sqlStr(String(item.unit || 'Unité').trim());
            const qty = sqlNum(item.stock);
            const pmp = sqlNum(item.price);

            await conn.query(`
                MERGE dbo.article AS target
                USING (SELECT ${ref} AS reference, ${desig} AS designation, ${cat} AS category, ${unit} AS unit, ${qty} AS stock_quantity, ${pmp} AS pmp_da) AS source
                ON (target.reference = source.reference)
                WHEN MATCHED THEN
                    UPDATE SET
                        designation = source.designation,
                        category = source.category,
                        unit = source.unit,
                        stock_quantity = source.stock_quantity,
                        pmp_da = source.pmp_da,
                        active = 1,
                        updated_at = GETDATE()
                WHEN NOT MATCHED THEN
                    INSERT (reference, designation, category, unit, stock_quantity, pmp_da, active, created_at, updated_at)
                    VALUES (source.reference, source.designation, source.category, source.unit, source.stock_quantity, source.pmp_da, 1, GETDATE(), GETDATE());
            `);
        }

        if (activeReferences.length > 0) {
            const inList = activeReferences.map(r => sqlStr(r)).join(', ');
            await conn.query(`
                UPDATE dbo.article
                SET active = 0, updated_at = GETDATE()
                WHERE active = 1 AND reference NOT IN (${inList});
            `);
        }

        // B. Synchronisation des Nomenclatures (dbo.bom_version & dbo.bom_line)
        const activeParentRefs = [];
        for (const [parentCode, lines] of Object.entries(boms)) {
            const cleanParentRef = String(parentCode || '').trim().toUpperCase();
            if (!cleanParentRef) continue;

            const pRef = sqlStr(cleanParentRef);
            const version = sqlStr(String(bomVersions[parentCode] || 'V1.0').trim());

            const verRows = await conn.query(`
                DECLARE @finId BIGINT = (SELECT id FROM dbo.article WHERE reference = ${pRef} AND active = 1);
                IF @finId IS NOT NULL
                BEGIN
                    IF NOT EXISTS (SELECT 1 FROM dbo.bom_version WHERE finished_article_id = @finId AND version = ${version})
                    BEGIN
                        INSERT INTO dbo.bom_version (finished_article_id, version, active)
                        VALUES (@finId, ${version}, 1);
                    END
                    ELSE
                    BEGIN
                        UPDATE dbo.bom_version SET active = 1 WHERE finished_article_id = @finId AND version = ${version};
                    END
                    SELECT id FROM dbo.bom_version WHERE finished_article_id = @finId AND version = ${version};
                END
            `);

            const bomVersionId = verRows?.[0]?.id;
            if (!bomVersionId) continue;

            activeParentRefs.push(cleanParentRef);

            const validLines = Array.isArray(lines) ? lines : [];
            const activeComponentRefs = [];

            for (const line of validLines) {
                const cleanCompRef = String(line.itemCode || '').trim().toUpperCase();
                if (!cleanCompRef) continue;
                activeComponentRefs.push(cleanCompRef);

                const cRef = sqlStr(cleanCompRef);
                const q = sqlNum(line.qty);
                const scrap = sqlNum(line.scrapRate);

                await conn.query(`
                    DECLARE @compId BIGINT = (SELECT id FROM dbo.article WHERE reference = ${cRef} AND active = 1);
                    IF @compId IS NOT NULL
                    BEGIN
                        MERGE dbo.bom_line AS target
                        USING (SELECT ${Number(bomVersionId)} AS bom_version_id, @compId AS component_article_id, ${q} AS quantity, ${scrap} AS scrap_rate) AS source
                        ON (target.bom_version_id = source.bom_version_id AND target.component_article_id = source.component_article_id)
                        WHEN MATCHED THEN
                            UPDATE SET quantity = source.quantity, scrap_rate = source.scrap_rate
                        WHEN NOT MATCHED THEN
                            INSERT (bom_version_id, component_article_id, quantity, scrap_rate)
                            VALUES (source.bom_version_id, source.component_article_id, source.quantity, source.scrap_rate);
                    END
                `);
            }

            if (activeComponentRefs.length > 0) {
                const compInList = activeComponentRefs.map(r => sqlStr(r)).join(', ');
                await conn.query(`
                    DELETE bl
                    FROM dbo.bom_line bl
                    INNER JOIN dbo.article comp ON comp.id = bl.component_article_id
                    WHERE bl.bom_version_id = ${Number(bomVersionId)}
                      AND comp.reference NOT IN (${compInList});
                `);
            } else {
                await conn.query(`
                    DELETE FROM dbo.bom_line WHERE bom_version_id = ${Number(bomVersionId)};
                `);
            }
        }

        if (activeParentRefs.length > 0) {
            const parentInList = activeParentRefs.map(r => sqlStr(r)).join(', ');
            await conn.query(`
                DELETE bl
                FROM dbo.bom_line bl
                INNER JOIN dbo.bom_version bv ON bv.id = bl.bom_version_id
                INNER JOIN dbo.article fin ON fin.id = bv.finished_article_id
                WHERE fin.reference NOT IN (${parentInList});
            `);
        }

        // C. Synchronisation des Mouvements de Stock (Insertion, Mise à jour & Suppression)
        const activeOperationIds = [];
        for (const mov of movements) {
            if (!mov.id) continue;
            const cleanOpId = String(mov.id).trim();
            activeOperationIds.push(cleanOpId);

            const opId = sqlStr(cleanOpId);
            const artRef = sqlStr(String(mov.articleCode || '').trim().toUpperCase());
            const mType = sqlStr(String(mov.type || '').trim());
            const qty = sqlNum(mov.quantity);
            const cost = sqlNum(mov.unitCost);
            const docRef = sqlStr(String(mov.reference || '').trim());
            const wFrom = sqlStr(String(mov.warehouseFrom || '').trim());
            const wTo = sqlStr(String(mov.warehouseTo || '').trim());

            await conn.query(`
                DECLARE @artId BIGINT = (SELECT id FROM dbo.article WHERE reference = ${artRef});
                IF @artId IS NOT NULL
                BEGIN
                    IF EXISTS (SELECT 1 FROM dbo.stock_movement WHERE client_operation_id = ${opId})
                    BEGIN
                        UPDATE dbo.stock_movement
                        SET article_id = @artId,
                            movement_type = ${mType},
                            quantity = ${qty},
                            unit_cost_da = ${cost},
                            reference = ${docRef},
                            warehouse_from = ${wFrom},
                            warehouse_to = ${wTo}
                        WHERE client_operation_id = ${opId};
                    END
                    ELSE
                    BEGIN
                        INSERT INTO dbo.stock_movement (article_id, movement_type, quantity, unit_cost_da, reference, warehouse_from, warehouse_to, client_operation_id, created_at)
                        VALUES (@artId, ${mType}, ${qty}, ${cost}, ${docRef}, ${wFrom}, ${wTo}, ${opId}, GETDATE());
                    END
                END
            `);
        }

        if (activeOperationIds.length > 0) {
            const opInList = activeOperationIds.map(id => sqlStr(id)).join(', ');
            await conn.query(`
                DELETE FROM dbo.stock_movement
                WHERE client_operation_id IS NOT NULL
                  AND client_operation_id NOT IN (${opInList});
            `);
        } else {
            await conn.query(`
                DELETE FROM dbo.stock_movement
                WHERE client_operation_id IS NOT NULL;
            `);
        }

        await conn.commit();
        res.json({
            ok: true,
            syncedArticles: items.length,
            syncedMovements: movements.length,
            timestamp: new Date().toISOString()
        });
    } catch (err) {
        if (conn) {
            try { await conn.rollback(); } catch (_) {}
        }
        console.error('Erreur lors de la synchronisation :', err);
        res.status(500).json({ ok: false, error: err.message });
    } finally {
        if (conn) {
            try { await conn.close(); } catch (_) {}
        }
    }
});

app.listen(PORT, () => {
    console.log(`🚀 Passerelle OptiProd SQL Server active sur http://localhost:${PORT}`);
});