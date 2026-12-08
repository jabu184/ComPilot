const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');
const PDFDocument = require('pdfkit');
const AdmZip = require('adm-zip');

const APP_VERSION = '2.9.0';

const app = express();
const PORT = process.env.PORT || 3003;
const SECRET_KEY = 'super-secret-key-for-development'; // Replace in production

const sharedDbPath = path.resolve(__dirname, 'shared.db');
let sharedDb;
const initSharedDb = (db, cb) => {
  db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, full_name TEXT, email TEXT, designation TEXT, is_admin INTEGER DEFAULT 0, is_superuser INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1, password TEXT DEFAULT '', active_in TEXT DEFAULT '["QA", "Planning", "Brachytherapy", "SABR"]', date_in_post TEXT DEFAULT NULL, must_change_password INTEGER DEFAULT 0)`, () => {
      db.get("SELECT count(*) as count FROM users", (err, row) => {
        if (row && row.count === 0) {
          const qaDbPath = path.resolve(__dirname, 'QA.db');
          if (fs.existsSync(qaDbPath)) {
            console.log("Migrating users from QA.db to shared.db...");
            db.run(`ATTACH DATABASE '${qaDbPath}' AS qa`, () => {
              db.run(`INSERT INTO users (id, username, full_name, email, designation, is_admin, is_active, password, active_in, date_in_post) SELECT id, username, full_name, email, designation, is_admin, is_active, password, '["QA", "Planning", "Brachytherapy", "SABR"]', NULL FROM qa.users`, (err) => {
                if (err) {
                  db.run(`INSERT INTO users (id, username, full_name, email, designation, is_admin, is_active, active_in, date_in_post) SELECT id, username, full_name, email, designation, is_admin, is_active, '["QA", "Planning", "Brachytherapy", "SABR"]', NULL FROM qa.users`, () => {
                    db.run("UPDATE users SET is_superuser = 1 WHERE is_admin = 1", () => {});
                  });
                } else {
                  db.run("UPDATE users SET is_superuser = 1 WHERE is_admin = 1", () => {});
                }
              });
              db.run(`INSERT INTO user_groups (name) SELECT name FROM qa.user_groups`, () => {
                db.run(`DETACH DATABASE qa`);
              });
            });
          } else {
            db.run(`INSERT INTO users (id, username, full_name, email, designation, is_admin, is_superuser, is_active, password, active_in, date_in_post) VALUES 
              (1, 'admin', 'System Administrator', 'admin@example.com', 'MPE', 1, 1, 1, 'woody', '["QA", "Planning", "Brachytherapy", "SABR"]', NULL)
            `);
          }
        } else {
           db.run("ALTER TABLE users ADD COLUMN is_superuser INTEGER DEFAULT 0", () => {
             db.run("UPDATE users SET is_superuser = 1 WHERE username = 'admin'", () => {});
           });
           db.run("ALTER TABLE users ADD COLUMN password TEXT DEFAULT ''", () => {});
           db.run('ALTER TABLE users ADD COLUMN active_in TEXT DEFAULT \'["QA", "Planning", "Brachytherapy", "SABR"]\'', () => {});
           db.run("ALTER TABLE users ADD COLUMN date_in_post TEXT DEFAULT NULL", () => {});
           db.run("ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0", () => {});
        }
      });
    });
    db.run("CREATE TABLE IF NOT EXISTS user_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, display_order INTEGER DEFAULT 0)", () => {
      db.get("SELECT count(*) as count FROM user_groups", (err, row) => {
        if (row && row.count === 0 && !fs.existsSync(path.resolve(__dirname, 'QA.db'))) {
          db.run("INSERT INTO user_groups (name, display_order) VALUES ('MPE', 0), ('Clinical Scientist', 1), ('Trainee Clinical Scientist', 2), ('Dosimetrist', 3)");
        } else {
          db.run("ALTER TABLE user_groups ADD COLUMN display_order INTEGER DEFAULT 0", () => {});
        }
      });
    });
    db.run("CREATE TABLE IF NOT EXISTS global_settings (key TEXT PRIMARY KEY, value TEXT)", () => {
      db.get("SELECT count(*) as count FROM global_settings", (err, row) => {
        if (row && row.count === 0) {
          db.run("INSERT INTO global_settings (key, value) VALUES ('default_renewal_period', '36')");
          const defaultSections = JSON.stringify([{name: 'QA', active: true, leaderboardType: 'qa'}, {name: 'Planning', active: true, leaderboardType: 'logbook'}, {name: 'Brachytherapy', active: true, leaderboardType: 'logbook'}, {name: 'SABR', active: true, leaderboardType: 'logbook'}]);
          db.run("INSERT INTO global_settings (key, value) VALUES ('sections', ?)", [defaultSections]);
        } else {
          db.get("SELECT value FROM global_settings WHERE key = 'sections'", (err, r) => {
            if (!r) {
              const defaultSections = JSON.stringify([{name: 'QA', active: true, leaderboardType: 'qa'}, {name: 'Planning', active: true, leaderboardType: 'logbook'}, {name: 'Brachytherapy', active: true, leaderboardType: 'logbook'}, {name: 'SABR', active: true, leaderboardType: 'logbook'}]);
              db.run("INSERT INTO global_settings (key, value) VALUES ('sections', ?)", [defaultSections]);
            }
          });
        }
        if (cb) cb();
      });
    });
  });
};

const ensureUserColumns = async (db) => {
  try {
    const cols = await query(db, "PRAGMA table_info(users)");
    const colNames = (cols || []).map(c => c.name);
    if (!colNames.includes('must_change_password')) {
      await execute(db, "ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0");
    }
    if (!colNames.includes('is_superuser')) {
      await execute(db, "ALTER TABLE users ADD COLUMN is_superuser INTEGER DEFAULT 0");
      await execute(db, "UPDATE users SET is_superuser = 1 WHERE username = 'admin'");
    }
    if (!colNames.includes('password')) {
      await execute(db, "ALTER TABLE users ADD COLUMN password TEXT DEFAULT ''");
    }
    if (!colNames.includes('active_in')) {
      await execute(db, 'ALTER TABLE users ADD COLUMN active_in TEXT DEFAULT \'["QA", "Planning", "Brachytherapy", "SABR"]\'');
    }
    if (!colNames.includes('date_in_post')) {
      await execute(db, "ALTER TABLE users ADD COLUMN date_in_post TEXT DEFAULT NULL");
    }
  } catch(e) {
    console.warn("ensureUserColumns warning:", e.message);
  }
};

sharedDb = new sqlite3.Database(sharedDbPath, (err) => {
  if (err) {
    console.error('Error connecting to shared database:', err.message);
  } else {
    console.log('Connected to the shared SQLite database: shared.db');
    initSharedDb(sharedDb, () => {
      ensureUserColumns(sharedDb);
    });
  }
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));

// --- STATIC FRONTEND ---
app.use(express.static(path.join(__dirname, 'public')));

// Fallback to serve index.html from the public folder
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- DATABASE CONNECTION ---
const dbs = {};
const initDb = (db, cb) => {
  db.serialize(() => {
    // CREATE BASE TABLES IF THEY DO NOT EXIST (Needed for dynamically created databases)
    db.run(`CREATE TABLE IF NOT EXISTS competencies (id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT, task_name TEXT, required_qatrack_count INTEGER DEFAULT 0, qatrack_test_identifier TEXT, requires_instructions INTEGER DEFAULT 1, requires_quiz INTEGER DEFAULT 0, requires_prerequisite_competencies INTEGER DEFAULT 0, prerequisite_competencies TEXT DEFAULT '[]', display_order INTEGER DEFAULT 0, reading_prerequisites TEXT DEFAULT '[]', renewal_period_months INTEGER DEFAULT 36, requires_pre_eval INTEGER DEFAULT 0, requires_post_eval INTEGER DEFAULT 0, qatrack_requirements TEXT DEFAULT '[]', allow_file_uploads INTEGER DEFAULT 0, required_plan_count INTEGER DEFAULT 0)`, () => {
      db.get("SELECT count(*) as count FROM competencies", (err, row) => {
        if (row && row.count === 0) {
          db.run(`INSERT INTO competencies (id, category, task_name, required_qatrack_count, qatrack_test_identifier, requires_instructions, requires_quiz, requires_prerequisite_competencies, prerequisite_competencies, reading_prerequisites, renewal_period_months) VALUES 
            (1, 'General', 'Department Induction', 0, NULL, 1, 1, 0, '[]', '[{"id":"doc1","name":"Health and Safety Guidelines"}]', 36),
            (2, 'Equipment', 'Basic Operation', 5, 'BASIC_QA', 1, 0, 1, '[1]', '[{"id":"doc2","name":"Operating Manual"}]', 36)
          `, (err) => { if(err) console.warn('InitDB Seed Competencies:', err.message); });
        }
      });
    });

    db.run(`CREATE TABLE IF NOT EXISTS staff_competency_progress (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, competency_id INTEGER, current_status TEXT DEFAULT 't', instructions_read INTEGER DEFAULT 0, quiz_passed INTEGER DEFAULT 0, date_started TEXT DEFAULT CURRENT_DATE, date_signed_off TEXT, assessor_id INTEGER, date_reviewed TEXT, reviewer_id INTEGER, quiz_score INTEGER, qatrack_records INTEGER, qatrack_records_detail TEXT DEFAULT '{}', qatrack_manual_override INTEGER DEFAULT 0, readings_completed TEXT DEFAULT '[]', quizzes_completed TEXT DEFAULT '{}', is_admin_override INTEGER DEFAULT 0, UNIQUE(user_id, competency_id))`, () => {
      db.get("SELECT count(*) as count FROM staff_competency_progress", (err, row) => {
        if (row && row.count === 0) {
          db.run(`INSERT INTO staff_competency_progress (user_id, competency_id, current_status, readings_completed) VALUES 
            (2, 1, 'x', '["doc1"]'), (2, 2, 'x', '["doc2"]'),
            (3, 1, 'c', '["doc1"]'),  (3, 2, 'a', '["doc2"]'),
            (4, 1, 't', '[]'),        (4, 2, 't', '[]')
          `, (err) => { if(err) console.warn('InitDB Seed Progress:', err.message); });
        }
      });
    });

    db.run(`CREATE TABLE IF NOT EXISTS quizzes (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, passing_score_percent INTEGER DEFAULT 80, is_viva INTEGER DEFAULT 0, is_pre_assessment INTEGER DEFAULT 0)`, () => {
      db.get("SELECT count(*) as count FROM quizzes", (err, row) => {
        if (row && row.count === 0) {
          db.run(`INSERT INTO quizzes (id, name, passing_score_percent) VALUES (1, 'Induction Quiz', 100)`, (err) => { if(err) console.warn('InitDB Seed Quizzes:', err.message); });
        }
      });
    });

    db.run(`CREATE TABLE IF NOT EXISTS viva_evaluations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trainee_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      quiz_id INTEGER NOT NULL,
      assigned_assessor_id INTEGER NOT NULL,
      trainee_answers TEXT NOT NULL,
      assessor_answers TEXT,
      is_passed INTEGER,
      status TEXT DEFAULT 'Assessor_Pending',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    )`, () => {
      db.all("PRAGMA table_info(viva_evaluations)", (err, cols) => {
        if (cols && cols.length > 0) {
          const hasStatus = cols.some(c => c.name === 'status');
          if (!hasStatus) db.run("ALTER TABLE viva_evaluations ADD COLUMN status TEXT DEFAULT 'Assessor_Pending'");
        }
      });
    });

    db.run(`CREATE TABLE IF NOT EXISTS pre_assessment_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trainee_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      quiz_id INTEGER NOT NULL,
      assigned_assessor_id INTEGER NOT NULL,
      reviewed_by_assessor_id INTEGER,
      submission_group_id TEXT,
      attempt_number INTEGER DEFAULT 1,
      trainee_responses TEXT NOT NULL,
      assessor_responses TEXT,
      assessor_overall_comment TEXT,
      is_passed INTEGER,
      status TEXT DEFAULT 'Assessor_Pending',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    )`, () => {
      db.all("PRAGMA table_info(pre_assessment_submissions)", (err, cols) => {
        if (cols && cols.length > 0) {
          if (!cols.some(c => c.name === 'assessor_responses')) db.run("ALTER TABLE pre_assessment_submissions ADD COLUMN assessor_responses TEXT");
          if (!cols.some(c => c.name === 'assessor_overall_comment')) db.run("ALTER TABLE pre_assessment_submissions ADD COLUMN assessor_overall_comment TEXT");
          if (!cols.some(c => c.name === 'is_passed')) db.run("ALTER TABLE pre_assessment_submissions ADD COLUMN is_passed INTEGER");
          if (!cols.some(c => c.name === 'status')) db.run("ALTER TABLE pre_assessment_submissions ADD COLUMN status TEXT DEFAULT 'Assessor_Pending'");
          if (!cols.some(c => c.name === 'reviewed_by_assessor_id')) db.run("ALTER TABLE pre_assessment_submissions ADD COLUMN reviewed_by_assessor_id INTEGER");
          if (!cols.some(c => c.name === 'submission_group_id')) db.run("ALTER TABLE pre_assessment_submissions ADD COLUMN submission_group_id TEXT");
          if (!cols.some(c => c.name === 'attempt_number')) db.run("ALTER TABLE pre_assessment_submissions ADD COLUMN attempt_number INTEGER DEFAULT 1");
          if (!cols.some(c => c.name === 'updated_at')) db.run("ALTER TABLE pre_assessment_submissions ADD COLUMN updated_at TEXT");
        }
      });
    });

    db.run(`CREATE TABLE IF NOT EXISTS quiz_questions (id INTEGER PRIMARY KEY AUTOINCREMENT, quiz_id INTEGER, question_text TEXT, question_type TEXT DEFAULT 'multiple_choice', option_a TEXT, option_b TEXT, option_c TEXT, option_d TEXT, correct_option TEXT)`, () => {
      db.get("SELECT count(*) as count FROM quiz_questions", (err, row) => {
        if (row && row.count === 0) {
          db.run(`INSERT INTO quiz_questions (quiz_id, question_text, question_type, option_a, option_b, option_c, option_d, correct_option) VALUES 
            (1, 'Where is the designated fire assembly point?', 'multiple_choice', 'Main Car Park', 'Front Reception', 'Basement', 'Roof Area', 'A'),
            (1, 'Who is the primary Radiation Protection Supervisor?', 'multiple_choice', 'Jane Doe', 'Alice Smith', 'Bob Jones', 'The Admin', 'A')
          `, (err) => { if(err) console.warn('InitDB Seed Quiz Questions:', err.message); });
        }
      });
    });
    
    db.run("CREATE TABLE IF NOT EXISTS category_order (category TEXT UNIQUE, display_order INTEGER)", () => {
      db.get("SELECT count(*) as count FROM category_order", (err, row) => {
        if (row && row.count === 0) {
          db.run(`INSERT INTO category_order (category, display_order) SELECT DISTINCT category, 0 FROM competencies`, (err) => { if(err) console.warn('InitDB Seed Category Order:', err.message); });
        }
      });
    });

    db.run(`CREATE TABLE IF NOT EXISTS self_evaluations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      evaluation_type TEXT NOT NULL, -- 'pre' or 'post'
      score_a INTEGER NOT NULL,
      score_b INTEGER NOT NULL,
      score_c INTEGER NOT NULL,
      submission_date TEXT DEFAULT CURRENT_TIMESTAMP
    )`, () => {
      db.get("SELECT count(*) as count FROM self_evaluations", (err, row) => {
        if (row && row.count === 0) {
          db.run(`INSERT INTO self_evaluations (user_id, competency_id, evaluation_type, score_a, score_b, score_c, submission_date) SELECT user_id, competency_id, evaluation_type, score_a, score_b, score_c, submission_date FROM self_evaluation_submissions`, (err) => { if(err) console.warn("Self eval migration skip:", err.message); });
        }
      });
    });

    db.run(`CREATE TABLE IF NOT EXISTS patient_plan_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trainee_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      patient_reference TEXT NOT NULL,
      log_date TEXT,
      trainee_comments TEXT NOT NULL,
      assigned_assessor_id INTEGER NOT NULL,
      assessor_comments TEXT,
      score INTEGER,
      status TEXT DEFAULT 'Pending_Review',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      reviewed_at TEXT
    )`, () => {});

    db.run(`CREATE TABLE IF NOT EXISTS assessment_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trainee_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      assessor_id INTEGER NOT NULL,
      assessment_type TEXT NOT NULL,
      result TEXT NOT NULL,
      status_outcome TEXT NOT NULL,
      feedback TEXT,
      concession TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`, () => {
      db.all("PRAGMA table_info(assessment_records)", (err, cols) => {
        if (cols && !cols.some(c => c.name === 'concession')) {
          db.run("ALTER TABLE assessment_records ADD COLUMN concession TEXT", () => {});
        }
      });
    });
    db.run(`CREATE TABLE IF NOT EXISTS competency_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT DEFAULT CURRENT_TIMESTAMP, target_user_id INTEGER, competency_id INTEGER, action_type TEXT, actioned_by_id INTEGER, previous_status TEXT, new_status TEXT, notes TEXT)`, () => {});
    
    db.run("CREATE TABLE IF NOT EXISTS competency_groups (competency_id INTEGER, group_name TEXT, UNIQUE(competency_id, group_name))", () => {
      db.get("SELECT count(*) as count FROM competency_groups", (err, row) => {
        if (row && row.count === 0) {
          db.run(`INSERT INTO competency_groups (competency_id, group_name) VALUES 
            (1, 'MPE'), (1, 'Clinical Scientist'), (1, 'Trainee Clinical Scientist'), (1, 'Dosimetrist'),
            (2, 'MPE'), (2, 'Clinical Scientist'), (2, 'Trainee Clinical Scientist')
          `, (err) => { if(err) console.warn('InitDB Seed Competency Groups:', err.message); });
        }
      });
    });

    // BACKWARDS COMPATIBILITY ALTERS (For existing pre-schema databases)
    db.all("PRAGMA table_info(competencies)", (err, columns) => {
      const hasRequiresInstructions = columns && columns.some(c => c.name === 'requires_instructions');
      if (!hasRequiresInstructions) {
        db.run("UPDATE staff_competency_progress SET current_status = 'c' WHERE current_status = 'x'", () => {});
        db.run("UPDATE staff_competency_progress SET current_status = 'x' WHERE current_status = 'x+'", () => {});
      }
    });
    db.run("ALTER TABLE competencies ADD COLUMN display_order INTEGER DEFAULT 0", () => {});
    db.run("ALTER TABLE competencies ADD COLUMN requires_instructions INTEGER DEFAULT 1", () => {});
    db.run("ALTER TABLE competencies ADD COLUMN requires_quiz INTEGER DEFAULT 0", () => {});
    db.run("CREATE TABLE IF NOT EXISTS competency_quizzes (competency_id INTEGER, quiz_id INTEGER, UNIQUE(competency_id, quiz_id))", () => {
      db.all(`PRAGMA table_info(quizzes)`, (err, columns) => {
        const hasCompId = columns && columns.some(c => c.name === 'competency_id');
        if (hasCompId) {
          console.log("Migrating quizzes table to new library format...");
          db.serialize(() => {
            db.run("BEGIN TRANSACTION");
            db.run(`INSERT OR IGNORE INTO competency_quizzes (competency_id, quiz_id) SELECT competency_id, id FROM quizzes WHERE competency_id IS NOT NULL`);
            db.run("ALTER TABLE quizzes RENAME TO quizzes_old");
            db.run("CREATE TABLE quizzes (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, passing_score_percent INTEGER DEFAULT 80)");
            db.run("INSERT INTO quizzes (id, name, passing_score_percent) SELECT id, name, passing_score_percent FROM quizzes_old");
            db.run("DROP TABLE quizzes_old");
            db.all("PRAGMA table_info(quizzes)", (err, cols) => {
              const hasIsViva = cols && cols.some(c => c.name === 'is_viva');
              if (!hasIsViva) db.run("ALTER TABLE quizzes ADD COLUMN is_viva INTEGER DEFAULT 0", () => {});
            });
            db.run("COMMIT", (err) => {
              if (!err) console.log("Quizzes table migrated successfully.");
            });
          });
        }
      });
    });
    db.run("ALTER TABLE competencies ADD COLUMN requires_prerequisite_competencies INTEGER DEFAULT 0", () => {});
    db.run("ALTER TABLE competencies ADD COLUMN prerequisite_competencies TEXT DEFAULT '[]'", () => {});
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN quiz_score INTEGER DEFAULT NULL", () => {});
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN qatrack_records INTEGER DEFAULT NULL", () => {});
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN qatrack_manual_override INTEGER DEFAULT 0", () => {});
    db.run("ALTER TABLE competencies ADD COLUMN renewal_period_months INTEGER DEFAULT 36", () => {});
    db.run("ALTER TABLE competencies ADD COLUMN reading_prerequisites TEXT DEFAULT '[]'", () => {
      db.all("SELECT id, requires_instructions, reading_prerequisites FROM competencies", (err, rows) => {
        if (rows) {
          rows.forEach(row => {
            if (row.requires_instructions === 1 && (!row.reading_prerequisites || row.reading_prerequisites === '[]')) {
              db.run("UPDATE competencies SET reading_prerequisites = ? WHERE id = ?", [JSON.stringify([{id: 'default_reading', name: 'Protocol Instructions'}]), row.id]);
            }
          });
        }
      });
    });
    db.run("ALTER TABLE quiz_questions ADD COLUMN question_type TEXT DEFAULT 'multiple_choice'", () => {});
    db.run("ALTER TABLE quizzes ADD COLUMN name TEXT DEFAULT 'Competency Quiz'", () => {});
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN readings_completed TEXT DEFAULT '[]'", () => {
      db.all("SELECT id, instructions_read FROM staff_competency_progress WHERE instructions_read = 1", (err, rows) => {
        if (rows) {
          rows.forEach(row => {
            db.run("UPDATE staff_competency_progress SET readings_completed = ? WHERE id = ?", [JSON.stringify(['default_reading']), row.id]);
          });
        }
      });
    });
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN quizzes_completed TEXT DEFAULT '{}'", () => {
      db.all("SELECT id, quiz_passed, quiz_score, competency_id FROM staff_competency_progress WHERE quiz_passed = 1", (err, rows) => {
        if (rows) {
          rows.forEach(row => {
            db.get("SELECT id FROM quizzes WHERE competency_id = ?", [row.competency_id], (err, qz) => {
              if (qz) {
                const qc = {};
                qc[qz.id] = { passed: true, score: row.quiz_score };
                db.run("UPDATE staff_competency_progress SET quizzes_completed = ? WHERE id = ?", [JSON.stringify(qc), row.id]);
              }
            });
          });
        }
      });
    });
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN signoff_comment TEXT", () => {});
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN date_reviewed TEXT", () => {});
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN reviewer_id INTEGER", () => {});
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN is_admin_override INTEGER DEFAULT 0", () => {});
    db.run("ALTER TABLE competencies ADD COLUMN target_users TEXT DEFAULT '[]'", () => {});
    db.run("ALTER TABLE competencies ADD COLUMN description TEXT", () => {});
    db.run("ALTER TABLE competencies ADD COLUMN required_plan_count INTEGER DEFAULT 0", () => {});
    db.run("ALTER TABLE competencies ADD COLUMN requires_pre_eval INTEGER DEFAULT 0", () => {
        db.run("UPDATE competencies SET requires_pre_eval = 1 WHERE self_evaluation_timing = 'pre' OR self_evaluation_timing = 'any'", (err) => {});
    });
    db.run("ALTER TABLE competencies ADD COLUMN requires_post_eval INTEGER DEFAULT 0", () => {
        db.run("UPDATE competencies SET requires_post_eval = 1 WHERE self_evaluation_timing = 'post' OR self_evaluation_timing = 'any'", (err) => {});
    });
    db.run("ALTER TABLE competencies ADD COLUMN qatrack_requirements TEXT DEFAULT '[]'", () => {
        db.all("SELECT id, required_qatrack_count, qatrack_test_identifier FROM competencies WHERE required_qatrack_count > 0 AND qatrack_test_identifier IS NOT NULL", (err, rows) => {
            if (rows) {
                rows.forEach(row => {
                    db.run("UPDATE competencies SET qatrack_requirements = ? WHERE id = ?", [JSON.stringify([{count: row.required_qatrack_count, identifier: row.qatrack_test_identifier}]), row.id]);
                });
            }
        });
    });
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN qatrack_records_detail TEXT DEFAULT '{}'", () => {});
    db.run("ALTER TABLE staff_competency_progress ADD COLUMN qatrack_timings TEXT DEFAULT '[]'", () => {});
    db.run(`CREATE TABLE IF NOT EXISTS qatrack_timings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      test_identifier TEXT NOT NULL,
      work_started TEXT,
      work_completed TEXT,
      duration_minutes REAL,
      date TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, competency_id, test_identifier, work_completed)
    )`, () => {});
    db.run("ALTER TABLE competencies ADD COLUMN allow_file_uploads INTEGER DEFAULT 0", () => {});
    db.run(`CREATE TABLE IF NOT EXISTS file_uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      upload_date TEXT DEFAULT CURRENT_TIMESTAMP
    )`, () => {});
    db.all("PRAGMA table_info(quizzes)", (err, cols) => {
      const hasIsViva = cols && cols.some(c => c.name === 'is_viva');
      if (!hasIsViva) db.run("ALTER TABLE quizzes ADD COLUMN is_viva INTEGER DEFAULT 0", () => {});
      const hasIsPreAssessment = cols && cols.some(c => c.name === 'is_pre_assessment');
      if (!hasIsPreAssessment) db.run("ALTER TABLE quizzes ADD COLUMN is_pre_assessment INTEGER DEFAULT 0", () => {});
    });
    db.all("PRAGMA table_info(patient_plan_logs)", (err, cols) => {
      const hasLogDate = cols && cols.some(c => c.name === 'log_date');
      if (!hasLogDate) db.run("ALTER TABLE patient_plan_logs ADD COLUMN log_date TEXT", () => {});
    });
    if (cb) cb();
  });
};

const ensureDbColumns = async (db) => {
  try {
    const compCols = (await query(db, "PRAGMA table_info(competencies)")).map(c => c.name);
    if (!compCols.includes('renewal_period_months')) await execute(db, "ALTER TABLE competencies ADD COLUMN renewal_period_months INTEGER DEFAULT 36");
    if (!compCols.includes('requires_pre_eval')) await execute(db, "ALTER TABLE competencies ADD COLUMN requires_pre_eval INTEGER DEFAULT 0");
    if (!compCols.includes('requires_post_eval')) await execute(db, "ALTER TABLE competencies ADD COLUMN requires_post_eval INTEGER DEFAULT 0");
    if (!compCols.includes('required_plan_count')) await execute(db, "ALTER TABLE competencies ADD COLUMN required_plan_count INTEGER DEFAULT 0");
    if (!compCols.includes('display_order')) await execute(db, "ALTER TABLE competencies ADD COLUMN display_order INTEGER DEFAULT 0");
    if (!compCols.includes('qatrack_requirements')) await execute(db, "ALTER TABLE competencies ADD COLUMN qatrack_requirements TEXT DEFAULT '[]'");
    if (!compCols.includes('reading_prerequisites')) await execute(db, "ALTER TABLE competencies ADD COLUMN reading_prerequisites TEXT DEFAULT '[]'");
    if (!compCols.includes('allow_file_uploads')) await execute(db, "ALTER TABLE competencies ADD COLUMN allow_file_uploads INTEGER DEFAULT 0");
    if (!compCols.includes('target_users')) await execute(db, "ALTER TABLE competencies ADD COLUMN target_users TEXT DEFAULT '[]'");
    if (!compCols.includes('description')) await execute(db, "ALTER TABLE competencies ADD COLUMN description TEXT");
    if (!compCols.includes('leaderboard_type')) await execute(db, "ALTER TABLE competencies ADD COLUMN leaderboard_type TEXT DEFAULT 'default'");
    
    const progCols = (await query(db, "PRAGMA table_info(staff_competency_progress)")).map(c => c.name);
    if (!progCols.includes('is_admin_override')) await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN is_admin_override INTEGER DEFAULT 0");
    if (!progCols.includes('qatrack_timings')) await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN qatrack_timings TEXT DEFAULT '[]'");
    if (!progCols.includes('qatrack_records_detail')) await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN qatrack_records_detail TEXT DEFAULT '{}'");
    if (!progCols.includes('signoff_comment')) await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN signoff_comment TEXT");
    if (!progCols.includes('date_reviewed')) await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN date_reviewed TEXT");
    if (!progCols.includes('reviewer_id')) await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN reviewer_id INTEGER");

    await execute(db, `CREATE TABLE IF NOT EXISTS assessment_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trainee_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      assessor_id INTEGER NOT NULL,
      assessment_type TEXT NOT NULL,
      result TEXT NOT NULL,
      status_outcome TEXT NOT NULL,
      feedback TEXT,
      concession TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`);
    const arCols = (await query(db, "PRAGMA table_info(assessment_records)")).map(c => c.name);
    if (!arCols.includes('concession')) await execute(db, "ALTER TABLE assessment_records ADD COLUMN concession TEXT");

    await execute(db, `CREATE TABLE IF NOT EXISTS competency_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
      target_user_id INTEGER,
      competency_id INTEGER,
      action_type TEXT,
      actioned_by_id INTEGER,
      previous_status TEXT,
      new_status TEXT,
      notes TEXT
    )`);

    await execute(db, `CREATE TABLE IF NOT EXISTS qatrack_timings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      test_identifier TEXT NOT NULL,
      work_started TEXT,
      work_completed TEXT,
      duration_minutes REAL,
      date TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, competency_id, test_identifier, work_completed)
    )`);
  } catch(e) {
    console.warn("ensureDbColumns warning:", e.message);
  }
};

const getDb = (name) => {
  const safeName = name.replace(/[^a-zA-Z0-9]/g, '_');
  if (!dbs[safeName]) {
    const dbPath = path.resolve(__dirname, `${safeName}.db`);
    dbs[safeName] = new sqlite3.Database(dbPath, (err) => {
      if (err) {
        console.error(`Error connecting to database ${safeName}:`, err.message);
      } else {
        console.log(`Connected to the SQLite database: ${safeName}.db`);
        initDb(dbs[safeName], () => {
          ensureDbColumns(dbs[safeName]);
        });
      }
    });
  }
  return dbs[safeName];
};

app.use((req, res, next) => {
  const dbName = req.headers['x-database'] || 'QA';
  req.db = getDb(dbName);
  next();
});

// Helper functions to run DB queries with Promises
const query = (db, sql, params = []) => {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
};

const execute = (db, sql, params = []) => {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
};

const getSections = async () => {
  const res = await query(sharedDb, "SELECT value FROM global_settings WHERE key = 'sections'");
  if (res.length > 0) return JSON.parse(res[0].value);
  return [{name: 'QA', active: true}, {name: 'Planning', active: true}, {name: 'Brachytherapy', active: true}, {name: 'SABR', active: true}];
};

// Status rank, lowest to highest: Training < Meets Requirements < Assessment
// Pending < Competent < Competent to Train. Used to derive an overall
// "lowest common status" across a group of competencies for a user.
const STATUS_RANK = { t: 0, m: 1, a: 2, c: 3, x: 4 };

// Default status for a user/competency pair with no progress row yet,
// mirroring the auto-promotion logic applied elsewhere (a competency with
// no outstanding prerequisites starts at 'm' instead of 't').
const computeDefaultStatus = (competency, quizzesByComp) => {
  if (competency.requires_instructions) {
    try { if (JSON.parse(competency.reading_prerequisites || '[]').length > 0) return 't'; } catch(e) {}
  }
  if (competency.requires_quiz && quizzesByComp[competency.id] && quizzesByComp[competency.id].length > 0) return 't';
  if (competency.requires_prerequisite_competencies) {
    try { if (JSON.parse(competency.prerequisite_competencies || '[]').length > 0) return 't'; } catch(e) {}
  }
  if (competency.requires_pre_eval) return 't';
  let reqs = [];
  try { reqs = JSON.parse(competency.qatrack_requirements || '[]'); } catch(e) {}
  if (reqs.length === 0 && competency.required_qatrack_count > 0 && competency.qatrack_test_identifier) {
    reqs = [{ count: competency.required_qatrack_count, identifier: competency.qatrack_test_identifier }];
  }
  if (reqs.length > 0) return 't';
  if (competency.required_plan_count > 0) return 't';
  return 'm';
};

// Reduce a list of status codes to the lowest-ranked one (the "weakest
// link" status used for category/section leaderboard overviews).
const lowestCommonStatus = (statuses) => {
  if (!statuses || statuses.length === 0) return null;
  return statuses.reduce((lowest, s) => {
    if (STATUS_RANK[s] === undefined) return lowest;
    if (lowest === null || STATUS_RANK[s] < STATUS_RANK[lowest]) return s;
    return lowest;
  }, null);
};

function getFolderSize(dirPath) {
  let size = 0;
  if (fs.existsSync(dirPath)) {
    const files = fs.readdirSync(dirPath);
    files.forEach(file => {
      const filePath = path.join(dirPath, file);
      const stats = fs.statSync(filePath);
      if (stats.isDirectory()) {
        size += getFolderSize(filePath);
      } else {
        size += stats.size;
      }
    });
  }
  return size;
}

const syncCompetencyInternal = async (db, user_id, username, competency_id) => {
    const compQuery = await query(db, `SELECT * FROM competencies WHERE id = ?`, [competency_id]);
    if (compQuery.length === 0) return { error: 'Competency not found' };
    const comp = compQuery[0];
    let rp = [];
    try { 
      rp = JSON.parse(comp.reading_prerequisites || '[]'); 
      while(typeof rp === 'string') rp = JSON.parse(rp);
      if (!Array.isArray(rp)) rp = [];
    } catch(e) {}

    if (!username) {
      const uRes = await query(sharedDb, 'SELECT username FROM users WHERE id = ?', [user_id]);
      if (uRes.length > 0) username = uRes[0].username;
    }

    let progress = null;
    let rc = [];
    let qc = {};

    const progressQuery = await query(db, `SELECT * FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    if (progressQuery.length > 0) {
      progress = progressQuery[0];
      try { rc = JSON.parse(progress.readings_completed || '[]'); while(typeof rc === 'string') rc = JSON.parse(rc); if (!Array.isArray(rc)) rc = []; } catch(e) {}
      try { qc = JSON.parse(progress.quizzes_completed || '{}'); while(typeof qc === 'string') qc = JSON.parse(qc); if (!qc || typeof qc !== 'object' || Array.isArray(qc)) qc = {}; } catch(e) {}
    } else {
      progress = { current_status: 't', qatrack_records: null, qatrack_manual_override: 0 };
    }
      
    let requirementsMet = true;
    let missingReason = '';

    if (comp.requires_instructions) {
      const completedSet = new Set(rc.map(String));
      for (let r of rp) {
        if (!completedSet.has(String(r.id))) { requirementsMet = false; missingReason = `Reading prerequisite '${r.name}' not completed.`; break; }
      }
    }
    
    if (requirementsMet && comp.requires_quiz) {
        const qzs = await query(db, `SELECT q.id, q.name, q.is_viva, q.is_pre_assessment FROM quizzes q JOIN competency_quizzes cq ON q.id = cq.quiz_id WHERE cq.competency_id = ?`, [competency_id]);
        for (let qz of qzs) {
          if (qz.is_pre_assessment) {
            const passedPreAssessments = await query(db, `SELECT id FROM pre_assessment_submissions WHERE trainee_id = ? AND competency_id = ? AND quiz_id = ? AND status = 'Completed' AND is_passed = 1`, [user_id, competency_id, qz.id]);
            if (passedPreAssessments.length === 0) { requirementsMet = false; missingReason = `Pre-assessment '${qz.name}' not passed.`; break; }
          } else if (qz.is_viva) {
            const passedVivas = await query(db, `SELECT id FROM viva_evaluations WHERE trainee_id = ? AND competency_id = ? AND quiz_id = ? AND status = 'Completed' AND is_passed = 1`, [user_id, competency_id, qz.id]);
            if (passedVivas.length === 0) { requirementsMet = false; missingReason = `Viva Assessment '${qz.name}' not passed.`; break; }
          } else {
            const qRecord = qc[qz.id] || qc[String(qz.id)];
            if (!qRecord || !qRecord.passed) {
              requirementsMet = false; missingReason = `Quiz '${qz.name}' not passed.`; break;
            }
          }
        }
    }
    
    if (requirementsMet && comp.requires_prerequisite_competencies) {
      let pc = [];
      try { pc = JSON.parse(comp.prerequisite_competencies || '[]'); while(typeof pc === 'string') pc = JSON.parse(pc); if (!Array.isArray(pc)) pc = []; } catch(e) {}
      for (let pcId of pc) {
        const pcProg = await query(db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, pcId]);
        if (pcProg.length === 0 || (pcProg[0].current_status !== 'c' && pcProg[0].current_status !== 'x')) { requirementsMet = false; missingReason = `Prerequisite competencies not fully met.`; break; }
      }
    }

    if (requirementsMet && comp.requires_pre_eval) {
      const evaluations = await query(db, `SELECT * FROM self_evaluations WHERE user_id = ? AND competency_id = ? AND evaluation_type = 'pre'`, [user_id, competency_id]);
      if (evaluations.length === 0) { requirementsMet = false; missingReason = 'Pre-training self-evaluation not completed.'; }
    }

    let qatrack_records_detail = {};
    try { qatrack_records_detail = JSON.parse(progress.qatrack_records_detail || '{}'); } catch(e) {}

    let qatrack_timings_all = [];
    try {
      qatrack_timings_all = JSON.parse(progress.qatrack_timings || '[]');
      if (!Array.isArray(qatrack_timings_all)) qatrack_timings_all = [];
    } catch(e) {}

    let reqs = [];
    try { reqs = JSON.parse(comp.qatrack_requirements || '[]'); } catch(e) {}
    if (reqs.length === 0 && comp.required_qatrack_count > 0 && comp.qatrack_test_identifier) { reqs = [{ count: comp.required_qatrack_count, identifier: comp.qatrack_test_identifier }]; }
    let hasQATrackChecks = reqs.length > 0;
    
    if (hasQATrackChecks && username) {
      let freshTimings = [];
      for (const req of reqs) {
        const qaData = await fetchQATrackInstances(username, req.identifier);
        qatrack_records_detail[req.identifier] = qaData.count;
        if (qaData.count == null || qaData.count < req.count) { requirementsMet = false; if (!missingReason) missingReason = `QATrack+ missing data for ${req.identifier}: Found ${qaData.count || 0}, requires ${req.count}.`; }

        // Calculate and extract timing records from work_started & work_completed
        const results = qaData.results || [];
        for (const item of results) {
          const ws = item.work_started;
          const wc = item.work_completed;
          let dur = null;
          if (ws && wc) {
            const tStart = new Date(ws).getTime();
            const tEnd = new Date(wc).getTime();
            if (!isNaN(tStart) && !isNaN(tEnd) && tEnd >= tStart) {
              dur = Math.round(((tEnd - tStart) / 60000) * 10) / 10;
            }
          }
          freshTimings.push({
            identifier: req.identifier,
            work_started: ws,
            work_completed: wc,
            duration_minutes: dur,
            date: wc || ws
          });
        }
      }
      if (freshTimings.length > 0) {
        freshTimings.sort((a, b) => new Date(b.date) - new Date(a.date));
        qatrack_timings_all = freshTimings;
      }
    }

    if (requirementsMet && comp.required_plan_count > 0) {
      const planLogs = await query(db, `SELECT id FROM patient_plan_logs WHERE trainee_id = ? AND competency_id = ? AND status = 'Completed' AND score >= 3`, [user_id, competency_id]);
      if (planLogs.length < comp.required_plan_count) { requirementsMet = false; missingReason = `Requires ${comp.required_plan_count} successful case logs (found ${planLogs.length}).`; }
    }

    if (requirementsMet && comp.requires_post_eval) {
      const postEvals = await query(db, `SELECT score_a, score_b, score_c FROM self_evaluations WHERE user_id = ? AND competency_id = ? AND evaluation_type = 'post' ORDER BY submission_date DESC, id DESC LIMIT 1`, [user_id, competency_id]);
      if (postEvals.length === 0 || postEvals[0].score_a < 3 || postEvals[0].score_b < 3 || postEvals[0].score_c < 3) {
        requirementsMet = false;
        missingReason = 'Post-training self-evaluation not completed or passed (all scores >= 3 required).';
      }
    }

    let initialized = false;
    const detailStr = JSON.stringify(qatrack_records_detail);
    const timingsStr = JSON.stringify(qatrack_timings_all);
    if (progressQuery.length === 0) { 
      const initStatus = requirementsMet ? 'm' : 't';
      await execute(db, `INSERT INTO staff_competency_progress (user_id, competency_id, current_status, qatrack_records_detail, qatrack_timings) VALUES (?, ?, ?, ?, ?)`, [user_id, competency_id, initStatus, detailStr, timingsStr]); 
      initialized = true; 
      if (hasQATrackChecks && qatrack_timings_all.length > 0) {
        try {
          await execute(db, `DELETE FROM qatrack_timings WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
          for (const t of qatrack_timings_all) {
            await execute(db, `INSERT OR REPLACE INTO qatrack_timings (user_id, competency_id, test_identifier, work_started, work_completed, duration_minutes, date) VALUES (?, ?, ?, ?, ?, ?, ?)`, [user_id, competency_id, t.identifier, t.work_started, t.work_completed, t.duration_minutes, t.date]);
          }
        } catch (err) {}
      }
      if (requirementsMet) {
        await execute(db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, previous_status, new_status, notes) VALUES (?, ?, 'PROMOTED_TO_M', ?, 't', 'm', 'System auto-promotion (Prerequisites met)')`, [user_id, competency_id, user_id]);
        return { success: true, promoted: true, status: 'm' };
      }
    } else {
      if (hasQATrackChecks) { 
        await execute(db, `UPDATE staff_competency_progress SET qatrack_records_detail = ?, qatrack_timings = ? WHERE user_id = ? AND competency_id = ?`, [detailStr, timingsStr, user_id, competency_id]); 
        if (qatrack_timings_all.length > 0) {
          try {
            await execute(db, `DELETE FROM qatrack_timings WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
            for (const t of qatrack_timings_all) {
              await execute(db, `INSERT OR REPLACE INTO qatrack_timings (user_id, competency_id, test_identifier, work_started, work_completed, duration_minutes, date) VALUES (?, ?, ?, ?, ?, ?, ?)`, [user_id, competency_id, t.identifier, t.work_started, t.work_completed, t.duration_minutes, t.date]);
            }
          } catch (err) {}
        }
      }
      
      const currentStatus = (progress.current_status || 't').toLowerCase();
      if (currentStatus === 't' && requirementsMet) { 
        await execute(db, `UPDATE staff_competency_progress SET current_status = 'm' WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]); 
        await execute(db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, previous_status, new_status, notes) VALUES (?, ?, 'PROMOTED_TO_M', ?, 't', 'm', 'System auto-promotion (Prerequisites met)')`, [user_id, competency_id, user_id]); 
        return { success: true, promoted: true, status: 'm' }; 
      } else if (currentStatus === 'm' && !requirementsMet) { 
        await execute(db, `UPDATE staff_competency_progress SET current_status = 't' WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]); 
        await execute(db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, previous_status, new_status, notes) VALUES (?, ?, 'DEMOTED_TO_T', ?, ?, 't', 'System auto-demotion (Prerequisites no longer met)')`, [user_id, competency_id, user_id, currentStatus]); 
        return { success: true, demoted: true, reason: missingReason, status: 't' }; 
      }
    }

    return { success: true, promoted: false, reason: missingReason || 'Milestones incomplete.', initialized };
};

app.get('/api/public/summary', async (req, res) => {
  try {
    const dbName = req.headers['x-database'] || 'QA';
    const dbInstance = getDb(dbName);
    const users = await query(sharedDb, 'SELECT id, username, full_name, designation, active_in FROM users WHERE is_active = 1');
    const allUsers = await query(sharedDb, 'SELECT id, full_name FROM users');
    const competencies = await query(dbInstance, 'SELECT id, category, task_name, display_order, target_users, description FROM competencies ORDER BY display_order ASC, id ASC');
    const competencyGroups = await query(dbInstance, 'SELECT * FROM competency_groups');
    const progress = await query(dbInstance, 'SELECT user_id, competency_id, current_status, date_started, date_signed_off, assessor_id, date_reviewed, reviewer_id, signoff_comment FROM staff_competency_progress');
    const categoryOrder = await query(dbInstance, 'SELECT category, display_order FROM category_order ORDER BY display_order ASC');
    const userGroups = await query(sharedDb, 'SELECT * FROM user_groups ORDER BY display_order ASC, id ASC');
    
    const vivas = await query(dbInstance, `SELECT competency_id, trainee_answers, assessor_answers FROM viva_evaluations WHERE status = 'Completed'`);
    const compStats = {};
    vivas.forEach(v => {
      let tAnswers = {};
      let aAnswers = {};
      try { tAnswers = JSON.parse(v.trainee_answers || '{}'); } catch(e){}
      try { aAnswers = JSON.parse(v.assessor_answers || '{}'); } catch(e){}
      let totalDelta = 0; let count = 0;
      for (const qId in aAnswers) {
        if (tAnswers[qId] !== undefined) {
          totalDelta += ((parseInt(aAnswers[qId], 10) || 0) - (parseInt(tAnswers[qId], 10) || 0));
          count++;
        }
      }
      if (count > 0) {
        if (!compStats[v.competency_id]) compStats[v.competency_id] = { sumDelta: 0, count: 0 };
        compStats[v.competency_id].sumDelta += totalDelta;
        compStats[v.competency_id].count += count;
      }
    });

    const compTargetGroups = {};
    competencyGroups.forEach(cg => {
      if (!compTargetGroups[cg.competency_id]) compTargetGroups[cg.competency_id] = [];
      compTargetGroups[cg.competency_id].push(cg.group_name);
    });

    competencies.forEach(c => {
      c.target_groups = compTargetGroups[c.id] || [];
      try { 
        let tu = JSON.parse(c.target_users || '[]'); 
        while(typeof tu === 'string') tu = JSON.parse(tu);
        c.target_users = Array.isArray(tu) ? tu : [];
      } catch(e) { c.target_users = []; }
      if (compStats[c.id] && compStats[c.id].count > 0) {
        c.avg_delta = compStats[c.id].sumDelta / compStats[c.id].count;
      } else {
        c.avg_delta = null;
      }
    });

    const activeUsers = [];
    for (const user of users) {
       let activeIn = [];
       try { activeIn = JSON.parse(user.active_in || '[]'); } catch(e){}
       user.active_in = activeIn;
       if (activeIn.includes(dbName)) {
           activeUsers.push(user);
       }
    }
    
    res.json({
      users: activeUsers,
      allUsers,
      competencies,
      progress,
      categoryOrder,
      userGroups
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/public/sections', async (req, res) => {
  try {
    const sections = await getSections();
    res.json(sections);
  } catch(error) { res.status(500).json({ error: error.message }); }
});

// --- AUTHENTICATION ---
// Basic login endpoint: Authenticates by username for this development phase.
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const dbName = req.headers['x-database'] || 'QA';
  try {
    const users = await query(sharedDb, 'SELECT * FROM users WHERE username = ?', [username]);
    if (users.length === 0) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    const user = users[0];
    if ((user.password || '') !== (password || '')) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    if (user.is_active === 0) {
      return res.status(403).json({ error: 'Account is archived. Please contact an administrator.' });
    }

    try { user.active_in = JSON.parse(user.active_in || '[]'); } catch(e) { user.active_in = []; }
    user.must_change_password = user.must_change_password ? 1 : 0;
    delete user.password;

    const token = jwt.sign(
      { id: user.id, username: user.username, designation: user.designation, is_admin: user.is_admin, is_superuser: user.is_superuser, must_change_password: user.must_change_password, active_in: user.active_in, dbName }, 
      SECRET_KEY
    );
    res.json({ token, user });
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.post('/api/switch-db', (req, res) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  const newDbName = req.headers['x-database'] || 'QA';

  if (!token || token === 'null' || token === 'undefined') {
    return res.status(401).json({ error: 'You are not logged in. Please log in to continue.', code: 'NOT_LOGGED_IN' });
  }

  jwt.verify(token, SECRET_KEY, { ignoreExpiration: true }, async (err, userPayload) => {
    if (err) {
      return res.status(401).json({ error: 'You are not logged in or your session is invalid. Please log in again.', code: 'NOT_LOGGED_IN' });
    }
    
    try {
      const users = await query(sharedDb, 'SELECT * FROM users WHERE id = ?', [userPayload.id]);
      if (users.length === 0) return res.status(401).json({ error: 'User not found. Please log in again.', code: 'NOT_LOGGED_IN' });
      
      const user = users[0];
      if (user.is_active === 0) return res.status(403).json({ error: 'Account is archived.' });
      
      let activeIn = [];
      try { activeIn = JSON.parse(user.active_in || '[]'); } catch(e) {}
      if (!user.is_admin && !user.is_superuser && activeIn.length > 0 && !activeIn.includes(newDbName)) {
        return res.status(403).json({ error: 'Not authorized for this section.' });
      }

      user.active_in = activeIn;
      user.must_change_password = user.must_change_password ? 1 : 0;
      delete user.password;

      const newToken = jwt.sign(
        { id: user.id, username: user.username, designation: user.designation, is_admin: user.is_admin, is_superuser: user.is_superuser, must_change_password: user.must_change_password, active_in: user.active_in, dbName: newDbName }, 
        SECRET_KEY
      );
      res.json({ token: newToken, user });
    } catch (error) {
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });
});

// Authentication Middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Format: "Bearer <token>"
  const dbName = req.headers['x-database'] || 'QA';
  
  if (!token || token === 'null' || token === 'undefined') {
    return res.status(401).json({ error: 'You are not logged in. Please log in to perform this action.', code: 'NOT_LOGGED_IN' });
  }

  jwt.verify(token, SECRET_KEY, { ignoreExpiration: true }, (err, user) => {
    if (err) {
      return res.status(401).json({ error: 'You are not logged in or your session is invalid. Please log in again.', code: 'NOT_LOGGED_IN' });
    }
    
    const activeIn = Array.isArray(user.active_in) ? user.active_in : [];
    if (!user.is_admin && !user.is_superuser && activeIn.length > 0 && !activeIn.includes(dbName)) {
      return res.status(403).json({ error: `Not authorized for the '${dbName}' section.` });
    }

    req.user = user;
    next();
  });
};

// Authorization Middleware: Require Admin flag
const requireAdmin = (req, res, next) => {
  if (req.user && (req.user.is_admin || req.user.is_superuser)) {
    next();
  } else {
    res.status(403).json({ error: 'Forbidden: Requires Admin privileges.' });
  }
};

// Authorization Middleware: Require Superuser flag
const requireSuperuser = (req, res, next) => {
  if (req.user && req.user.is_superuser) {
    next();
  } else {
    res.status(403).json({ error: 'Forbidden: Requires Superuser privileges.' });
  }
};

const getQATrackConfig = async () => {
  const settings = await query(sharedDb, "SELECT key, value FROM global_settings WHERE key IN ('qatrack_api_url', 'qatrack_api_token')");
  let apiUrl = process.env.QATRACK_API_URL || 'http://192.168.68.101:8000/api';
  let apiToken = process.env.QATRACK_API_TOKEN || '6bf9e19b16c5d82adcee9b565ca2cba4012d8836';
  settings.forEach(s => {
    if (s.key === 'qatrack_api_url' && s.value) apiUrl = s.value;
    if (s.key === 'qatrack_api_token' && s.value) apiToken = s.value;
  });
  apiUrl = apiUrl.trim().replace(/\/+$/, '');
  apiToken = apiToken.trim();
  return { apiUrl, apiToken };
};

// --- QATRACK+ LIVE ENDPOINT ---
const fetchQATrackInstances = async (username, test_identifier) => {
  console.log(`[QATrack+] Fetching instances for user: ${username}, test: ${test_identifier}`);
  try {
    const { apiUrl, apiToken } = await getQATrackConfig();
    // Request only completed & reviewed items from the API
    const url = `${apiUrl}/qc/testlistinstances/?created_by__username=${username}&test_list__slug=${test_identifier}&all_reviewed=true&in_progress=false`;
    
    const response = await fetch(url, {
      signal: AbortSignal.timeout(3000),
      headers: {
        'Authorization': `Token ${apiToken}`,
        'Accept': 'application/json'
      }
    });

    if (!response.ok) {
      console.error(`[QATrack+] API responded with status: ${response.status} ${response.statusText}`);
      return { count: 0, results: [] };
    }

    const data = await response.json();
      
      // Fallback filter: DRF might ignore 'all_reviewed' if it's not explicitly registered in QATrack's FilterSet.
      // We filter the returned results array to ensure they are actually approved/reviewed.
      const approvedResults = (data.results || []).filter(instance => 
        instance.all_reviewed === true && instance.in_progress === false
      );

      // Calculate a safe count
      // If the API ignored our filter, data.count will include unreviewed items. 
      let safeCount = data.count;
      if (data.results && approvedResults.length < data.results.length) {
        safeCount = approvedResults.length;
      }

      return { count: safeCount, results: approvedResults };
  } catch (error) {
    console.error(`[QATrack+] Connection error:`, error.message);
    return { count: 0, results: [] };
  }
};

// We leave this unauthenticated or mock-authenticated so it acts like an external API
app.get('/api/qa/testlistinstances/', async (req, res) => {
  const { username, test_identifier } = req.query;
  const data = await fetchQATrackInstances(username, test_identifier);
  res.json(data);
});

// --- GROUPS ---
app.get('/api/groups', authenticateToken, async (req, res) => {
  try {
    const groups = await query(sharedDb, 'SELECT * FROM user_groups ORDER BY display_order ASC, id ASC');
    res.json(groups);
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.post('/api/groups', authenticateToken, requireSuperuser, async (req, res) => {
  const { name } = req.body;
  try {
    const maxOrderRes = await query(sharedDb, 'SELECT MAX(display_order) as maxOrder FROM user_groups');
    const nextOrder = (maxOrderRes[0].maxOrder || 0) + 1;
    await execute(sharedDb, 'INSERT INTO user_groups (name, display_order) VALUES (?, ?)', [name, nextOrder]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/groups/:id', authenticateToken, requireSuperuser, async (req, res) => {
  try {
    const group = await query(sharedDb, 'SELECT name FROM user_groups WHERE id = ?', [req.params.id]);
    if (group.length > 0) {
      const groupName = group[0].name;
      const sections = await getSections();
      for (const section of sections) {
        const dbInstance = getDb(section.name);
        await execute(dbInstance, 'DELETE FROM competency_groups WHERE group_name = ?', [groupName]);
      }
    }
    await execute(sharedDb, 'DELETE FROM user_groups WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/groups/reorder', authenticateToken, requireSuperuser, async (req, res) => {
  const { orderedIds } = req.body;
  try {
    for (let i = 0; i < orderedIds.length; i++) {
      await execute(sharedDb, `UPDATE user_groups SET display_order = ? WHERE id = ?`, [i, orderedIds[i]]);
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.put('/api/groups/:id', authenticateToken, requireSuperuser, async (req, res) => {
  const { name } = req.body;
  try {
    const oldGroup = await query(sharedDb, 'SELECT name FROM user_groups WHERE id = ?', [req.params.id]);
    if (oldGroup.length > 0) {
      const oldName = oldGroup[0].name;
      const sections = await getSections();
      for (const section of sections) {
        const dbInstance = getDb(section.name);
        await execute(dbInstance, 'UPDATE competency_groups SET group_name = ? WHERE group_name = ?', [name, oldName]);
      }
      await execute(sharedDb, 'UPDATE users SET designation = ? WHERE designation = ?', [name, oldName]);
    }
    await execute(sharedDb, 'UPDATE user_groups SET name = ? WHERE id = ?', [name, req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- CORE API ENDPOINTS ---

app.get('/api/users', authenticateToken, async (req, res) => {
  try {
    const users = await query(sharedDb, 'SELECT id, username, full_name, email, designation, is_admin, is_superuser, is_active, password, must_change_password, active_in, date_in_post FROM users');
    users.forEach(user => {
      try { user.active_in = JSON.parse(user.active_in || '[]'); } catch(e) { user.active_in = []; }
      user.must_change_password = user.must_change_password ? 1 : 0;
      user.password = user.password ? '••••••••' : '';
    });
    res.json(users);
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/api/competencies', authenticateToken, async (req, res) => {
  try {
    const competencies = await query(req.db, 'SELECT *, renewal_period_months, requires_pre_eval, requires_post_eval, required_plan_count FROM competencies ORDER BY display_order ASC, id ASC');
    const competencyGroups = await query(req.db, 'SELECT * FROM competency_groups');
    
    const groupsByComp = {};
    competencyGroups.forEach(cg => {
      if (!groupsByComp[cg.competency_id]) groupsByComp[cg.competency_id] = [];
      groupsByComp[cg.competency_id].push(cg.group_name);
    });
    
    const competencyQuizzes = await query(req.db, 'SELECT cq.competency_id, cq.quiz_id, q.is_viva FROM competency_quizzes cq JOIN quizzes q ON cq.quiz_id = q.id');
    const quizzesByComp = {};
    const hasVivaByComp = {};
    competencyQuizzes.forEach(cq => {
        if (!quizzesByComp[cq.competency_id]) quizzesByComp[cq.competency_id] = [];
        quizzesByComp[cq.competency_id].push(cq.quiz_id);
        if (cq.is_viva) hasVivaByComp[cq.competency_id] = true;
    });

    const vivas = await query(req.db, `SELECT competency_id, trainee_answers, assessor_answers FROM viva_evaluations WHERE status = 'Completed'`);
    const compStats = {};
    vivas.forEach(v => {
      let tAnswers = {};
      let aAnswers = {};
      try { tAnswers = JSON.parse(v.trainee_answers || '{}'); } catch(e){}
      try { aAnswers = JSON.parse(v.assessor_answers || '{}'); } catch(e){}
      let totalDelta = 0; let count = 0;
      for (const qId in aAnswers) {
        if (tAnswers[qId] !== undefined) {
          totalDelta += ((parseInt(aAnswers[qId], 10) || 0) - (parseInt(tAnswers[qId], 10) || 0));
          count++;
        }
      }
      if (count > 0) {
        if (!compStats[v.competency_id]) compStats[v.competency_id] = { sumDelta: 0, count: 0 };
        compStats[v.competency_id].sumDelta += totalDelta;
        compStats[v.competency_id].count += count;
      }
    });

    competencies.forEach(c => {
      c.target_groups = groupsByComp[c.id] || [];
      c.quiz_ids = quizzesByComp[c.id] || [];
      c.has_viva = hasVivaByComp[c.id] || false;
      try { 
        let rp = JSON.parse(c.reading_prerequisites || '[]'); 
        while(typeof rp === 'string') rp = JSON.parse(rp);
        c.reading_prerequisites = Array.isArray(rp) ? rp : [];
      } catch(e) { c.reading_prerequisites = []; }
      try { 
        let pc = JSON.parse(c.prerequisite_competencies || '[]'); 
        while(typeof pc === 'string') pc = JSON.parse(pc);
        c.prerequisite_competencies = Array.isArray(pc) ? pc : [];
      } catch(e) { c.prerequisite_competencies = []; }
      c.requires_prerequisite_competencies = !!c.requires_prerequisite_competencies;
      try { 
        let tu = JSON.parse(c.target_users || '[]'); 
        while(typeof tu === 'string') tu = JSON.parse(tu);
        c.target_users = Array.isArray(tu) ? tu : [];
      } catch(e) { c.target_users = []; }
      
      try {
        let qr = JSON.parse(c.qatrack_requirements || '[]');
        while(typeof qr === 'string') qr = JSON.parse(qr);
        c.qatrack_requirements = Array.isArray(qr) ? qr : [];
      } catch(e) { c.qatrack_requirements = []; }
      
      // Migration fallback for frontend if missing
      if (!c.qatrack_requirements.length && c.required_qatrack_count > 0 && c.qatrack_test_identifier) {
        c.qatrack_requirements = [{count: c.required_qatrack_count, identifier: c.qatrack_test_identifier}];
      }
      if (compStats[c.id] && compStats[c.id].count > 0) {
        c.avg_delta = compStats[c.id].sumDelta / compStats[c.id].count;
      } else {
        c.avg_delta = null;
      }
    });
    
    res.json(competencies);
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.post('/api/competencies', authenticateToken, requireAdmin, async (req, res) => {
  const { category, task_name, qatrack_requirements, requires_instructions, requires_quiz, quiz_ids, requires_prerequisite_competencies, prerequisite_competencies, target_groups, target_users, reading_prerequisites, renewal_period_months, description, requires_pre_eval, requires_post_eval, allow_file_uploads, required_plan_count, leaderboard_type } = req.body;
  try {
    const rpStr = JSON.stringify(reading_prerequisites || []);
    const pcStr = JSON.stringify(prerequisite_competencies || []);
    const tuStr = JSON.stringify(target_users || []);
    const qaStr = JSON.stringify(qatrack_requirements || []);
    const planCount = parseInt(required_plan_count, 10) || 0;
    const lbType = leaderboard_type || 'default';
    await execute(req.db, 
      `INSERT INTO competencies (category, task_name, qatrack_requirements, requires_instructions, requires_quiz, requires_prerequisite_competencies, prerequisite_competencies, reading_prerequisites, renewal_period_months, target_users, description, requires_pre_eval, requires_post_eval, allow_file_uploads, required_plan_count, leaderboard_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [category, task_name, qaStr, requires_instructions ? 1 : 0, requires_quiz ? 1 : 0, requires_prerequisite_competencies ? 1 : 0, pcStr, rpStr, renewal_period_months || 36, tuStr, description || null, requires_pre_eval ? 1 : 0, requires_post_eval ? 1 : 0, allow_file_uploads ? 1 : 0, planCount, lbType]
    );
    const result = await query(req.db, `SELECT last_insert_rowid() AS id`);
    const comp_id = result[0].id;
    if (target_groups && target_groups.length > 0) {
      for (const g of target_groups) {
        await execute(req.db, `INSERT INTO competency_groups (competency_id, group_name) VALUES (?, ?)`, [comp_id, g]);
      }
    }
    if (requires_quiz && quiz_ids && quiz_ids.length > 0) {
      for (const quiz_id of quiz_ids) {
        await execute(req.db, `INSERT INTO competency_quizzes (competency_id, quiz_id) VALUES (?, ?)`, [comp_id, quiz_id]);
      }
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.put('/api/competencies/reorder', authenticateToken, requireAdmin, async (req, res) => {
  const { orderedIds } = req.body;
  try {
    for (let i = 0; i < orderedIds.length; i++) {
      await execute(req.db, `UPDATE competencies SET display_order = ? WHERE id = ?`, [i, orderedIds[i]]);
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.put('/api/competencies/:id', authenticateToken, requireAdmin, async (req, res) => {
  const { category, task_name, qatrack_requirements, requires_instructions, requires_quiz, quiz_ids, requires_prerequisite_competencies, prerequisite_competencies, target_groups, target_users, reading_prerequisites, renewal_period_months, description, requires_pre_eval, requires_post_eval, allow_file_uploads, required_plan_count, leaderboard_type } = req.body;
  try {
    const rpStr = JSON.stringify(reading_prerequisites || []);
    const pcStr = JSON.stringify(prerequisite_competencies || []);
    const tuStr = JSON.stringify(target_users || []);
    const qaStr = JSON.stringify(qatrack_requirements || []);
    const planCount = parseInt(required_plan_count, 10) || 0;
    const lbType = leaderboard_type || 'default';
    await execute(req.db, 
      `UPDATE competencies SET category = ?, task_name = ?, qatrack_requirements = ?, requires_instructions = ?, requires_quiz = ?, requires_prerequisite_competencies = ?, prerequisite_competencies = ?, reading_prerequisites = ?, renewal_period_months = ?, target_users = ?, description = ?, requires_pre_eval = ?, requires_post_eval = ?, allow_file_uploads = ?, required_plan_count = ?, leaderboard_type = ? WHERE id = ?`,
      [category, task_name, qaStr, requires_instructions ? 1 : 0, requires_quiz ? 1 : 0, requires_prerequisite_competencies ? 1 : 0, pcStr, rpStr, renewal_period_months || 36, tuStr, description || null, requires_pre_eval ? 1 : 0, requires_post_eval ? 1 : 0, allow_file_uploads ? 1 : 0, planCount, lbType, req.params.id]
    );
    await execute(req.db, `DELETE FROM competency_groups WHERE competency_id = ?`, [req.params.id]);
    if (target_groups && target_groups.length > 0) {
      for (const g of target_groups) {
        await execute(req.db, `INSERT INTO competency_groups (competency_id, group_name) VALUES (?, ?)`, [req.params.id, g]);
      }
    }
    await execute(req.db, `DELETE FROM competency_quizzes WHERE competency_id = ?`, [req.params.id]);
    if (requires_quiz && quiz_ids && quiz_ids.length > 0) {
      for (const quiz_id of quiz_ids) {
        await execute(req.db, `INSERT INTO competency_quizzes (competency_id, quiz_id) VALUES (?, ?)`, [req.params.id, quiz_id]);
      }
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/api/competencies/:id/impact', authenticateToken, requireAdmin, async (req, res) => {
  const compId = req.params.id;
  try {
    const compRows = await query(req.db, `SELECT task_name, category FROM competencies WHERE id = ?`, [compId]);
    const comp = compRows.length > 0 ? compRows[0] : null;

    const fileUploads = await query(req.db, `SELECT file_name, file_path, user_id FROM file_uploads WHERE competency_id = ?`, [compId]);
    const progressRows = await query(req.db, `SELECT user_id, current_status, date_started, date_signed_off FROM staff_competency_progress WHERE competency_id = ?`, [compId]);
    const planLogs = await query(req.db, `SELECT id, trainee_id, status FROM patient_plan_logs WHERE competency_id = ?`, [compId]);
    const assessments = await query(req.db, `SELECT id, trainee_id, result FROM assessment_records WHERE competency_id = ?`, [compId]);
    const vivas = await query(req.db, `SELECT id, trainee_id FROM viva_evaluations WHERE competency_id = ?`, [compId]);
    const selfEvals = await query(req.db, `SELECT id, user_id FROM self_evaluations WHERE competency_id = ?`, [compId]);

    const affectedUserMap = {};
    const recordUser = (userId, detail) => {
      if (!userId) return;
      if (!affectedUserMap[userId]) {
        affectedUserMap[userId] = { id: userId, progress: null, files: 0, planLogs: 0, assessments: 0, evals: 0 };
      }
      if (detail.progress) affectedUserMap[userId].progress = detail.progress;
      if (detail.files) affectedUserMap[userId].files += detail.files;
      if (detail.planLogs) affectedUserMap[userId].planLogs += detail.planLogs;
      if (detail.assessments) affectedUserMap[userId].assessments += detail.assessments;
      if (detail.evals) affectedUserMap[userId].evals += detail.evals;
    };

    progressRows.forEach(p => recordUser(p.user_id, { progress: p.current_status || 'started' }));
    fileUploads.forEach(f => recordUser(f.user_id, { files: 1 }));
    planLogs.forEach(l => recordUser(l.trainee_id, { planLogs: 1 }));
    assessments.forEach(a => recordUser(a.trainee_id, { assessments: 1 }));
    vivas.forEach(v => recordUser(v.trainee_id, { evals: 1 }));
    selfEvals.forEach(s => recordUser(s.user_id, { evals: 1 }));

    const userIds = Object.keys(affectedUserMap).map(id => parseInt(id, 10));
    const userDetails = [];
    if (userIds.length > 0) {
      const placeholders = userIds.map(() => '?').join(',');
      const usersList = await query(sharedDb, `SELECT id, full_name, username, designation FROM users WHERE id IN (${placeholders}) ORDER BY full_name ASC`, userIds);
      usersList.forEach(u => {
        const stats = affectedUserMap[u.id] || {};
        userDetails.push({
          id: u.id,
          full_name: u.full_name || u.username,
          designation: u.designation || 'Staff',
          current_status: stats.progress || null,
          files_count: stats.files || 0,
          plan_logs_count: stats.planLogs || 0,
          assessments_count: stats.assessments || 0
        });
      });
    }

    res.json({
      competency: comp,
      fileCount: fileUploads.length,
      progressCount: progressRows.length,
      planLogCount: planLogs.length,
      assessmentCount: assessments.length,
      evalCount: vivas.length + selfEvals.length,
      affectedUsers: userDetails
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/competencies/:id', authenticateToken, requireAdmin, async (req, res) => {
  const compId = req.params.id;
  try {
    const fileUploads = await query(req.db, `SELECT file_path FROM file_uploads WHERE competency_id = ?`, [compId]);
    for (const file of fileUploads) {
      try {
        const absolutePath = path.join(__dirname, 'public', decodeURIComponent(file.file_path));
        if (fs.existsSync(absolutePath)) {
          fs.unlinkSync(absolutePath);
        }
      } catch (e) {
        console.warn(`Could not delete file ${file.file_path}:`, e.message);
      }
    }
    await execute(req.db, `DELETE FROM competencies WHERE id = ?`, [compId]);
    await execute(req.db, `DELETE FROM competency_groups WHERE competency_id = ?`, [compId]);
    await execute(req.db, `DELETE FROM staff_competency_progress WHERE competency_id = ?`, [compId]);
    await execute(req.db, `DELETE FROM competency_quizzes WHERE competency_id = ?`, [compId]);
    await execute(req.db, `DELETE FROM viva_evaluations WHERE competency_id = ?`, [compId]);
    await execute(req.db, `DELETE FROM self_evaluations WHERE competency_id = ?`, [compId]);
    await execute(req.db, `DELETE FROM patient_plan_logs WHERE competency_id = ?`, [compId]);
    await execute(req.db, `DELETE FROM competency_audit_log WHERE competency_id = ?`, [compId]);
    await execute(req.db, `DELETE FROM file_uploads WHERE competency_id = ?`, [compId]);
    await execute(req.db, `DELETE FROM assessment_records WHERE competency_id = ?`, [compId]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// --- USER MANAGEMENT ---
app.post('/api/users', authenticateToken, requireSuperuser, async (req, res) => {
  const { username, full_name, email, designation, is_admin, is_superuser, is_active, password, active_in, date_in_post, must_change_password } = req.body;
  try {
    const pwd = (password && password !== '••••••••') ? password : '';
    const result = await execute(sharedDb, `INSERT INTO users (username, full_name, email, designation, is_admin, is_superuser, is_active, password, active_in, date_in_post, must_change_password) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [username, full_name, email, designation, is_admin ? 1 : 0, is_superuser ? 1 : 0, is_active !== false ? 1 : 0, pwd, JSON.stringify(active_in || []), date_in_post || null, must_change_password ? 1 : 0]);
    res.json({ success: true, id: result.lastID });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/users/:id', authenticateToken, requireSuperuser, async (req, res) => {
  const { username, full_name, email, designation, is_admin, is_superuser, is_active, password, active_in, date_in_post, must_change_password } = req.body;
  try {
    const existing = await query(sharedDb, 'SELECT password, must_change_password FROM users WHERE id = ?', [req.params.id]);
    if (existing.length === 0) return res.status(404).json({ error: 'User not found' });

    let passwordToSet = existing[0].password;
    if (password !== undefined && password !== null && password !== '' && password !== '••••••••') {
      passwordToSet = password;
    }
    const mustChangeVal = must_change_password !== undefined ? (must_change_password ? 1 : 0) : (existing[0].must_change_password || 0);

    await execute(sharedDb, `UPDATE users SET username=?, full_name=?, email=?, designation=?, is_admin=?, is_superuser=?, is_active=?, password=?, active_in=?, date_in_post=?, must_change_password=? WHERE id=?`, [username, full_name, email, designation, is_admin ? 1 : 0, is_superuser ? 1 : 0, is_active !== false ? 1 : 0, passwordToSet, JSON.stringify(active_in || []), date_in_post || null, mustChangeVal, req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/users/:id/force-password-update', authenticateToken, requireSuperuser, async (req, res) => {
  const { force } = req.body;
  const val = (force === undefined || force) ? 1 : 0;
  try {
    await execute(sharedDb, `UPDATE users SET must_change_password = ? WHERE id = ?`, [val, req.params.id]);
    res.json({ success: true, must_change_password: val });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/update-password', authenticateToken, async (req, res) => {
  const { new_password } = req.body;
  if (!new_password || !new_password.trim()) {
    return res.status(400).json({ error: 'New password cannot be empty.' });
  }
  try {
    await execute(sharedDb, `UPDATE users SET password = ?, must_change_password = 0 WHERE id = ?`, [new_password.trim(), req.user.id]);
    res.json({ success: true, message: 'Password updated successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/users/:id', authenticateToken, requireSuperuser, async (req, res) => {
  try {
    const userId = req.params.id;
    const sections = await getSections();
    for (const section of sections) {
      const dbInstance = getDb(section.name);
      const userUploads = await query(dbInstance, `SELECT * FROM file_uploads WHERE user_id = ?`, [userId]);
      for (const file of userUploads) {
        try {
          const absolutePath = path.join(__dirname, 'public', decodeURIComponent(file.file_path));
          if (fs.existsSync(absolutePath)) fs.unlinkSync(absolutePath);
        } catch (e) {
          console.warn(`Could not delete file ${file.file_path}:`, e.message);
        }
      }
      await execute(dbInstance, `DELETE FROM file_uploads WHERE user_id = ?`, [userId]);
      await execute(dbInstance, `DELETE FROM staff_competency_progress WHERE user_id = ?`, [userId]);
      await execute(dbInstance, `DELETE FROM viva_evaluations WHERE trainee_id = ?`, [userId]);
      await execute(dbInstance, `DELETE FROM self_evaluations WHERE user_id = ?`, [userId]);
      await execute(dbInstance, `DELETE FROM patient_plan_logs WHERE trainee_id = ?`, [userId]);
      await execute(dbInstance, `DELETE FROM competency_audit_log WHERE target_user_id = ?`, [userId]);
      await execute(dbInstance, `DELETE FROM pre_assessment_submissions WHERE trainee_id = ?`, [userId]);
    }
    await execute(sharedDb, `DELETE FROM users WHERE id=?`, [userId]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/progress/overall', authenticateToken, async (req, res) => {
  try {
    const users = await query(sharedDb, 'SELECT id, designation, active_in FROM users WHERE is_active = 1');
    const sections = await getSections();
    const allDbNames = sections.map(s => s.name);
    
    let userStatsMap = {};
    users.forEach(u => {
      let activeIn = [];
      try { activeIn = JSON.parse(u.active_in || '[]'); } catch(e){}
      userStatsMap[u.id] = { totalApplicable: 0, completed: 0 };
      u.active_in = activeIn;
    });

    for (const dbName of allDbNames) {
      const dbInstance = getDb(dbName);
      const competencies = await query(dbInstance, 'SELECT id, category, target_users FROM competencies');
      const competencyGroups = await query(dbInstance, 'SELECT * FROM competency_groups');
      const progress = await query(dbInstance, 'SELECT user_id, competency_id, current_status FROM staff_competency_progress');
      
      const compTargetGroups = {};
      competencyGroups.forEach(cg => {
        if (!compTargetGroups[cg.competency_id]) compTargetGroups[cg.competency_id] = [];
        compTargetGroups[cg.competency_id].push(cg.group_name);
      });

      for (const user of users) {
         if (!user.active_in.includes(dbName)) continue;
         const applicableCompIds = competencies.filter(c => {
             let tu = [];
             try { tu = JSON.parse(c.target_users || '[]'); } catch(e) {}
             return (compTargetGroups[c.id] || []).includes(user.designation) || tu.includes(user.id);
         }).map(c => c.id);
         const completed = progress.filter(p => p.user_id === user.id && applicableCompIds.includes(p.competency_id) && ['c', 'x'].includes(p.current_status)).length;
         
         userStatsMap[user.id].totalApplicable += applicableCompIds.length;
         userStatsMap[user.id].completed += completed;
      }
    }

    const overallProgress = {};
    for (const [userId, stats] of Object.entries(userStatsMap)) {
      overallProgress[userId] = stats.totalApplicable > 0 ? Math.round((stats.completed / stats.totalApplicable) * 100) : 0;
    }

    res.json(overallProgress);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/my-evaluations', authenticateToken, async (req, res) => {
  try {
    const evals = await query(req.db, `SELECT * FROM self_evaluations WHERE user_id = ?`, [req.user.id]);
    res.json(evals);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/category_order', authenticateToken, async (req, res) => {
  try {
    const cats = await query(req.db, 'SELECT category, display_order FROM category_order ORDER BY display_order ASC');
    res.json(cats);
  } catch (error) { res.status(500).json({error: error.message}); }
});

app.post('/api/category_order', authenticateToken, requireAdmin, async (req, res) => {
  const { categories } = req.body;
  try {
    await execute(req.db, 'DELETE FROM category_order');
    for(let i=0; i<categories.length; i++) {
      await execute(req.db, 'INSERT INTO category_order (category, display_order) VALUES (?, ?)', [categories[i], i]);
    }
    res.json({success: true});
  } catch(error) { res.status(500).json({error: error.message}); }
});

app.post('/api/categories', authenticateToken, requireAdmin, async (req, res) => {
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Category name is required.' });
    try {
        const maxOrderRes = await query(req.db, 'SELECT MAX(display_order) as maxOrder FROM category_order');
        const nextOrder = (maxOrderRes[0].maxOrder === null ? -1 : maxOrderRes[0].maxOrder) + 1;
        await execute(req.db, 'INSERT INTO category_order (category, display_order) VALUES (?, ?)', [name, nextOrder]);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/categories/rename', authenticateToken, requireAdmin, async (req, res) => {
    const { oldName, newName } = req.body;
    if (!oldName || !newName) return res.status(400).json({ error: 'Old and new names are required.' });
    try {
        await execute(req.db, 'UPDATE competencies SET category = ? WHERE category = ?', [newName, oldName]);
        await execute(req.db, 'UPDATE category_order SET category = ? WHERE category = ?', [newName, oldName]);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/categories/:name', authenticateToken, requireAdmin, async (req, res) => {
    const name = decodeURIComponent(req.params.name);
    try {
        await execute(req.db, 'DELETE FROM category_order WHERE category = ?', [name]);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

async function isCompetentToTrain(db, userId, competencyId) {
  if (!userId || !competencyId) return false;
  const trainerCheck = await query(
    db, 
    `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, 
    [userId, competencyId]
  );
  if (trainerCheck.length === 0) return false;
  const stat = String(trainerCheck[0].current_status || '').toLowerCase().trim();
  return stat === 'x' || stat === 'x+';
}

async function isEligibleToViewUserCompetency(db, reqUser, targetUserId, competencyId) {
  if (reqUser.is_admin || reqUser.is_superuser) return true;
  if (parseInt(reqUser.id, 10) === parseInt(targetUserId, 10)) return true;
  const trainerCheck = await query(db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [reqUser.id, competencyId]);
  return trainerCheck.length > 0 && ['x', 'x+'].includes(trainerCheck[0].current_status);
}

async function isEligibleAssessorForCompetency(db, user, competencyId) {
  if (!user || !competencyId) return false;
  if (!user.is_admin && !user.is_superuser) return false;
  if (user.username === 'admin') return true;
  return await isCompetentToTrain(db, user.id, competencyId);
}

async function isEligibleAssessorForUserCompetency(db, reqUser, targetUserId, competencyId) {
  if (!reqUser || !targetUserId || !competencyId) return false;
  return !!(reqUser.is_admin || reqUser.is_superuser);
}

app.get('/api/progress', authenticateToken, async (req, res) => {
  try {
    const progress = await query(req.db, 'SELECT * FROM staff_competency_progress');
    progress.forEach(p => {
      try { 
        let rc = JSON.parse(p.readings_completed || '[]'); 
        while(typeof rc === 'string') rc = JSON.parse(rc);
        p.readings_completed = Array.isArray(rc) ? rc : []; 
      } catch(e) { p.readings_completed = []; }
      try { 
        let qc = JSON.parse(p.quizzes_completed || '{}'); 
        while(typeof qc === 'string') qc = JSON.parse(qc);
        p.quizzes_completed = (qc && typeof qc === 'object' && !Array.isArray(qc)) ? qc : {}; 
      } catch(e) { p.quizzes_completed = {}; }
      try { 
        let qd = JSON.parse(p.qatrack_records_detail || '{}'); 
        while(typeof qd === 'string') qd = JSON.parse(qd);
        p.qatrack_records_detail = (qd && typeof qd === 'object' && !Array.isArray(qd)) ? qd : {}; 
      } catch(e) { p.qatrack_records_detail = {}; }
    });
    res.json(progress);
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// --- QUIZZES ---
app.get('/api/quizzes/library', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const quizzes = await query(req.db, `SELECT * FROM quizzes ORDER BY name`);
    const vivas = await query(req.db, `SELECT quiz_id, trainee_answers, assessor_answers FROM viva_evaluations WHERE status = 'Completed'`);
    const preAssessmentSubmissions = await query(req.db, `SELECT id, quiz_id, trainee_id, competency_id, submission_group_id, attempt_number FROM pre_assessment_submissions`);
    const quizStatsMap = {};
    vivas.forEach(v => {
      let tAnswers = {}, aAnswers = {};
      try { tAnswers = JSON.parse(v.trainee_answers || '{}'); } catch(e){}
      try { aAnswers = JSON.parse(v.assessor_answers || '{}'); } catch(e){}
      let totalDelta = 0, totalTrainee = 0, totalAssessor = 0, count = 0;
      for (const qId in aAnswers) {
        if (tAnswers[qId] !== undefined) {
          const tScore = parseInt(tAnswers[qId], 10) || 0;
          const aScore = parseInt(aAnswers[qId], 10) || 0;
          totalDelta += (aScore - tScore);
          totalTrainee += tScore;
          totalAssessor += aScore;
          count++;
        }
      }
      if (count > 0) {
        if (!quizStatsMap[v.quiz_id]) quizStatsMap[v.quiz_id] = { sumDelta: 0, sumTrainee: 0, sumAssessor: 0, count: 0, evals: 0 };
        quizStatsMap[v.quiz_id].sumDelta += totalDelta;
        quizStatsMap[v.quiz_id].sumTrainee += totalTrainee;
        quizStatsMap[v.quiz_id].sumAssessor += totalAssessor;
        quizStatsMap[v.quiz_id].count += count;
        quizStatsMap[v.quiz_id].evals += 1;
      }
    });

    const groupedPreAssessmentAttempts = {};
    preAssessmentSubmissions.forEach(submission => {
      const groupKey = submission.submission_group_id ? `${submission.quiz_id}:${submission.submission_group_id}` : `${submission.quiz_id}:row:${submission.id}`;
      if (!groupedPreAssessmentAttempts[groupKey]) {
        groupedPreAssessmentAttempts[groupKey] = {
          quiz_id: submission.quiz_id,
          attempt_number: submission.attempt_number || 1
        };
      }
    });

    Object.values(groupedPreAssessmentAttempts).forEach(attempt => {
      if (!quizStatsMap[attempt.quiz_id]) quizStatsMap[attempt.quiz_id] = { sumDelta: 0, sumTrainee: 0, sumAssessor: 0, count: 0, evals: 0, submissions: 0, resubmissions: 0 };
      quizStatsMap[attempt.quiz_id].submissions += 1;
      if ((attempt.attempt_number || 1) > 1) quizStatsMap[attempt.quiz_id].resubmissions += 1;
    });

    quizzes.forEach(q => {
      if (quizStatsMap[q.id] && quizStatsMap[q.id].count > 0) {
        q.avg_trainee = quizStatsMap[q.id].sumTrainee / quizStatsMap[q.id].count;
        q.avg_assessor = quizStatsMap[q.id].sumAssessor / quizStatsMap[q.id].count;
        q.avg_delta = quizStatsMap[q.id].sumDelta / quizStatsMap[q.id].count;
        q.evals_count = quizStatsMap[q.id].evals;
      } else {
        q.avg_trainee = null;
        q.avg_assessor = null;
        q.avg_delta = null;
        q.evals_count = 0;
      }

      if (q.is_pre_assessment) {
        q.submissions_count = quizStatsMap[q.id]?.submissions || 0;
        q.resubmissions_count = quizStatsMap[q.id]?.resubmissions || 0;
        q.evals_count = q.submissions_count;
      }
    });
    res.json(quizzes);
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/api/quizzes/library/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const qz = await query(req.db, `SELECT * FROM quizzes WHERE id = ?`, [req.params.id]);
        if (qz.length === 0) return res.status(404).json({error: 'Quiz not found'});
        const questions = await query(req.db, `SELECT * FROM quiz_questions WHERE quiz_id = ?`, [req.params.id]);
        const result = { ...qz[0], questions };
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

app.post('/api/quizzes/library', authenticateToken, requireAdmin, async (req, res) => {
    const { name, passing_score_percent, questions, is_viva, is_pre_assessment } = req.body;
    try {
        const result = await execute(req.db, `INSERT INTO quizzes (name, passing_score_percent, is_viva, is_pre_assessment) VALUES (?, ?, ?, ?)`, [name, passing_score_percent, is_viva ? 1 : 0, is_pre_assessment ? 1 : 0]);
        const quiz_id = result.lastID;
        if (questions && questions.length > 0) {
            for (let qs of questions) {
                await execute(req.db, `INSERT INTO quiz_questions (quiz_id, question_text, question_type, option_a, option_b, option_c, option_d, correct_option) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [quiz_id, qs.question_text, qs.question_type || 'multiple_choice', qs.option_a, qs.option_b, qs.option_c, qs.option_d, qs.correct_option]);
            }
        }
        res.json({ success: true, id: quiz_id });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/quizzes/library/:id', authenticateToken, requireAdmin, async (req, res) => {
    const { name, passing_score_percent, questions, is_viva, is_pre_assessment } = req.body;
    const quiz_id = req.params.id;
    try {
        await execute(req.db, `UPDATE quizzes SET name = ?, passing_score_percent = ?, is_viva = ?, is_pre_assessment = ? WHERE id = ?`, [name, passing_score_percent, is_viva ? 1 : 0, is_pre_assessment ? 1 : 0, quiz_id]);
        await execute(req.db, `DELETE FROM quiz_questions WHERE quiz_id = ?`, [quiz_id]);
        if (questions && questions.length > 0) {
            for (let qs of questions) {
                await execute(req.db, `INSERT INTO quiz_questions (quiz_id, question_text, question_type, option_a, option_b, option_c, option_d, correct_option) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [quiz_id, qs.question_text, qs.question_type || 'multiple_choice', qs.option_a, qs.option_b, qs.option_c, qs.option_d, qs.correct_option]);
            }
        }
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/quizzes/library/:id', authenticateToken, requireAdmin, async (req, res) => {
    const quiz_id = parseInt(req.params.id, 10);
    try {
        await execute(req.db, `DELETE FROM quizzes WHERE id = ?`, [quiz_id]);
        await execute(req.db, `DELETE FROM quiz_questions WHERE quiz_id = ?`, [quiz_id]);
        await execute(req.db, `DELETE FROM competency_quizzes WHERE quiz_id = ?`, [quiz_id]);
        await execute(req.db, `DELETE FROM viva_evaluations WHERE quiz_id = ?`, [quiz_id]);
        await execute(req.db, `DELETE FROM pre_assessment_submissions WHERE quiz_id = ?`, [quiz_id]);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/competency/:id/quiz', authenticateToken, async (req, res) => {
  try {
    const target_user_id = req.query.user_id ? parseInt(req.query.user_id, 10) : req.user.id;
    if (!(await isEligibleToViewUserCompetency(req.db, req.user, target_user_id, req.params.id))) {
      return res.status(403).json({ error: 'Unauthorized to view quiz details for this competency' });
    }
    const progressRec = await query(req.db, `SELECT quizzes_completed FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [target_user_id, req.params.id]);
    let quizzes_completed = {};
    if (progressRec.length > 0) {
      try {
        quizzes_completed = JSON.parse(progressRec[0].quizzes_completed || '{}');
        while(typeof quizzes_completed === 'string') quizzes_completed = JSON.parse(quizzes_completed);
      } catch (e) {}
    }

    const qzs = await query(req.db, `SELECT q.* FROM quizzes q JOIN competency_quizzes cq ON q.id = cq.quiz_id WHERE cq.competency_id = ?`, [req.params.id]);
    const isStaffOrAdmin = req.user.is_admin || req.user.is_superuser;
    const result = [];
    for (let qz of qzs) {
      const questions = await query(req.db, `SELECT id, question_text, question_type, option_a, option_b, option_c, option_d, correct_option FROM quiz_questions WHERE quiz_id = ?`, [qz.id]);
      
      const hasTaken = quizzes_completed && quizzes_completed[qz.id];
      
      const processedQuestions = questions.map(q => {
        const is_multiselect = q.correct_option && q.correct_option.includes(',');
        const item = {
          id: q.id,
          question_text: q.question_text,
          question_type: q.question_type,
          option_a: q.option_a,
          option_b: q.option_b,
          option_c: q.option_c,
          option_d: q.option_d,
          is_multiselect: !!is_multiselect
        };
        // Always include correct_option if the user is an admin/assessor, or if viewing another user's cell, or if the target user has taken the quiz
        if (hasTaken || isStaffOrAdmin || req.user.id !== target_user_id) {
          item.correct_option = q.correct_option;
        }
        return item;
      });
      result.push({ ...qz, questions: processedQuestions });
    }
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/competency/:id/submit-quiz', authenticateToken, async (req, res) => {
  const { quiz_id, answers } = req.body;
  const user_id = req.user.id;
  try {
    const qz = await query(req.db, `SELECT q.* FROM quizzes q JOIN competency_quizzes cq ON q.id = cq.quiz_id WHERE q.id = ? AND cq.competency_id = ?`, [quiz_id, req.params.id]);
    if (qz.length === 0) return res.status(404).json({ error: "Quiz missing." });
    const quiz = qz[0];
    const questions = await query(req.db, `SELECT * FROM quiz_questions WHERE quiz_id = ?`, [quiz.id]);
    
    let correct = 0;
    for (let q of questions) {
      if (q.question_type === 'short_answer') {
        if ((answers[q.id] || '').toString().trim().toLowerCase() === (q.correct_option || '').toString().trim().toLowerCase()) correct++;
      } else {
        if (answers[q.id] === q.correct_option) correct++;
      }
    }
    const score = questions.length > 0 ? Math.round((correct / questions.length) * 100) : 0;
    const passed = score >= quiz.passing_score_percent;
  
    const check = await query(req.db, `SELECT id, quizzes_completed FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, req.params.id]);
    let quizzes_completed = {};
    if (check.length === 0) {
      quizzes_completed[quiz_id] = { passed, score, answers };
      await execute(req.db, `INSERT INTO staff_competency_progress (user_id, competency_id, current_status, quizzes_completed) VALUES (?, ?, 't', ?)`, [user_id, req.params.id, JSON.stringify(quizzes_completed)]);
    } else {
      try { 
        quizzes_completed = JSON.parse(check[0].quizzes_completed || '{}'); 
        while(typeof quizzes_completed === 'string') quizzes_completed = JSON.parse(quizzes_completed);
        if (!quizzes_completed || typeof quizzes_completed !== 'object' || Array.isArray(quizzes_completed)) quizzes_completed = {};
      } catch(e) {}
      
      quizzes_completed[quiz_id] = { passed, score, answers };
      await execute(req.db, `UPDATE staff_competency_progress SET quizzes_completed = ? WHERE user_id = ? AND competency_id = ?`, [JSON.stringify(quizzes_completed), user_id, req.params.id]);
    }
    
    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'QUIZ_ATTEMPT', ?, ?)`, [user_id, req.params.id, user_id, `Attempted quiz '${quiz.name}'. Score: ${score}%. Passed: ${passed}`]);
    await syncCompetencyInternal(req.db, user_id, req.user.username, parseInt(req.params.id, 10));
    res.json({ score, passed, passing_score: quiz.passing_score_percent });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/pre-assessment/submit', authenticateToken, async (req, res) => {
  const { competency_id, quiz_id, assigned_assessor_id, trainee_responses, submission_group_id } = req.body;
  const trainee_id = req.user.id;
  try {
    const assessorId = parseInt(assigned_assessor_id, 10) || 0;
    if (assessorId !== 0) {
      const check = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [assessorId, competency_id]);
      if (check.length === 0 || !['x', 'x+'].includes(check[0].current_status)) return res.status(400).json({ error: 'Selected assessor is not eligible.' });
    }

    const groupId = submission_group_id || `pa-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const existingGroup = await query(req.db, `SELECT attempt_number FROM pre_assessment_submissions WHERE trainee_id = ? AND competency_id = ? AND quiz_id = ? AND submission_group_id = ? LIMIT 1`, [trainee_id, competency_id, quiz_id, groupId]);
    let attemptNumber = 1;
    if (existingGroup.length > 0) {
      attemptNumber = existingGroup[0].attempt_number || 1;
    } else {
      const attemptRow = await query(req.db, `SELECT COALESCE(MAX(attempt_number), 0) as max_attempt FROM pre_assessment_submissions WHERE trainee_id = ? AND competency_id = ? AND quiz_id = ?`, [trainee_id, competency_id, quiz_id]);
      attemptNumber = (attemptRow[0]?.max_attempt || 0) + 1;
    }

    await execute(req.db, `INSERT INTO pre_assessment_submissions (trainee_id, competency_id, quiz_id, assigned_assessor_id, submission_group_id, attempt_number, trainee_responses) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [trainee_id, competency_id, quiz_id, assessorId, groupId, attemptNumber, JSON.stringify(trainee_responses || {})]);

    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'PRE_ASSESSMENT_SUBMITTED', ?, ?)`,
      [trainee_id, competency_id, trainee_id, assessorId === 0 ? `Submitted pre-assessment for quiz ID ${quiz_id} to all available assessors (attempt ${attemptNumber}, group ${groupId})` : `Submitted pre-assessment for quiz ID ${quiz_id} to assessor ID ${assessorId} (attempt ${attemptNumber}, group ${groupId})`]);

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/assessor/pre-assessment-queue', authenticateToken, async (req, res) => {
  try {
    const isAdmin = (req.user.is_admin || req.user.is_superuser) ? 1 : 0;
    const submissions = await query(
      req.db,
      `SELECT p.*, q.name as quiz_name, c.task_name, c.category 
       FROM pre_assessment_submissions p 
       JOIN quizzes q ON p.quiz_id = q.id 
       JOIN competencies c ON p.competency_id = c.id 
       WHERE p.status = 'Assessor_Pending'
         AND (
           p.assigned_assessor_id = ?
           OR p.assigned_assessor_id = 0
           OR p.assigned_assessor_id IS NULL
           OR (
             p.trainee_id != ?
             AND (
               ? = 1
               OR p.competency_id IN (
                 SELECT competency_id FROM staff_competency_progress 
                 WHERE user_id = ? AND current_status IN ('x', 'x+')
               )
             )
           )
         )
       ORDER BY p.created_at ASC`,
      [req.user.id, req.user.id, isAdmin, req.user.id]
    );
    const users = await query(sharedDb, `SELECT id, full_name FROM users`);
    const userMap = {}; users.forEach(u => userMap[u.id] = u.full_name);
    for (let sub of submissions) {
      sub.trainee_name = userMap[sub.trainee_id] || 'Unknown';
      sub.assessor_name = userMap[sub.assigned_assessor_id] || (sub.assigned_assessor_id === 0 || !sub.assigned_assessor_id ? 'Any eligible assessor' : 'Unknown');
      sub.questions = await query(req.db, `SELECT id, question_text FROM quiz_questions WHERE quiz_id = ?`, [sub.quiz_id]);
      try { sub.trainee_responses = JSON.parse(sub.trainee_responses || '{}'); } catch (e) { sub.trainee_responses = {}; }
    }
    res.json(submissions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/pre-assessment-submissions-files', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const submissions = await query(req.db, `SELECT p.id, p.trainee_id, p.quiz_id, p.competency_id, p.trainee_responses, p.created_at, q.name as quiz_name, c.task_name, c.category FROM pre_assessment_submissions p JOIN quizzes q ON p.quiz_id = q.id JOIN competencies c ON p.competency_id = c.id ORDER BY p.created_at DESC`);
    const users = await query(sharedDb, `SELECT id, full_name FROM users`);
    const userMap = {};
    users.forEach(u => userMap[u.id] = u.full_name);
    
    const results = [];
    for (let sub of submissions) {
      let responses = {};
      try {
        responses = typeof sub.trainee_responses === 'string' ? JSON.parse(sub.trainee_responses || '{}') : sub.trainee_responses;
      } catch (e) {}
      
      if (responses && responses._uploaded_file) {
        results.push({
          submission_id: sub.id,
          trainee_name: userMap[sub.trainee_id] || 'Unknown',
          quiz_name: sub.quiz_name,
          competency_name: `${sub.category} - ${sub.task_name}`,
          file_name: responses._uploaded_file.file_name,
          file_data: responses._uploaded_file.file_data,
          created_at: sub.created_at
        });
      }
    }
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/pre-assessment/review/:id', authenticateToken, async (req, res) => {
  const { assessor_responses, is_passed, assessor_overall_comment } = req.body;
  const submissionId = req.params.id;
  try {
    const submission = await query(req.db, `SELECT * FROM pre_assessment_submissions WHERE id = ?`, [submissionId]);
    if (submission.length === 0) return res.status(404).json({ error: 'Pre-assessment not found' });
    if (submission[0].assigned_assessor_id !== 0 && submission[0].assigned_assessor_id !== req.user.id && !req.user.is_superuser) return res.status(403).json({ error: 'Unauthorized' });

    if ((submission[0].assigned_assessor_id === 0 || submission[0].assigned_assessor_id === null) && !req.user.is_superuser) {
      const claimResult = await execute(req.db, `UPDATE pre_assessment_submissions SET assigned_assessor_id = ? WHERE id = ? AND status = 'Assessor_Pending' AND (assigned_assessor_id = 0 OR assigned_assessor_id IS NULL)`, [req.user.id, submissionId]);
      if (!claimResult || claimResult.changes === 0) return res.status(409).json({ error: 'This submission has already been claimed by another assessor.' });
      submission[0].assigned_assessor_id = req.user.id;
    }

    const status = is_passed === 1 ? 'Completed' : 'Needs_Retake';
    await execute(req.db, `UPDATE pre_assessment_submissions SET assessor_responses = ?, assessor_overall_comment = ?, is_passed = ?, status = ?, reviewed_by_assessor_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [JSON.stringify(assessor_responses || {}), assessor_overall_comment || null, is_passed, status, req.user.id, submissionId]);

    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'PRE_ASSESSMENT_REVIEWED', ?, ?)`,
      [submission[0].trainee_id, submission[0].competency_id, req.user.id, `Reviewed pre-assessment ID ${submissionId}. Status: ${status}`]);

    const trainee = await query(sharedDb, `SELECT username FROM users WHERE id = ?`, [submission[0].trainee_id]);
    if (trainee.length > 0) {
      await syncCompetencyInternal(req.db, submission[0].trainee_id, trainee[0].username, submission[0].competency_id);
    }

    res.json({ success: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/pre-assessment/summary/:user_id/:competency_id', authenticateToken, async (req, res) => {
  const { user_id, competency_id } = req.params;
  try {
    if (!(await isEligibleToViewUserCompetency(req.db, req.user, user_id, competency_id))) {
      return res.status(403).json({ error: 'Unauthorized to view pre-assessment summary for this competency' });
    }
    const submissions = await query(req.db, `SELECT p.*, q.name as quiz_name FROM pre_assessment_submissions p JOIN quizzes q ON p.quiz_id = q.id WHERE p.trainee_id = ? AND p.competency_id = ? ORDER BY p.created_at DESC`, [user_id, competency_id]);
    const users = await query(sharedDb, `SELECT id, full_name FROM users`);
    const userMap = {}; users.forEach(u => userMap[u.id] = u.full_name);
    for (let sub of submissions) {
      sub.questions = await query(req.db, `SELECT id, question_text FROM quiz_questions WHERE quiz_id = ?`, [sub.quiz_id]);
      const assessedById = sub.reviewed_by_assessor_id || sub.assigned_assessor_id;
      sub.assessor_name = userMap[assessedById] || (sub.status === 'Assessor_Pending' && sub.assigned_assessor_id === 0 ? 'Any eligible assessor' : 'Unknown');
      try { sub.trainee_responses = JSON.parse(sub.trainee_responses || '{}'); } catch (e) { sub.trainee_responses = {}; }
      try { sub.assessor_responses = JSON.parse(sub.assessor_responses || '{}'); } catch (e) { sub.assessor_responses = {}; }
    }
    res.json(submissions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/competency/:id/qatrack-evidence', authenticateToken, async (req, res) => {
  const competency_id = parseInt(req.params.id, 10);
  const target_user_id = req.query.user_id ? parseInt(req.query.user_id, 10) : req.user.id;
  
  try {
    if (!(await isEligibleToViewUserCompetency(req.db, req.user, target_user_id, competency_id))) {
      return res.status(403).json({ error: 'Unauthorized to view QA evidence for this competency' });
    }
    const compQuery = await query(req.db, `SELECT required_qatrack_count, qatrack_test_identifier, qatrack_requirements FROM competencies WHERE id = ?`, [competency_id]);
    if (compQuery.length === 0) return res.status(404).json({ error: 'Competency not found' });
    
    const comp = compQuery[0];
    let reqs = [];
    try { reqs = JSON.parse(comp.qatrack_requirements || '[]'); } catch(e) {}
    
    if (reqs.length === 0 && comp.required_qatrack_count > 0 && comp.qatrack_test_identifier) {
      reqs = [{ count: comp.required_qatrack_count, identifier: comp.qatrack_test_identifier }];
    }

    if (reqs.length === 0) {
      return res.json([]);
    }

    const userQuery = await query(sharedDb, `SELECT username FROM users WHERE id = ?`, [target_user_id]);
    if (userQuery.length === 0) return res.status(404).json({ error: 'User not found' });
    const target_username = userQuery[0].username;

    const allEvidence = [];

    for (const req of reqs) {
      const qaData = await fetchQATrackInstances(target_username, req.identifier);
      
      const sortedResults = (qaData.results || []).sort((a, b) => new Date(b.work_completed) - new Date(a.work_completed));
      const recentInstances = sortedResults.slice(0, req.count);
      const recentEvidence = [];
      const allDates = sortedResults.map(r => r.work_completed);
      
      for (const instance of recentInstances) {
        let reviewerName = 'System/Unknown';
        if (instance.reviewed_by) {
          if (!global.qaReviewerCache) global.qaReviewerCache = {};
          if (global.qaReviewerCache[instance.reviewed_by]) {
            reviewerName = global.qaReviewerCache[instance.reviewed_by];
          } else {
            try {
              const { apiToken } = await getQATrackConfig();
              const rRes = await fetch(instance.reviewed_by, {
                signal: AbortSignal.timeout(3000),
                headers: {
                  'Authorization': `Token ${apiToken}`,
                  'Accept': 'application/json'
                }
              });
              if (rRes.ok) {
                const rData = await rRes.json();
                reviewerName = rData.username || rData.first_name + ' ' + rData.last_name || instance.reviewed_by;
                global.qaReviewerCache[instance.reviewed_by] = reviewerName;
              }
            } catch (e) {}
          }
        }
        recentEvidence.push({
          date: instance.work_completed,
          reviewed_by: reviewerName,
          url: instance.site_url || instance.url
        });
      }

      allEvidence.push({
        identifier: req.identifier,
        required: req.count,
        found: qaData.count,
        evidence: recentEvidence,
        all_dates: allDates,
        all_records: sortedResults.map(r => ({
          work_started: r.work_started,
          work_completed: r.work_completed,
          date: r.work_completed
        }))
      });
    }

    res.json(allEvidence);
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/api/competency/:id/evaluations', authenticateToken, async (req, res) => {
  const competency_id = parseInt(req.params.id, 10);
  const user_id = req.query.user_id ? parseInt(req.query.user_id, 10) : req.user.id;
  try {
    if (!(await isEligibleToViewUserCompetency(req.db, req.user, user_id, competency_id))) {
      return res.status(403).json({ error: 'Unauthorized to view evaluations for this competency' });
    }
    const evaluations = await query(req.db, `SELECT * FROM self_evaluations WHERE user_id = ? AND competency_id = ? ORDER BY submission_date DESC`, [user_id, competency_id]);
    res.json(evaluations);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/competency/:id/evaluations', authenticateToken, async (req, res) => {
  const competency_id = parseInt(req.params.id, 10);
  const user_id = (req.body.user_id && (req.user.is_admin || req.user.is_superuser || req.user.id == req.body.user_id)) ? parseInt(req.body.user_id, 10) : parseInt(req.user.id, 10);
  const { evaluation_type, score_a, score_b, score_c } = req.body;

  const sA = parseInt(score_a, 10);
  const sB = parseInt(score_b, 10);
  const sC = parseInt(score_c, 10);

  if (!['pre', 'post'].includes(evaluation_type) || ![1,2,3,4,5].includes(sA) || ![1,2,3,4,5].includes(sB) || ![1,2,3,4,5].includes(sC)) {
    return res.status(400).json({ error: 'Invalid evaluation data provided.' });
  }
  try {
    await execute(req.db, `INSERT INTO self_evaluations (user_id, competency_id, evaluation_type, score_a, score_b, score_c) VALUES (?, ?, ?, ?, ?, ?)`, [user_id, competency_id, evaluation_type, sA, sB, sC]);
    try {
      await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'SELF_EVALUATION_SUBMITTED', ?, ?)`, [user_id, competency_id, user_id, `Submitted ${evaluation_type}-evaluation (scores: ${sA}, ${sB}, ${sC})`]);
    } catch(e) {}
    
    await syncCompetencyInternal(req.db, user_id, null, competency_id);

    res.json({ success: true, promotedToA: false });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/competency/:id/upload', authenticateToken, async (req, res) => {
  const competency_id = parseInt(req.params.id, 10);
  const user_id = req.user.id;
  const dbName = req.headers['x-database'] || 'QA';
  const { file_name, file_data } = req.body;
  if (!file_name || !file_data) return res.status(400).json({error: 'Missing file'});
  try {
    const uploadDir = path.join(__dirname, 'public', 'uploads', dbName, `competency_${competency_id}`, `user_${user_id}`);
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    const base64Data = file_data.replace(/^data:.*,/, '');
    const filePath = path.join(uploadDir, file_name);
    fs.writeFileSync(filePath, base64Data, 'base64');
    const webPath = `/uploads/${encodeURIComponent(dbName)}/competency_${competency_id}/user_${user_id}/${encodeURIComponent(file_name)}`;
    await execute(req.db, `DELETE FROM file_uploads WHERE user_id = ? AND competency_id = ? AND file_name = ?`, [user_id, competency_id, file_name]);
    await execute(req.db, `INSERT INTO file_uploads (user_id, competency_id, file_name, file_path) VALUES (?, ?, ?, ?)`, [user_id, competency_id, file_name, webPath]);
    try {
      await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'FILE_UPLOADED', ?, ?)`, [user_id, competency_id, user_id, `Uploaded file '${file_name}'`]);
    } catch(e) {}
    res.json({success: true});
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.get('/api/competency/:id/files', authenticateToken, async (req, res) => {
  const competency_id = parseInt(req.params.id, 10);
  const target_user_id = req.query.user_id ? parseInt(req.query.user_id, 10) : req.user.id;
  try {
    if (!(await isEligibleToViewUserCompetency(req.db, req.user, target_user_id, competency_id))) {
      return res.status(403).json({ error: 'Unauthorized to view files for this competency' });
    }
    const files = await query(req.db, `SELECT * FROM file_uploads WHERE user_id = ? AND competency_id = ? ORDER BY upload_date DESC`, [target_user_id, competency_id]);
    res.json(files);
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.delete('/api/competency/:comp_id/files/:file_id', authenticateToken, async (req, res) => {
  const comp_id = parseInt(req.params.comp_id, 10);
  const file_id = parseInt(req.params.file_id, 10);
  const user_id = req.query.user_id ? parseInt(req.query.user_id, 10) : req.user.id;
  try {
    const files = await query(req.db, `SELECT * FROM file_uploads WHERE id = ? AND competency_id = ? AND user_id = ?`, [file_id, comp_id, user_id]);
    if (files.length > 0) {
      const absolutePath = path.join(__dirname, 'public', decodeURIComponent(files[0].file_path));
      if (fs.existsSync(absolutePath)) fs.unlinkSync(absolutePath);
      await execute(req.db, `DELETE FROM file_uploads WHERE id = ?`, [file_id]);
    }
    res.json({success: true});
  } catch(e) { res.status(500).json({error: e.message}); }
});

// --- PATIENT PLANNING CASE LOGBOOK & ASSESSOR GATEWAY ---
app.get('/api/competencies/:id/eligible-assessors', authenticateToken, async (req, res) => {
  try {
    const progress = await query(req.db, `SELECT user_id FROM staff_competency_progress WHERE competency_id = ? AND current_status IN ('x', 'x+')`, [req.params.id]);
    if (progress.length === 0) return res.json([]);
    const userIds = progress.map(p => p.user_id);
    const placeholders = userIds.map(() => '?').join(',');
    const users = await query(sharedDb, `SELECT id, full_name, designation, is_admin, is_superuser FROM users WHERE is_active = 1 AND id IN (${placeholders})`, userIds);
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/planning-logs/submit', authenticateToken, async (req, res) => {
  const { competency_id, patient_reference, log_date, trainee_comments, assigned_assessor_id, is_draft } = req.body;
  const trainee_id = req.user.id;
  if (!competency_id || !patient_reference) return res.status(400).json({ error: "Missing required fields" });
  try {
    const status = is_draft ? 'Draft' : 'Pending_Review';
    let assessor_id = assigned_assessor_id || 0;
    if (!is_draft && !assessor_id) return res.status(400).json({ error: "Missing assessor" });
    
    if (!is_draft) {
      const check = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [assessor_id, competency_id]);
      if (check.length === 0 || !['x', 'x+'].includes(check[0].current_status)) return res.status(400).json({ error: "Selected assessor is not eligible for this competency." });
    }
    const result = await execute(req.db, `INSERT INTO patient_plan_logs (trainee_id, competency_id, patient_reference, log_date, trainee_comments, assigned_assessor_id, status) VALUES (?, ?, ?, ?, ?, ?, ?)`, [trainee_id, competency_id, patient_reference, log_date || null, trainee_comments || '', assessor_id, status]);
    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, ?, ?, ?)`, [trainee_id, competency_id, is_draft ? 'CASE_LOG_DRAFTED' : 'CASE_LOG_SUBMITTED', trainee_id, is_draft ? `Saved draft case log for patient ${patient_reference}` : `Submitted case log for patient ${patient_reference} to assessor ID ${assessor_id}`]);
    res.json({ success: true, id: result.lastID });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/planning-logs/:id', authenticateToken, async (req, res) => {
  const { patient_reference, log_date, trainee_comments, assigned_assessor_id, is_draft } = req.body;
  const trainee_id = req.user.id;
  const logId = req.params.id;
  try {
    const log = await query(req.db, `SELECT * FROM patient_plan_logs WHERE id = ? AND trainee_id = ?`, [logId, trainee_id]);
    if (log.length === 0) return res.status(404).json({ error: "Log not found" });
    if (!['Draft', 'Pending_Review', 'Needs_Amendment'].includes(log[0].status)) return res.status(400).json({ error: "Cannot edit an assessed log." });
    const status = is_draft ? 'Draft' : 'Pending_Review';
    let assessor_id = assigned_assessor_id || 0;
    if (!is_draft && !assessor_id) return res.status(400).json({ error: "Missing assessor" });
    if (!is_draft) {
      const check = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [assessor_id, log[0].competency_id]);
      if (check.length === 0 || !['x', 'x+'].includes(check[0].current_status)) return res.status(400).json({ error: "Selected assessor is not eligible for this competency." });
    }
    await execute(req.db, `UPDATE patient_plan_logs SET patient_reference = ?, log_date = ?, trainee_comments = ?, assigned_assessor_id = ?, status = ? WHERE id = ?`, [patient_reference, log_date || null, trainee_comments || '', assessor_id, status, logId]);
    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, ?, ?, ?)`, [trainee_id, log[0].competency_id, is_draft ? 'CASE_LOG_DRAFT_UPDATED' : 'CASE_LOG_SUBMITTED', trainee_id, is_draft ? `Updated draft case log ${patient_reference}` : `Submitted case log ${patient_reference} to assessor ID ${assessor_id}`]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/planning-logs/:id/reassign', authenticateToken, async (req, res) => {
  const { assigned_assessor_id, assessor_comments, handover_notes } = req.body;
  const newAssessorId = parseInt(assigned_assessor_id, 10);
  const logId = req.params.id;
  try {
    const logs = await query(req.db, `SELECT * FROM patient_plan_logs WHERE id = ?`, [logId]);
    if (logs.length === 0) return res.status(404).json({ error: "Log not found" });
    const log = logs[0];

    if (!newAssessorId) {
      return res.status(400).json({ error: "A valid new trainer must be selected." });
    }
    if (newAssessorId === log.trainee_id) {
      return res.status(400).json({ error: "Cannot reassign a case log to the trainee themselves." });
    }

    const isAdmin = req.user.is_admin || req.user.is_superuser;
    const isCurrentAssessor = log.assigned_assessor_id === req.user.id;
    let isEligibleTrainer = false;
    if (!isAdmin && !isCurrentAssessor) {
      const trainerCheck = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [req.user.id, log.competency_id]);
      isEligibleTrainer = trainerCheck.length > 0 && ['x', 'x+'].includes(trainerCheck[0].current_status);
    }

    if (!isAdmin && !isCurrentAssessor && !isEligibleTrainer) {
      return res.status(403).json({ error: "Unauthorized to reassign this case log." });
    }

    const targetCheck = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [newAssessorId, log.competency_id]);
    if (targetCheck.length === 0 || !['x', 'x+'].includes(targetCheck[0].current_status)) {
      return res.status(400).json({ error: "Selected trainer is not eligible to train this competency." });
    }

    const targetUser = await query(sharedDb, `SELECT full_name, username FROM users WHERE id = ?`, [newAssessorId]);
    const targetName = targetUser.length > 0 ? (targetUser[0].full_name || targetUser[0].username) : `ID ${newAssessorId}`;

    const prevTrainerUser = await query(sharedDb, `SELECT full_name, username FROM users WHERE id = ?`, [log.assigned_assessor_id]);
    const prevTrainerName = prevTrainerUser.length > 0 ? (prevTrainerUser[0].full_name || prevTrainerUser[0].username) : (req.user.full_name || req.user.username || `Trainer ID ${log.assigned_assessor_id}`);
    const currentUserName = req.user.full_name || req.user.username || `Trainer ID ${req.user.id}`;

    let finalComments = log.assessor_comments || '';
    const candidateComment = (assessor_comments || handover_notes || '').trim();
    if (candidateComment) {
      finalComments = updateAssessorCommentsTrail(finalComments, currentUserName, candidateComment, true, null);
    } else if (finalComments && !finalComments.includes('[')) {
      const now = new Date();
      const dateStr = now.toLocaleDateString('en-GB');
      const timeStr = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      finalComments = `[Saved by ${prevTrainerName} on ${dateStr}, ${timeStr}]:\n${finalComments.trim()}`;
    }

    await execute(req.db, `UPDATE patient_plan_logs SET assigned_assessor_id = ?, assessor_comments = ? WHERE id = ?`, [newAssessorId, finalComments || null, logId]);
    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'CASE_LOG_REASSIGNED', ?, ?)`, [
      log.trainee_id,
      log.competency_id,
      req.user.id,
      `Reassigned case log ${log.patient_reference || `ID ${logId}`} to ${targetName}`
    ]);

    res.json({ success: true, assigned_assessor_id: newAssessorId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/planning-logs/:id', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const isAdmin = req.user.is_admin || req.user.is_superuser;
  const logId = req.params.id;
  try {
    let log;
    if (isAdmin) {
      log = await query(req.db, `SELECT * FROM patient_plan_logs WHERE id = ?`, [logId]);
    } else {
      log = await query(req.db, `SELECT * FROM patient_plan_logs WHERE id = ? AND trainee_id = ?`, [logId, userId]);
    }
    if (log.length === 0) return res.status(404).json({ error: "Log not found" });
    if (!isAdmin && !['Draft', 'Pending_Review', 'Needs_Amendment'].includes(log[0].status)) {
      return res.status(400).json({ error: "Cannot delete an assessed log." });
    }
    await execute(req.db, `DELETE FROM patient_plan_logs WHERE id = ?`, [logId]);
    const auditNote = (isAdmin && log[0].trainee_id !== userId) 
      ? `Admin deleted case log ${log[0].patient_reference}`
      : `Deleted case log ${log[0].patient_reference}`;
    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'CASE_LOG_DELETED', ?, ?)`, [log[0].trainee_id, log[0].competency_id, userId, auditNote]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/my-planning-logs', authenticateToken, async (req, res) => {
  try {
    const logs = await query(req.db, `SELECT * FROM patient_plan_logs WHERE trainee_id = ? ORDER BY created_at DESC`, [req.user.id]);
    res.json(logs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/competency/:id/planning-logs', authenticateToken, async (req, res) => {
  const target_user_id = req.query.user_id ? parseInt(req.query.user_id, 10) : req.user.id;
  try {
    if (!(await isEligibleToViewUserCompetency(req.db, req.user, target_user_id, req.params.id))) {
      return res.status(403).json({ error: 'Unauthorized to view case logs for this competency' });
    }
    const logs = await query(req.db, `SELECT p.*, c.task_name, c.category FROM patient_plan_logs p JOIN competencies c ON p.competency_id = c.id WHERE p.trainee_id = ? AND p.competency_id = ? ORDER BY p.created_at DESC`, [target_user_id, req.params.id]);
    const users = await query(sharedDb, `SELECT id, full_name FROM users`);
    const userMap = {}; users.forEach(u => userMap[u.id] = u.full_name);
    logs.forEach(l => l.trainee_name = userMap[l.trainee_id] || 'Unknown');
    res.json(logs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/assessor/feedback-queue', authenticateToken, async (req, res) => {
  try {
    const logs = await query(
      req.db,
      `SELECT p.*, c.task_name, c.category 
       FROM patient_plan_logs p 
       JOIN competencies c ON p.competency_id = c.id 
       WHERE p.status = 'Pending_Review'
         AND (
           p.assigned_assessor_id = ?
           OR (
             p.trainee_id != ?
             AND p.competency_id IN (
               SELECT competency_id FROM staff_competency_progress 
               WHERE user_id = ? AND current_status IN ('x', 'x+')
             )
           )
         )
       ORDER BY p.created_at ASC`,
      [req.user.id, req.user.id, req.user.id]
    );
    const users = await query(sharedDb, `SELECT id, full_name FROM users`);
    const userMap = {}; users.forEach(u => userMap[u.id] = u.full_name);
    logs.forEach(l => {
      l.trainee_name = userMap[l.trainee_id] || 'Unknown';
      l.assigned_assessor_name = userMap[l.assigned_assessor_id] || 'Unassigned';
    });
    res.json(logs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

function updateAssessorCommentsTrail(existingText, trainerName, newContent, isDraft, score) {
  const dateStr = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const timeStr = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

  const regex = /\[(?:Draft by|Review by|Saved by|Completed by|Comment by)?\s*([^\]]+?)\s+on\s+([0-9\/\-:\s,apmAPM]+?)(?:\s*-\s*(?:Score|Supervision):[^\]]+)?\]:\n?/g;
  const entries = [];
  let match;
  let lastIndex = 0;
  let lastHeader = '';
  let lastTrainer = '';
  let lastDate = '';
  
  if (existingText) {
    while ((match = regex.exec(existingText)) !== null) {
      if (lastHeader) {
        const content = existingText.slice(lastIndex, match.index).trim();
        entries.push({ trainer: lastTrainer, date: lastDate, header: lastHeader, content });
      }
      lastHeader = match[0].trim();
      lastTrainer = match[1].trim();
      lastDate = match[2].trim();
      lastIndex = regex.lastIndex;
    }
    if (lastHeader) {
      const content = existingText.slice(lastIndex).trim();
      entries.push({ trainer: lastTrainer, date: lastDate, header: lastHeader, content });
    }
  }

  let myHeader = '';
  if (isDraft) {
    myHeader = `[Saved by ${trainerName} on ${dateStr}, ${timeStr}]:`;
  } else {
    const supervisionLabels = {
      1: '1. Observation',
      2: '2. Direct Supervision',
      3: '3. Indirect Supervision',
      4: '4. Independent Practice'
    };
    const levelText = supervisionLabels[score] || `Level ${score}`;
    myHeader = `[Completed by ${trainerName} on ${dateStr}, ${timeStr} - Supervision: ${levelText}]:`;
  }

  const cleanNewContent = (newContent || '').trim();

  // If the last entry in the trail was written by the same trainer, update that last block in place.
  // If the last entry was written by another trainer (or there are no prior entries), append a new block.
  const lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;
  const lastIsSameTrainer = lastEntry && lastEntry.trainer.toLowerCase() === trainerName.toLowerCase();

  let finalEntries = [];
  if (lastIsSameTrainer) {
    // Preserve all prior entries
    finalEntries = entries.slice(0, entries.length - 1);
    if (cleanNewContent) {
      finalEntries.push({ trainer: trainerName, header: myHeader, content: cleanNewContent });
    }
  } else {
    finalEntries = [...entries];
    if (cleanNewContent) {
      finalEntries.push({ trainer: trainerName, header: myHeader, content: cleanNewContent });
    }
  }

  const formattedBlocks = [];
  finalEntries.forEach(e => {
    if (e.content) {
      formattedBlocks.push(`${e.header}\n${e.content}`);
    }
  });

  return formattedBlocks.join('\n\n');
}

app.put('/api/planning-logs/review/:id', authenticateToken, async (req, res) => {
  const { score, assessor_comments, is_draft } = req.body;
  const logId = req.params.id;
  try {
    const log = await query(req.db, `SELECT * FROM patient_plan_logs WHERE id = ?`, [logId]);
    if (log.length === 0) return res.status(404).json({ error: "Log not found" });

    const trainerCheck = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [req.user.id, log[0].competency_id]);
    const isEligibleTrainer = trainerCheck.length > 0 && ['x', 'x+'].includes(trainerCheck[0].current_status);
    if (log[0].assigned_assessor_id !== req.user.id && !req.user.is_superuser && !isEligibleTrainer) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    const trainer = await query(sharedDb, `SELECT full_name, username FROM users WHERE id = ?`, [req.user.id]);
    const trainerName = (trainer.length > 0 && trainer[0].full_name) ? trainer[0].full_name : req.user.username;

    if (is_draft) {
      const finalComments = updateAssessorCommentsTrail(log[0].assessor_comments, trainerName, assessor_comments, true, null);

      await execute(req.db, `UPDATE patient_plan_logs SET assessor_comments = ?, assigned_assessor_id = ? WHERE id = ?`, [finalComments || null, req.user.id, logId]);
      await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'CASE_LOG_SAVED', ?, ?)`, [log[0].trainee_id, log[0].competency_id, req.user.id, `Saved feedback for case log ${log[0].patient_reference}`]);

      return res.json({ success: true, is_draft: true, status: log[0].status, assessor_comments: finalComments });
    } else {
      if (!score || score < 1 || score > 4) return res.status(400).json({ error: "Valid supervision level (1-4) is required to complete review." });
      const status = score >= 3 ? 'Completed' : 'Needs_Amendment';
      const finalComments = updateAssessorCommentsTrail(log[0].assessor_comments, trainerName, assessor_comments, false, score);
      const supervisionLabels = {
        1: '1. Observation',
        2: '2. Direct Supervision',
        3: '3. Indirect Supervision',
        4: '4. Independent Practice'
      };
      const levelText = supervisionLabels[score] || `Level ${score}`;

      await execute(req.db, `UPDATE patient_plan_logs SET score = ?, assessor_comments = ?, status = ?, assigned_assessor_id = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`, [score, finalComments || null, status, req.user.id, logId]);
      await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'CASE_LOG_COMPLETED', ?, ?)`, [log[0].trainee_id, log[0].competency_id, req.user.id, `Completed case log ${log[0].patient_reference}. Supervision: ${levelText}. Status: ${status}`]);

      const trainee = await query(sharedDb, `SELECT username FROM users WHERE id = ?`, [log[0].trainee_id]);
      if (trainee.length > 0) {
        await syncCompetencyInternal(req.db, log[0].trainee_id, trainee[0].username, log[0].competency_id);
      }

      return res.json({ success: true, status, assessor_comments: finalComments });
    }
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- STRUCTURED VIVA ASSESSMENTS ---
app.post('/api/viva/submit-self', authenticateToken, async (req, res) => {
  const { competency_id, quiz_id, assigned_assessor_id, trainee_answers } = req.body;
  const trainee_id = req.user.id;
  try {
    const check = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [assigned_assessor_id, competency_id]);
    if (check.length === 0 || !['x', 'x+'].includes(check[0].current_status)) return res.status(400).json({ error: "Selected assessor is not eligible." });
    
    const adminCheck = await query(sharedDb, `SELECT is_admin, is_superuser FROM users WHERE id = ?`, [assigned_assessor_id]);
    if (adminCheck.length === 0 || (!adminCheck[0].is_admin && !adminCheck[0].is_superuser)) {
        return res.status(400).json({ error: "Selected user is not an Assessor." });
    }

    await execute(req.db, `INSERT INTO viva_evaluations (trainee_id, competency_id, quiz_id, assigned_assessor_id, trainee_answers) VALUES (?, ?, ?, ?, ?)`, 
      [trainee_id, competency_id, quiz_id, assigned_assessor_id, JSON.stringify(trainee_answers)]);
      
    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'VIVA_SUBMITTED', ?, ?)`, 
      [trainee_id, competency_id, trainee_id, `Submitted Viva Self-Assessment for quiz ID ${quiz_id} to assessor ID ${assigned_assessor_id}`]);
      
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/assessor/viva-queue', authenticateToken, async (req, res) => {
  try {
    const isAdmin = (req.user.is_admin || req.user.is_superuser) ? 1 : 0;
    const vivas = await query(
      req.db,
      `SELECT v.*, q.name as quiz_name, c.task_name, c.category 
       FROM viva_evaluations v 
       JOIN quizzes q ON v.quiz_id = q.id 
       JOIN competencies c ON v.competency_id = c.id 
       WHERE v.status = 'Assessor_Pending'
         AND (
           v.assigned_assessor_id = ?
           OR (
             v.trainee_id != ?
             AND (
               ? = 1
               OR v.competency_id IN (
                 SELECT competency_id FROM staff_competency_progress 
                 WHERE user_id = ? AND current_status IN ('x', 'x+')
               )
             )
           )
         )
       ORDER BY v.created_at ASC`,
      [req.user.id, req.user.id, isAdmin, req.user.id]
    );
    const users = await query(sharedDb, `SELECT id, full_name FROM users`);
    const userMap = {}; users.forEach(u => userMap[u.id] = u.full_name);
    for (let v of vivas) {
      v.trainee_name = userMap[v.trainee_id] || 'Unknown';
      v.assigned_assessor_name = userMap[v.assigned_assessor_id] || (v.assigned_assessor_id === 0 ? 'Any eligible assessor' : 'Unassigned');
      v.questions = await query(req.db, `SELECT id, question_text FROM quiz_questions WHERE quiz_id = ?`, [v.quiz_id]);
    }
    res.json(vivas);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/viva/submit-review/:id', authenticateToken, async (req, res) => {
  const { assessor_answers, is_passed } = req.body;
  const vivaId = req.params.id;
  try {
    const viva = await query(req.db, `SELECT * FROM viva_evaluations WHERE id = ?`, [vivaId]);
    if (viva.length === 0) return res.status(404).json({ error: "Viva not found" });
    const trainerCheck = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [req.user.id, viva[0].competency_id]);
    const isEligibleTrainer = trainerCheck.length > 0 && ['x', 'x+'].includes(trainerCheck[0].current_status);
    if (viva[0].assigned_assessor_id !== req.user.id && !req.user.is_superuser && !req.user.is_admin && !isEligibleTrainer) {
      return res.status(403).json({ error: "Unauthorized" });
    }
    
    const status = is_passed === 1 ? 'Completed' : 'Needs_Retake';
    await execute(req.db, `UPDATE viva_evaluations SET assessor_answers = ?, is_passed = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, 
      [JSON.stringify(assessor_answers), is_passed, status, vivaId]);
      
    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'VIVA_REVIEWED', ?, ?)`, 
      [viva[0].trainee_id, viva[0].competency_id, req.user.id, `Reviewed Viva ID ${vivaId}. Status: ${status}`]);
      
    const trainee = await query(sharedDb, `SELECT username FROM users WHERE id = ?`, [viva[0].trainee_id]);
    if (trainee.length > 0) {
      await syncCompetencyInternal(req.db, viva[0].trainee_id, trainee[0].username, viva[0].competency_id);
    }
      
    res.json({ success: true, status });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/viva/summary/:user_id/:competency_id', authenticateToken, async (req, res) => {
  const { user_id, competency_id } = req.params;
  try {
    if (!(await isEligibleToViewUserCompetency(req.db, req.user, user_id, competency_id))) {
      return res.status(403).json({ error: 'Unauthorized to view viva evaluations for this competency' });
    }
    const evals = await query(req.db, `SELECT v.*, q.name as quiz_name FROM viva_evaluations v JOIN quizzes q ON v.quiz_id = q.id WHERE v.trainee_id = ? AND v.competency_id = ? ORDER BY v.created_at DESC`, [user_id, competency_id]);
    for (let ev of evals) {
      ev.questions = await query(req.db, `SELECT id, question_text FROM quiz_questions WHERE quiz_id = ?`, [ev.quiz_id]);
      try { ev.trainee_answers = JSON.parse(ev.trainee_answers || '{}'); } catch(e) { ev.trainee_answers = {}; }
      try { ev.assessor_answers = JSON.parse(ev.assessor_answers || '{}'); } catch(e) { ev.assessor_answers = {}; }
      ev.variance_analysis = ev.questions.map(q => {
        const tScore = parseInt(ev.trainee_answers[q.id], 10) || 0;
        const aScore = parseInt(ev.assessor_answers[q.id], 10) || 0;
        const variance = aScore - tScore;
        let flag = 'Calibrated Alignment';
        if (variance <= -3) flag = 'Imposter Alert';
        else if (variance >= 3) flag = 'Overconfidence Danger';
        return { question_id: q.id, question_text: q.question_text, trainee_score: tScore, assessor_score: aScore, variance, flag };
      });
    }
    res.json(evals);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- MILESTONE TRACKING & AUTOMATION ---
app.post('/api/competency/milestone', authenticateToken, async (req, res) => {
  const { competency_id, milestone, value, reading_id } = req.body;
  const user_id = req.user.id;
  
  try {
    const check = await query(req.db, `SELECT id, readings_completed FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    let readings_completed = [];
    if (check.length === 0) {
      if (milestone === 'reading' && value) readings_completed.push(reading_id);
      await execute(req.db, `INSERT INTO staff_competency_progress (user_id, competency_id, current_status, readings_completed) VALUES (?, ?, 't', ?)`, [user_id, competency_id, JSON.stringify(readings_completed)]);
    } else {
      try { 
        readings_completed = JSON.parse(check[0].readings_completed || '[]'); 
        while(typeof readings_completed === 'string') readings_completed = JSON.parse(readings_completed);
        if (!Array.isArray(readings_completed)) readings_completed = [];
      } catch(e) {}
      if (milestone === 'reading') {
        if (value && !readings_completed.includes(reading_id)) readings_completed.push(reading_id);
        else if (!value) readings_completed = readings_completed.filter(id => id !== reading_id);
        await execute(req.db, `UPDATE staff_competency_progress SET readings_completed = ? WHERE user_id = ? AND competency_id = ?`, [JSON.stringify(readings_completed), user_id, competency_id]);
        try {
          await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'PREREQUISITE_TOGGLED', ?, ?)`, [user_id, competency_id, user_id, `Toggled reading prerequisite '${reading_id}' to ${value ? 'completed' : 'incomplete'}`]);
        } catch(e) {}
      }
    }
    
    const syncResult = await syncCompetencyInternal(req.db, user_id, req.user.username, competency_id);
    res.json({ success: true, syncResult });
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.post('/api/competency/sync', authenticateToken, async (req, res) => {
  const { competency_id } = req.body;
  let user_id = req.user.id;
  let username = req.user.username; // Derived from JWT payload

  if (req.body.user_id && req.body.user_id !== req.user.id) {
    // Only administrators/assessors can sync other users
    if (req.user.is_admin || req.user.is_superuser) {
      user_id = parseInt(req.body.user_id, 10);
      const userQuery = await query(sharedDb, 'SELECT username FROM users WHERE id = ?', [user_id]);
      if (userQuery.length === 0) return res.status(404).json({ error: 'User not found' });
      username = userQuery[0].username;
    } else {
      return res.status(403).json({ error: 'Forbidden: Only assessors can sync other users.' });
    }
  }

  try {
    const result = await syncCompetencyInternal(req.db, user_id, username, competency_id);
    if (result.error) return res.status(404).json(result);
    return res.json(result);
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.post('/api/competency/request-assessment', authenticateToken, async (req, res) => {
  const competency_id = parseInt(req.body.competency_id, 10);
  const user_id = (req.body.user_id && (req.user.is_admin || req.user.is_superuser || req.user.id == req.body.user_id)) ? parseInt(req.body.user_id, 10) : parseInt(req.user.id, 10);
  try {
    const syncRes = await syncCompetencyInternal(req.db, user_id, null, competency_id);
    const progressCheck = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    const curStatus = progressCheck.length > 0 ? (progressCheck[0].current_status || 't').toLowerCase() : 't';
    
    if (['c', 'x'].includes(curStatus)) {
      return res.status(400).json({ error: 'Not eligible to request assessment: already signed off as competent.' });
    }
    if (curStatus === 'a') {
      return res.status(400).json({ error: 'Assessment has already been requested for this competency.' });
    }
    if (curStatus !== 'm') {
      const reasonMsg = (syncRes && syncRes.reason) ? `Cannot request assessment: ${syncRes.reason}` : 'Cannot request assessment: Trainee has not fulfilled all prerequisites.';
      return res.status(400).json({ error: reasonMsg });
    }

    await execute(req.db, `UPDATE staff_competency_progress SET current_status = 'a' WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, previous_status, new_status, notes) VALUES (?, ?, 'REQUESTED_ASSESSMENT', ?, 'm', 'a', 'User requested assessment')`, [user_id, competency_id, req.user.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/competency/revert-assessment', authenticateToken, async (req, res) => {
  const competency_id = parseInt(req.body.competency_id, 10);
  const user_id = (req.body.user_id && (req.user.is_admin || req.user.is_superuser || req.user.id == req.body.user_id)) ? parseInt(req.body.user_id, 10) : parseInt(req.user.id, 10);
  try {
    const progressCheck = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    const curStatus = progressCheck.length > 0 ? (progressCheck[0].current_status || '').toLowerCase() : '';
    if (curStatus === 'a') {
      await execute(req.db, `UPDATE staff_competency_progress SET current_status = 'm' WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
      await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, previous_status, new_status, notes) VALUES (?, ?, 'REVERTED_TO_M', ?, 'a', 'm', 'User manually reverted assessment request')`, [user_id, competency_id, req.user.id]);
      res.json({ success: true });
    } else {
      res.status(400).json({ error: 'Cannot revert from current status' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- RENEWAL MANAGEMENT ---
app.post('/api/competency/renew', authenticateToken, async (req, res) => {
  const { competency_id } = req.body;
  const user_id = req.user.id;
  try {
    const progressCheck = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    if (progressCheck.length > 0 && (progressCheck[0].current_status === 'm' || progressCheck[0].current_status === 'c' || progressCheck[0].current_status === 'x')) {
      await execute(req.db, `UPDATE staff_competency_progress SET date_reviewed = CURRENT_DATE, reviewer_id = ? WHERE user_id = ? AND competency_id = ?`, [user_id, user_id, competency_id]);
      await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, 'RENEWED', ?, 'User confirmed ongoing competence')`, [user_id, competency_id, user_id]);
      res.json({ success: true });
    } else {
      res.status(400).json({ error: 'Cannot renew: Not fully signed off.' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/competency/request-reassessment', authenticateToken, async (req, res) => {
  const { competency_id } = req.body;
  const user_id = req.user.id;
  try {
    const progressCheck = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    if (progressCheck.length > 0 && (progressCheck[0].current_status === 'm' || progressCheck[0].current_status === 'c' || progressCheck[0].current_status === 'x')) {
      const prev = progressCheck[0].current_status;
      await execute(req.db, `UPDATE staff_competency_progress SET current_status = 't', date_signed_off = NULL, assessor_id = NULL, signoff_comment = NULL, date_reviewed = NULL, reviewer_id = NULL WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
      await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, previous_status, new_status, notes) VALUES (?, ?, 'REQUESTED_REASSESSMENT', ?, ?, 't', 'User requested re-assessment')`, [user_id, competency_id, user_id, prev]);
      res.json({ success: true });
    } else {
      res.status(400).json({ error: 'Cannot request reassessment: Not fully signed off.' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- ASSESSOR SIGN-OFF ---
app.post('/api/competency/signoff', authenticateToken, async (req, res) => {
  const { trainee_id, competency_id, action_type, comment } = req.body; // action_type: 'm', 'c', or 'x'
  const assessor_id = req.user.id;

  try {
    const assessorCheck = await query(req.db, 
      `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`,
      [assessor_id, competency_id]
    );
    if (assessorCheck.length === 0 || assessorCheck[0].current_status !== 'x') {
      return res.status(403).json({ error: "Access Denied: Assessor lacks 'x' authorization for this task." });
    }

    const traineeCheck = await query(req.db, 
      `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`,
      [trainee_id, competency_id]
    );
    if (traineeCheck.length === 0 || traineeCheck[0].current_status !== 'a') {
      return res.status(400).json({ error: "Cannot sign off: Trainee has not fulfilled all prerequisites." });
    }

    let q = `UPDATE staff_competency_progress SET current_status = ?, date_signed_off = CURRENT_DATE, assessor_id = ?, date_reviewed = NULL, reviewer_id = NULL`;
    let params = [action_type, assessor_id];
    if (action_type === 'c' || action_type === 'x') {
      q += `, signoff_comment = ?`;
      params.push(comment || null);
    } else {
      q += `, signoff_comment = NULL`;
    }
    q += ` WHERE user_id = ? AND competency_id = ?`;
    params.push(trainee_id, competency_id);

    await execute(req.db, q, params);
    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, previous_status, new_status, notes) VALUES (?, ?, 'FINAL_SIGN_OFF', ?, 'a', ?, ?)`, [trainee_id, competency_id, assessor_id, action_type, `Signed off by assessor ID ${assessor_id}. Comment: ${comment || 'None'}`]);

    res.json({ success: true, message: "Competency signed off and audited successfully." });
  } catch (err) {
    res.status(500).json({ error: "Internal Server Error during sign-off execution." });
  }
});

app.get('/api/competency/:id/assessment-records', authenticateToken, async (req, res) => {
  const competencyId = parseInt(req.params.id, 10);
  const targetUserId = req.query.user_id ? parseInt(req.query.user_id, 10) : req.user.id;
  try {
    if (!req.user.is_admin && !req.user.is_superuser) {
      return res.status(403).json({ error: 'Access Denied: Only assessors can view assessment records.' });
    }
    const records = await query(
      req.db,
      `SELECT * FROM assessment_records WHERE trainee_id = ? AND competency_id = ? ORDER BY created_at DESC`,
      [targetUserId, competencyId]
    );
    const users = await query(sharedDb, `SELECT id, full_name FROM users`);
    const userMap = {};
    users.forEach(u => userMap[u.id] = u.full_name);
    records.forEach(r => {
      r.assessor_name = userMap[r.assessor_id] || 'Unknown Assessor';
      r.trainee_name = userMap[r.trainee_id] || 'Unknown Trainee';
    });
    res.json(records);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/competency/:id/assessment-record', authenticateToken, async (req, res) => {
  const competencyId = parseInt(req.params.id, 10);
  const { trainee_id, assessment_type, result, status_outcome, feedback, concession } = req.body;
  const assessor_id = req.user.id;

  if (!trainee_id || !competencyId) {
    return res.status(400).json({ error: 'Trainee ID and Competency ID are required.' });
  }

  if (parseInt(trainee_id, 10) === parseInt(req.user.id, 10)) {
    return res.status(403).json({ error: 'Assessors cannot record assessments on themselves.' });
  }

  const validTypes = ['c', 'x'];
  const validResults = ['Pass', 'Fail'];
  const validOutcomes = ['c', 'x', 'm', 't', 'a'];

  if (!validTypes.includes(assessment_type)) {
    return res.status(400).json({ error: "Invalid assessment type. Must be 'c' or 'x'." });
  }
  if (!validResults.includes(result)) {
    return res.status(400).json({ error: "Invalid result. Must be 'Pass' or 'Fail'." });
  }
  if (!validOutcomes.includes(status_outcome)) {
    return res.status(400).json({ error: "Invalid status outcome." });
  }

  if (result === 'Pass' && status_outcome !== assessment_type) {
    return res.status(400).json({ error: `Passing assessment must grant status '${assessment_type.toUpperCase()}'.` });
  }
  if (result === 'Fail' && !['t', 'm', 'a'].includes(status_outcome)) {
    return res.status(400).json({ error: "Unsuccessful assessment must result in status 'T', 'M', or 'A'." });
  }

  try {
    const isAssessor = await isEligibleAssessorForCompetency(req.db, req.user, competencyId);
    if (!isAssessor) {
      return res.status(403).json({ error: 'Access Denied: Requires Assessor privileges competent to train for this particular competency.' });
    }

    const finalConcession = (concession !== undefined && concession !== null) ? String(concession).trim() : null;

    // Insert record of assessment
    await execute(
      req.db,
      `INSERT INTO assessment_records (trainee_id, competency_id, assessor_id, assessment_type, result, status_outcome, feedback, concession) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [trainee_id, competencyId, assessor_id, assessment_type, result, status_outcome, feedback || '', finalConcession]
    );

    // Update staff_competency_progress
    const progressCheck = await query(req.db, `SELECT current_status, signoff_comment FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [trainee_id, competencyId]);
    const previousStatus = progressCheck.length > 0 ? progressCheck[0].current_status : 't';
    const existingComment = progressCheck.length > 0 ? progressCheck[0].signoff_comment : null;
    const finalComment = (concession !== undefined) ? (concession ? concession.trim() : null) : existingComment;

    await ensureDbColumns(req.db);

    const runProgressWrite = async () => {
      if (progressCheck.length === 0) {
        if (['c', 'x'].includes(status_outcome)) {
          await execute(
            req.db,
            `INSERT INTO staff_competency_progress (user_id, competency_id, current_status, date_signed_off, assessor_id, signoff_comment, is_admin_override) VALUES (?, ?, ?, CURRENT_DATE, ?, ?, 0)`,
            [trainee_id, competencyId, status_outcome, assessor_id, finalComment]
          );
        } else {
          await execute(
            req.db,
            `INSERT INTO staff_competency_progress (user_id, competency_id, current_status, assessor_id, signoff_comment) VALUES (?, ?, ?, ?, ?)`,
            [trainee_id, competencyId, status_outcome, assessor_id, finalComment]
          );
        }
      } else {
        if (['c', 'x'].includes(status_outcome)) {
          await execute(
            req.db,
            `UPDATE staff_competency_progress SET current_status = ?, date_signed_off = CURRENT_DATE, assessor_id = ?, signoff_comment = ?, is_admin_override = 0, date_reviewed = NULL, reviewer_id = NULL WHERE user_id = ? AND competency_id = ?`,
            [status_outcome, assessor_id, finalComment, trainee_id, competencyId]
          );
        } else {
          await execute(
            req.db,
            `UPDATE staff_competency_progress SET current_status = ?, date_signed_off = NULL, assessor_id = ?, signoff_comment = ?, date_reviewed = NULL, reviewer_id = NULL WHERE user_id = ? AND competency_id = ?`,
            [status_outcome, assessor_id, finalComment, trainee_id, competencyId]
          );
        }
      }
    };

    try {
      await runProgressWrite();
    } catch (pwErr) {
      if (pwErr.message && pwErr.message.includes('is_admin_override')) {
        await execute(req.db, "ALTER TABLE staff_competency_progress ADD COLUMN is_admin_override INTEGER DEFAULT 0");
        await runProgressWrite();
      } else {
        throw pwErr;
      }
    }

    // Audit log
    const commentSummary = finalComment ? ` | Concession: "${finalComment}"` : '';
    const auditNotes = `Record of Assessment: Result=${result}, Target=${assessment_type.toUpperCase()}, Outcome=${status_outcome.toUpperCase()}${commentSummary}${feedback ? ` | Feedback: "${feedback}"` : ''}`;
    await execute(
      req.db,
      `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, previous_status, new_status, notes) VALUES (?, ?, 'RECORD_OF_ASSESSMENT', ?, ?, ?, ?)`,
      [trainee_id, competencyId, assessor_id, previousStatus, status_outcome, auditNotes]
    );

    res.json({
      success: true,
      message: `Record of assessment saved successfully. Status updated to '${status_outcome.toUpperCase()}'.`,
      status: status_outcome
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/progress/admin-force-status', authenticateToken, async (req, res) => {
  const user_id = parseInt(req.body.user_id, 10);
  const competency_id = parseInt(req.body.competency_id, 10);
  const { status, signoff_comment, date_override } = req.body;
  const admin_id = req.user.id;

  if (!['t', 'm', 'a', 'c', 'x'].includes(status)) {
    return res.status(400).json({ error: "Invalid status" });
  }

  try {
    if (!req.user || !req.user.is_superuser) {
      return res.status(403).json({ error: "Access Denied: Requires Admin privileges." });
    }

    const progressCheck = await query(req.db, `SELECT current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    const previousStatus = progressCheck.length > 0 ? progressCheck[0].current_status : 't';
    
    await ensureDbColumns(req.db);

    const runForceWrite = async () => {
      if (progressCheck.length === 0) {
        const dateExpr = date_override ? '?' : 'CURRENT_DATE';
        const q = `INSERT INTO staff_competency_progress (user_id, competency_id, current_status${(status === 'c' || status === 'x') ? ', date_signed_off, assessor_id, signoff_comment, is_admin_override' : ''}) VALUES (?, ?, ?${(status === 'c' || status === 'x') ? `, ${dateExpr}, ?, ?, 1` : ''})`;
        const params = [user_id, competency_id, status];
        if (status === 'c' || status === 'x') {
          if (date_override) params.push(date_override);
          params.push(admin_id, signoff_comment || null);
        }
        await execute(req.db, q, params);
      } else {
        let q = `UPDATE staff_competency_progress SET current_status = ?`;
        let params = [status];
        if (status === 't' || status === 'm' || status === 'a') {
          q += `, date_signed_off = NULL, assessor_id = NULL, signoff_comment = NULL, date_reviewed = NULL, reviewer_id = NULL, is_admin_override = 0`;
        } else if ((status === 'c' || status === 'x') && (previousStatus === 't' || previousStatus === 'm' || previousStatus === 'a')) {
          const dateExpr = date_override ? '?' : 'CURRENT_DATE';
          q += `, date_signed_off = ${dateExpr}, assessor_id = ?, signoff_comment = ?, date_reviewed = NULL, reviewer_id = NULL, is_admin_override = 1`;
          if (date_override) params.push(date_override);
          params.push(admin_id, signoff_comment || null);
        } else if (status === 'c' || status === 'x') {
          q += `, signoff_comment = ?, is_admin_override = 1`;
          params.push(signoff_comment || null);
          if (date_override) {
            q += `, date_signed_off = ?, date_reviewed = NULL, reviewer_id = NULL`;
            params.push(date_override);
          }
        }
        q += ` WHERE user_id = ? AND competency_id = ?`;
        params.push(user_id, competency_id);
        
        await execute(req.db, q, params);
      }
    };

    try {
      await runForceWrite();
    } catch (fwErr) {
      if (fwErr.message && fwErr.message.includes('is_admin_override')) {
        await execute(req.db, "ALTER TABLE staff_competency_progress ADD COLUMN is_admin_override INTEGER DEFAULT 0");
        await runForceWrite();
      } else {
        throw fwErr;
      }
    }
    
    const actionType = 'ADMIN_FORCE_STATUS';
    const auditNotes = `Admin forced status change to '${status}'`;

    await execute(req.db, 
      `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, previous_status, new_status, notes) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [user_id, competency_id, actionType, admin_id, previousStatus, status, auditNotes]
    );
    res.json({ success: true, message: "Status successfully updated." });
  } catch (err) {
    res.status(500).json({ error: "Internal Server Error during status force." });
  }
});

app.post('/api/progress/admin-update', authenticateToken, async (req, res) => {
  const user_id = parseInt(req.body.user_id, 10);
  const competency_id = parseInt(req.body.competency_id, 10);
  const { readings_completed } = req.body;
  const admin_id = req.user.id;

  try {
    if (!(await isEligibleAssessorForUserCompetency(req.db, req.user, user_id, competency_id))) {
      return res.status(403).json({ error: "Access Denied: Requires Assessor privileges." });
    }

    const rcStr = JSON.stringify(readings_completed || []);
    const check = await query(req.db, `SELECT id FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    if (check.length === 0) {
      await execute(req.db, `INSERT INTO staff_competency_progress (user_id, competency_id, current_status, readings_completed) VALUES (?, ?, 't', ?)`, 
        [user_id, competency_id, rcStr]);
    } else {
      await execute(req.db, `UPDATE staff_competency_progress SET readings_completed = ? WHERE user_id = ? AND competency_id = ?`, 
        [rcStr, user_id, competency_id]);
    }
    const isAssessor = !req.user.is_admin && !req.user.is_superuser;
    const actionType = isAssessor ? 'ASSESSOR_OVERRIDE' : 'ADMIN_OVERRIDE';
    const auditNotes = isAssessor ? 'Assessor updated prerequisites manually' : 'Admin updated prerequisites manually';

    await execute(req.db, 
      `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, ?, ?, ?)`,
      [user_id, competency_id, actionType, admin_id, auditNotes]
    );
    await syncCompetencyInternal(req.db, user_id, null, competency_id);
    res.json({ success: true, message: "Progress updated manually." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/progress/admin-reset-quiz', authenticateToken, async (req, res) => {
  const user_id = parseInt(req.body.user_id, 10);
  const competency_id = parseInt(req.body.competency_id, 10);
  const { quiz_id } = req.body;
  const admin_id = req.user.id;
  try {
    if (!(await isEligibleAssessorForUserCompetency(req.db, req.user, user_id, competency_id))) {
      return res.status(403).json({ error: "Access Denied: Requires Assessor privileges." });
    }

    if (quiz_id) {
      await execute(req.db, `DELETE FROM viva_evaluations WHERE trainee_id = ? AND competency_id = ? AND quiz_id = ?`, [user_id, competency_id, quiz_id]);
      await execute(req.db, `DELETE FROM pre_assessment_submissions WHERE trainee_id = ? AND competency_id = ? AND quiz_id = ?`, [user_id, competency_id, quiz_id]);
    } else {
      await execute(req.db, `DELETE FROM viva_evaluations WHERE trainee_id = ? AND competency_id = ?`, [user_id, competency_id]);
      await execute(req.db, `DELETE FROM pre_assessment_submissions WHERE trainee_id = ? AND competency_id = ?`, [user_id, competency_id]);
    }

    const check = await query(req.db, `SELECT id, current_status, quizzes_completed FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    if (check.length > 0) {
      let qc = {};
      try { 
        qc = JSON.parse(check[0].quizzes_completed || '{}'); 
        while(typeof qc === 'string') qc = JSON.parse(qc);
        if (!qc || typeof qc !== 'object' || Array.isArray(qc)) qc = {};
      } catch(e) {}
      if (quiz_id) {
        delete qc[quiz_id];
      } else {
        qc = {};
      }
      
      let new_status = check[0].current_status;
      if (['m', 'a', 'c', 'x'].includes(new_status)) {
        new_status = 't';
        await execute(req.db, `UPDATE staff_competency_progress SET quizzes_completed = ?, current_status = ?, date_signed_off = NULL, assessor_id = NULL, signoff_comment = NULL, date_reviewed = NULL, reviewer_id = NULL WHERE user_id = ? AND competency_id = ?`, [JSON.stringify(qc), new_status, user_id, competency_id]);
      } else {
        await execute(req.db, `UPDATE staff_competency_progress SET quizzes_completed = ? WHERE user_id = ? AND competency_id = ?`, [JSON.stringify(qc), user_id, competency_id]);
      }
    }
    const isAssessor = !req.user.is_admin && !req.user.is_superuser;
    const actionType = isAssessor ? 'ASSESSOR_QUIZ_RESET' : 'ADMIN_QUIZ_RESET';
    const auditNotes = isAssessor ? 'Assessor reset quiz progress' : 'Admin reset quiz progress';

    await execute(req.db, 
      `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, ?, ?, ?)`,
      [user_id, competency_id, actionType, admin_id, auditNotes]
    );
    await syncCompetencyInternal(req.db, user_id, null, competency_id);
    res.json({ success: true, message: "Quiz progress reset." });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/progress/admin-pass-quiz', authenticateToken, async (req, res) => {
  const user_id = parseInt(req.body.user_id, 10);
  const competency_id = parseInt(req.body.competency_id, 10);
  const { quiz_id } = req.body;
  const admin_id = req.user.id;
  try {
    if (!(await isEligibleAssessorForUserCompetency(req.db, req.user, user_id, competency_id))) {
      return res.status(403).json({ error: "Access Denied: Requires Assessor privileges." });
    }

    const check = await query(req.db, `SELECT id, current_status, quizzes_completed FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    let qc = {};
    if (check.length > 0) {
      try { 
        qc = JSON.parse(check[0].quizzes_completed || '{}'); 
        while(typeof qc === 'string') qc = JSON.parse(qc);
        if (!qc || typeof qc !== 'object' || Array.isArray(qc)) qc = {};
      } catch(e) {}
    }
    qc[quiz_id] = { passed: true, score: 100, answers: {} };
    if (check.length === 0) {
      await execute(req.db, `INSERT INTO staff_competency_progress (user_id, competency_id, current_status, quizzes_completed) VALUES (?, ?, 't', ?)`, [user_id, competency_id, JSON.stringify(qc)]);
    } else {
      await execute(req.db, `UPDATE staff_competency_progress SET quizzes_completed = ? WHERE user_id = ? AND competency_id = ?`, [JSON.stringify(qc), user_id, competency_id]);
    }
    const isAssessor = !req.user.is_admin && !req.user.is_superuser;
    const actionType = isAssessor ? 'ASSESSOR_QUIZ_PASS' : 'ADMIN_QUIZ_PASS';
    const auditNotes = isAssessor ? 'Assessor forced quiz as passed' : 'Admin forced quiz as passed';

    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, ?, ?, ?)`, [user_id, competency_id, actionType, admin_id, auditNotes]);
    await syncCompetencyInternal(req.db, user_id, null, competency_id);
    res.json({ success: true, message: "Quiz marked as passed." });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/progress/admin-pass-eval', authenticateToken, async (req, res) => {
  const user_id = parseInt(req.body.user_id, 10);
  const competency_id = parseInt(req.body.competency_id, 10);
  const { eval_type } = req.body;
  const admin_id = req.user.id;
  try {
    if (!(await isEligibleAssessorForUserCompetency(req.db, req.user, user_id, competency_id))) {
      return res.status(403).json({ error: "Access Denied: Requires Assessor privileges." });
    }

    await execute(req.db, `DELETE FROM self_evaluations WHERE user_id = ? AND competency_id = ? AND evaluation_type = ?`, [user_id, competency_id, eval_type]);
    await execute(req.db, `INSERT INTO self_evaluations (user_id, competency_id, evaluation_type, score_a, score_b, score_c) VALUES (?, ?, ?, 5, 5, 5)`, [user_id, competency_id, eval_type]);
    const isAssessor = !req.user.is_admin && !req.user.is_superuser;
    const actionType = isAssessor ? 'ASSESSOR_EVAL_PASS' : 'ADMIN_EVAL_PASS';
    const auditNotes = isAssessor ? `Assessor forced ${eval_type}-training evaluation as passed` : `Admin forced ${eval_type}-training evaluation as passed`;

    await execute(req.db, `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, ?, ?, ?)`, [user_id, competency_id, actionType, admin_id, auditNotes]);
    await syncCompetencyInternal(req.db, user_id, null, competency_id);
    res.json({ success: true, message: "Evaluation marked as completed." });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/progress/admin-reset-eval', authenticateToken, async (req, res) => {
  const user_id = parseInt(req.body.user_id, 10);
  const competency_id = parseInt(req.body.competency_id, 10);
  const { eval_type } = req.body;
  const admin_id = req.user.id;
  try {
    if (!(await isEligibleAssessorForUserCompetency(req.db, req.user, user_id, competency_id))) {
      return res.status(403).json({ error: "Access Denied: Requires Assessor privileges." });
    }

    const check = await query(req.db, `SELECT id, current_status FROM staff_competency_progress WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    
    if (eval_type === 'pre') {
      await execute(req.db, `DELETE FROM self_evaluations WHERE user_id = ? AND competency_id = ?`, [user_id, competency_id]);
    } else {
      await execute(req.db, `DELETE FROM self_evaluations WHERE user_id = ? AND competency_id = ? AND evaluation_type = 'post'`, [user_id, competency_id]);
    }
    
    if (check.length > 0) {
      let current_status = check[0].current_status;
      let new_status = current_status;
      
      if (eval_type === 'pre') {
        if (['m', 'a', 'c', 'x'].includes(current_status)) new_status = 't';
      } else if (eval_type === 'post') {
        if (['a', 'c', 'x'].includes(current_status)) new_status = 'm';
      }
      
      if (new_status !== current_status) {
        let q = `UPDATE staff_competency_progress SET current_status = ?`;
        if (new_status === 't' || new_status === 'm' || new_status === 'a') {
          q += `, date_signed_off = NULL, assessor_id = NULL, signoff_comment = NULL, date_reviewed = NULL, reviewer_id = NULL`;
        }
        q += ` WHERE user_id = ? AND competency_id = ?`;
        await execute(req.db, q, [new_status, user_id, competency_id]);
      }
    }

    const isAssessor = !req.user.is_admin && !req.user.is_superuser;
    const actionType = isAssessor ? 'ASSESSOR_EVAL_RESET' : 'ADMIN_EVAL_RESET';
    const auditNotes = isAssessor ? `Assessor reset ${eval_type}-training evaluation` : `Admin reset ${eval_type}-training evaluation`;

    await execute(req.db, 
      `INSERT INTO competency_audit_log (target_user_id, competency_id, action_type, actioned_by_id, notes) VALUES (?, ?, ?, ?, ?)`,
      [user_id, competency_id, actionType, admin_id, auditNotes]
    );
    await syncCompetencyInternal(req.db, user_id, null, competency_id);
    res.json({ success: true, message: "Evaluation reset." });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- AUDIT LOG ADMIN ENDPOINT ---
app.get('/api/admin/audit-logs', authenticateToken, requireSuperuser, async (req, res) => {
  const limit = req.query.limit ? parseInt(req.query.limit, 10) : 200;
  try {
    const logs = await query(req.db, `SELECT a.*, c.task_name FROM competency_audit_log a LEFT JOIN competencies c ON a.competency_id = c.id ORDER BY a.timestamp DESC LIMIT ?`, [limit]);
    const users = await query(sharedDb, `SELECT id, full_name FROM users`);
    const userMap = {}; users.forEach(u => userMap[u.id] = u.full_name);
    logs.forEach(l => {
      l.target_user_name = userMap[l.target_user_id] || 'Unknown';
      l.actioned_by_name = userMap[l.actioned_by_id] || 'Unknown';
    });
    res.json(logs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- STATISTICS ---
app.get('/api/admin/competency/:id/records-summary', authenticateToken, requireAdmin, async (req, res) => {
  const competencyId = parseInt(req.params.id, 10);
  try {
    const compResult = await query(req.db, 'SELECT * FROM competencies WHERE id = ?', [competencyId]);
    if (compResult.length === 0) return res.status(404).json({ error: 'Competency not found' });
    const competency = compResult[0];

    // Parse requirements
    let qatrackReqs = [];
    try { qatrackReqs = JSON.parse(competency.qatrack_requirements || '[]'); } catch(e) {}
    if (qatrackReqs.length === 0 && competency.required_qatrack_count > 0 && competency.qatrack_test_identifier) {
      qatrackReqs = [{ count: competency.required_qatrack_count, identifier: competency.qatrack_test_identifier }];
    }

    // Get active users for the current database
    const dbName = req.headers['x-database'] || 'QA';
    const sections = await getSections();
    const currentSection = sections.find(s => s.name === dbName);
    const sectionLeaderboardType = currentSection?.leaderboardType || (dbName === 'QA' ? 'qa' : 'logbook');
    const compLeaderboardType = (competency.leaderboard_type && competency.leaderboard_type !== 'default') ? competency.leaderboard_type : sectionLeaderboardType;

    const hasCaseLogs = compLeaderboardType === 'logbook';
    const hasQATrack = compLeaderboardType === 'qa';

    const allUsers = await query(sharedDb, 'SELECT id, username, full_name, designation, active_in FROM users WHERE is_active = 1');
    const activeUsers = allUsers.filter(u => {
      let activeIn = [];
      try { activeIn = JSON.parse(u.active_in || '[]'); } catch(e){}
      return activeIn.includes(dbName);
    });

    // Check if competency is applicable to each user
    const competencyGroups = await query(req.db, 'SELECT group_name FROM competency_groups WHERE competency_id = ?', [competencyId]);
    const targetGroups = competencyGroups.map(cg => cg.group_name);
    let targetUsers = [];
    try { targetUsers = JSON.parse(competency.target_users || '[]'); } catch(e) {}

    const applicableUsers = activeUsers.filter(u => {
      return targetGroups.includes(u.designation) || targetUsers.includes(u.id);
    });

    // Get QATrack counts and timings from progress
    const progressRows = await query(req.db, 'SELECT user_id, qatrack_records_detail, qatrack_timings, current_status, readings_completed, quizzes_completed, date_started, date_signed_off, date_reviewed FROM staff_competency_progress WHERE competency_id = ?', [competencyId]);
    const progressMap = {};
    const statusMap = {};
    const timingsMap = {};
    progressRows.forEach(row => {
      let detail = {};
      try { detail = JSON.parse(row.qatrack_records_detail || '{}'); } catch(e) {}
      let timings = [];
      try { timings = JSON.parse(row.qatrack_timings || '[]'); if (!Array.isArray(timings)) timings = []; } catch(e) {}
      progressMap[row.user_id] = { ...row, qatrack_records_detail: detail, qatrack_timings: timings };
      statusMap[row.user_id] = row.current_status;
      timingsMap[row.user_id] = timings;
    });

    // Prerequisite competencies map if needed
    let allProgressMap = {};
    if (competency.requires_prerequisite_competencies) {
      const allProg = await query(req.db, 'SELECT user_id, competency_id, current_status FROM staff_competency_progress');
      allProg.forEach(r => { allProgressMap[`${r.user_id}_${r.competency_id}`] = r.current_status; });
    }

    const competencyQuizzes = await query(req.db, 'SELECT quiz_id FROM competency_quizzes WHERE competency_id = ?', [competencyId]);
    const quizzesByComp = { [competencyId]: competencyQuizzes.map(q => q.quiz_id) };
    const defaultStatus = computeDefaultStatus(competency, quizzesByComp);

    // Self evaluations
    const selfEvals = await query(req.db, 'SELECT user_id, evaluation_type, submission_date FROM self_evaluations WHERE competency_id = ?', [competencyId]);
    const selfEvalsByUser = {};
    selfEvals.forEach(e => {
      if (!selfEvalsByUser[e.user_id]) selfEvalsByUser[e.user_id] = [];
      selfEvalsByUser[e.user_id].push(e);
    });

    // Assessment records
    const assessRecords = await query(req.db, 'SELECT trainee_id, created_at FROM assessment_records WHERE competency_id = ?', [competencyId]);
    const assessRecordsByUser = {};
    assessRecords.forEach(a => {
      if (!assessRecordsByUser[a.trainee_id]) assessRecordsByUser[a.trainee_id] = [];
      assessRecordsByUser[a.trainee_id].push(a);
    });

    // Audit logs
    let auditLogs = [];
    try {
      auditLogs = await query(req.db, 'SELECT target_user_id, timestamp FROM competency_audit_log WHERE competency_id = ?', [competencyId]);
    } catch(e) {}
    const auditLogsByUser = {};
    auditLogs.forEach(a => {
      if (a.target_user_id) {
        if (!auditLogsByUser[a.target_user_id]) auditLogsByUser[a.target_user_id] = [];
        auditLogsByUser[a.target_user_id].push(a);
      }
    });

    // File uploads
    let fileUploads = [];
    try {
      fileUploads = await query(req.db, 'SELECT user_id, upload_date FROM file_uploads WHERE competency_id = ?', [competencyId]);
    } catch(e) {}
    const fileUploadsByUser = {};
    fileUploads.forEach(f => {
      if (!fileUploadsByUser[f.user_id]) fileUploadsByUser[f.user_id] = [];
      fileUploadsByUser[f.user_id].push(f);
    });

    // QA timings
    let qaTimingsRows = [];
    try {
      qaTimingsRows = await query(req.db, 'SELECT id, user_id, work_completed, work_started, duration_minutes, date, created_at FROM qatrack_timings WHERE competency_id = ?', [competencyId]);
    } catch(e) {}
    const qaTimingsByUser = {};
    qaTimingsRows.forEach(q => {
      if (!qaTimingsByUser[q.user_id]) qaTimingsByUser[q.user_id] = [];
      qaTimingsByUser[q.user_id].push(q);
    });

    // Get case log counts and detailed records
    const caseLogRows = await query(req.db, 'SELECT trainee_id, COUNT(*) as total_logs, SUM(CASE WHEN status = \'Completed\' THEN 1 ELSE 0 END) as approved_logs FROM patient_plan_logs WHERE competency_id = ? GROUP BY trainee_id', [competencyId]);
    const caseLogMap = {};
    caseLogRows.forEach(row => {
      caseLogMap[row.trainee_id] = {
        total: row.total_logs || 0,
        approved: row.approved_logs || 0
      };
    });

    const completedCaseLogs = await query(req.db, 'SELECT id, trainee_id, status, created_at, reviewed_at, log_date, patient_reference FROM patient_plan_logs WHERE competency_id = ? AND status = \'Completed\'', [competencyId]);
    const caseLogsDetailMap = {};
    completedCaseLogs.forEach(row => {
      if (!caseLogsDetailMap[row.trainee_id]) caseLogsDetailMap[row.trainee_id] = [];
      caseLogsDetailMap[row.trainee_id].push(row);
    });

    // Build rich summary list
    const summary = applicableUsers.map(user => {
      const p = progressMap[user.id] || null;
      const statusRaw = (p?.current_status || defaultStatus || 't').toLowerCase();
      const qaDetail = p?.qatrack_records_detail || {};

      let compPrereqTotal = 0;
      let compPrereqCompleted = 0;

      // Reading prerequisites
      let readingPrereqs = [];
      try { readingPrereqs = JSON.parse(competency.reading_prerequisites || '[]'); } catch(e) {}
      if (Array.isArray(readingPrereqs) && readingPrereqs.length > 0) {
        compPrereqTotal += readingPrereqs.length;
        let completedReadings = [];
        try { completedReadings = JSON.parse(p?.readings_completed || '[]'); } catch(e) {}
        const completedSet = new Set((completedReadings || []).map(String));
        readingPrereqs.forEach(r => {
          if (completedSet.has(String(r.id))) compPrereqCompleted++;
        });
      }

      // Quiz prerequisites
      if (competency.requires_quiz && quizzesByComp[competencyId] && quizzesByComp[competencyId].length > 0) {
        const qList = quizzesByComp[competencyId];
        compPrereqTotal += qList.length;
        let completedQuizzes = {};
        try { completedQuizzes = JSON.parse(p?.quizzes_completed || '{}'); } catch(e) {}
        qList.forEach(qId => {
          const qRecord = completedQuizzes[qId] || completedQuizzes[String(qId)];
          if (qRecord && qRecord.passed) compPrereqCompleted++;
        });
      }

      // Prerequisite competencies
      let prereqComps = [];
      try { prereqComps = JSON.parse(competency.prerequisite_competencies || '[]'); } catch(e) {}
      if (competency.requires_prerequisite_competencies && Array.isArray(prereqComps) && prereqComps.length > 0) {
        compPrereqTotal += prereqComps.length;
        prereqComps.forEach(pcId => {
          const s = (allProgressMap[`${user.id}_${pcId}`] || '').toLowerCase();
          if (s === 'c' || s === 'x' || s === 'x+') compPrereqCompleted++;
        });
      }

      // Pre-evaluation
      if (competency.requires_pre_eval) {
        compPrereqTotal++;
        const evals = selfEvalsByUser[user.id] || [];
        if (evals.some(e => e.evaluation_type === 'pre')) compPrereqCompleted++;
      }

      // QATrack requirements
      let qaTotalCount = 0;
      const qaBreakdown = qatrackReqs.map(req => {
        const count = qaDetail[req.identifier] || 0;
        qaTotalCount += count;
        return { identifier: req.identifier, count, required: req.count };
      });
      if (Array.isArray(qatrackReqs) && qatrackReqs.length > 0) {
        compPrereqTotal += qatrackReqs.length;
        qatrackReqs.forEach(req => {
          if ((parseInt(qaDetail[req.identifier], 10) || 0) >= req.count) compPrereqCompleted++;
        });
      }

      // Case logs
      const reqPlanCount = parseInt(competency.required_plan_count, 10) || 0;
      const userLogs = caseLogsDetailMap[user.id] || [];
      const approvedLogs = userLogs.filter(l => l.status === 'Completed').length;
      if (reqPlanCount > 0) {
        compPrereqTotal++;
        if (approvedLogs >= reqPlanCount) compPrereqCompleted++;
      }

      // Completed & required records
      let compCompletedRecords = 0;
      let compRequiredRecords = 0;
      if (hasCaseLogs) {
        compCompletedRecords = approvedLogs;
        compRequiredRecords = reqPlanCount;
      } else {
        Object.values(qaDetail).forEach(cnt => { compCompletedRecords += (parseInt(cnt, 10) || 0); });
        let qaReqSum = 0;
        qatrackReqs.forEach(req => { qaReqSum += (parseInt(req.count, 10) || 0); });
        compRequiredRecords = qaReqSum;
      }

      // Days tracking
      let compDaysValue = null;
      let compDaysDisplay = '-';
      if (['c', 'x', 'x+'].includes(statusRaw) && p?.date_started && p?.date_signed_off) {
        const t1 = new Date(p.date_started).getTime();
        const t2 = new Date(p.date_signed_off).getTime();
        if (!isNaN(t1) && !isNaN(t2) && t2 >= t1) {
          compDaysValue = Math.round((t2 - t1) / 86400000);
          compDaysDisplay = `${compDaysValue} days`;
        }
      } else if (p?.date_started) {
        const t1 = new Date(p.date_started).getTime();
        if (!isNaN(t1)) {
          compDaysValue = Math.max(0, Math.round((Date.now() - t1) / 86400000));
          compDaysDisplay = `${compDaysValue} days (in progress)`;
        }
      }

      // Durations & Median
      let compDurations = [];
      if (hasCaseLogs) {
        userLogs.forEach(l => {
          if (l.created_at && l.reviewed_at) {
            const start = new Date(l.created_at).getTime();
            const end = new Date(l.reviewed_at).getTime();
            if (!isNaN(start) && !isNaN(end) && end >= start) compDurations.push((end - start) / 60000);
          }
        });
      } else {
        (qaTimingsByUser[user.id] || []).forEach(t => {
          if (t.duration_minutes != null && !isNaN(t.duration_minutes)) {
            compDurations.push(parseFloat(t.duration_minutes));
          } else if (t.work_started && t.work_completed) {
            const start = new Date(t.work_started).getTime();
            const end = new Date(t.work_completed).getTime();
            if (!isNaN(start) && !isNaN(end) && end >= start) compDurations.push((end - start) / 60000);
          }
        });
        (timingsMap[user.id] || []).forEach(t => {
          if (t.duration_minutes != null && !isNaN(t.duration_minutes)) {
            compDurations.push(parseFloat(t.duration_minutes));
          } else if (t.work_started && t.work_completed) {
            const start = new Date(t.work_started).getTime();
            const end = new Date(t.work_completed).getTime();
            if (!isNaN(start) && !isNaN(end) && end >= start) compDurations.push((end - start) / 60000);
          }
        });
      }

      let compMedianMins = null;
      let compMedianDisplay = '-';
      if (compDurations.length > 0) {
        compDurations.sort((a, b) => a - b);
        const mid = Math.floor(compDurations.length / 2);
        compMedianMins = (compDurations.length % 2 !== 0) ? compDurations[mid] : (compDurations[mid - 1] + compDurations[mid]) / 2;
        compMedianMins = Math.round(compMedianMins * 10) / 10;
        if (compMedianMins < 60) {
          compMedianDisplay = `${compMedianMins} mins`;
        } else {
          const hrs = Math.floor(compMedianMins / 60);
          const mins = Math.round(compMedianMins % 60);
          compMedianDisplay = mins > 0 ? `${hrs}h ${mins}m` : `${hrs} hrs`;
        }
      }

      // Interaction dates
      let compInteractionDates = [];
      if (p?.date_signed_off) compInteractionDates.push(new Date(p.date_signed_off).getTime());
      if (p?.date_reviewed) compInteractionDates.push(new Date(p.date_reviewed).getTime());
      (auditLogsByUser[user.id] || []).forEach(a => {
        if (a.timestamp) compInteractionDates.push(new Date(a.timestamp.includes('T') ? a.timestamp : a.timestamp.replace(' ', 'T')).getTime());
      });
      userLogs.forEach(l => {
        if (l.reviewed_at) compInteractionDates.push(new Date(l.reviewed_at).getTime());
        if (l.created_at) compInteractionDates.push(new Date(l.created_at).getTime());
        if (l.log_date) compInteractionDates.push(new Date(l.log_date).getTime());
      });
      (selfEvalsByUser[user.id] || []).forEach(e => {
        if (e.submission_date) compInteractionDates.push(new Date(e.submission_date).getTime());
      });
      (assessRecordsByUser[user.id] || []).forEach(a => {
        if (a.created_at) compInteractionDates.push(new Date(a.created_at).getTime());
      });
      (fileUploadsByUser[user.id] || []).forEach(f => {
        if (f.upload_date) compInteractionDates.push(new Date(f.upload_date).getTime());
      });
      (qaTimingsByUser[user.id] || []).forEach(q => {
        if (q.work_completed) compInteractionDates.push(new Date(q.work_completed).getTime());
        if (q.date) compInteractionDates.push(new Date(q.date).getTime());
      });

      const compValidDates = compInteractionDates.filter(d => !isNaN(d) && d > 0);
      const compLastInteraction = compValidDates.length > 0 ? Math.max(...compValidDates) : null;
      let compLastInteractionDisplay = '-';
      if (compLastInteraction) {
        const d = new Date(compLastInteraction);
        const day = String(d.getDate()).padStart(2, '0');
        const mon = String(d.getMonth() + 1).padStart(2, '0');
        const yr = d.getFullYear();
        const hr = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        compLastInteractionDisplay = `${day}/${mon}/${yr} ${hr}:${min}`;
      }

      const caseLogs = caseLogMap[user.id] || { total: 0, approved: 0 };
      const leaderboardCount = hasCaseLogs ? caseLogs.approved : compCompletedRecords;

      let allTimings = [...(timingsMap[user.id] || [])];
      (qaTimingsByUser[user.id] || []).forEach(t => {
        if (!allTimings.some(at => at.id && at.id === t.id)) allTimings.push(t);
      });

      return {
        userId: user.id,
        fullName: user.full_name,
        designation: user.designation,
        status: statusRaw.toUpperCase(),
        prereq_total: compPrereqTotal,
        prereq_completed: compPrereqCompleted,
        prereq_display: compPrereqTotal > 0 ? `${compPrereqCompleted} / ${compPrereqTotal}` : 'N/A',
        completed_records: compCompletedRecords,
        required_records: compRequiredRecords,
        records_met: compRequiredRecords > 0 ? (compCompletedRecords >= compRequiredRecords) : null,
        records_display: compRequiredRecords > 0 ? `${compCompletedRecords} / ${compRequiredRecords}` : `${compCompletedRecords}`,
        days_value: compDaysValue,
        days_display: compDaysDisplay,
        median_mins: compMedianMins,
        median_display: compMedianDisplay,
        last_interaction_timestamp: compLastInteraction,
        last_interaction_display: compLastInteractionDisplay,
        leaderboard_basis: compLeaderboardType,
        qaTotalCount: leaderboardCount,
        qaBreakdown,
        caseLogTotal: caseLogs.total,
        caseLogApproved: caseLogs.approved,
        requiredCaseLogs: reqPlanCount,
        logs: userLogs,
        qatrackTimings: allTimings
      };
    });

    res.json({
      competency: {
        id: competency.id,
        task_name: competency.task_name,
        category: competency.category,
        description: competency.description || '',
        hasQATrack,
        hasCaseLogs
      },
      summary
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/category/records-summary', authenticateToken, requireAdmin, async (req, res) => {
  const category = req.query.category;
  if (!category) return res.status(400).json({ error: 'Category is required' });
  try {
    const competencies = await query(req.db, 'SELECT * FROM competencies WHERE category = ? ORDER BY display_order ASC, id ASC', [category]);
    if (competencies.length === 0) return res.status(404).json({ error: 'No competencies found for this category' });
    const competencyIds = competencies.map(c => c.id);

    // Get active users for the current database
    const dbName = req.headers['x-database'] || 'QA';
    const allUsers = await query(sharedDb, 'SELECT id, username, full_name, designation, active_in FROM users WHERE is_active = 1');
    const activeUsers = allUsers.filter(u => {
      let activeIn = [];
      try { activeIn = JSON.parse(u.active_in || '[]'); } catch(e){}
      return activeIn.includes(dbName);
    });

    // Check if any of these competencies are applicable to each user
    const competencyGroups = await query(req.db, `SELECT competency_id, group_name FROM competency_groups WHERE competency_id IN (${competencyIds.map(() => '?').join(',')})`, competencyIds);
    const compGroupsMap = {};
    competencyGroups.forEach(cg => {
      if (!compGroupsMap[cg.competency_id]) compGroupsMap[cg.competency_id] = [];
      compGroupsMap[cg.competency_id].push(cg.group_name);
    });

    const applicableUsers = activeUsers.filter(u => {
      return competencies.some(c => {
        const targetGroups = compGroupsMap[c.id] || [];
        let targetUsers = [];
        try { targetUsers = JSON.parse(c.target_users || '[]'); } catch(e) {}
        return targetGroups.includes(u.designation) || targetUsers.includes(u.id);
      });
    });

    // Progress rows
    const progressRows = await query(req.db, `SELECT * FROM staff_competency_progress WHERE competency_id IN (${competencyIds.map(() => '?').join(',')})`, competencyIds);
    const progressMap = {};
    progressRows.forEach(p => {
      if (!progressMap[p.user_id]) progressMap[p.user_id] = {};
      progressMap[p.user_id][p.competency_id] = p;
    });

    // All progress for prerequisite competency check
    const allProgressRows = await query(req.db, 'SELECT user_id, competency_id, current_status FROM staff_competency_progress');
    const allProgressMap = {};
    allProgressRows.forEach(p => { allProgressMap[`${p.user_id}_${p.competency_id}`] = p.current_status; });

    // Case logs
    const caseLogs = await query(req.db, `SELECT * FROM patient_plan_logs WHERE competency_id IN (${competencyIds.map(() => '?').join(',')})`, competencyIds);
    const caseLogsByUserComp = {};
    caseLogs.forEach(l => {
      if (!caseLogsByUserComp[l.trainee_id]) caseLogsByUserComp[l.trainee_id] = {};
      if (!caseLogsByUserComp[l.trainee_id][l.competency_id]) caseLogsByUserComp[l.trainee_id][l.competency_id] = [];
      caseLogsByUserComp[l.trainee_id][l.competency_id].push(l);
    });

    // Self evaluations
    const selfEvals = await query(req.db, `SELECT * FROM self_evaluations WHERE competency_id IN (${competencyIds.map(() => '?').join(',')})`, competencyIds);
    const selfEvalsByUserComp = {};
    selfEvals.forEach(e => {
      if (!selfEvalsByUserComp[e.user_id]) selfEvalsByUserComp[e.user_id] = {};
      if (!selfEvalsByUserComp[e.user_id][e.competency_id]) selfEvalsByUserComp[e.user_id][e.competency_id] = [];
      selfEvalsByUserComp[e.user_id][e.competency_id].push(e);
    });

    // Assessment records
    const assessRecords = await query(req.db, `SELECT * FROM assessment_records WHERE competency_id IN (${competencyIds.map(() => '?').join(',')})`, competencyIds);
    const assessRecordsByUserComp = {};
    assessRecords.forEach(a => {
      if (!assessRecordsByUserComp[a.trainee_id]) assessRecordsByUserComp[a.trainee_id] = {};
      if (!assessRecordsByUserComp[a.trainee_id][a.competency_id]) assessRecordsByUserComp[a.trainee_id][a.competency_id] = [];
      assessRecordsByUserComp[a.trainee_id][a.competency_id].push(a);
    });

    // Quizzes
    const competencyQuizzes = await query(req.db, `SELECT competency_id, quiz_id FROM competency_quizzes WHERE competency_id IN (${competencyIds.map(() => '?').join(',')})`, competencyIds);
    const quizzesByComp = {};
    competencyQuizzes.forEach(cq => {
      if (!quizzesByComp[cq.competency_id]) quizzesByComp[cq.competency_id] = [];
      quizzesByComp[cq.competency_id].push(cq.quiz_id);
    });

    // Audit logs
    let auditLogs = [];
    try {
      auditLogs = await query(req.db, `SELECT competency_id, timestamp, target_user_id, actioned_by_id FROM competency_audit_log WHERE competency_id IN (${competencyIds.map(() => '?').join(',')})`, competencyIds);
    } catch(e) {}
    const auditLogsByUserComp = {};
    auditLogs.forEach(a => {
      const uid = a.target_user_id;
      if (uid) {
        if (!auditLogsByUserComp[uid]) auditLogsByUserComp[uid] = {};
        if (!auditLogsByUserComp[uid][a.competency_id]) auditLogsByUserComp[uid][a.competency_id] = [];
        auditLogsByUserComp[uid][a.competency_id].push(a);
      }
    });

    // File uploads
    let fileUploads = [];
    try {
      fileUploads = await query(req.db, `SELECT user_id, competency_id, upload_date FROM file_uploads WHERE competency_id IN (${competencyIds.map(() => '?').join(',')})`, competencyIds);
    } catch(e) {}
    const fileUploadsByUserComp = {};
    fileUploads.forEach(f => {
      if (!fileUploadsByUserComp[f.user_id]) fileUploadsByUserComp[f.user_id] = {};
      if (!fileUploadsByUserComp[f.user_id][f.competency_id]) fileUploadsByUserComp[f.user_id][f.competency_id] = [];
      fileUploadsByUserComp[f.user_id][f.competency_id].push(f);
    });

    // QA timings
    let qaTimingsRows = [];
    try {
      qaTimingsRows = await query(req.db, `SELECT user_id, competency_id, work_completed, work_started, duration_minutes, date, created_at FROM qatrack_timings WHERE competency_id IN (${competencyIds.map(() => '?').join(',')})`, competencyIds);
    } catch(e) {}
    const qaTimingsByUserComp = {};
    qaTimingsRows.forEach(q => {
      if (!qaTimingsByUserComp[q.user_id]) qaTimingsByUserComp[q.user_id] = {};
      if (!qaTimingsByUserComp[q.user_id][q.competency_id]) qaTimingsByUserComp[q.user_id][q.competency_id] = [];
      qaTimingsByUserComp[q.user_id][q.competency_id].push(q);
    });

    const sections = await getSections();
    const currentSection = sections.find(s => s.name === dbName);
    const sectionLeaderboardType = currentSection?.leaderboardType || (dbName === 'QA' ? 'qa' : 'logbook');

    const summary = applicableUsers.map(user => {
      const targetUserId = user.id;
      const applicableCompsForUser = competencies.filter(c => {
        const targetGroups = compGroupsMap[c.id] || [];
        let targetUsers = [];
        try { targetUsers = JSON.parse(c.target_users || '[]'); } catch(e) {}
        return targetGroups.includes(user.designation) || targetUsers.includes(user.id);
      });

      let catPrereqTotal = 0;
      let catPrereqCompleted = 0;
      let catCompletedRecords = 0;
      let catRequiredRecords = 0;
      let userDurations = [];
      let userInteractionDates = [];
      let userStatuses = [];
      let userEarliestStart = null;
      let userLatestSignOff = null;
      let allCompetent = applicableCompsForUser.length > 0;
      const userCompetencies = [];

      applicableCompsForUser.forEach(c => {
        const p = progressMap[targetUserId]?.[c.id];
        const compLeaderboardType = (c.leaderboard_type && c.leaderboard_type !== 'default') ? c.leaderboard_type : sectionLeaderboardType;
        const isLogbook = compLeaderboardType === 'logbook';
        const status = (p && p.current_status) ? p.current_status.toLowerCase() : 't';
        userStatuses.push(status);
        if (!['c', 'x', 'x+'].includes(status)) allCompetent = false;

        let compPrereqTotal = 0;
        let compPrereqCompleted = 0;
        let compCompletedRecords = 0;
        let compRequiredRecords = 0;
        let compDurations = [];
        let compInteractionDates = [];

        // Reading prerequisites
        let readingPrereqs = [];
        try { readingPrereqs = JSON.parse(c.reading_prerequisites || '[]'); } catch(e) {}
        if (Array.isArray(readingPrereqs) && readingPrereqs.length > 0) {
          compPrereqTotal += readingPrereqs.length;
          let completedReadings = [];
          try { completedReadings = JSON.parse(p?.readings_completed || '[]'); } catch(e) {}
          const completedSet = new Set((completedReadings || []).map(String));
          readingPrereqs.forEach(r => {
            if (completedSet.has(String(r.id))) compPrereqCompleted++;
          });
        }

        // Quiz prerequisites
        if (c.requires_quiz && quizzesByComp[c.id] && quizzesByComp[c.id].length > 0) {
          const qList = quizzesByComp[c.id];
          compPrereqTotal += qList.length;
          let completedQuizzes = {};
          try { completedQuizzes = JSON.parse(p?.quizzes_completed || '{}'); } catch(e) {}
          qList.forEach(qId => {
            const qRecord = completedQuizzes[qId] || completedQuizzes[String(qId)];
            if (qRecord && qRecord.passed) compPrereqCompleted++;
          });
        }

        // Prerequisite competencies
        let prereqComps = [];
        try { prereqComps = JSON.parse(c.prerequisite_competencies || '[]'); } catch(e) {}
        if (c.requires_prerequisite_competencies && Array.isArray(prereqComps) && prereqComps.length > 0) {
          compPrereqTotal += prereqComps.length;
          prereqComps.forEach(pcId => {
            const s = (allProgressMap[`${targetUserId}_${pcId}`] || '').toLowerCase();
            if (s === 'c' || s === 'x' || s === 'x+') compPrereqCompleted++;
          });
        }

        // Pre-evaluation
        if (c.requires_pre_eval) {
          compPrereqTotal++;
          const evals = selfEvalsByUserComp[targetUserId]?.[c.id] || [];
          if (evals.some(e => e.evaluation_type === 'pre')) compPrereqCompleted++;
        }

        // QATrack requirements
        let qaReqs = [];
        try { qaReqs = JSON.parse(c.qatrack_requirements || '[]'); } catch(e) {}
        let qaDetails = {};
        try { qaDetails = JSON.parse(p?.qatrack_records_detail || '{}'); } catch(e) {}
        if (Array.isArray(qaReqs) && qaReqs.length > 0) {
          compPrereqTotal += qaReqs.length;
          qaReqs.forEach(req => {
            if ((parseInt(qaDetails[req.identifier], 10) || 0) >= req.count) compPrereqCompleted++;
          });
        }

        // Case logs
        const reqPlanCount = parseInt(c.required_plan_count, 10) || 0;
        const userLogs = caseLogsByUserComp[targetUserId]?.[c.id] || [];
        const approvedLogs = userLogs.filter(l => l.status === 'Completed').length;
        if (reqPlanCount > 0) {
          compPrereqTotal++;
          if (approvedLogs >= reqPlanCount) compPrereqCompleted++;
        }

        // Completed & required records count
        if (isLogbook) {
          compCompletedRecords = approvedLogs;
          compRequiredRecords = reqPlanCount;
        } else {
          Object.values(qaDetails).forEach(cnt => { compCompletedRecords += (parseInt(cnt, 10) || 0); });
          let qaReqSum = 0;
          qaReqs.forEach(req => { qaReqSum += (parseInt(req.count, 10) || 0); });
          compRequiredRecords = qaReqSum;
        }

        // Days tracking
        let compDaysValue = null;
        let compDaysDisplay = '-';
        if (['c', 'x', 'x+'].includes(status) && p?.date_started && p?.date_signed_off) {
          const t1 = new Date(p.date_started).getTime();
          const t2 = new Date(p.date_signed_off).getTime();
          if (!isNaN(t1) && !isNaN(t2) && t2 >= t1) {
            compDaysValue = Math.round((t2 - t1) / 86400000);
            compDaysDisplay = `${compDaysValue} days`;
          }
        } else if (p?.date_started) {
          const t1 = new Date(p.date_started).getTime();
          if (!isNaN(t1)) {
            compDaysValue = Math.max(0, Math.round((Date.now() - t1) / 86400000));
            compDaysDisplay = `${compDaysValue} days (in progress)`;
          }
        }

        if (p?.date_started) {
          const tStart = new Date(p.date_started).getTime();
          if (!isNaN(tStart)) {
            if (!userEarliestStart || tStart < userEarliestStart) userEarliestStart = tStart;
          }
        }
        if (p?.date_signed_off) {
          const tSign = new Date(p.date_signed_off).getTime();
          if (!isNaN(tSign)) {
            if (!userLatestSignOff || tSign > userLatestSignOff) userLatestSignOff = tSign;
          }
        }

        // Durations
        let compLogs = [];
        let compTimings = [];
        if (isLogbook) {
          userLogs.forEach(l => {
            if (l.status === 'Completed') compLogs.push(l);
            if (l.created_at && l.reviewed_at) {
              const start = new Date(l.created_at).getTime();
              const end = new Date(l.reviewed_at).getTime();
              if (!isNaN(start) && !isNaN(end) && end >= start) compDurations.push((end - start) / 60000);
            }
          });
        } else {
          (qaTimingsByUserComp[targetUserId]?.[c.id] || []).forEach(t => compTimings.push(t));
          let pTimings = [];
          try { pTimings = JSON.parse(p?.qatrack_timings || '[]'); } catch(e) {}
          if (Array.isArray(pTimings)) compTimings.push(...pTimings);
          compTimings.forEach(t => {
            if (t.duration_minutes != null && !isNaN(t.duration_minutes)) {
              compDurations.push(parseFloat(t.duration_minutes));
            } else if (t.work_started && t.work_completed) {
              const start = new Date(t.work_started).getTime();
              const end = new Date(t.work_completed).getTime();
              if (!isNaN(start) && !isNaN(end) && end >= start) compDurations.push((end - start) / 60000);
            }
          });
        }

        // Interaction dates (excluding date_started!)
        if (p?.date_signed_off) compInteractionDates.push(new Date(p.date_signed_off).getTime());
        if (p?.date_reviewed) compInteractionDates.push(new Date(p.date_reviewed).getTime());
        (auditLogsByUserComp[targetUserId]?.[c.id] || []).forEach(a => {
          if (a.timestamp) compInteractionDates.push(new Date(a.timestamp.includes('T') ? a.timestamp : a.timestamp.replace(' ', 'T')).getTime());
        });
        userLogs.forEach(l => {
          if (l.reviewed_at) compInteractionDates.push(new Date(l.reviewed_at).getTime());
          if (l.created_at) compInteractionDates.push(new Date(l.created_at).getTime());
          if (l.log_date) compInteractionDates.push(new Date(l.log_date).getTime());
        });
        (selfEvalsByUserComp[targetUserId]?.[c.id] || []).forEach(e => {
          if (e.submission_date) compInteractionDates.push(new Date(e.submission_date).getTime());
        });
        (assessRecordsByUserComp[targetUserId]?.[c.id] || []).forEach(a => {
          if (a.created_at) compInteractionDates.push(new Date(a.created_at).getTime());
        });
        (fileUploadsByUserComp[targetUserId]?.[c.id] || []).forEach(f => {
          if (f.upload_date) compInteractionDates.push(new Date(f.upload_date).getTime());
        });
        (qaTimingsByUserComp[targetUserId]?.[c.id] || []).forEach(q => {
          if (q.work_completed) compInteractionDates.push(new Date(q.work_completed).getTime());
          if (q.date) compInteractionDates.push(new Date(q.date).getTime());
        });

        // Median for this competency
        let compMedianMins = null;
        let compMedianDisplay = '-';
        if (compDurations.length > 0) {
          compDurations.sort((a, b) => a - b);
          const mid = Math.floor(compDurations.length / 2);
          compMedianMins = (compDurations.length % 2 !== 0) ? compDurations[mid] : (compDurations[mid - 1] + compDurations[mid]) / 2;
          compMedianMins = Math.round(compMedianMins * 10) / 10;
          if (compMedianMins < 60) {
            compMedianDisplay = `${compMedianMins} mins`;
          } else {
            const hrs = Math.floor(compMedianMins / 60);
            const mins = Math.round(compMedianMins % 60);
            compMedianDisplay = mins > 0 ? `${hrs}h ${mins}m` : `${hrs} hrs`;
          }
        }

        // Last interaction for this competency
        const compValidDates = compInteractionDates.filter(d => !isNaN(d) && d > 0);
        const compLastInteraction = compValidDates.length > 0 ? Math.max(...compValidDates) : null;
        let compLastInteractionDisplay = '-';
        if (compLastInteraction) {
          const d = new Date(compLastInteraction);
          const day = String(d.getDate()).padStart(2, '0');
          const mon = String(d.getMonth() + 1).padStart(2, '0');
          const yr = d.getFullYear();
          const hr = String(d.getHours()).padStart(2, '0');
          const min = String(d.getMinutes()).padStart(2, '0');
          compLastInteractionDisplay = `${day}/${mon}/${yr} ${hr}:${min}`;
        }

        // Accumulate to category totals
        catPrereqTotal += compPrereqTotal;
        catPrereqCompleted += compPrereqCompleted;
        catCompletedRecords += compCompletedRecords;
        catRequiredRecords += compRequiredRecords;
        userDurations.push(...compDurations);
        userInteractionDates.push(...compInteractionDates);

        userCompetencies.push({
          id: c.id,
          category: c.category,
          task_name: c.task_name,
          description: c.description || '',
          status: status.toUpperCase(),
          prereq_total: compPrereqTotal,
          prereq_completed: compPrereqCompleted,
          prereq_display: compPrereqTotal > 0 ? `${compPrereqCompleted} / ${compPrereqTotal}` : 'N/A',
          completed_records: compCompletedRecords,
          required_records: compRequiredRecords,
          records_met: compRequiredRecords > 0 ? (compCompletedRecords >= compRequiredRecords) : null,
          records_display: compRequiredRecords > 0 ? `${compCompletedRecords} / ${compRequiredRecords}` : `${compCompletedRecords}`,
          days_value: compDaysValue,
          days_display: compDaysDisplay,
          median_mins: compMedianMins,
          median_display: compMedianDisplay,
          last_interaction_timestamp: compLastInteraction,
          last_interaction_display: compLastInteractionDisplay,
          leaderboard_basis: compLeaderboardType,
          logs: compLogs,
          qatrackTimings: compTimings
        });
      });

      const overallStatus = lowestCommonStatus(userStatuses);

      // Days calculation
      let daysValue = null;
      let daysDisplay = '-';
      if (allCompetent && userEarliestStart && userLatestSignOff && userLatestSignOff >= userEarliestStart) {
        daysValue = Math.round((userLatestSignOff - userEarliestStart) / 86400000);
        daysDisplay = `${daysValue} days`;
      } else if (userEarliestStart) {
        daysValue = Math.max(0, Math.round((Date.now() - userEarliestStart) / 86400000));
        daysDisplay = `${daysValue} days (in progress)`;
      }

      // Median calculation
      let medianMins = null;
      let medianDisplay = '-';
      if (userDurations.length > 0) {
        userDurations.sort((a, b) => a - b);
        const mid = Math.floor(userDurations.length / 2);
        medianMins = (userDurations.length % 2 !== 0) ? userDurations[mid] : (userDurations[mid - 1] + userDurations[mid]) / 2;
        medianMins = Math.round(medianMins * 10) / 10;
        if (medianMins < 60) {
          medianDisplay = `${medianMins} mins`;
        } else {
          const hrs = Math.floor(medianMins / 60);
          const mins = Math.round(medianMins % 60);
          medianDisplay = mins > 0 ? `${hrs}h ${mins}m` : `${hrs} hrs`;
        }
      }

      // Last interaction
      const validDates = userInteractionDates.filter(d => !isNaN(d) && d > 0);
      const lastInteraction = validDates.length > 0 ? Math.max(...validDates) : null;
      let lastInteractionDisplay = '-';
      if (lastInteraction) {
        const d = new Date(lastInteraction);
        const day = String(d.getDate()).padStart(2, '0');
        const mon = String(d.getMonth() + 1).padStart(2, '0');
        const yr = d.getFullYear();
        const hr = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        lastInteractionDisplay = `${day}/${mon}/${yr} ${hr}:${min}`;
      }

      // Collect user's logs and timings for timing analytics view
      const combinedLogs = [];
      const combinedTimings = [];
      userCompetencies.forEach(compRow => {
        combinedLogs.push(...(compRow.logs || []));
        combinedTimings.push(...(compRow.qatrackTimings || []));
      });

      return {
        userId: user.id,
        fullName: user.full_name,
        designation: user.designation,
        status: overallStatus,
        prereq_total: catPrereqTotal,
        prereq_completed: catPrereqCompleted,
        prereq_display: catPrereqTotal > 0 ? `${catPrereqCompleted} / ${catPrereqTotal}` : 'N/A',
        completed_records: catCompletedRecords,
        required_records: catRequiredRecords,
        records_display: catRequiredRecords > 0 ? `${catCompletedRecords} / ${catRequiredRecords}` : `${catCompletedRecords}`,
        records_met: catRequiredRecords > 0 ? (catCompletedRecords >= catRequiredRecords) : null,
        days_value: daysValue,
        days_display: daysDisplay,
        median_mins: medianMins,
        median_display: medianDisplay,
        last_interaction_timestamp: lastInteraction,
        last_interaction_display: lastInteractionDisplay,
        leaderboard_basis: sectionLeaderboardType,
        qaTotalCount: catCompletedRecords,
        logs: combinedLogs,
        qatrackTimings: combinedTimings,
        competencies: userCompetencies
      };
    });

    res.json({
      competency: {
        task_name: 'All Tasks Combined',
        category: category,
        hasQATrack: sectionLeaderboardType !== 'logbook',
        hasCaseLogs: sectionLeaderboardType === 'logbook'
      },
      summary
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/section/records-summary', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const competencies = await query(req.db, 'SELECT * FROM competencies');
    if (competencies.length === 0) return res.status(404).json({ error: 'No competencies found in this section' });
    const competencyIds = competencies.map(c => c.id);

    // Get active users for the current database
    const dbName = req.headers['x-database'] || 'QA';
    const allUsers = await query(sharedDb, 'SELECT id, username, full_name, designation, active_in FROM users WHERE is_active = 1');
    const activeUsers = allUsers.filter(u => {
      let activeIn = [];
      try { activeIn = JSON.parse(u.active_in || '[]'); } catch(e){}
      return activeIn.includes(dbName);
    });

    // Check if any competency in the section is applicable to each user
    const competencyGroups = await query(req.db, 'SELECT competency_id, group_name FROM competency_groups');
    const compGroupsMap = {};
    competencyGroups.forEach(cg => {
      if (!compGroupsMap[cg.competency_id]) compGroupsMap[cg.competency_id] = [];
      compGroupsMap[cg.competency_id].push(cg.group_name);
    });

    const applicableUsers = activeUsers.filter(u => {
      return competencies.some(c => {
        const targetGroups = compGroupsMap[c.id] || [];
        let targetUsers = [];
        try { targetUsers = JSON.parse(c.target_users || '[]'); } catch(e) {}
        return targetGroups.includes(u.designation) || targetUsers.includes(u.id);
      });
    });

    // Compute each user's overall status across all applicable competencies
    // in this section: the lowest-ranked status is shown (one weak link
    // drags the whole group's displayed status down).
    const competencyQuizzes = await query(req.db, 'SELECT competency_id, quiz_id FROM competency_quizzes');
    const quizzesByComp = {};
    competencyQuizzes.forEach(cq => {
      if (!quizzesByComp[cq.competency_id]) quizzesByComp[cq.competency_id] = [];
      quizzesByComp[cq.competency_id].push(cq.quiz_id);
    });

    const statusProgressRows = await query(req.db, 'SELECT user_id, competency_id, current_status FROM staff_competency_progress');
    const statusProgressMap = {};
    statusProgressRows.forEach(row => {
      if (!statusProgressMap[row.user_id]) statusProgressMap[row.user_id] = {};
      statusProgressMap[row.user_id][row.competency_id] = row.current_status;
    });

    const userOverallStatus = {};
    applicableUsers.forEach(u => {
      const applicableCompsForUser = competencies.filter(c => {
        const targetGroups = compGroupsMap[c.id] || [];
        let targetUsers = [];
        try { targetUsers = JSON.parse(c.target_users || '[]'); } catch(e) {}
        return targetGroups.includes(u.designation) || targetUsers.includes(u.id);
      });
      const statuses = applicableCompsForUser.map(c => {
        const existing = statusProgressMap[u.id]?.[c.id];
        return existing || computeDefaultStatus(c, quizzesByComp);
      });
      userOverallStatus[u.id] = lowestCommonStatus(statuses);
    });

    // Separate competencies into QATrack and logbook based on per-competency or section default
    const sections = await getSections();
    const currentSection = sections.find(s => s.name === dbName);
    const sectionLeaderboardType = currentSection?.leaderboardType || (dbName === 'QA' ? 'qa' : 'logbook');

    const caseComps = competencies.filter(c => {
      const lb = (c.leaderboard_type && c.leaderboard_type !== 'default') ? c.leaderboard_type : sectionLeaderboardType;
      return lb === 'logbook';
    });
    const qaComps = competencies.filter(c => {
      const lb = (c.leaderboard_type && c.leaderboard_type !== 'default') ? c.leaderboard_type : sectionLeaderboardType;
      return lb === 'qa';
    });

    const userRecordsMap = {};
    applicableUsers.forEach(u => { userRecordsMap[u.id] = 0; });

    // 1. Fetch Completed Logbook (Case Log) counts and records
    const caseLogsDetailMap = {};
    if (caseComps.length > 0) {
      const caseCompIds = caseComps.map(c => c.id);
      const caseLogRows = await query(req.db, `SELECT trainee_id, COUNT(*) as count FROM patient_plan_logs WHERE status = 'Completed' AND competency_id IN (${caseCompIds.map(() => '?').join(',')}) GROUP BY trainee_id`, caseCompIds);
      caseLogRows.forEach(row => {
        if (userRecordsMap[row.trainee_id] !== undefined) {
          userRecordsMap[row.trainee_id] += (row.count || 0);
        }
      });
      const completedCaseLogs = await query(req.db, `SELECT id, trainee_id, competency_id, status, created_at, reviewed_at, log_date, patient_reference FROM patient_plan_logs WHERE status = 'Completed' AND competency_id IN (${caseCompIds.map(() => '?').join(',')})`, caseCompIds);
      completedCaseLogs.forEach(row => {
        if (!caseLogsDetailMap[row.trainee_id]) caseLogsDetailMap[row.trainee_id] = [];
        caseLogsDetailMap[row.trainee_id].push(row);
      });
    }

    // 2. Fetch QATrack records & timings
    const userTimingsMap = {};
    if (qaComps.length > 0) {
      const qaCompIds = qaComps.map(c => c.id);
      const progressRows = await query(req.db, `SELECT user_id, competency_id, qatrack_records_detail, qatrack_timings FROM staff_competency_progress WHERE competency_id IN (${qaCompIds.map(() => '?').join(',')})`, qaCompIds);
      progressRows.forEach(row => {
        let detail = {};
        try { detail = JSON.parse(row.qatrack_records_detail || '{}'); } catch(e) {}
        
        let sum = 0;
        Object.values(detail).forEach(count => {
          sum += (parseInt(count, 10) || 0);
        });

        if (userRecordsMap[row.user_id] !== undefined) {
          userRecordsMap[row.user_id] += sum;
        }

        let timings = [];
        try { timings = JSON.parse(row.qatrack_timings || '[]'); if (!Array.isArray(timings)) timings = []; } catch(e) {}
        if (!userTimingsMap[row.user_id]) userTimingsMap[row.user_id] = [];
        userTimingsMap[row.user_id].push(...timings);
      });
    }

    // Build summary list
    const summary = applicableUsers.map(user => {
      const qaTotalCount = userRecordsMap[user.id] || 0;
      return {
        userId: user.id,
        fullName: user.full_name,
        designation: user.designation,
        qaTotalCount,
        logs: caseLogsDetailMap[user.id] || [],
        qatrackTimings: userTimingsMap[user.id] || [],
        status: userOverallStatus[user.id] || null
      };
    });

    const hasCaseLogs = leaderboardType === 'logbook';
    const hasQATrack = leaderboardType === 'qa';

    res.json({
      competency: {
        task_name: 'Section Leaderboard',
        category: `${dbName} Section`,
        hasQATrack,
        hasCaseLogs
      },
      summary
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.get('/api/user/:id/analysis', authenticateToken, async (req, res) => {
  const targetUserId = parseInt(req.params.id, 10);
  try {
    const targetUserRows = await query(sharedDb, 'SELECT id, username, full_name, designation, date_in_post, active_in FROM users WHERE id = ?', [targetUserId]);
    if (targetUserRows.length === 0) return res.status(404).json({ error: 'User not found' });
    const targetUser = targetUserRows[0];

    const dbName = req.headers['x-database'] || 'QA';
    const sections = await getSections();
    const currentSection = sections.find(s => s.name === dbName);
    const sectionLeaderboardType = currentSection?.leaderboardType || (dbName === 'QA' ? 'qa' : 'logbook');

    // 1. Fetch competencies
    const competencies = await query(req.db, 'SELECT * FROM competencies ORDER BY display_order ASC, id ASC');
    const compGroups = await query(req.db, 'SELECT competency_id, group_name FROM competency_groups');
    const compGroupsMap = {};
    compGroups.forEach(cg => {
      if (!compGroupsMap[cg.competency_id]) compGroupsMap[cg.competency_id] = [];
      compGroupsMap[cg.competency_id].push(cg.group_name);
    });

    // Filter applicable competencies for targetUser
    const applicableComps = competencies.filter(c => {
      const targetGroups = compGroupsMap[c.id] || [];
      let targetUsers = [];
      try { targetUsers = JSON.parse(c.target_users || '[]'); } catch(e) {}
      return targetGroups.includes(targetUser.designation) || targetUsers.includes(targetUser.id);
    });

    // 2. Fetch staff progress
    const progressRows = await query(req.db, 'SELECT * FROM staff_competency_progress WHERE user_id = ?', [targetUserId]);
    const progressMap = {};
    progressRows.forEach(p => { progressMap[p.competency_id] = p; });

    // 3. Fetch all progress to check prerequisite competencies
    const allProgressRows = await query(req.db, 'SELECT user_id, competency_id, current_status FROM staff_competency_progress');
    const allProgressMap = {};
    allProgressRows.forEach(p => { allProgressMap[`${p.user_id}_${p.competency_id}`] = p.current_status; });

    // 4. Fetch case logs
    const caseLogs = await query(req.db, 'SELECT * FROM patient_plan_logs WHERE trainee_id = ?', [targetUserId]);
    const caseLogsByComp = {};
    caseLogs.forEach(l => {
      if (!caseLogsByComp[l.competency_id]) caseLogsByComp[l.competency_id] = [];
      caseLogsByComp[l.competency_id].push(l);
    });

    // 5. Fetch self evaluations
    const selfEvals = await query(req.db, 'SELECT * FROM self_evaluations WHERE user_id = ?', [targetUserId]);
    const selfEvalsByComp = {};
    selfEvals.forEach(e => {
      if (!selfEvalsByComp[e.competency_id]) selfEvalsByComp[e.competency_id] = [];
      selfEvalsByComp[e.competency_id].push(e);
    });

    // 6. Fetch assessment records
    const assessRecords = await query(req.db, 'SELECT a.*, c.task_name, c.category FROM assessment_records a JOIN competencies c ON a.competency_id = c.id WHERE a.trainee_id = ? ORDER BY a.created_at DESC', [targetUserId]);
    const allUsers = await query(sharedDb, 'SELECT id, full_name FROM users');
    const userMap = {};
    allUsers.forEach(u => userMap[u.id] = u.full_name);
    assessRecords.forEach(a => {
      a.assessor_name = userMap[a.assessor_id] || 'Unknown';
    });

    const assessRecordsByComp = {};
    assessRecords.forEach(a => {
      if (!assessRecordsByComp[a.competency_id]) assessRecordsByComp[a.competency_id] = [];
      assessRecordsByComp[a.competency_id].push(a);
    });

    // 7. Fetch quizzes
    const competencyQuizzes = await query(req.db, 'SELECT competency_id, quiz_id FROM competency_quizzes');
    const quizzesByComp = {};
    competencyQuizzes.forEach(cq => {
      if (!quizzesByComp[cq.competency_id]) quizzesByComp[cq.competency_id] = [];
      quizzesByComp[cq.competency_id].push(cq.quiz_id);
    });

    // 8. Fetch audit logs, file uploads, QA timings, viva and pre-assessments for interaction calculation
    let auditLogs = [];
    try {
      auditLogs = await query(req.db, 'SELECT competency_id, timestamp, action_type FROM competency_audit_log WHERE target_user_id = ? OR (competency_id IS NOT NULL AND actioned_by_id = ?)', [targetUserId, targetUserId]);
    } catch(e) {}
    const auditLogsByComp = {};
    auditLogs.forEach(a => {
      if (a.competency_id) {
        if (!auditLogsByComp[a.competency_id]) auditLogsByComp[a.competency_id] = [];
        auditLogsByComp[a.competency_id].push(a);
      }
    });

    let fileUploads = [];
    try {
      fileUploads = await query(req.db, 'SELECT competency_id, upload_date FROM file_uploads WHERE user_id = ?', [targetUserId]);
    } catch(e) {}
    const fileUploadsByComp = {};
    fileUploads.forEach(f => {
      if (!fileUploadsByComp[f.competency_id]) fileUploadsByComp[f.competency_id] = [];
      fileUploadsByComp[f.competency_id].push(f);
    });

    let qaTimingsRows = [];
    try {
      qaTimingsRows = await query(req.db, 'SELECT competency_id, work_completed, date, created_at FROM qatrack_timings WHERE user_id = ?', [targetUserId]);
    } catch(e) {}
    const qaTimingsByComp = {};
    qaTimingsRows.forEach(q => {
      if (!qaTimingsByComp[q.competency_id]) qaTimingsByComp[q.competency_id] = [];
      qaTimingsByComp[q.competency_id].push(q);
    });

    try {
      const preAssessRows = await query(req.db, 'SELECT competency_id, created_at, updated_at FROM pre_assessment_submissions WHERE trainee_id = ?', [targetUserId]);
      preAssessRows.forEach(pa => {
        if (pa.competency_id) {
          if (!auditLogsByComp[pa.competency_id]) auditLogsByComp[pa.competency_id] = [];
          if (pa.created_at) auditLogsByComp[pa.competency_id].push({ timestamp: pa.created_at });
          if (pa.updated_at) auditLogsByComp[pa.competency_id].push({ timestamp: pa.updated_at });
        }
      });
    } catch(e) {}

    try {
      const vivaRows = await query(req.db, 'SELECT competency_id, created_at, updated_at FROM viva_evaluations WHERE trainee_id = ?', [targetUserId]);
      vivaRows.forEach(v => {
        if (v.competency_id) {
          if (!auditLogsByComp[v.competency_id]) auditLogsByComp[v.competency_id] = [];
          if (v.created_at) auditLogsByComp[v.competency_id].push({ timestamp: v.created_at });
          if (v.updated_at) auditLogsByComp[v.competency_id].push({ timestamp: v.updated_at });
        }
      });
    } catch(e) {}

    // Build competency rows
    const compAnalysisList = applicableComps.map(c => {
      const p = progressMap[c.id];
      const compLeaderboardType = (c.leaderboard_type && c.leaderboard_type !== 'default') ? c.leaderboard_type : sectionLeaderboardType;
      const isLogbook = compLeaderboardType === 'logbook';

      const status = (p && p.current_status) ? p.current_status.toLowerCase() : 't';

      // Prerequisites calculation
      let prereqTotal = 0;
      let prereqCompleted = 0;

      // Reading prerequisites
      let readingPrereqs = [];
      try { readingPrereqs = JSON.parse(c.reading_prerequisites || '[]'); } catch(e) {}
      if (Array.isArray(readingPrereqs) && readingPrereqs.length > 0) {
        prereqTotal += readingPrereqs.length;
        let completedReadings = [];
        try { completedReadings = JSON.parse(p?.readings_completed || '[]'); } catch(e) {}
        const completedSet = new Set((completedReadings || []).map(String));
        readingPrereqs.forEach(r => {
          if (completedSet.has(String(r.id))) prereqCompleted++;
        });
      }

      // Quiz prerequisites
      if (c.requires_quiz && quizzesByComp[c.id] && quizzesByComp[c.id].length > 0) {
        const qList = quizzesByComp[c.id];
        prereqTotal += qList.length;
        let completedQuizzes = {};
        try { completedQuizzes = JSON.parse(p?.quizzes_completed || '{}'); } catch(e) {}
        qList.forEach(qId => {
          const qRecord = completedQuizzes[qId] || completedQuizzes[String(qId)];
          if (qRecord && qRecord.passed) prereqCompleted++;
        });
      }

      // Prerequisite competencies
      let prereqComps = [];
      try { prereqComps = JSON.parse(c.prerequisite_competencies || '[]'); } catch(e) {}
      if (c.requires_prerequisite_competencies && Array.isArray(prereqComps) && prereqComps.length > 0) {
        prereqTotal += prereqComps.length;
        prereqComps.forEach(pcId => {
          const s = (allProgressMap[`${targetUserId}_${pcId}`] || '').toLowerCase();
          if (s === 'c' || s === 'x' || s === 'x+') prereqCompleted++;
        });
      }

      // Pre-evaluation
      if (c.requires_pre_eval) {
        prereqTotal++;
        const evals = selfEvalsByComp[c.id] || [];
        if (evals.some(e => e.evaluation_type === 'pre')) prereqCompleted++;
      }

      // QATrack requirements
      let qaReqs = [];
      try { qaReqs = JSON.parse(c.qatrack_requirements || '[]'); } catch(e) {}
      if (Array.isArray(qaReqs) && qaReqs.length > 0) {
        prereqTotal += qaReqs.length;
        let qaDetails = {};
        try { qaDetails = JSON.parse(p?.qatrack_records_detail || '{}'); } catch(e) {}
        qaReqs.forEach(req => {
          if ((parseInt(qaDetails[req.identifier], 10) || 0) >= req.count) prereqCompleted++;
        });
      }

      // Case log requirement
      const reqPlanCount = parseInt(c.required_plan_count, 10) || 0;
      const userLogs = caseLogsByComp[c.id] || [];
      const approvedLogs = userLogs.filter(l => l.status === 'Completed').length;
      if (reqPlanCount > 0) {
        prereqTotal++;
        if (approvedLogs >= reqPlanCount) prereqCompleted++;
      }

      // Completed & required records count
      let completedRecordsCount = 0;
      let requiredRecordsCount = 0;
      if (isLogbook) {
        completedRecordsCount = approvedLogs;
        requiredRecordsCount = reqPlanCount;
      } else {
        let qaDetails = {};
        try { qaDetails = JSON.parse(p?.qatrack_records_detail || '{}'); } catch(e) {}
        Object.values(qaDetails).forEach(cnt => { completedRecordsCount += (parseInt(cnt, 10) || 0); });
        qaReqs.forEach(req => { requiredRecordsCount += (parseInt(req.count, 10) || 0); });
      }

      // Days to achieve / in progress
      let daysToAchieve = null;
      let daysDisplay = '-';
      if (['c', 'x', 'x+'].includes(status) && p && p.date_started && p.date_signed_off) {
        const t1 = new Date(p.date_started).getTime();
        const t2 = new Date(p.date_signed_off).getTime();
        if (!isNaN(t1) && !isNaN(t2) && t2 >= t1) {
          daysToAchieve = Math.round((t2 - t1) / 86400000);
          daysDisplay = `${daysToAchieve} days`;
        }
      } else if (p && p.date_started) {
        const t1 = new Date(p.date_started).getTime();
        if (!isNaN(t1)) {
          const days = Math.max(0, Math.round((Date.now() - t1) / 86400000));
          daysToAchieve = days;
          daysDisplay = `${days} days (in progress)`;
        }
      }

      // Median time to completion for QA record / log
      let durations = [];
      if (isLogbook) {
        userLogs.forEach(l => {
          if (l.created_at && l.reviewed_at) {
            const start = new Date(l.created_at).getTime();
            const end = new Date(l.reviewed_at).getTime();
            if (!isNaN(start) && !isNaN(end) && end >= start) {
              durations.push((end - start) / 60000); // mins
            }
          }
        });
      } else {
        let qaTimings = [];
        try { qaTimings = JSON.parse(p?.qatrack_timings || '[]'); } catch(e) {}
        if (Array.isArray(qaTimings)) {
          qaTimings.forEach(t => {
            if (t.duration_minutes != null && !isNaN(t.duration_minutes)) {
              durations.push(parseFloat(t.duration_minutes));
            } else if (t.work_started && t.work_completed) {
              const start = new Date(t.work_started).getTime();
              const end = new Date(t.work_completed).getTime();
              if (!isNaN(start) && !isNaN(end) && end >= start) {
                durations.push((end - start) / 60000);
              }
            }
          });
        }
      }

      let medianMins = null;
      let medianDisplay = '-';
      if (durations.length > 0) {
        durations.sort((a, b) => a - b);
        const mid = Math.floor(durations.length / 2);
        medianMins = (durations.length % 2 !== 0) ? durations[mid] : (durations[mid - 1] + durations[mid]) / 2;
        medianMins = Math.round(medianMins * 10) / 10;
        
        if (medianMins < 60) {
          medianDisplay = `${medianMins} mins`;
        } else {
          const hrs = Math.floor(medianMins / 60);
          const mins = Math.round(medianMins % 60);
          medianDisplay = mins > 0 ? `${hrs}h ${mins}m` : `${hrs} hrs`;
        }
      }

      // Last interaction timestamp (reflecting actual user activity: prereqs, case logs, quizzes, evals, signoffs, QA)
      let interactionDates = [];
      if (p?.date_signed_off) interactionDates.push(new Date(p.date_signed_off).getTime());
      if (p?.date_reviewed) interactionDates.push(new Date(p.date_reviewed).getTime());

      // Audit logs (quiz attempts, case logs, viva, pre-assessments, status changes, prerequisite toggles, admin actions)
      (auditLogsByComp[c.id] || []).forEach(a => {
        if (a.timestamp) {
          const t = new Date(a.timestamp.includes('T') ? a.timestamp : a.timestamp.replace(' ', 'T')).getTime();
          if (!isNaN(t) && t > 0) interactionDates.push(t);
        }
      });

      // Case logs (created, reviewed, log_date)
      userLogs.forEach(l => {
        if (l.reviewed_at) interactionDates.push(new Date(l.reviewed_at).getTime());
        if (l.created_at) interactionDates.push(new Date(l.created_at).getTime());
        if (l.log_date) interactionDates.push(new Date(l.log_date).getTime());
      });

      // Self evaluations
      (selfEvalsByComp[c.id] || []).forEach(e => {
        if (e.submission_date) interactionDates.push(new Date(e.submission_date).getTime());
      });

      // Assessment records
      (assessRecordsByComp[c.id] || []).forEach(a => {
        if (a.created_at) interactionDates.push(new Date(a.created_at).getTime());
      });

      // File uploads
      (fileUploadsByComp[c.id] || []).forEach(f => {
        if (f.upload_date) interactionDates.push(new Date(f.upload_date).getTime());
      });

      // QA Track timings
      (qaTimingsByComp[c.id] || []).forEach(q => {
        if (q.work_completed) interactionDates.push(new Date(q.work_completed).getTime());
        if (q.date) interactionDates.push(new Date(q.date).getTime());
        if (q.created_at) interactionDates.push(new Date(q.created_at).getTime());
      });

      let qaTimingsFromProgress = [];
      try { qaTimingsFromProgress = JSON.parse(p?.qatrack_timings || '[]'); } catch(e) {}
      if (Array.isArray(qaTimingsFromProgress)) {
        qaTimingsFromProgress.forEach(t => {
          if (t.work_completed) interactionDates.push(new Date(t.work_completed).getTime());
          else if (t.date) interactionDates.push(new Date(t.date).getTime());
        });
      }

      const validDates = interactionDates.filter(d => !isNaN(d) && d > 0);
      let lastInteraction = validDates.length > 0 ? Math.max(...validDates) : null;
      let lastInteractionDisplay = '-';
      if (lastInteraction) {
        const d = new Date(lastInteraction);
        const day = String(d.getDate()).padStart(2, '0');
        const mon = String(d.getMonth() + 1).padStart(2, '0');
        const yr = d.getFullYear();
        const hr = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        lastInteractionDisplay = `${day}/${mon}/${yr} ${hr}:${min}`;
      }

      return {
        id: c.id,
        category: c.category,
        task_name: c.task_name,
        leaderboard_basis: compLeaderboardType,
        status: status,
        prereq_total: prereqTotal,
        prereq_completed: prereqCompleted,
        prereq_display: prereqTotal > 0 ? `${prereqCompleted} / ${prereqTotal}` : 'N/A',
        completed_records: completedRecordsCount,
        required_records: requiredRecordsCount,
        records_display: requiredRecordsCount > 0 ? `${completedRecordsCount} / ${requiredRecordsCount}` : `${completedRecordsCount}`,
        records_met: requiredRecordsCount > 0 ? (completedRecordsCount >= requiredRecordsCount) : null,
        days_value: daysToAchieve,
        days_display: daysDisplay,
        median_mins: medianMins,
        median_display: medianDisplay,
        last_interaction_timestamp: lastInteraction,
        last_interaction_display: lastInteractionDisplay
      };
    });

    res.json({
      user: {
        id: targetUser.id,
        full_name: targetUser.full_name,
        username: targetUser.username,
        designation: targetUser.designation,
        date_in_post: targetUser.date_in_post
      },
      competencies: compAnalysisList,
      assessmentRecords: assessRecords
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/statistics', authenticateToken, requireSuperuser, async (req, res) => {
  try {
    const users = await query(sharedDb, 'SELECT id, username, full_name, designation, active_in, date_in_post FROM users WHERE is_active = 1');
    const currentDbName = req.headers['x-database'] || 'QA';

    const sections = await getSections();
    const allDbNames = sections.map(s => s.name);
    
    let userStatsMap = {};
    users.forEach(u => {
      let activeIn = [];
      try { activeIn = JSON.parse(u.active_in || '[]'); } catch(e){}
      userStatsMap[u.id] = {
        ...u,
        active_in: activeIn,
        section_totalApplicable: 0,
        section_completed: 0,
        section_percent: 0,
        overall_totalApplicable: 0,
        overall_completed: 0,
        overall_percent: 0,
        evaluations: {
          section: [],
          overall: []
        }
      };
    });

    const categoryStats = {};
    const timeStats = { overall: [], byCategory: {}, byCompetency: {} };
    const evalStats = {
      section: [],
      overall: []
    };

    for (const dbName of allDbNames) {
      const dbInstance = getDb(dbName);
      const isCurrentSection = (dbName === currentDbName);

      const competencies = await query(dbInstance, 'SELECT * FROM competencies');
      const competencyGroups = await query(dbInstance, 'SELECT * FROM competency_groups');
      const progress = await query(dbInstance, 'SELECT * FROM staff_competency_progress');
      
      const compTargetGroups = {};
      competencyGroups.forEach(cg => {
        if (!compTargetGroups[cg.competency_id]) compTargetGroups[cg.competency_id] = [];
        compTargetGroups[cg.competency_id].push(cg.group_name);
      });
      
      const evaluations = await query(dbInstance, 'SELECT * FROM self_evaluations');
      const latestEvals = {};

      const competencyQuizzes = await query(dbInstance, 'SELECT * FROM competency_quizzes');
      const quizzesByComp = {};
      competencyQuizzes.forEach(cq => {
        if (!quizzesByComp[cq.competency_id]) quizzesByComp[cq.competency_id] = [];
        quizzesByComp[cq.competency_id].push(cq.quiz_id);
      });

      const computeHasNoPrerequisites = (c) => {
        if (c.requires_instructions) { try { let rp = JSON.parse(c.reading_prerequisites || '[]'); if (rp.length > 0) return false; } catch(e) {} }
        if (c.requires_quiz && quizzesByComp[c.id] && quizzesByComp[c.id].length > 0) return false;
        if (c.requires_prerequisite_competencies) { try { let pc = JSON.parse(c.prerequisite_competencies || '[]'); if (pc.length > 0) return false; } catch(e) {} }
        if (c.requires_pre_eval) return false;
        let reqs = [];
        try { reqs = JSON.parse(c.qatrack_requirements || '[]'); } catch(e) {}
        if (reqs.length === 0 && c.required_qatrack_count > 0 && c.qatrack_test_identifier) reqs = [{ count: c.required_qatrack_count, identifier: c.qatrack_test_identifier }];
        if (reqs.length > 0) return false;
        if (c.required_plan_count > 0) return false;
        return true;
      };

      evaluations.forEach(ev => {
        const key = `${ev.user_id}-${ev.competency_id}-${ev.evaluation_type}`;
        if (!latestEvals[key] || new Date(ev.submission_date) > new Date(latestEvals[key].submission_date)) {
          latestEvals[key] = ev;
        }
      });
      
      Object.values(latestEvals).forEach(ev => {
        if (!userStatsMap[ev.user_id]) return;
        const uStat = userStatsMap[ev.user_id];
        
        uStat.evaluations.overall.push(ev);
        evalStats.overall.push(ev);
        
        if (isCurrentSection) {
          uStat.evaluations.section.push(ev);
          evalStats.section.push(ev);
        }
      });

      // Compute progress per user
      for (const user of users) {
         const uStat = userStatsMap[user.id];
         if (!uStat.active_in.includes(dbName)) continue;
         const applicableComps = competencies.filter(c => {
             let tu = [];
             try { tu = JSON.parse(c.target_users || '[]'); } catch(e) {}
             return (compTargetGroups[c.id] || []).includes(user.designation) || tu.includes(user.id);
         });
         const applicableCompIds = applicableComps.map(c => c.id);
         const userProgress = progress.filter(p => p.user_id === user.id && applicableCompIds.includes(p.competency_id));
         const completed = userProgress.filter(p => ['c', 'x'].includes(p.current_status)).length;

         uStat.overall_totalApplicable += applicableCompIds.length;
         uStat.overall_completed += completed;

         if (isCurrentSection) {
           uStat.section_totalApplicable = applicableCompIds.length;
           uStat.section_completed = completed;
         }
      }

      if (isCurrentSection) {
        competencies.forEach(c => {
          if (!categoryStats[c.category]) {
            categoryStats[c.category] = { t: 0, m: 0, a: 0, c: 0, x: 0, total: 0 };
          }
          const applicableUsers = users.filter(u => {
              let activeIn = [];
              try { activeIn = JSON.parse(u.active_in || '[]'); } catch(e){}
              let tu = [];
              try { tu = JSON.parse(c.target_users || '[]'); } catch(e) {}
              return activeIn.includes(dbName) && ((compTargetGroups[c.id] || []).includes(u.designation) || tu.includes(u.id));
          });
          applicableUsers.forEach(u => {
            const p = progress.find(pr => pr.user_id === u.id && pr.competency_id === c.id);
            const status = p ? p.current_status : (computeHasNoPrerequisites(c) ? 'm' : 't');
            if (categoryStats[c.category][status] !== undefined) {
              categoryStats[c.category][status]++;
            }
            categoryStats[c.category].total++;
          });
        });

        const validProgress = progress.filter(p => p.date_signed_off && ['c', 'x'].includes(p.current_status));
        let totalAllApplicable = 0;
        users.forEach(u => {
          let activeIn = [];
          try { activeIn = JSON.parse(u.active_in || '[]'); } catch(e){}
          if(activeIn.includes(dbName)) {
             totalAllApplicable += competencies.filter(c => {
                 let tu = [];
                 try { tu = JSON.parse(c.target_users || '[]'); } catch(e) {}
                 return (compTargetGroups[c.id] || []).includes(u.designation) || tu.includes(u.id);
             }).length;
          }
        });

        const timeMapOverall = {};

        validProgress.forEach(p => {
          const dateStr = p.date_signed_off.split('T')[0];
          if (!timeMapOverall[dateStr]) timeMapOverall[dateStr] = 0;
          timeMapOverall[dateStr]++;
        });

        const sortedDatesOverall = Object.keys(timeMapOverall).sort();
        let cumulative = 0;
        sortedDatesOverall.forEach(date => {
          cumulative += timeMapOverall[date];
          timeStats.overall.push({
            date,
            cumulativeCompleted: cumulative,
            overallPercent: totalAllApplicable > 0 ? Math.round((cumulative / totalAllApplicable) * 100) : 0
          });
        });

        timeStats.byCompetency = {};
        competencies.forEach(c => {
          let totalCompApplicable = 0;
          users.forEach(u => {
            let activeIn = [];
            try { activeIn = JSON.parse(u.active_in || '[]'); } catch(e){}
            if (activeIn.includes(dbName)) {
              let tu = [];
              try { tu = JSON.parse(c.target_users || '[]'); } catch(e) {}
              if ((compTargetGroups[c.id] || []).includes(u.designation) || tu.includes(u.id)) {
                totalCompApplicable++;
              }
            }
          });

          const validCompProgress = progress.filter(p => p.competency_id === c.id && p.date_signed_off && ['c', 'x'].includes(p.current_status));
          const timeMapComp = {};
          validCompProgress.forEach(p => {
            const dateStr = p.date_signed_off.split('T')[0];
            if (!timeMapComp[dateStr]) timeMapComp[dateStr] = 0;
            timeMapComp[dateStr]++;
          });

          const sortedDatesComp = Object.keys(timeMapComp).sort();
          let cumulativeComp = 0;
          const compPoints = [];
          sortedDatesComp.forEach(date => {
            cumulativeComp += timeMapComp[date];
            compPoints.push({
              date,
              cumulativeCompleted: cumulativeComp,
              percent: totalCompApplicable > 0 ? Math.round((cumulativeComp / totalCompApplicable) * 100) : 0
            });
          });
          timeStats.byCompetency[c.id] = compPoints;
        });
      }
    }

    const finalUserStats = Object.values(userStatsMap).map(u => {
       u.section_percent = u.section_totalApplicable > 0 ? Math.round((u.section_completed / u.section_totalApplicable) * 100) : 0;
       u.overall_percent = u.overall_totalApplicable > 0 ? Math.round((u.overall_completed / u.overall_totalApplicable) * 100) : 0;
       return u;
    });

    res.json({
      userStats: finalUserStats,
      categoryStats,
      timeStats,
      evalStats
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/api/admin/db-info', authenticateToken, requireSuperuser, async (req, res) => {
  try {
    const sections = await getSections();
    const dbsToStat = ['shared', ...sections.map(s => s.name)];
    const info = {};
    for (const db of dbsToStat) {
      const dbPath = path.resolve(__dirname, `${db}.db`);
      let size = 0;
      let entries = 0;
      if (fs.existsSync(dbPath)) {
        size = fs.statSync(dbPath).size;
        if (db === 'shared') {
          const rows = await query(sharedDb, "SELECT count(*) as c FROM users");
          entries = rows[0].c;
        } else {
          const dbInstance = getDb(db);
          const rows = await query(dbInstance, "SELECT count(*) as c FROM staff_competency_progress");
          entries = rows[0].c;
        }
      }
      info[db] = {
        size: size > 0 ? (size / 1024 / 1024).toFixed(2) + ' MB' : '0 MB',
        entries: entries
      };
    }
    const settings = await query(sharedDb, "SELECT * FROM global_settings");
    const settingsMap = {};
    settings.forEach(s => settingsMap[s.key] = s.value);
    
    const { apiUrl, apiToken } = await getQATrackConfig();
    if (!settingsMap.qatrack_api_url) settingsMap.qatrack_api_url = apiUrl;
    if (!settingsMap.qatrack_api_token) settingsMap.qatrack_api_token = apiToken;

    res.json({ info, settings: settingsMap });
  } catch(e) { res.status(500).json({error: e.message}); }
});

const applyVersionMigrations = async (db, sourceVersion, dbName) => {
  try {
    console.log(`[Migration] Applying version fixes for database '${dbName}' from source version: ${sourceVersion}...`);

    // Ensure staff_competency_progress has all modern columns
    const progCols = (await query(db, "PRAGMA table_info(staff_competency_progress)")).map(c => c.name);
    if (!progCols.includes('is_admin_override')) {
      await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN is_admin_override INTEGER DEFAULT 0");
    }
    if (!progCols.includes('signoff_comment')) {
      await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN signoff_comment TEXT");
    }
    if (!progCols.includes('date_reviewed')) {
      await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN date_reviewed TEXT");
    }
    if (!progCols.includes('reviewer_id')) {
      await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN reviewer_id INTEGER");
    }
    if (!progCols.includes('qatrack_timings')) {
      await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN qatrack_timings TEXT DEFAULT '[]'");
    }
    if (!progCols.includes('qatrack_records_detail')) {
      await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN qatrack_records_detail TEXT DEFAULT '{}'");
    }
    if (!progCols.includes('readings_completed')) {
      await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN readings_completed TEXT DEFAULT '[]'");
    }
    if (!progCols.includes('quizzes_completed')) {
      await execute(db, "ALTER TABLE staff_competency_progress ADD COLUMN quizzes_completed TEXT DEFAULT '{}'");
    }

    // Ensure assessment_records table & concession column exist
    await execute(db, `CREATE TABLE IF NOT EXISTS assessment_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trainee_id INTEGER NOT NULL,
      competency_id INTEGER NOT NULL,
      assessor_id INTEGER NOT NULL,
      assessment_type TEXT NOT NULL,
      result TEXT NOT NULL,
      status_outcome TEXT NOT NULL,
      feedback TEXT,
      concession TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`);
    const arCols = (await query(db, "PRAGMA table_info(assessment_records)")).map(c => c.name);
    if (!arCols.includes('concession')) {
      await execute(db, "ALTER TABLE assessment_records ADD COLUMN concession TEXT");
    }

    // Ensure audit log exists
    await execute(db, `CREATE TABLE IF NOT EXISTS competency_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
      target_user_id INTEGER,
      competency_id INTEGER,
      action_type TEXT,
      actioned_by_id INTEGER,
      previous_status TEXT,
      new_status TEXT,
      notes TEXT
    )`);

    // Ensure competencies table has all modern columns
    const compCols = (await query(db, "PRAGMA table_info(competencies)")).map(c => c.name);
    if (!compCols.includes('renewal_period_months')) await execute(db, "ALTER TABLE competencies ADD COLUMN renewal_period_months INTEGER DEFAULT 36");
    if (!compCols.includes('requires_pre_eval')) await execute(db, "ALTER TABLE competencies ADD COLUMN requires_pre_eval INTEGER DEFAULT 0");
    if (!compCols.includes('requires_post_eval')) await execute(db, "ALTER TABLE competencies ADD COLUMN requires_post_eval INTEGER DEFAULT 0");
    if (!compCols.includes('required_plan_count')) await execute(db, "ALTER TABLE competencies ADD COLUMN required_plan_count INTEGER DEFAULT 0");
    if (!compCols.includes('display_order')) await execute(db, "ALTER TABLE competencies ADD COLUMN display_order INTEGER DEFAULT 0");
    if (!compCols.includes('qatrack_requirements')) await execute(db, "ALTER TABLE competencies ADD COLUMN qatrack_requirements TEXT DEFAULT '[]'");
    if (!compCols.includes('reading_prerequisites')) await execute(db, "ALTER TABLE competencies ADD COLUMN reading_prerequisites TEXT DEFAULT '[]'");
    if (!compCols.includes('allow_file_uploads')) await execute(db, "ALTER TABLE competencies ADD COLUMN allow_file_uploads INTEGER DEFAULT 0");
    if (!compCols.includes('target_users')) await execute(db, "ALTER TABLE competencies ADD COLUMN target_users TEXT DEFAULT '[]'");
    if (!compCols.includes('description')) await execute(db, "ALTER TABLE competencies ADD COLUMN description TEXT");
    if (!compCols.includes('leaderboard_type')) await execute(db, "ALTER TABLE competencies ADD COLUMN leaderboard_type TEXT DEFAULT 'default'");

    // Version-specific migrations
    const isLegacy = sourceVersion === 'legacy' || !sourceVersion || String(sourceVersion).startsWith('1.') || String(sourceVersion).startsWith('2.0') || String(sourceVersion).startsWith('2.1') || String(sourceVersion).startsWith('2.2') || String(sourceVersion).startsWith('2.5') || String(sourceVersion).startsWith('2.6');

    if (isLegacy) {
      // Fix null/undefined is_admin_override in legacy progress rows
      await execute(db, "UPDATE staff_competency_progress SET is_admin_override = 0 WHERE is_admin_override IS NULL");
      
      // Fix any null readings_completed or quizzes_completed
      await execute(db, "UPDATE staff_competency_progress SET readings_completed = '[]' WHERE readings_completed IS NULL");
      await execute(db, "UPDATE staff_competency_progress SET quizzes_completed = '{}' WHERE quizzes_completed IS NULL");

      // Log migration in audit trail
      try {
        await execute(db, `INSERT INTO competency_audit_log (action_type, notes) VALUES ('BACKUP_MIGRATION', ?)`,
          [`Database restored and migrated from ${sourceVersion || 'legacy'} to ${APP_VERSION}`]);
      } catch (logErr) {}
    }
  } catch (err) {
    console.warn(`[Migration Warning] applyVersionMigrations for ${dbName}:`, err.message);
  }
};

app.post('/api/admin/backup/:scope', authenticateToken, requireSuperuser, async (req, res) => {
  const scope = req.params.scope; 
  try {
    const sections = await getSections();
    const filesToBackup = scope === 'all' ? ['shared', ...sections.map(s => s.name)] : ['shared', scope];
    const backupData = {};
    for (const db of filesToBackup) {
      const dbPath = path.resolve(__dirname, `${db}.db`);
      if (fs.existsSync(dbPath)) {
        const fileBuffer = fs.readFileSync(dbPath);
        backupData[db] = fileBuffer.toString('base64');
      }
    }
    const dateStr = new Date().toISOString();
    if (scope === 'all') {
      await execute(sharedDb, "INSERT OR REPLACE INTO global_settings (key, value) VALUES ('last_backup_all', ?)", [dateStr]);
    }
    for (const db of filesToBackup) {
      await execute(sharedDb, "INSERT OR REPLACE INTO global_settings (key, value) VALUES (?, ?)", [`last_backup_${db}`, dateStr]);
    }
    res.json({
      success: true,
      app_version: APP_VERSION,
      version: '2.9',
      scope: scope,
      date: dateStr,
      databases: backupData,
      backup: backupData
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/restore/:scope', authenticateToken, requireSuperuser, async (req, res) => {
  const { backup } = req.body;
  if (!backup) return res.status(400).json({ error: 'No backup data provided' });
  try {
    let payload = backup;
    let backupVersion = 'legacy'; // Default to legacy (< 2.7) if unversioned

    if (payload.app_version || payload.version) {
      backupVersion = String(payload.app_version || payload.version);
    } else if (payload.backup && (payload.backup.app_version || payload.backup.version)) {
      backupVersion = String(payload.backup.app_version || payload.backup.version);
    }

    // Extract actual database entries
    let rawDatabases = {};
    if (payload.databases && typeof payload.databases === 'object') {
      rawDatabases = payload.databases;
    } else if (payload.backup && typeof payload.backup === 'object' && !payload.backup.databases) {
      rawDatabases = payload.backup;
    } else if (payload.backup && payload.backup.databases && typeof payload.backup.databases === 'object') {
      rawDatabases = payload.backup.databases;
    } else if (typeof payload === 'object') {
      const metaKeys = ['version', 'app_version', 'backup_version', 'scope', 'date', 'created_at', 'backup', 'databases', 'success'];
      for (const [k, v] of Object.entries(payload)) {
        if (!metaKeys.includes(k) && typeof v === 'string') {
          rawDatabases[k] = v;
        }
      }
    }

    const entries = Object.entries(rawDatabases);
    if (entries.length === 0) {
      return res.status(400).json({ error: 'No valid database files found in backup payload' });
    }

    // 1. If shared database is present, restore it first
    const sharedEntry = entries.find(([k]) => k.toLowerCase() === 'shared' || k.toLowerCase() === 'shared.db');
    if (sharedEntry && sharedEntry[1]) {
      await new Promise(r => sharedDb.close(r));
      fs.writeFileSync(sharedDbPath, Buffer.from(sharedEntry[1], 'base64'));
      sharedDb = new sqlite3.Database(sharedDbPath);
      await new Promise(r => initSharedDb(sharedDb, r));
      await ensureUserColumns(sharedDb);
    }

    // 2. Restore section databases
    for (const [rawDbName, base64Data] of entries) {
      const cleanName = rawDbName.replace(/\.db$/i, '').trim();
      if (cleanName.toLowerCase() === 'shared' || !base64Data) continue;
      const safeName = cleanName.replace(/[^a-zA-Z0-9_-]/g, '');
      if (!safeName) continue;

      if (dbs[safeName]) {
        await new Promise(r => dbs[safeName].close(r));
        delete dbs[safeName];
      }

      const dbPath = path.resolve(__dirname, `${safeName}.db`);
      fs.writeFileSync(dbPath, Buffer.from(base64Data, 'base64'));

      // Reconnect and run full migrations + version-specific fixes
      const newDb = getDb(safeName);
      await new Promise(r => initDb(newDb, r));
      await ensureDbColumns(newDb);
      await applyVersionMigrations(newDb, backupVersion, safeName);
    }

    res.json({
      success: true,
      restored_version: backupVersion,
      current_version: APP_VERSION,
      message: `Database successfully restored and migrated from ${backupVersion} to ${APP_VERSION}.`
    });
  } catch(e) {
    console.error("Restore error:", e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/upload-frontend', authenticateToken, requireSuperuser, async (req, res) => {
  const { html } = req.body;
  if (!html) return res.status(400).json({error: 'No html content provided'});
  try {
    const publicDir = path.join(__dirname, 'public');
    if (!fs.existsSync(publicDir)) {
      fs.mkdirSync(publicDir);
    }
    const publicIndexPath = path.join(publicDir, 'index.html');
    fs.writeFileSync(publicIndexPath, html, 'utf8');
    res.json({ success: true });
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.post('/api/admin/settings', authenticateToken, requireSuperuser, async (req, res) => {
  const { default_renewal_period, qatrack_api_url, qatrack_api_token, enforce_prerequisites_for_competent } = req.body;
  try {
    if (default_renewal_period !== undefined) {
      await execute(sharedDb, "INSERT OR REPLACE INTO global_settings (key, value) VALUES ('default_renewal_period', ?)", [default_renewal_period.toString()]);
    }
    if (qatrack_api_url !== undefined) {
      await execute(sharedDb, "INSERT OR REPLACE INTO global_settings (key, value) VALUES ('qatrack_api_url', ?)", [qatrack_api_url.toString()]);
    }
    if (qatrack_api_token !== undefined) {
      await execute(sharedDb, "INSERT OR REPLACE INTO global_settings (key, value) VALUES ('qatrack_api_token', ?)", [qatrack_api_token.toString()]);
    }
    if (enforce_prerequisites_for_competent !== undefined) {
      await execute(sharedDb, "INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enforce_prerequisites_for_competent', ?)", [(enforce_prerequisites_for_competent ? '1' : '0')]);
    }
    res.json({ success: true });
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.post('/api/admin/test-qatrack', authenticateToken, requireSuperuser, async (req, res) => {
  let { qatrack_api_url, qatrack_api_token } = req.body;
  if (!qatrack_api_url || !qatrack_api_token) {
    return res.status(400).json({ error: 'Both API URL and Token are required to test the connection.' });
  }
  try {
    qatrack_api_url = qatrack_api_url.replace(/\/+$/, '');
    const url = `${qatrack_api_url}/qc/testlistinstances/`;
    
    const response = await fetch(url, {
      signal: AbortSignal.timeout(3000),
      headers: {
        'Authorization': `Token ${qatrack_api_token}`,
        'Accept': 'application/json'
      }
    });

    if (!response.ok) {
      return res.status(response.status).json({ error: `QATrack+ API returned status ${response.status}: ${response.statusText}` });
    }

    await response.json();
    res.json({ success: true });
  } catch(e) { 
    res.status(500).json({ error: e.message }); 
  }
});

app.post('/api/admin/sections', authenticateToken, requireSuperuser, async (req, res) => {
  const { sections } = req.body;
  try {
    await execute(sharedDb, "INSERT OR REPLACE INTO global_settings (key, value) VALUES ('sections', ?)", [JSON.stringify(sections)]);
    res.json({ success: true });
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.get('/api/admin/sections/:name/info', authenticateToken, requireSuperuser, async (req, res) => {
  const sectionName = req.params.name;
  try {
    const dbPath = path.resolve(__dirname, `${sectionName}.db`);
    if (!fs.existsSync(dbPath)) return res.json({ competencies: 0, quizzes: 0, categories: 0 });
    const dbInstance = getDb(sectionName);
    const comps = await query(dbInstance, "SELECT count(*) as c FROM competencies");
    const quizzes = await query(dbInstance, "SELECT count(*) as c FROM quizzes");
    const categories = await query(dbInstance, "SELECT count(DISTINCT category) as c FROM competencies");
    res.json({ competencies: comps[0].c, quizzes: quizzes[0].c, categories: categories[0].c });
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.delete('/api/admin/sections/:name', authenticateToken, requireSuperuser, async (req, res) => {
  const sectionName = req.params.name;
  try {
    let sections = await getSections();
    sections = sections.filter(s => s.name !== sectionName);
    await execute(sharedDb, "INSERT OR REPLACE INTO global_settings (key, value) VALUES ('sections', ?)", [JSON.stringify(sections)]);
    const dbPath = path.resolve(__dirname, `${sectionName}.db`);
    if (fs.existsSync(dbPath)) {
      fs.renameSync(dbPath, `${dbPath}.deleted.${Date.now()}`); // Acts as an archive safety-net
    }
    res.json({ success: true });
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.get('/api/admin/uploads/stats', authenticateToken, requireSuperuser, async (req, res) => {
  try {
    const sections = await getSections();
    const stats = [];
    for (const section of sections) {
      const uploadDir = path.join(__dirname, 'public', 'uploads', section.name);
      let bytes = getFolderSize(uploadDir);
      
      try {
        const dbInstance = getDb(section.name);
        const paSubmissions = await query(dbInstance, `SELECT trainee_responses FROM pre_assessment_submissions`);
        for (const sub of paSubmissions) {
          let responses = {};
          try {
            responses = typeof sub.trainee_responses === 'string' ? JSON.parse(sub.trainee_responses || '{}') : sub.trainee_responses;
          } catch(e) {}
          
          if (!responses) continue;
          const files = [];
          if (responses._uploaded_files && Array.isArray(responses._uploaded_files)) {
            files.push(...responses._uploaded_files);
          } else if (responses._uploaded_file) {
            files.push(responses._uploaded_file);
          }
          
          for (const f of files) {
            if (f && f.file_data) {
              const base64Data = f.file_data.split(',')[1] || '';
              const sizeInBytes = Math.floor((base64Data.length * 3) / 4);
              bytes += sizeInBytes;
            }
          }
        }
      } catch(e) {
        console.warn(`Could not add pre-assessment sizes for section ${section.name}:`, e.message);
      }
      
      stats.push({ section: section.name, bytes });
    }
    res.json(stats);
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.delete('/api/admin/uploads/:section', authenticateToken, requireSuperuser, async (req, res) => {
  try {
    const section = req.params.section;
    const uploadDir = path.join(__dirname, 'public', 'uploads', section);
    if (fs.existsSync(uploadDir)) fs.rmSync(uploadDir, { recursive: true, force: true });
    const dbInstance = getDb(section);
    await execute(dbInstance, `DELETE FROM file_uploads`);
    res.json({success: true});
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.get('/api/admin/uploads/:section/backup', authenticateToken, requireSuperuser, async (req, res) => {
  const section = req.params.section;
  try {
    const dbInstance = getDb(section);

    // Fetch all users to map user_id -> user details
    const users = await query(sharedDb, `SELECT id, full_name, username FROM users`);
    const userMap = {};
    users.forEach(u => {
      userMap[u.id] = u;
    });

    // Fetch all competencies in this section to map competency_id -> task name
    const competencies = await query(dbInstance, `SELECT id, task_name FROM competencies`);
    const compMap = {};
    competencies.forEach(c => {
      compMap[c.id] = c;
    });

    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    let hasFiles = false;

    // Helper to sanitize path components
    const sanitizePath = (str) => {
      return (str || '').replace(/[\\/:*?"<>|]/g, '_').trim();
    };

    // 1. Process regular file uploads from disk
    let regularUploads = [];
    try {
      regularUploads = await query(dbInstance, `SELECT * FROM file_uploads`);
    } catch (e) {
      console.warn(`Could not query file_uploads for section ${section}:`, e.message);
    }

    for (const upload of regularUploads) {
      const u = userMap[upload.user_id] || { full_name: `User_${upload.user_id}`, username: `user_${upload.user_id}` };
      const comp = compMap[upload.competency_id] || { task_name: `Competency_${upload.competency_id}` };
      
      const absolutePath = path.join(__dirname, 'public', upload.file_path);
      if (fs.existsSync(absolutePath)) {
        try {
          const fileContent = fs.readFileSync(absolutePath);
          const folderName = `${sanitizePath(u.full_name)} (${sanitizePath(u.username)})`;
          const compFolderName = sanitizePath(comp.task_name);
          const zipPath = `${folderName}/${compFolderName}/${sanitizePath(upload.file_name)}`;
          
          zip.addFile(zipPath, fileContent);
          hasFiles = true;
        } catch (err) {
          console.error(`Failed to read file ${absolutePath}:`, err.message);
        }
      }
    }

    // 2. Process pre-assessment submissions from database (stored as base64 in JSON)
    let preAssessments = [];
    try {
      preAssessments = await query(dbInstance, `SELECT * FROM pre_assessment_submissions`);
    } catch (e) {
      console.warn(`Could not query pre_assessment_submissions for section ${section}:`, e.message);
    }

    for (const sub of preAssessments) {
      const u = userMap[sub.trainee_id] || { full_name: `User_${sub.trainee_id}`, username: `user_${sub.trainee_id}` };
      const comp = compMap[sub.competency_id] || { task_name: `Competency_${sub.competency_id}` };
      
      let responses = {};
      try {
        responses = typeof sub.trainee_responses === 'string' ? JSON.parse(sub.trainee_responses || '{}') : sub.trainee_responses;
      } catch (e) {}
      
      if (!responses) continue;
      
      const files = [];
      if (responses._uploaded_files && Array.isArray(responses._uploaded_files)) {
        files.push(...responses._uploaded_files);
      } else if (responses._uploaded_file) {
        files.push(responses._uploaded_file);
      }
      
      for (const f of files) {
        if (f && f.file_data && f.file_name) {
          try {
            const parts = f.file_data.split(',');
            const base64Data = parts[1] || parts[0] || '';
            const fileBuffer = Buffer.from(base64Data, 'base64');
            
            const folderName = `${sanitizePath(u.full_name)} (${sanitizePath(u.username)})`;
            const compFolderName = sanitizePath(comp.task_name);
            const zipPath = `${folderName}/${compFolderName}/${sanitizePath(f.file_name)}`;
            
            zip.addFile(zipPath, fileBuffer);
            hasFiles = true;
          } catch (e) {
            console.error('Failed to parse base64 for pre-assessment backup file:', e.message);
          }
        }
      }
    }

    if (!hasFiles) {
      return res.status(404).json({ error: `No uploads found for section: ${section}` });
    }

    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename=uploads_backup_${section}.zip`);
    res.send(zip.toBuffer());
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/admin/uploads/:section/users', authenticateToken, requireSuperuser, async (req, res) => {
  const section = req.params.section;
  try {
    const dbInstance = getDb(section);
    const uploads = await query(dbInstance, `SELECT * FROM file_uploads`);
    const users = await query(sharedDb, `SELECT id, full_name, username FROM users`);
    const userMap = {};
    users.forEach(u => userMap[u.id] = u);
    
    const userStats = {};
    
    // Add competency physical file uploads
    for (const file of uploads) {
      const uId = file.user_id;
      if (!userStats[uId]) {
        const u = userMap[uId] || { full_name: `User ID ${uId}`, username: 'unknown' };
        userStats[uId] = {
          user_id: uId,
          full_name: u.full_name,
          username: u.username,
          bytes: 0,
          files_count: 0
        };
      }
      try {
        const absolutePath = path.join(__dirname, 'public', decodeURIComponent(file.file_path));
        if (fs.existsSync(absolutePath)) {
          const stat = fs.statSync(absolutePath);
          userStats[uId].bytes += stat.size;
        }
      } catch (e) {
        console.warn(`Could not stat file ${file.file_path}:`, e.message);
      }
      userStats[uId].files_count++;
    }
    
    // Add trainee pre-assessment database uploads
    const paSubmissions = await query(dbInstance, `SELECT trainee_id, trainee_responses FROM pre_assessment_submissions`);
    for (const sub of paSubmissions) {
      let responses = {};
      try {
        responses = typeof sub.trainee_responses === 'string' ? JSON.parse(sub.trainee_responses || '{}') : sub.trainee_responses;
      } catch (e) {}
      
      if (!responses) continue;
      
      const files = [];
      if (responses._uploaded_files && Array.isArray(responses._uploaded_files)) {
        files.push(...responses._uploaded_files);
      } else if (responses._uploaded_file) {
        files.push(responses._uploaded_file);
      }
      
      if (files.length === 0) continue;
      
      const uId = sub.trainee_id;
      if (!userStats[uId]) {
        const u = userMap[uId] || { full_name: `User ID ${uId}`, username: 'unknown' };
        userStats[uId] = {
          user_id: uId,
          full_name: u.full_name,
          username: u.username,
          bytes: 0,
          files_count: 0
        };
      }
      
      for (const f of files) {
        if (f && f.file_data) {
          try {
            const base64Data = f.file_data.split(',')[1] || '';
            const sizeInBytes = Math.floor((base64Data.length * 3) / 4);
            userStats[uId].bytes += sizeInBytes;
            userStats[uId].files_count++;
          } catch(e) {}
        }
      }
    }
    
    const result = Object.values(userStats).sort((a, b) => b.bytes - a.bytes);
    res.json(result);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

async function getCompetenciesWithGroups(dbInstance) {
  const comps = await query(dbInstance, "SELECT * FROM competencies ORDER BY display_order ASC, id ASC");
  let compGroups = [];
  try {
    compGroups = await query(dbInstance, "SELECT competency_id, group_name FROM competency_groups");
  } catch(e) {}

  const groupsByComp = {};
  compGroups.forEach(cg => {
    if (!groupsByComp[cg.competency_id]) groupsByComp[cg.competency_id] = [];
    groupsByComp[cg.competency_id].push(cg.group_name);
  });

  comps.forEach(c => {
    c.target_groups = groupsByComp[c.id] || [];
    try {
      let tu = typeof c.target_users === 'string' ? JSON.parse(c.target_users || '[]') : c.target_users;
      while (typeof tu === 'string') tu = JSON.parse(tu);
      c.target_users = Array.isArray(tu) ? tu : [];
    } catch(e) {
      c.target_users = [];
    }
  });

  return comps;
}

function isUserApplicableForComp(user, comp) {
  if (!user || !comp) return false;
  const inGroup = Array.isArray(comp.target_groups) && comp.target_groups.includes(user.designation);
  const inUsers = Array.isArray(comp.target_users) && comp.target_users.includes(user.id);
  return inGroup || inUsers;
}

app.get('/api/admin/reports/all-training-records-zip', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const targetSection = req.query.section || 'all';
    let activeUsers = await query(sharedDb, "SELECT * FROM users WHERE is_active = 1 ORDER BY full_name ASC");
    if (activeUsers.length === 0) {
      return res.status(404).json({ error: "No active users found." });
    }

    if (targetSection !== 'all') {
      activeUsers = activeUsers.filter(u => {
        try {
          const act = typeof u.active_in === 'string' ? JSON.parse(u.active_in) : u.active_in;
          return Array.isArray(act) && act.includes(targetSection);
        } catch(e) { return true; }
      });
      if (activeUsers.length === 0) {
        return res.status(404).json({ error: `No active users found for section: ${targetSection}` });
      }
    }

    const allUsersList = await query(sharedDb, "SELECT id, full_name, username FROM users");
    const userMap = {};
    allUsersList.forEach(u => { userMap[u.id] = u.full_name || u.username; });

    const sections = await getSections();
    let activeSections = sections.filter(s => s.active !== false);
    if (targetSection !== 'all') {
      activeSections = activeSections.filter(s => s.name === targetSection);
    }

    // Cache competencies and progress for each section
    const sectionData = {};
    for (const sec of activeSections) {
      const dbInstance = getDb(sec.name);
      const comps = await getCompetenciesWithGroups(dbInstance);
      const progressList = await query(dbInstance, "SELECT * FROM staff_competency_progress");
      
      let auditLogs = [];
      try {
        auditLogs = await query(dbInstance, "SELECT * FROM competency_audit_log ORDER BY timestamp DESC");
      } catch (e) { auditLogs = []; }

      sectionData[sec.name] = {
        competencies: comps,
        progressList: progressList,
        auditLogs: auditLogs
      };
    }

    const zip = new AdmZip();

    for (const u of activeUsers) {
      const userActiveSections = [];
      try {
        const parsed = typeof u.active_in === 'string' ? JSON.parse(u.active_in) : u.active_in;
        if (Array.isArray(parsed)) userActiveSections.push(...parsed);
      } catch(e) {}

      // Generate PDF for user
      const pdfBuffer = await new Promise((resolve, reject) => {
        const doc = new PDFDocument({ margin: 36, size: 'A4', bufferPages: true });
        const chunks = [];
        doc.on('data', chunk => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        // Header
        doc.rect(36, 36, 523, 40).fill('#1e3a8a');
        doc.fillColor('#ffffff').fontSize(14).font('Helvetica-Bold').text('IR(ME)R Clinical Competency & Training Record', 46, 45);
        doc.fontSize(9).font('Helvetica').text(`System: Compass Competency Matrix | Generated: ${new Date().toLocaleDateString('en-GB')} ${new Date().toLocaleTimeString('en-GB')}`, 46, 62);
        
        doc.y = 88;

        // User Meta Box
        doc.rect(36, 88, 523, 50).fillAndStroke('#f8fafc', '#cbd5e1');
        doc.fillColor('#0f172a').fontSize(9).font('Helvetica-Bold');
        
        doc.text('Staff Name:', 46, 96);
        doc.font('Helvetica').text(u.full_name || '-', 115, 96);

        doc.font('Helvetica-Bold').text('Designation:', 300, 96);
        doc.font('Helvetica').text(u.designation || '-', 375, 96);

        doc.font('Helvetica-Bold').text('Username:', 46, 112);
        doc.font('Helvetica').text(u.username || '-', 115, 112);

        doc.font('Helvetica-Bold').text('Date in Post:', 300, 112);
        doc.font('Helvetica').text(u.date_in_post ? new Date(u.date_in_post).toLocaleDateString('en-GB') : 'Not specified', 375, 112);

        doc.font('Helvetica-Bold').text('Active In:', 46, 126);
        doc.font('Helvetica').text(userActiveSections.length > 0 ? userActiveSections.join(', ') : 'All Active Sections', 115, 126);

        doc.y = 150;

        // Iterate through all active sections
        for (const sec of activeSections) {
          const sData = sectionData[sec.name];
          if (!sData) continue;

          const userApplicableComps = sData.competencies.filter(c => isUserApplicableForComp(u, c));
          if (userApplicableComps.length === 0) continue;

          // Check if space needed for section header
          if (doc.y > doc.page.height - 100) {
            doc.addPage();
          }

          doc.moveDown(0.5);
          const startSecY = doc.y;
          doc.rect(36, startSecY, 523, 20).fill('#e2e8f0');
          doc.fillColor('#1e293b').fontSize(10).font('Helvetica-Bold').text(`SECTION: ${sec.name.toUpperCase()}`, 44, startSecY + 5);
          doc.y = startSecY + 25;

          const userProgressMap = {};
          sData.progressList.filter(p => p.user_id === u.id).forEach(p => {
            userProgressMap[p.competency_id] = p;
          });

          // Table Header
          const renderTableHeader = (headerY) => {
            doc.rect(36, headerY, 523, 16).fill('#f1f5f9');
            doc.fillColor('#334155').fontSize(8).font('Helvetica-Bold');
            doc.text('Category', 40, headerY + 4, { width: 85 });
            doc.text('Task Name', 125, headerY + 4, { width: 145 });
            doc.text('Status', 270, headerY + 4, { width: 45, align: 'center' });
            doc.text('Date', 320, headerY + 4, { width: 60 });
            doc.text('Assessor', 380, headerY + 4, { width: 75 });
            doc.text('Comment', 460, headerY + 4, { width: 95 });
          };

          renderTableHeader(doc.y);
          doc.y += 18;

          for (let i = 0; i < userApplicableComps.length; i++) {
            const comp = userApplicableComps[i];
            const prog = userProgressMap[comp.id];
            const status = prog ? (prog.current_status || 't').toUpperCase() : 'T';
            const dateSigned = (prog && prog.date_signed_off) ? new Date(prog.date_signed_off).toLocaleDateString('en-GB') : '-';
            const assessor = (prog && prog.assessor_id) ? (userMap[prog.assessor_id] || 'System') : '-';
            const comment = (prog && prog.signoff_comment) ? prog.signoff_comment : '-';

            if (doc.y > doc.page.height - 45) {
              doc.addPage();
              renderTableHeader(doc.y);
              doc.y += 18;
            }

            const rowY = doc.y;
            if (i % 2 === 1) {
              doc.rect(36, rowY, 523, 16).fill('#f8fafc');
            }

              doc.fillColor('#1e293b').fontSize(7.5).font('Helvetica');
              doc.text(comp.category || '-', 40, rowY + 3, { width: 85, lineBreak: false });
              doc.text(comp.task_name || '-', 125, rowY + 3, { width: 145, lineBreak: false });
              
              // Status Badge
              let badgeBg = '#fef08a';
              let badgeTxt = '#854d0e';
              if (status === 'M') { badgeBg = '#e9d5ff'; badgeTxt = '#6b21a8'; }
              else if (status === 'A') { badgeBg = '#fed7aa'; badgeTxt = '#9a3412'; }
              else if (status === 'C') { badgeBg = '#bbf7d0'; badgeTxt = '#166534'; }
              else if (status === 'X') { badgeBg = '#bfdbfe'; badgeTxt = '#1e40af'; }
              
              doc.rect(280, rowY + 2, 25, 12).fill(badgeBg);
              doc.fillColor(badgeTxt).fontSize(7).font('Helvetica-Bold').text(status, 280, rowY + 4, { width: 25, align: 'center' });

              doc.fillColor('#334155').fontSize(7.5).font('Helvetica');
              doc.text(dateSigned, 320, rowY + 3, { width: 60, lineBreak: false });
              doc.text(assessor, 380, rowY + 3, { width: 75, lineBreak: false });
              doc.text(comment, 460, rowY + 3, { width: 95, lineBreak: false });

              doc.y = rowY + 16;
          }
        }

        // Audit Trail Section
        if (doc.y > doc.page.height - 120) {
          doc.addPage();
        }

        doc.moveDown(1);
        const auditHeaderY = doc.y;
        doc.rect(36, auditHeaderY, 523, 18).fill('#0f172a');
        doc.fillColor('#ffffff').fontSize(9).font('Helvetica-Bold').text('ACTION LOGS & AUDIT TRAIL', 44, auditHeaderY + 5);
        doc.y = auditHeaderY + 24;

        // Gather user logs from all sections
        const allUserLogs = [];
        for (const sec of activeSections) {
          const sData = sectionData[sec.name];
          if (sData && sData.auditLogs) {
            sData.auditLogs.filter(l => l.target_user_id === u.id).forEach(l => {
              allUserLogs.push({ ...l, section: sec.name });
            });
          }
        }
        allUserLogs.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));

        if (allUserLogs.length === 0) {
          doc.fillColor('#64748b').fontSize(8).font('Helvetica-Oblique').text('No audit logs recorded for this user.', 44, doc.y);
          doc.y += 15;
        } else {
          for (const log of allUserLogs.slice(0, 50)) {
            if (doc.y > doc.page.height - 35) {
              doc.addPage();
            }
            const logDate = log.timestamp ? new Date(log.timestamp).toLocaleDateString('en-GB') + ' ' + new Date(log.timestamp).toLocaleTimeString('en-GB') : '-';
            const actionBy = log.actioned_by_id ? (userMap[log.actioned_by_id] || `User #${log.actioned_by_id}`) : 'System';
            
            doc.fillColor('#475569').fontSize(7.5).font('Helvetica-Bold').text(`[${log.section}] ${logDate} - ${log.action_type || 'UPDATE'}: `, 44, doc.y, { continued: true });
            doc.font('Helvetica').text(`Actioned by ${actionBy}. ${log.previous_status ? 'Previous: ' + log.previous_status.toUpperCase() + ' | ' : ''}${log.new_status ? 'New: ' + log.new_status.toUpperCase() + ' | ' : ''}"${log.notes || ''}"`);
            doc.y += 3;
          }
        }

        // Add page numbers and footers across all buffered pages
        const pages = doc.bufferedPageRange();
        for (let i = 0; i < pages.count; i++) {
          doc.switchToPage(i);
          doc.rect(36, doc.page.height - 25, 523, 0.5).fill('#cbd5e1');
          doc.fillColor('#64748b').fontSize(7.5).font('Helvetica').text(
            `IR(ME)R 2017 Clinical Competency Record - ${u.full_name} (${u.username}) | Page ${i + 1} of ${pages.count}`,
            36,
            doc.page.height - 18,
            { align: 'center', width: 523 }
          );
        }

        doc.end();
      });

      const safeFilename = `${(u.full_name || 'User').replace(/[^a-zA-Z0-9_\-\.]/g, '_')}_${(u.username || u.id).replace(/[^a-zA-Z0-9_\-\.]/g, '_')}_Training_Record.pdf`;
      zip.addFile(safeFilename, pdfBuffer);
    }

    const zipFilename = targetSection === 'all'
      ? `all_users_training_records_${new Date().toISOString().split('T')[0]}.zip`
      : `users_training_records_${targetSection.toLowerCase()}_${new Date().toISOString().split('T')[0]}.zip`;

    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename=${zipFilename}`);
    res.send(zip.toBuffer());
  } catch (error) {
    console.error("Error generating training records PDF ZIP:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/reports/overview-matrix-pdf/:section?', authenticateToken, requireAdmin, async (req, res) => {
  const targetSection = req.params.section || req.query.section || 'all';
  try {
    const pdfBuffer = await generateOverviewMatrixPdfBuffer(targetSection);
    const filename = targetSection === 'all' 
      ? `competency_matrix_all_sections_${new Date().toISOString().split('T')[0]}.pdf`
      : `competency_matrix_${targetSection.toLowerCase()}_${new Date().toISOString().split('T')[0]}.pdf`;

    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename=${filename}`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error("Error generating overview matrix PDF:", error);
    res.status(500).json({ error: error.message });
  }
});

function drawFormCheckbox(doc, x, y, checked, size = 10) {
  doc.save();
  doc.rect(x, y, size, size).lineWidth(0.8).strokeColor('#475569').stroke();
  if (checked) {
    doc.rect(x + 0.5, y + 0.5, size - 1, size - 1).fillColor('#dcfce7').fill();
    doc.save();
    doc.lineWidth(1.6)
       .strokeColor('#15803d')
       .lineCap('round')
       .lineJoin('round')
       .moveTo(x + 2, y + size * 0.52)
       .lineTo(x + size * 0.4, y + size - 2.5)
       .lineTo(x + size - 2, y + 2.5)
       .stroke();
    doc.restore();
  }
  doc.restore();
}

function renderCompetencyAssessmentForm(doc, data) {
  const { section, comp, allCompsMap, quizzesMap, user, progress, userAllProgressMap, userMap } = data;
  const isBlank = !user;

  // Header Banner
  doc.rect(36, 36, 523, 38).fill('#1e3a8a');
  doc.fillColor('#ffffff').fontSize(12).font('Helvetica-Bold').text('IR(ME)R Clinical Competency & Assessment Record', 46, 43, { lineBreak: false });
  doc.fontSize(8).font('Helvetica').text(`Section: ${section} | Category: ${comp.category || 'General'}`, 46, 58, { lineBreak: false });
  doc.fontSize(8).font('Helvetica-Bold').text(`Renewal: ${comp.renewal_period_months || 36} Months`, 440, 58, { lineBreak: false, align: 'right', width: 110 });

  // Task Name Box
  doc.rect(36, 80, 523, 32).fillAndStroke('#f8fafc', '#cbd5e1');
  doc.fillColor('#0f172a').fontSize(8).font('Helvetica-Bold').text('COMPETENCY TASK / OBJECTIVE:', 44, 86, { lineBreak: false });
  doc.fontSize(10).font('Helvetica-Bold').fillColor('#1e3a8a').text(comp.task_name || 'Unnamed Competency', 44, 97, { width: 505, lineBreak: false, ellipsis: true });

  // Trainee Metadata Box
  doc.rect(36, 118, 523, 44).fillAndStroke('#ffffff', '#cbd5e1');
  doc.fillColor('#334155').fontSize(7.5).font('Helvetica-Bold');
  
  doc.text('Candidate Name:', 44, 125, { lineBreak: false });
  doc.font('Helvetica').text(isBlank ? '____________________________________' : (user.full_name || 'N/A'), 125, 125, { width: 180, lineBreak: false });

  doc.font('Helvetica-Bold').text('Staff ID / Username:', 320, 125, { lineBreak: false });
  doc.font('Helvetica').text(isBlank ? '________________________' : (user.username || 'N/A'), 415, 125, { width: 135, lineBreak: false });

  doc.font('Helvetica-Bold').text('Designation:', 44, 142, { lineBreak: false });
  doc.font('Helvetica').text(isBlank ? '____________________________________' : (user.designation || 'N/A'), 125, 142, { width: 180, lineBreak: false });

  doc.font('Helvetica-Bold').text('Date Started:', 320, 142, { lineBreak: false });
  doc.font('Helvetica').text(isBlank ? '____ / ____ / ________' : (progress && progress.date_started ? new Date(progress.date_started).toLocaleDateString('en-GB') : 'Not Recorded'), 415, 142, { width: 135, lineBreak: false });

  // Section Header: Prerequisites & Milestones
  let currentY = 172;
  doc.rect(36, currentY, 523, 18).fill('#0f172a');
  doc.fillColor('#ffffff').fontSize(8.5).font('Helvetica-Bold').text('PREREQUISITE TASKS & TRAINING MILESTONES CHECKLIST', 44, currentY + 5, { lineBreak: false });
  currentY += 22;

  // Table Header for prerequisites
  doc.rect(36, currentY, 523, 16).fill('#f1f5f9');
  doc.fillColor('#475569').fontSize(7).font('Helvetica-Bold');
  doc.text('Done', 42, currentY + 4, { width: 25, align: 'center', lineBreak: false });
  doc.text('Type', 72, currentY + 4, { width: 65, lineBreak: false });
  doc.text('Prerequisite Requirement / Item Description', 142, currentY + 4, { width: 230, lineBreak: false });
  doc.text('Verification / Evidence', 380, currentY + 4, { width: 170, lineBreak: false });
  currentY += 18;

  // Collect all prerequisites
  const items = [];

  // 1. Reading prerequisites
  if (comp.requires_instructions) {
    let rps = [];
    try { rps = JSON.parse(comp.reading_prerequisites || '[]'); } catch(e) {}
    if (rps.length === 0) rps = [{ id: 'default', name: 'Read Protocol Instructions & Standard Operating Procedures' }];
    rps.forEach(rp => {
      let isDone = false;
      if (!isBlank && progress) {
        try {
          const doneList = JSON.parse(progress.readings_completed || '[]');
          if (Array.isArray(doneList) && doneList.includes(rp.id)) isDone = true;
          else if (progress.instructions_read === 1) isDone = true;
        } catch(e) {}
      }
      items.push({
        type: 'Reading',
        name: rp.name || 'Protocol Instruction',
        done: isDone,
        evidence: isBlank ? 'Date: _________  Sign: _________' : (isDone ? 'Completed' : 'Pending')
      });
    });
  }

  // 2. Prerequisite Competencies
  if (comp.requires_prerequisite_competencies) {
    let pComps = [];
    try { pComps = JSON.parse(comp.prerequisite_competencies || '[]'); } catch(e) {}
    pComps.forEach(pcId => {
      const pc = (allCompsMap && allCompsMap[pcId]) ? allCompsMap[pcId] : { task_name: `Competency #${pcId}` };
      let isDone = false;
      if (!isBlank && userAllProgressMap) {
        const pcProg = userAllProgressMap[pcId];
        if (pcProg && ['c', 'x'].includes(pcProg.current_status)) isDone = true;
      }
      items.push({
        type: 'Prerequisite',
        name: pc.task_name,
        done: isDone,
        evidence: isBlank ? 'Date Achieved: _________' : (isDone ? 'Achieved (Competent)' : 'Not Yet Achieved')
      });
    });
  }

  // 3. Quizzes
  if (comp.requires_quiz) {
    let qIds = [];
    try { qIds = JSON.parse(comp.quiz_ids || '[]'); } catch(e) {}
    if (qIds.length === 0) qIds = ['standard'];
    qIds.forEach(qId => {
      const q = (quizzesMap && quizzesMap[qId]) ? quizzesMap[qId] : { title: 'Competency Knowledge Quiz' };
      let isDone = false;
      let scoreText = isBlank ? 'Score: ____%  Date: _________' : 'Not Passed';
      if (!isBlank && progress) {
        try {
          const qDone = JSON.parse(progress.quizzes_completed || '{}');
          if (qDone[qId] && qDone[qId].passed) {
            isDone = true;
            scoreText = 'Passed (' + (qDone[qId].score !== undefined ? qDone[qId].score + '%' : '100%') + ')';
          } else if (progress.quiz_passed === 1) {
            isDone = true;
            scoreText = 'Passed' + (progress.quiz_score !== null ? ' (' + progress.quiz_score + '%)' : '');
          }
        } catch(e) {}
      }
      items.push({
        type: 'Quiz / Exam',
        name: q.title || 'Knowledge Assessment Quiz',
        done: isDone,
        evidence: scoreText
      });
    });
  }

  // 4. QATrack / Practical Evidence
  if (comp.qatrack_requirements) {
    let qReqs = [];
    try { qReqs = JSON.parse(comp.qatrack_requirements || '[]'); } catch(e) {}
    qReqs.forEach(qr => {
      const reqCount = qr.count || 1;
      let doneCount = 0;
      if (!isBlank && progress) {
        try {
          const qd = JSON.parse(progress.qatrack_records_detail || '{}');
          doneCount = qd[qr.identifier] || progress.qatrack_records || 0;
        } catch(e) {}
      }
      const isDone = doneCount >= reqCount;
      items.push({
        type: 'Practical QC',
        name: `QC Test: ${qr.identifier || 'Machine Quality Control'} (Req: ${reqCount} reps)`,
        done: isDone,
        evidence: isBlank ? `Completed: ____ / ${reqCount}` : `${doneCount} / ${reqCount}${isDone ? ' (Completed)' : ''}`
      });
    });
  }

  // 5. Case logs / Planning logs
  if (comp.required_plan_count > 0 || comp.requires_case_logs) {
    const reqPlans = comp.required_plan_count || 1;
    items.push({
      type: 'Case Logs',
      name: `Clinical Case Logs (Required: ${reqPlans} cases)`,
      done: false,
      evidence: isBlank ? `Logged: ____ / ${reqPlans}` : 'Logged / Verified'
    });
  }

  if (items.length === 0) {
    items.push({
      type: 'Standard',
      name: 'Practical clinical training and assessment of procedure under supervision',
      done: !isBlank && progress && ['c', 'x', 'm'].includes(progress.current_status),
      evidence: isBlank ? 'Date: _________  Sign: _________' : (progress && ['c', 'x', 'm'].includes(progress.current_status) ? 'Completed' : 'In Progress')
    });
  }

  // Draw items
  items.forEach((item, idx) => {
    const rowY = currentY;
    if (idx % 2 === 1) {
      doc.rect(36, rowY, 523, 16).fill('#f8fafc');
    }

    drawFormCheckbox(doc, 48, rowY + 3, item.done, 9);
    doc.fillColor('#64748b').fontSize(6.5).font('Helvetica-Bold').text(item.type, 72, rowY + 4, { width: 65, lineBreak: false });
    doc.fillColor('#1e293b').fontSize(7.5).font('Helvetica').text(item.name, 142, rowY + 4, { width: 230, lineBreak: false, ellipsis: true });
    doc.fillColor('#334155').fontSize(7).font('Helvetica').text(item.evidence, 380, rowY + 4, { width: 170, lineBreak: false, ellipsis: true });

    currentY = rowY + 16;
  });

  // Assessor Sign-Off Card
  currentY += 8;
  doc.rect(36, currentY, 523, 18).fill('#0f172a');
  doc.fillColor('#ffffff').fontSize(8.5).font('Helvetica-Bold').text('CLINICAL ASSESSMENT & FORMAL SIGN-OFF', 44, currentY + 5, { lineBreak: false });
  currentY += 22;

  // Level Awarded Boxes
  doc.rect(36, currentY, 523, 26).fillAndStroke('#f8fafc', '#cbd5e1');
  doc.fillColor('#0f172a').fontSize(7.5).font('Helvetica-Bold').text('Competency Level Awarded:', 44, currentY + 8, { lineBreak: false });

  const statusVal = (!isBlank && progress) ? (progress.current_status || '').toLowerCase() : '';
  
  drawFormCheckbox(doc, 190, currentY + 7, statusVal === 't', 9);
  doc.fillColor('#854d0e').fontSize(7).font('Helvetica-Bold').text('[T] Training', 203, currentY + 8, { lineBreak: false });

  drawFormCheckbox(doc, 275, currentY + 7, statusVal === 'm', 9);
  doc.fillColor('#6b21a8').fontSize(7).font('Helvetica-Bold').text('[M] Meets Reqs', 288, currentY + 8, { lineBreak: false });

  drawFormCheckbox(doc, 370, currentY + 7, statusVal === 'c', 9);
  doc.fillColor('#166534').fontSize(7).font('Helvetica-Bold').text('[C] Competent', 383, currentY + 8, { lineBreak: false });

  drawFormCheckbox(doc, 465, currentY + 7, statusVal === 'x', 9);
  doc.fillColor('#1e40af').fontSize(7).font('Helvetica-Bold').text('[X] Trainer', 478, currentY + 8, { lineBreak: false });

  currentY += 32;

  // Assessor Details Box
  doc.rect(36, currentY, 523, 76).fillAndStroke('#ffffff', '#cbd5e1');
  doc.fillColor('#334155').fontSize(7.5).font('Helvetica-Bold');

  const assessorName = (!isBlank && progress && progress.assessor_id && userMap) ? (userMap[progress.assessor_id] || `Assessor #${progress.assessor_id}`) : (isBlank ? '____________________________________' : 'Not Signed Off');
  const signDate = (!isBlank && progress && progress.date_signed_off) ? new Date(progress.date_signed_off).toLocaleDateString('en-GB') : (isBlank ? '____ / ____ / ________' : 'Pending');

  doc.text('Assessor Name:', 44, currentY + 8, { lineBreak: false });
  doc.font('Helvetica').text(assessorName, 125, currentY + 8, { width: 180, lineBreak: false });

  doc.font('Helvetica-Bold').text('Date Assessed:', 320, currentY + 8, { lineBreak: false });
  doc.font('Helvetica').text(signDate, 415, currentY + 8, { width: 135, lineBreak: false });

  doc.font('Helvetica-Bold').text('Assessor Signature:', 44, currentY + 24, { lineBreak: false });
  doc.font('Helvetica').text(isBlank ? '____________________________________' : (progress && progress.date_signed_off ? '[Signed Electronically in Compilot]' : '____________________________________'), 140, currentY + 24, { width: 220, lineBreak: false });

  doc.font('Helvetica-Bold').text('Assessor Feedback / Comments:', 44, currentY + 40, { lineBreak: false });
  const commentText = (!isBlank && progress && progress.signoff_comment) ? progress.signoff_comment : (isBlank ? '____________________________________________________________________________________________________' : 'None recorded');
  doc.font('Helvetica').fillColor('#1e293b').fontSize(7).text(commentText, 44, currentY + 52, { width: 505, height: 20, lineBreak: true });

  // Footer
  doc.rect(36, 785, 523, 0.5).fill('#cbd5e1');
  doc.fillColor('#64748b').fontSize(6.5).font('Helvetica').text(
    'This document is a formal record of clinical training and competency under IR(ME)R 2017. Generated electronically by Compass.',
    36,
    792,
    { align: 'center', width: 523, lineBreak: false }
  );
}

async function generateOverviewMatrixPdfBuffer(targetSection = 'all') {
  const allSections = await getSections();
  let sectionsToExport = [];
  if (targetSection === 'all') {
    sectionsToExport = allSections.filter(s => s.active !== false);
  } else {
    const found = allSections.find(s => s.name.toLowerCase() === targetSection.toLowerCase());
    sectionsToExport = found ? [found] : [{ name: targetSection }];
  }

  const users = await query(sharedDb, "SELECT * FROM users WHERE is_active = 1 ORDER BY full_name ASC");

  return new Promise(async (resolve, reject) => {
    const doc = new PDFDocument({ margin: 0, size: 'A4', layout: 'landscape', bufferPages: true });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const tableLeft = 20;
    const tableWidth = 802;
    const catColWidth = 100;
    const taskColWidth = 190;
    const remainingWidth = tableWidth - catColWidth - taskColWidth;
    const pageSectionMap = {};

    let isFirstSection = true;

    for (const sec of sectionsToExport) {
      const secName = sec.name;
      const dbInstance = getDb(secName);
      let comps = [];
      let progress = [];
      try {
        comps = await query(dbInstance, "SELECT * FROM competencies ORDER BY display_order ASC, id ASC");
        progress = await query(dbInstance, "SELECT * FROM staff_competency_progress");
      } catch(e) {}

      const sectionUsers = users.filter(u => {
        try {
          const act = typeof u.active_in === 'string' ? JSON.parse(u.active_in) : u.active_in;
          return Array.isArray(act) && act.includes(secName);
        } catch(e) { return true; }
      });

      const progressMap = {};
      progress.forEach(p => {
        progressMap[p.user_id + '_' + p.competency_id] = p;
      });

      const MAX_USERS_PER_VIEW = 22;
      const totalBatches = Math.ceil(sectionUsers.length / MAX_USERS_PER_VIEW) || 1;

      for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
        const batchUsers = sectionUsers.slice(batchIdx * MAX_USERS_PER_VIEW, (batchIdx + 1) * MAX_USERS_PER_VIEW);
        const userColWidth = batchUsers.length > 0 ? (remainingWidth / batchUsers.length) : remainingWidth;

        if (!isFirstSection || batchIdx > 0) {
          doc.addPage();
        }
        isFirstSection = false;

        const currentPageIndex = doc.bufferedPageRange().count - 1;
        pageSectionMap[currentPageIndex] = secName;

        const renderPageHeader = () => {
          doc.rect(tableLeft, 12, tableWidth, 24).fill('#1e3a8a');
          doc.fillColor('#ffffff').fontSize(11).font('Helvetica-Bold').text(
            `IR(ME)R Competency Matrix: ${secName} Section`,
            tableLeft + 10,
            18,
            { lineBreak: false }
          );

          const dateStr = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
          doc.fontSize(8).font('Helvetica').text(
            `Staff Group: ${batchIdx * MAX_USERS_PER_VIEW + 1} - ${Math.min((batchIdx + 1) * MAX_USERS_PER_VIEW, sectionUsers.length)} of ${sectionUsers.length} | Exported: ${dateStr}`,
            tableLeft + tableWidth - 280,
            19,
            { width: 270, align: 'right', lineBreak: false }
          );

          const legendY = 40;
          doc.fillColor('#334155').fontSize(6.5).font('Helvetica-Bold').text('STATUS KEY:', tableLeft + 4, legendY + 4, { lineBreak: false });
          const legendBadges = [
            { code: 'T', bg: '#fef08a', text: '#854d0e', label: 'Training' },
            { code: 'M', bg: '#f3e8ff', text: '#6b21a8', label: 'Meets Reqs' },
            { code: 'A', bg: '#fed7aa', text: '#c2410c', label: 'Assessment' },
            { code: 'C', bg: '#bbf7d0', text: '#166534', label: 'Competent' },
            { code: 'X', bg: '#bfdbfe', text: '#1e40af', label: 'Trainer' }
          ];
          let badgeX = tableLeft + 60;
          legendBadges.forEach(b => {
            doc.rect(badgeX, legendY + 2, 12, 10).fill(b.bg);
            doc.fillColor(b.text).fontSize(6).font('Helvetica-Bold').text(b.code, badgeX, legendY + 4, { width: 12, align: 'center', lineBreak: false });
            doc.fillColor('#475569').fontSize(6).font('Helvetica').text(`= ${b.label}`, badgeX + 15, legendY + 4, { lineBreak: false });
            badgeX += 68;
          });
        };

        const renderTableHeader = (headerY) => {
          doc.rect(tableLeft, headerY, tableWidth, 24).fill('#e2e8f0');
          doc.rect(tableLeft, headerY, tableWidth, 24).stroke('#94a3b8');
          doc.fillColor('#0f172a').fontSize(7.5).font('Helvetica-Bold');
          doc.text('Category', tableLeft + 4, headerY + 8, { width: catColWidth - 8, lineBreak: false, ellipsis: true });
          doc.text('Competency Task', tableLeft + catColWidth + 4, headerY + 8, { width: taskColWidth - 8, lineBreak: false, ellipsis: true });
          
          batchUsers.forEach((u, uIdx) => {
            const uX = tableLeft + catColWidth + taskColWidth + (uIdx * userColWidth);
            const nameParts = (u.full_name || '').trim().split(' ');
            const firstName = nameParts[0] || '';
            const lastName = nameParts.slice(1).join(' ') || '';

            doc.fillColor('#1e293b').fontSize(6).font('Helvetica-Bold').text(firstName, uX, headerY + 3, { width: userColWidth, align: 'center', lineBreak: false, ellipsis: true });
            doc.fillColor('#1e293b').fontSize(5.5).font('Helvetica-Bold').text(lastName, uX, headerY + 10, { width: userColWidth, align: 'center', lineBreak: false, ellipsis: true });
            doc.fillColor('#64748b').fontSize(4.5).font('Helvetica').text(u.designation || '', uX, headerY + 17, { width: userColWidth, align: 'center', lineBreak: false, ellipsis: true });
          });
        };

        renderPageHeader();
        renderTableHeader(63);
        let currentY = 63 + 24;

        if (comps.length === 0) {
          doc.fillColor('#64748b').fontSize(8).font('Helvetica-Oblique').text('No competencies found for this section.', tableLeft + 8, currentY + 4, { lineBreak: false });
        } else {
          let lastCategory = '';
          comps.forEach((comp) => {
            if (currentY > 560) {
              doc.addPage();
              renderPageHeader();
              renderTableHeader(63);
              currentY = 63 + 24;
            }

            const rowY = currentY;
            const isAlt = currentY % 26 === 0;
            doc.rect(tableLeft, rowY, tableWidth, 13).fill(isAlt ? '#f8fafc' : '#ffffff');
            doc.rect(tableLeft, rowY, tableWidth, 13).stroke('#e2e8f0');

            const isNewCat = comp.category !== lastCategory;
            if (isNewCat) {
              lastCategory = comp.category;
              doc.fillColor('#0f172a').fontSize(6.5).font('Helvetica-Bold').text(comp.category || '', tableLeft + 4, rowY + 3, { width: catColWidth - 8, lineBreak: false, ellipsis: true });
            }

            doc.fillColor('#1e293b').fontSize(6.5).font('Helvetica').text(comp.task_name || '', tableLeft + catColWidth + 4, rowY + 3, { width: taskColWidth - 8, lineBreak: false, ellipsis: true });

            batchUsers.forEach((u, uIdx) => {
              const uX = tableLeft + catColWidth + taskColWidth + (uIdx * userColWidth);
              const p = progressMap[u.id + '_' + comp.id];
              const statusCode = p ? (p.current_status || 't').toUpperCase() : 'T';

              const colorMap = {
                'T': { bg: '#fef9c3', text: '#854d0e' },
                'M': { bg: '#f3e8ff', text: '#6b21a8' },
                'A': { bg: '#fed7aa', text: '#c2410c' },
                'C': { bg: '#bbf7d0', text: '#166534' },
                'X': { bg: '#bfdbfe', text: '#1e40af' }
              };
              const badgeStyle = colorMap[statusCode] || colorMap['T'];

              const bWidth = Math.min(16, userColWidth - 4);
              const bHeight = 10;
              const bX = uX + (userColWidth - bWidth) / 2;
              const bY = rowY + 1.5;

              doc.rect(bX, bY, bWidth, bHeight).fill(badgeStyle.bg);
              doc.fillColor(badgeStyle.text).fontSize(6).font('Helvetica-Bold').text(statusCode, bX, bY + 2, { width: bWidth, align: 'center', lineBreak: false });
            });

            currentY = rowY + 13;
          });
        }
      }
    }

    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(i);
      const secLabel = pageSectionMap[i] || 'Overview';
      doc.rect(tableLeft, 578, tableWidth, 0.5).fill('#cbd5e1');
      doc.fillColor('#64748b').fontSize(6).font('Helvetica').text(
        `Compass Competency Matrix System - Formal Record under IR(ME)R 2017 | Section: ${secLabel} | Page ${i + 1} of ${pages.count}`,
        tableLeft,
        582,
        { align: 'center', width: tableWidth, lineBreak: false }
      );
    }

    doc.end();
  });
}

async function generateOverviewMatrixCSV(targetSection = 'all') {
  const allSections = await getSections();
  let sectionsToExport = [];
  if (targetSection === 'all') {
    sectionsToExport = allSections.filter(s => s.active !== false);
  } else {
    const found = allSections.find(s => s.name.toLowerCase() === targetSection.toLowerCase());
    sectionsToExport = found ? [found] : [{ name: targetSection }];
  }

  const users = await query(sharedDb, "SELECT * FROM users WHERE is_active = 1 ORDER BY full_name ASC");

  let csv = "";
  for (const sec of sectionsToExport) {
    const secName = sec.name;
    const dbInstance = getDb(secName);
    let comps = [];
    let progress = [];
    try {
      comps = await query(dbInstance, "SELECT * FROM competencies ORDER BY display_order ASC, id ASC");
      progress = await query(dbInstance, "SELECT * FROM staff_competency_progress");
    } catch(e) {}

    const sectionUsers = users.filter(u => {
      try {
        const act = typeof u.active_in === 'string' ? JSON.parse(u.active_in) : u.active_in;
        return Array.isArray(act) && act.includes(secName);
      } catch(e) { return true; }
    });

    const progressMap = {};
    progress.forEach(p => { progressMap[p.user_id + '_' + p.competency_id] = p; });

    csv += `Section: ${secName}\n`;
    const headers = ['Category', 'Competency Task'];
    sectionUsers.forEach(u => {
      headers.push(`"${u.full_name} (${u.designation}) Status"`);
      headers.push(`"${u.full_name} (${u.designation}) Date Achieved"`);
    });
    csv += headers.join(',') + '\n';

    comps.forEach(comp => {
      const row = [`"${(comp.category || '').replace(/"/g, '""')}"`, `"${(comp.task_name || '').replace(/"/g, '""')}"`];
      sectionUsers.forEach(u => {
        const p = progressMap[u.id + '_' + comp.id];
        const status = p ? (p.current_status || 't').toUpperCase() : 'T';
        const dateAchieved = p && ['c', 'x'].includes(p.current_status) && p.date_signed_off ? p.date_signed_off : '-';
        row.push(`"${status}"`);
        row.push(`"${dateAchieved}"`);
      });
      csv += row.join(',') + '\n';
    });
    csv += '\n';
  }
  return csv;
}

app.get('/api/admin/reports/competency-templates-zip/:section?', authenticateToken, requireAdmin, async (req, res) => {
  req.setTimeout(600000);
  res.setTimeout(600000);
  const targetSection = req.params.section || req.query.section || 'all';
  try {
    const sections = await getSections();
    const activeSections = sections.filter(s => s.active !== false);
    const targetSections = targetSection === 'all' ? activeSections.map(s => s.name) : [targetSection];

    let quizzes = [];
    try {
      quizzes = await query(sharedDb, "SELECT id, title FROM quizzes");
    } catch(e) {}
    const quizzesMap = {};
    quizzes.forEach(q => quizzesMap[q.id] = q);

    const zip = new AdmZip();
    const templateJobs = [];

    for (const secName of targetSections) {
      const dbInstance = getDb(secName);
      let comps = [];
      try {
        comps = await getCompetenciesWithGroups(dbInstance);
      } catch(e) {}
      if (!comps || comps.length === 0) continue;

      const allCompsMap = {};
      comps.forEach(c => allCompsMap[c.id] = c);

      for (const comp of comps) {
        templateJobs.push(async () => {
          const pdfBuffer = await new Promise((resolve, reject) => {
            const doc = new PDFDocument({ margin: 36, size: 'A4', bufferPages: false });
            const chunks = [];
            doc.on('data', c => chunks.push(c));
            doc.on('end', () => resolve(Buffer.concat(chunks)));
            doc.on('error', reject);

            renderCompetencyAssessmentForm(doc, {
              section: secName,
              comp,
              allCompsMap,
              quizzesMap,
              user: null,
              progress: null
            });

            doc.end();
          });

          const safeCategory = (comp.category || 'General').replace(/[^a-zA-Z0-9_\-\.]/g, '_');
          const safeTask = (comp.task_name || 'Competency').replace(/[^a-zA-Z0-9_\-\.]/g, '_');
          const filename = targetSection === 'all' 
            ? `${secName}/${safeCategory} - ${safeTask}.pdf`
            : `${safeCategory} - ${safeTask}.pdf`;
          return { filename, pdfBuffer };
        });
      }
    }

    if (templateJobs.length === 0) {
      return res.status(404).json({ error: `No competencies found for section: ${targetSection}` });
    }

    const templateResults = await Promise.all(templateJobs.map(job => job()));
    templateResults.forEach(r => zip.addFile(r.filename, r.pdfBuffer));

    const zipFilename = targetSection === 'all'
      ? `competency_templates_all_sections_${new Date().toISOString().split('T')[0]}.zip`
      : `competency_templates_${targetSection.toLowerCase()}_${new Date().toISOString().split('T')[0]}.zip`;

    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename=${zipFilename}`);
    res.send(zip.toBuffer());
  } catch (error) {
    console.error("Error generating competency templates ZIP:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/reports/user-competency-forms-zip/:section?', authenticateToken, requireAdmin, async (req, res) => {
  req.setTimeout(600000);
  res.setTimeout(600000);
  const targetSection = req.params.section || req.query.section || 'all';
  try {
    const sections = await getSections();
    const activeSections = sections.filter(s => s.active !== false);
    const targetSections = targetSection === 'all' ? activeSections.map(s => s.name) : [targetSection];

    const allUsers = await query(sharedDb, "SELECT * FROM users WHERE is_active = 1 ORDER BY full_name ASC");
    const userMap = {};
    allUsers.forEach(u => userMap[u.id] = u.full_name || u.username);

    let quizzes = [];
    try {
      quizzes = await query(sharedDb, "SELECT id, title FROM quizzes");
    } catch(e) {}
    const quizzesMap = {};
    quizzes.forEach(q => quizzesMap[q.id] = q);

    const sectionData = {};
    for (const secName of targetSections) {
      const dbInstance = getDb(secName);
      let comps = [];
      let progressList = [];
      try {
        comps = await getCompetenciesWithGroups(dbInstance);
        progressList = await query(dbInstance, "SELECT * FROM staff_competency_progress");
      } catch(e) {}
      const allCompsMap = {};
      comps.forEach(c => allCompsMap[c.id] = c);
      sectionData[secName] = { comps, progressList, allCompsMap };
    }

    const zip = new AdmZip();

    const userJobs = allUsers.map(u => async () => {
      let userActiveInSections = [];
      try {
        const act = typeof u.active_in === 'string' ? JSON.parse(u.active_in) : u.active_in;
        userActiveInSections = Array.isArray(act) ? act : [];
      } catch(e) { userActiveInSections = targetSections; }

      const applicableSections = targetSections.filter(s => userActiveInSections.includes(s));
      if (applicableSections.length === 0) return null;

      let totalPages = 0;
      const pdfBuffer = await new Promise((resolve, reject) => {
        const doc = new PDFDocument({ margin: 36, size: 'A4', bufferPages: false });
        const chunks = [];
        doc.on('data', c => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        applicableSections.forEach((secName) => {
          const sData = sectionData[secName];
          if (!sData || sData.comps.length === 0) return;

          const userProgList = sData.progressList.filter(p => p.user_id === u.id);
          const userProgressMap = {};
          userProgList.forEach(p => userProgressMap[p.competency_id] = p);

          const userApplicableComps = sData.comps.filter(comp => isUserApplicableForComp(u, comp));

          userApplicableComps.forEach((comp) => {
            if (totalPages > 0) doc.addPage();
            totalPages++;

            const prog = userProgressMap[comp.id];
            renderCompetencyAssessmentForm(doc, {
              section: secName,
              comp,
              allCompsMap: sData.allCompsMap,
              quizzesMap,
              user: u,
              progress: prog,
              userAllProgressMap: userProgressMap,
              userMap
            });
          });
        });

        if (totalPages === 0) {
          doc.fontSize(10).text('No assigned competencies found for this staff member.');
        }

        doc.end();
      });

      if (totalPages > 0) {
        const safeName = (u.full_name || 'User').replace(/[^a-zA-Z0-9_\-\.]/g, '_');
        const safeUser = (u.username || u.id).replace(/[^a-zA-Z0-9_\-\.]/g, '_');
        const filename = targetSection === 'all'
          ? `${safeName}_${safeUser}_Competency_Records_All_Sections.pdf`
          : `${safeName}_${safeUser}_Competency_Records_${targetSection}.pdf`;
        return { filename, pdfBuffer };
      }
      return null;
    });

    const userResults = await Promise.all(userJobs.map(job => job()));
    let totalUsersAdded = 0;
    userResults.forEach(r => {
      if (r) {
        totalUsersAdded++;
        zip.addFile(r.filename, r.pdfBuffer);
      }
    });

    if (totalUsersAdded === 0) {
      return res.status(404).json({ error: `No active staff found for section: ${targetSection}` });
    }

    const zipFilename = targetSection === 'all'
      ? `user_competency_records_all_sections_${new Date().toISOString().split('T')[0]}.zip`
      : `user_competency_records_${targetSection.toLowerCase()}_${new Date().toISOString().split('T')[0]}.zip`;

    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename=${zipFilename}`);
    res.send(zip.toBuffer());
  } catch (error) {
    console.error("Error generating user competency forms ZIP:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/reports/master-backup-bundle-zip', authenticateToken, requireAdmin, async (req, res) => {
  req.setTimeout(600000);
  res.setTimeout(600000);
  try {
    const sections = await getSections();
    const activeSections = sections.filter(s => s.active !== false);
    const dateStr = new Date().toISOString().split('T')[0];

    const masterZip = new AdmZip();

    // 1. Overview Matrices (PDF & CSV)
    try {
      const matrixPdf = await generateOverviewMatrixPdfBuffer('all');
      masterZip.addFile(`01_Overview_Matrices/competency_matrix_all_sections_${dateStr}.pdf`, matrixPdf);

      const matrixCsv = await generateOverviewMatrixCSV('all');
      masterZip.addFile(`01_Overview_Matrices/competency_matrix_all_sections_${dateStr}.csv`, Buffer.from(matrixCsv, 'utf8'));
    } catch(e) { console.error("Master bundle matrix error:", e.message); }

    // Preload shared users & quizzes & section data
    const allUsers = await query(sharedDb, "SELECT * FROM users WHERE is_active = 1 ORDER BY full_name ASC");
    const userMap = {};
    allUsers.forEach(u => { userMap[u.id] = u.full_name || u.username; });

    let quizzes = [];
    try { quizzes = await query(sharedDb, "SELECT id, title FROM quizzes"); } catch(e) {}
    const quizzesMap = {};
    quizzes.forEach(q => quizzesMap[q.id] = q);

    const sectionData = {};
    for (const sec of activeSections) {
      const dbInstance = getDb(sec.name);
      const comps = await getCompetenciesWithGroups(dbInstance);
      const progressList = await query(dbInstance, "SELECT * FROM staff_competency_progress");
      let auditLogs = [];
      try { auditLogs = await query(dbInstance, "SELECT * FROM competency_audit_log ORDER BY timestamp DESC"); } catch (e) {}
      const allCompsMap = {};
      comps.forEach(c => allCompsMap[c.id] = c);
      sectionData[sec.name] = { competencies: comps, comps, progressList, auditLogs, allCompsMap };
    }

    // 2. User Training Records Portfolios (Parallel Generation)
    try {
      const portfolioJobs = allUsers.map(u => async () => {
        const userActiveSections = [];
        try {
          const parsed = typeof u.active_in === 'string' ? JSON.parse(u.active_in) : u.active_in;
          if (Array.isArray(parsed)) userActiveSections.push(...parsed);
        } catch(e) {}
        const applicableSections = activeSections.filter(s => userActiveSections.includes(s.name));

        const pdfBuffer = await new Promise((resolve, reject) => {
          const doc = new PDFDocument({ margin: 36, size: 'A4', bufferPages: true });
          const chunks = [];
          doc.on('data', c => chunks.push(c));
          doc.on('end', () => resolve(Buffer.concat(chunks)));
          doc.on('error', reject);

          doc.rect(36, 36, 523, 40).fill('#1e3a8a');
          doc.fillColor('#ffffff').fontSize(14).font('Helvetica-Bold').text('CLINICAL TRAINING & COMPETENCY PORTFOLIO', 46, 45);
          doc.fontSize(8).font('Helvetica').text(`IR(ME)R 2017 Staff Record | Generated: ${new Date().toLocaleDateString('en-GB')}`, 46, 62);

          doc.rect(36, 84, 523, 46).fillAndStroke('#f8fafc', '#cbd5e1');
          doc.fillColor('#334155').fontSize(8).font('Helvetica-Bold');
          doc.text('Full Name:', 44, 92);
          doc.font('Helvetica').text(u.full_name || 'N/A', 110, 92);
          doc.font('Helvetica-Bold').text('Designation:', 320, 92);
          doc.font('Helvetica').text(u.designation || 'N/A', 390, 92);
          doc.font('Helvetica-Bold').text('Username:', 44, 106);
          doc.font('Helvetica').text(u.username || 'N/A', 110, 106);
          doc.font('Helvetica-Bold').text('Date in Post:', 320, 106);
          doc.font('Helvetica').text(u.date_in_post ? new Date(u.date_in_post).toLocaleDateString('en-GB') : 'N/A', 390, 106);

          let currentY = 140;
          for (const sec of applicableSections) {
            const sData = sectionData[sec.name];
            if (!sData || sData.competencies.length === 0) continue;

            const userApplicableComps = sData.competencies.filter(comp => isUserApplicableForComp(u, comp));
            if (userApplicableComps.length === 0) continue;

            if (currentY > 700) { doc.addPage(); currentY = 40; }
            doc.rect(36, currentY, 523, 18).fill('#0f172a');
            doc.fillColor('#ffffff').fontSize(9).font('Helvetica-Bold').text(`SECTION: ${sec.name.toUpperCase()}`, 44, currentY + 5);
            currentY += 22;

            const userProg = {};
            sData.progressList.filter(p => p.user_id === u.id).forEach(p => { userProg[p.competency_id] = p; });

            userApplicableComps.forEach((comp) => {
              if (currentY > 740) { doc.addPage(); currentY = 40; }
              const p = userProg[comp.id];
              const statusCode = p ? (p.current_status || 't').toUpperCase() : 'T';
              const isCompetent = ['C', 'X'].includes(statusCode);

              doc.rect(36, currentY, 523, 14).fill('#f8fafc').stroke('#e2e8f0');
              doc.fillColor('#1e293b').fontSize(7.5).font('Helvetica-Bold').text(comp.task_name, 44, currentY + 3, { width: 280, ellipsis: true });
              doc.fillColor(isCompetent ? '#166534' : '#854d0e').fontSize(7).font('Helvetica-Bold').text(`Status: [${statusCode}]`, 330, currentY + 3);
              const signDate = p && p.date_signed_off ? new Date(p.date_signed_off).toLocaleDateString('en-GB') : '-';
              doc.fillColor('#475569').fontSize(7).font('Helvetica').text(`Achieved: ${signDate}`, 410, currentY + 3);
              currentY += 16;
            });
            currentY += 10;
          }

          const pages = doc.bufferedPageRange();
          for (let i = 0; i < pages.count; i++) {
            doc.switchToPage(i);
            doc.rect(36, doc.page.height - 25, 523, 0.5).fill('#cbd5e1');
            doc.fillColor('#64748b').fontSize(7.5).font('Helvetica').text(
              `IR(ME)R 2017 Clinical Competency Record - ${u.full_name} (${u.username}) | Page ${i + 1} of ${pages.count}`,
              36,
              doc.page.height - 18,
              { align: 'center', width: 523 }
            );
          }
          doc.end();
        });

        const safeFilename = `${(u.full_name || 'User').replace(/[^a-zA-Z0-9_\-\.]/g, '_')}_${(u.username || u.id).replace(/[^a-zA-Z0-9_\-\.]/g, '_')}_Training_Record.pdf`;
        return { path: `02_User_Training_Records_Portfolios/${safeFilename}`, buffer: pdfBuffer };
      });

      const portfolioResults = await Promise.all(portfolioJobs.map(j => j()));
      portfolioResults.forEach(r => { if (r) masterZip.addFile(r.path, r.buffer); });
    } catch(e) { console.error("Master bundle portfolios error:", e.message); }

    // 3. Blank Competency Forms Templates (Parallel Generation)
    try {
      const templateJobs = [];
      for (const sec of activeSections) {
        const secName = sec.name;
        const sData = sectionData[secName];
        if (!sData || !sData.comps) continue;

        for (const comp of sData.comps) {
          templateJobs.push(async () => {
            const pdfBuffer = await new Promise((resolve, reject) => {
              const doc = new PDFDocument({ margin: 36, size: 'A4', bufferPages: false });
              const chunks = [];
              doc.on('data', c => chunks.push(c));
              doc.on('end', () => resolve(Buffer.concat(chunks)));
              doc.on('error', reject);
              renderCompetencyAssessmentForm(doc, { section: secName, comp, allCompsMap: sData.allCompsMap, quizzesMap, user: null, progress: null });
              doc.end();
            });

            const safeCategory = (comp.category || 'General').replace(/[^a-zA-Z0-9_\-\.]/g, '_');
            const safeTask = (comp.task_name || 'Competency').replace(/[^a-zA-Z0-9_\-\.]/g, '_');
            return { path: `03_Blank_Competency_Forms_Templates/${secName}/${safeCategory} - ${safeTask}.pdf`, buffer: pdfBuffer };
          });
        }
      }
      const templateResults = await Promise.all(templateJobs.map(j => j()));
      templateResults.forEach(r => { if (r) masterZip.addFile(r.path, r.buffer); });
    } catch(e) { console.error("Master bundle blank templates error:", e.message); }

    // 4. Completed User Competency Forms (Parallel Generation)
    try {
      const completedUserJobs = allUsers.map(u => async () => {
        let userActiveInSections = [];
        try {
          const act = typeof u.active_in === 'string' ? JSON.parse(u.active_in) : u.active_in;
          userActiveInSections = Array.isArray(act) ? act : [];
        } catch(e) { userActiveInSections = activeSections.map(s => s.name); }

        const applicableSections = activeSections.filter(s => userActiveInSections.includes(s.name)).map(s => s.name);
        if (applicableSections.length === 0) return null;

        let totalPages = 0;
        const pdfBuffer = await new Promise((resolve, reject) => {
          const doc = new PDFDocument({ margin: 36, size: 'A4', bufferPages: false });
          const chunks = [];
          doc.on('data', c => chunks.push(c));
          doc.on('end', () => resolve(Buffer.concat(chunks)));
          doc.on('error', reject);

          applicableSections.forEach((secName) => {
            const sData = sectionData[secName];
            if (!sData || !sData.comps || sData.comps.length === 0) return;

            const userProgList = sData.progressList.filter(p => p.user_id === u.id);
            const userProgressMap = {};
            userProgList.forEach(p => userProgressMap[p.competency_id] = p);

            const userApplicableComps = sData.comps.filter(comp => isUserApplicableForComp(u, comp));

            userApplicableComps.forEach((comp) => {
              if (totalPages > 0) doc.addPage();
              totalPages++;

              const prog = userProgressMap[comp.id];
              renderCompetencyAssessmentForm(doc, {
                section: secName,
                comp,
                allCompsMap: sData.allCompsMap,
                quizzesMap,
                user: u,
                progress: prog,
                userAllProgressMap: userProgressMap,
                userMap
              });
            });
          });

          if (totalPages === 0) {
            doc.fontSize(10).text('No assigned competencies found for this staff member.');
          }

          doc.end();
        });

        if (totalPages > 0) {
          const safeName = (u.full_name || 'User').replace(/[^a-zA-Z0-9_\-\.]/g, '_');
          const safeUser = (u.username || u.id).replace(/[^a-zA-Z0-9_\-\.]/g, '_');
          return { path: `04_Completed_User_Competency_Forms/${safeName}_${safeUser}_Competency_Records.pdf`, buffer: pdfBuffer };
        }
        return null;
      });

      const completedResults = await Promise.all(completedUserJobs.map(j => j()));
      completedResults.forEach(r => { if (r) masterZip.addFile(r.path, r.buffer); });
    } catch(e) { console.error("Master bundle completed user forms error:", e.message); }

    // 5. Database JSON Backups
    try {
      const filesToBackup = ['shared', ...activeSections.map(s => s.name)];
      const backupData = {};
      for (const db of filesToBackup) {
        const dbPath = path.resolve(__dirname, `${db}.db`);
        if (fs.existsSync(dbPath)) {
          const fileBuffer = fs.readFileSync(dbPath);
          backupData[db] = fileBuffer.toString('base64');
        }
      }
      masterZip.addFile(`05_Database_JSON_Backups/all_databases_backup_${dateStr}.json`, Buffer.from(JSON.stringify({ backup: backupData, date: dateStr, note: "Full system backup exported by Compilot Master Bundle" }, null, 2), 'utf8'));
    } catch(e) { console.error("Master bundle database JSON error:", e.message); }

    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename=complete_clinical_backup_bundle_${dateStr}.zip`);
    res.send(masterZip.toBuffer());
  } catch (error) {
    console.error("Error generating master backup bundle ZIP:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/settings', authenticateToken, async (req, res) => {
  try {
    const settings = await query(sharedDb, "SELECT * FROM global_settings WHERE key != 'qatrack_api_token'");
    const settingsMap = {};
    settings.forEach(s => settingsMap[s.key] = s.value);
    res.json(settingsMap);
  } catch(error) { res.status(500).json({ error: error.message }); }
});

app.listen(PORT, () => console.log(`Server is running on http://localhost:${PORT}`));