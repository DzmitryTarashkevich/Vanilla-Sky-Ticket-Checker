const sqlite3 = require('sqlite3').verbose();
const path = require('path');

class DataService {
  constructor(dbPath = 'data/tickets.db') {
    this.dbPath = dbPath;
    this.db = null;
    this.ready = this.initializeDatabase();
  }

  async _ensureReady() {
    await this.ready;
  }

  async initializeDatabase() {
    return new Promise((resolve, reject) => {
      const fs = require('fs');
      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      this.db = new sqlite3.Database(this.dbPath, (err) => {
        if (err) {
          console.error('Error opening database:', err);
          reject(err);
        } else {
          console.log('Connected to SQLite database');
          this.db.run('PRAGMA journal_mode=WAL');
          this.db.run('PRAGMA busy_timeout=5000');
          this.checkAndCreateTables().then(resolve).catch(reject);
        }
      });
    });
  }

  async checkAndCreateTables() {
    return new Promise((resolve, reject) => {
      const checkTableSQL = `
        SELECT name FROM sqlite_master
        WHERE type='table' AND name='routes';
      `;

      this.db.get(checkTableSQL, (err, row) => {
        if (err) {
          reject(err);
        } else if (row) {
          this.checkAndRunMigrations().then(resolve).catch(reject);
        } else {
          console.log('Database tables not found, creating...');
          this.createTables().then(resolve).catch(reject);
        }
      });
    });
  }

  async checkAndRunMigrations() {
    // routes: add last_schedule_check if missing.
    await new Promise((resolve, reject) => {
      this.db.all('PRAGMA table_info(routes);', (err, rows) => {
        if (err) {
          reject(err);
        } else if (rows.some(row => row.name === 'last_schedule_check')) {
          resolve();
        } else {
          console.log('Running database migration...');
          this.runMigrations().then(resolve).catch(reject);
        }
      });
    });

    // ticket_checks: legacy schema had has_tickets NOT NULL, which silently
    // dropped scheduled-but-unchecked placeholder rows (has_tickets = NULL).
    // Rebuild the table to make the column nullable, preserving existing rows.
    await new Promise((resolve, reject) => {
      this.db.all('PRAGMA table_info(ticket_checks);', (err, rows) => {
        if (err) {
          reject(err);
          return;
        }
        const col = rows.find(r => r.name === 'has_tickets');
        if (col && col.notnull === 1) {
          console.log('Migration: making ticket_checks.has_tickets nullable...');
          this.migrateTicketChecksNullable().then(resolve).catch(reject);
        } else {
          resolve();
        }
      });
    });
  }

  // Rebuild ticket_checks with a nullable has_tickets column (SQLite cannot drop
  // a NOT NULL constraint via ALTER), copying all existing data across.
  async migrateTicketChecksNullable() {
    const migrationSQL = `
      PRAGMA foreign_keys=off;
      BEGIN TRANSACTION;
      CREATE TABLE ticket_checks_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        route_id INTEGER NOT NULL,
        date DATE NOT NULL,
        has_tickets BOOLEAN,
        ticket_count INTEGER DEFAULT 0,
        flight_time TEXT,
        form_build_id TEXT,
        booking_params TEXT,
        error_message TEXT,
        last_checked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (route_id) REFERENCES routes (id),
        UNIQUE(route_id, date)
      );
      INSERT INTO ticket_checks_new SELECT * FROM ticket_checks;
      DROP TABLE ticket_checks;
      ALTER TABLE ticket_checks_new RENAME TO ticket_checks;
      CREATE INDEX IF NOT EXISTS idx_ticket_checks_route_date ON ticket_checks(route_id, date);
      CREATE INDEX IF NOT EXISTS idx_ticket_checks_last_checked ON ticket_checks(last_checked_at);
      COMMIT;
      PRAGMA foreign_keys=on;
    `;
    return new Promise((resolve, reject) => {
      this.db.exec(migrationSQL, (err) => {
        if (err) {
          console.error('ticket_checks migration error:', err);
          reject(err);
        } else {
          console.log('Migration: ticket_checks.has_tickets is now nullable');
          resolve();
        }
      });
    });
  }

  async runMigrations() {
    return new Promise((resolve, reject) => {
      this.db.run('ALTER TABLE routes ADD COLUMN last_schedule_check DATETIME;', (err) => {
        if (err) {
          if (err.message.includes('duplicate column name')) {
            resolve();
          } else {
            console.error('Migration error:', err);
            reject(err);
          }
        } else {
          console.log('Migration: added last_schedule_check column');
          resolve();
        }
      });
    });
  }

  async createTables() {
    return new Promise((resolve, reject) => {
      const createTablesSQL = `
        CREATE TABLE IF NOT EXISTS routes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          departure_id TEXT NOT NULL,
          arrival_id TEXT NOT NULL,
          departure_name TEXT NOT NULL,
          arrival_name TEXT NOT NULL,
          last_schedule_check DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(departure_id, arrival_id)
        );

        CREATE TABLE IF NOT EXISTS ticket_checks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          route_id INTEGER NOT NULL,
          date DATE NOT NULL,
          -- NULL = the date is in the route's schedule but availability hasn't
          -- been checked yet (placeholder written by saveRouteSchedule). A real
          -- check sets 1 (tickets) or 0 (none). Dashboard/horizon/strip queries
          -- distinguish scheduled-vs-checked via "has_tickets IS [NOT] NULL".
          has_tickets BOOLEAN,
          ticket_count INTEGER DEFAULT 0,
          flight_time TEXT,
          form_build_id TEXT,
          booking_params TEXT,
          error_message TEXT,
          last_checked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (route_id) REFERENCES routes (id),
          UNIQUE(route_id, date)
        );

        CREATE INDEX IF NOT EXISTS idx_ticket_checks_route_date
        ON ticket_checks(route_id, date);

        CREATE INDEX IF NOT EXISTS idx_ticket_checks_last_checked
        ON ticket_checks(last_checked_at);
      `;

      this.db.exec(createTablesSQL, (err) => {
        if (err) {
          console.error('Error creating tables:', err);
          reject(err);
        } else {
          console.log('Database tables created successfully');
          resolve();
        }
      });
    });
  }

  async getOrCreateRoute(departureId, arrivalId, departureName, arrivalName) {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const selectSQL = `
        SELECT id FROM routes
        WHERE departure_id = ? AND arrival_id = ?
      `;

      const attemptSelect = () => {
        this.db.get(selectSQL, [departureId, arrivalId], (err, row) => {
          if (err) {
            reject(err);
            return;
          }

          if (row) {
            resolve(row.id);
          } else {
            const insertSQL = `
              INSERT INTO routes (departure_id, arrival_id, departure_name, arrival_name)
              VALUES (?, ?, ?, ?)
            `;

            this.db.run(insertSQL, [departureId, arrivalId, departureName, arrivalName], function(err) {
              if (err) {
                if (err.code === 'SQLITE_CONSTRAINT' && err.message.includes('UNIQUE constraint failed')) {
                  setTimeout(attemptSelect, 10);
                } else {
                  reject(err);
                }
              } else {
                resolve(this.lastID);
              }
            });
          }
        });
      };

      attemptSelect();
    });
  }

  async saveTicketCheck(routeId, date, result) {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const upsertSQL = `
        INSERT OR REPLACE INTO ticket_checks (
          route_id, date, has_tickets, ticket_count,
          flight_time, form_build_id, booking_params, error_message,
          last_checked_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `;

      const params = [
        routeId,
        date,
        result.hasTickets,
        result.count ? parseInt(result.count) : 0,
        result.time || null,
        result.formBuildId || null,
        result.bookingParams ? JSON.stringify(result.bookingParams) : null,
        result.error || null
      ];

      this.db.run(upsertSQL, params, function(err) {
        if (err) {
          console.error('Error saving ticket check:', err);
          reject(err);
        } else {
          resolve(this.lastID);
        }
      });
    });
  }

  async getTicketChecks(departureId, arrivalId, startDate, endDate) {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const selectSQL = `
        SELECT
          tc.*,
          r.departure_name,
          r.arrival_name,
          r.departure_id,
          r.arrival_id
        FROM ticket_checks tc
        JOIN routes r ON tc.route_id = r.id
        WHERE r.departure_id = ? AND r.arrival_id = ?
          AND tc.date >= ? AND tc.date <= ?
        ORDER BY tc.date
      `;

      this.db.all(selectSQL, [departureId, arrivalId, startDate, endDate], (err, rows) => {
        if (err) {
          reject(err);
        } else {
          const results = rows.map(row => ({
            ...row,
            bookingParams: row.booking_params ? JSON.parse(row.booking_params) : null
          }));
          resolve(results);
        }
      });
    });
  }

  async getLastCheckTime(routeId, date) {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const selectSQL = `
        SELECT last_checked_at FROM ticket_checks
        WHERE route_id = ? AND date = ?
      `;

      this.db.get(selectSQL, [routeId, date], (err, row) => {
        if (err) {
          reject(err);
        } else {
          resolve(row ? row.last_checked_at : null);
        }
      });
    });
  }

  async cleanupOldData() {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const today = new Date();
      const todayStr = today.toISOString().split('T')[0];

      this.db.run('DELETE FROM ticket_checks WHERE date < ?', [todayStr], function(err) {
        if (err) {
          reject(err);
        } else {
          console.log(`Cleaned up ${this.changes} past date records`);
          resolve(this.changes);
        }
      });
    });
  }

  async getAllRoutes() {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const selectSQL = `
        SELECT departure_id, arrival_id, departure_name, arrival_name
        FROM routes
        ORDER BY departure_name, arrival_name
      `;

      this.db.all(selectSQL, [], (err, rows) => {
        if (err) {
          reject(err);
        } else {
          resolve(rows);
        }
      });
    });
  }

  async getRouteStats() {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const selectSQL = `
        SELECT
          r.departure_name,
          r.arrival_name,
          COUNT(tc.id) as total_checks,
          MAX(tc.last_checked_at) as last_check,
          SUM(CASE WHEN tc.has_tickets = 1 THEN 1 ELSE 0 END) as tickets_available_count
        FROM routes r
        LEFT JOIN ticket_checks tc ON r.id = tc.route_id
        GROUP BY r.id, r.departure_name, r.arrival_name
        ORDER BY r.departure_name, r.arrival_name
      `;

      this.db.all(selectSQL, [], (err, rows) => {
        if (err) {
          reject(err);
        } else {
          resolve(rows);
        }
      });
    });
  }

  async getAvailableCities() {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const selectSQL = `
        SELECT DISTINCT departure_id as city_id, departure_name as city_name FROM routes
        UNION
        SELECT DISTINCT arrival_id as city_id, arrival_name as city_name FROM routes
        ORDER BY city_name
      `;

      this.db.all(selectSQL, [], (err, rows) => {
        if (err) {
          reject(err);
        } else {
          const cities = {};
          rows.forEach(row => {
            cities[row.city_name] = row.city_id;
          });
          resolve(cities);
        }
      });
    });
  }

  async getRoutesWithSchedule() {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const selectSQL = `
        SELECT DISTINCT
          r.id,
          r.departure_id,
          r.arrival_id,
          r.departure_name,
          r.arrival_name,
          r.last_schedule_check
        FROM routes r
        INNER JOIN ticket_checks tc ON r.id = tc.route_id
        ORDER BY r.departure_name, r.arrival_name
      `;

      this.db.all(selectSQL, [], (err, rows) => {
        if (err) {
          reject(err);
        } else {
          resolve(rows);
        }
      });
    });
  }

  // Aggregate summary for the monitoring dashboard: one row per route that has a
  // downloaded schedule (checked or not), with counts + last-known availability
  // + a compact per-date strip for the next 60 days. Routes whose schedule is
  // empty for the window (e.g. crawl-discovered routes that don't currently fly)
  // are excluded via HAVING scheduled_dates > 0.
  async getDashboardSummary(placeholderRoutes = []) {
    await this._ensureReady();

    const summarySQL = `
      SELECT r.id, r.departure_id, r.arrival_id, r.departure_name, r.arrival_name,
             r.last_schedule_check,
             COUNT(CASE WHEN tc.has_tickets IS NOT NULL THEN 1 END) AS checked_dates,
             COUNT(tc.id)                                           AS scheduled_dates,
             SUM(CASE WHEN tc.has_tickets = 1 THEN 1 ELSE 0 END)    AS dates_with_tickets,
             MAX(tc.last_checked_at)                                AS last_checked,
             MAX(tc.date)                                           AS route_horizon
      FROM routes r
      INNER JOIN ticket_checks tc ON r.id = tc.route_id AND tc.date >= date('now')
      GROUP BY r.id
      HAVING scheduled_dates > 0
      ORDER BY last_checked IS NULL, last_checked DESC, route_horizon DESC
    `;

    // Per-date strip for the next 60 days (date + has_tickets), all dashboard routes.
    const stripSQL = `
      SELECT tc.route_id, tc.date, tc.has_tickets
      FROM ticket_checks tc
      WHERE tc.date >= date('now') AND tc.date <= date('now', '+60 day')
      ORDER BY tc.date
    `;

    const rows = await new Promise((resolve, reject) => {
      this.db.all(summarySQL, [], (err, r) => (err ? reject(err) : resolve(r)));
    });

    // Skip the strip query entirely on a cold DB; we still fall through so known
    // placeholder routes get merged in below.
    const stripRows = rows.length === 0 ? [] : await new Promise((resolve, reject) => {
      this.db.all(stripSQL, [], (err, r) => (err ? reject(err) : resolve(r)));
    });

    // Group strip rows by route_id
    const stripByRoute = {};
    stripRows.forEach(s => {
      (stripByRoute[s.route_id] = stripByRoute[s.route_id] || []).push({
        date: s.date,
        hasTickets: s.has_tickets
      });
    });

    const real = rows.map(row => {
      const strip = stripByRoute[row.id] || [];
      const soonest = strip.find(d => d.hasTickets === 1);
      return {
        departureId: row.departure_id,
        arrivalId: row.arrival_id,
        departureName: row.departure_name,
        arrivalName: row.arrival_name,
        lastScheduleCheck: row.last_schedule_check,
        checkedDates: row.checked_dates,
        scheduledDates: row.scheduled_dates,
        datesWithTickets: row.dates_with_tickets || 0,
        lastChecked: row.last_checked,
        soonestDateWithTickets: soonest ? soonest.date : null,
        routeHorizon: row.route_horizon || null,
        strip
      };
    });

    // Merge in placeholder cards for known routes that have no real data yet.
    // Computed fresh per request from the constant (never persisted), so a route
    // the airline temporarily drops shows only as an unchecked card, never a
    // phantom "real" route.
    const seen = new Set(real.map(d => `${d.departureId}-${d.arrivalId}`));
    const placeholders = placeholderRoutes
      .filter(r => !seen.has(`${r.departureId}-${r.arrivalId}`))
      .map(r => ({
        departureId: r.departureId,
        arrivalId: r.arrivalId,
        departureName: r.departureName,
        arrivalName: r.arrivalName,
        lastScheduleCheck: null,
        checkedDates: 0,
        scheduledDates: 0,
        datesWithTickets: 0,
        lastChecked: null,
        soonestDateWithTickets: null,
        routeHorizon: null,
        strip: [],
        isPlaceholder: true
      }));

    return [...real, ...placeholders];
  }

  // The schedule horizon = the latest future date for which the airline currently
  // publishes any flight, across all known routes. Approximates "how far ahead you
  // can book right now". Instant DB read (max future date in ticket_checks).
  async getScheduleHorizon() {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const sql = `
        SELECT MAX(date) AS horizon, COUNT(DISTINCT date) AS scheduled_dates
        FROM ticket_checks
        WHERE date >= date('now')
      `;
      this.db.get(sql, [], (err, row) => {
        if (err) reject(err);
        else resolve({ horizon: row ? row.horizon : null, scheduledDates: row ? row.scheduled_dates : 0 });
      });
    });
  }

  async getRouteSchedule(departureId, arrivalId) {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const selectSQL = `
        SELECT DISTINCT date
        FROM ticket_checks tc
        INNER JOIN routes r ON tc.route_id = r.id
        WHERE r.departure_id = ? AND r.arrival_id = ?
        ORDER BY date
      `;

      this.db.all(selectSQL, [departureId, arrivalId], (err, rows) => {
        if (err) {
          reject(err);
        } else {
          const dates = rows.map(row => row.date);
          resolve({ from: dates, to: dates });
        }
      });
    });
  }

  async saveRouteSchedule(routeId, dates) {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      if (!dates || dates.length === 0) {
        resolve();
        return;
      }

      const insertSQL = `
        INSERT OR IGNORE INTO ticket_checks (
          route_id, date, has_tickets, ticket_count,
          flight_time, form_build_id, booking_params, error_message,
          last_checked_at, created_at, updated_at
        ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `;

      let completed = 0;
      let hasError = false;

      dates.forEach(date => {
        this.db.run(insertSQL, [routeId, date], function(err) {
          if (err && !hasError) {
            hasError = true;
            reject(err);
            return;
          }

          completed++;
          if (completed === dates.length && !hasError) {
            resolve();
          }
        });
      });
    });
  }

  async updateRouteScheduleCheck(routeId) {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      const updateSQL = `
        UPDATE routes
        SET last_schedule_check = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `;

      this.db.run(updateSQL, [routeId], function(err) {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  async pruneStaleSchedule(departureId, arrivalId, validDates, startDate, endDate) {
    await this._ensureReady();
    return new Promise(async (resolve, reject) => {
      try {
        const getRouteId = () => new Promise((res, rej) => {
          this.db.get('SELECT id FROM routes WHERE departure_id = ? AND arrival_id = ?', [departureId, arrivalId], (err, row) => {
            if (err) rej(err);
            else res(row ? row.id : null);
          });
        });

        const routeId = await getRouteId();
        if (!routeId) {
          resolve(0);
          return;
        }

        let deleteSQL;
        const params = [routeId, startDate, endDate];

        if (validDates.length > 0) {
          const placeholders = validDates.map(() => '?').join(',');
          deleteSQL = `
            DELETE FROM ticket_checks
            WHERE route_id = ?
              AND date >= ?
              AND date <= ?
              AND date NOT IN (${placeholders})
          `;
          params.push(...validDates);
        } else {
          deleteSQL = `
            DELETE FROM ticket_checks
            WHERE route_id = ?
              AND date >= ?
              AND date <= ?
          `;
        }

        this.db.run(deleteSQL, params, function(err) {
          if (err) {
            reject(err);
          } else {
            if (this.changes > 0) {
              console.log(`Pruned ${this.changes} stale records for route ${departureId}->${arrivalId} in range ${startDate} - ${endDate}`);
            }
            resolve(this.changes);
          }
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  async getRoute(departureId, arrivalId) {
    await this._ensureReady();
    return new Promise((resolve, reject) => {
      this.db.get(
        'SELECT * FROM routes WHERE departure_id = ? AND arrival_id = ?',
        [departureId, arrivalId],
        (err, row) => {
          if (err) reject(err);
          else resolve(row);
        }
      );
    });
  }

  async close() {
    return new Promise((resolve, reject) => {
      if (this.db) {
        this.db.close((err) => {
          if (err) {
            reject(err);
          } else {
            console.log('Database connection closed');
            resolve();
          }
        });
      } else {
        resolve();
      }
    });
  }
}

module.exports = DataService;
