const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());

// Initialize SQLite database
const db = new sqlite3.Database('./mmlu_tasks.db', (err) => {
  if (err) {
    console.error('Error opening database:', err);
  } else {
    console.log('Database connected');
    initializeDatabase();
  }
});

// Create tables
function initializeDatabase() {
  db.run(`
    CREATE TABLE IF NOT EXISTS workers (
      worker_id TEXT PRIMARY KEY,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      survey_code TEXT UNIQUE,
      completed BOOLEAN DEFAULT 0
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS responses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      worker_id TEXT,
      question_id TEXT,
      subject TEXT,
      question TEXT,
      choices TEXT,
      correct_answer TEXT,
      worker_answer TEXT,
      is_correct BOOLEAN,
      time_taken INTEGER,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (worker_id) REFERENCES workers(worker_id)
    )
  `);
}

// Load all JSONL files from data directory
function loadMMLUData() {
  const dataDir = './data';
  const allQuestions = [];
  
  try {
    const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.jsonl'));
    
    files.forEach(file => {
      const filePath = path.join(dataDir, file);
      const fileContent = fs.readFileSync(filePath, 'utf8');
      
      // Parse JSONL format (one JSON object per line)
      const lines = fileContent.split('\n').filter(line => line.trim());
      
      lines.forEach((line, lineIndex) => {
        try {
          const obj = JSON.parse(line);
          
          // Extract question data from the doc structure
          if (obj.doc) {
            const doc = obj.doc;
            
            // Extract model answer and calculate confidence from filtered_resps
            let modelAnswer = null;
            let modelConfidence = null;
            
            if (obj.filtered_resps && Array.isArray(obj.filtered_resps)) {
              // Extract all scores as logits
              const scores = obj.filtered_resps.map(resp => {
                if (resp && Array.isArray(resp) && resp.length >= 1) {
                  return parseFloat(resp[0]);
                }
                return -Infinity; // Default for missing scores
              });
              
              // Find the model's selected answer
              const modelAnswerIdx = obj.filtered_resps.findIndex(resp => resp && resp[1] === 'True');
              if (modelAnswerIdx !== -1) {
                modelAnswer = modelAnswerIdx;
                
                // Calculate relative confidence using softmax
                // Softmax converts logits to probabilities that sum to 1
                const maxScore = Math.max(...scores);
                const expScores = scores.map(score => Math.exp(score - maxScore)); // Subtract max for numerical stability
                const sumExpScores = expScores.reduce((sum, exp) => sum + exp, 0);
                const probabilities = expScores.map(exp => exp / sumExpScores);
                
                // The confidence is the probability of the selected answer
                modelConfidence = probabilities[modelAnswerIdx];
              }
            }
            
            allQuestions.push({
              id: `${file}_${obj.doc_id || lineIndex}`,
              question: doc.question,
              subject: doc.subject,
              choices: doc.choices,
              answer: doc.answer,  // Correct answer index (0, 1, 2, etc.)
              modelAnswer: modelAnswer,  // AI model's answer index (null if not found)
              modelConfidence: modelConfidence,  // Relative confidence (0.0 to 1.0) based on softmax probabilities
              modelAccuracy: obj.acc !== undefined ? obj.acc : null  // 1.0 if correct, 0.0 if wrong
            });
          }
        } catch (parseErr) {
          console.error(`Error parsing line ${lineIndex} in ${file}:`, parseErr);
        }
      });
    });
    
    console.log(`Loaded ${allQuestions.length} questions from ${files.length} files`);
  } catch (err) {
    console.error('Error loading MMLU data:', err);
  }
  
  return allQuestions;
}

// Generate unique survey code
function generateSurveyCode() {
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

// API Routes

// Initialize new worker session
app.post('/api/start-session', (req, res) => {
  const workerId = crypto.randomBytes(8).toString('hex');
  const surveyCode = generateSurveyCode();
  
  db.run(
    'INSERT INTO workers (worker_id, survey_code) VALUES (?, ?)',
    [workerId, surveyCode],
    (err) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to create session' });
      }
      res.json({ workerId, surveyCode });
    }
  );
});

// Get random questions for worker
app.get('/api/questions/:workerId', (req, res) => {
  const { workerId } = req.params;
  const numQuestions = parseInt(req.query.count) || 10;
  
  const allQuestions = loadMMLUData();
  
  if (allQuestions.length === 0) {
    return res.status(500).json({ error: 'No questions available' });
  }
  
  // Randomly select questions
  const shuffled = allQuestions.sort(() => 0.5 - Math.random());
  const selected = shuffled.slice(0, numQuestions);
  
  res.json({ questions: selected });
});

// Submit answer for a question
app.post('/api/submit-answer', (req, res) => {
  const {
    workerId,
    questionId,
    subject,
    question,
    choices,
    correctAnswer,
    workerAnswer,
    timeTaken
  } = req.body;
  
  const isCorrect = workerAnswer === correctAnswer;
  
  db.run(
    `INSERT INTO responses 
    (worker_id, question_id, subject, question, choices, correct_answer, worker_answer, is_correct, time_taken)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [workerId, questionId, subject, question, JSON.stringify(choices), correctAnswer, workerAnswer, isCorrect, timeTaken],
    (err) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to save response' });
      }
      res.json({ success: true, isCorrect });
    }
  );
});

// Complete task and get survey code
app.post('/api/complete-task', (req, res) => {
  const { workerId } = req.body;
  
  db.get(
    'SELECT survey_code FROM workers WHERE worker_id = ?',
    [workerId],
    (err, row) => {
      if (err || !row) {
        return res.status(500).json({ error: 'Worker not found' });
      }
      
      db.run(
        'UPDATE workers SET completed = 1 WHERE worker_id = ?',
        [workerId],
        (err) => {
          if (err) {
            return res.status(500).json({ error: 'Failed to complete task' });
          }
          res.json({ surveyCode: row.survey_code });
        }
      );
    }
  );
});

// Admin endpoint to verify survey code
app.get('/api/verify-code/:code', (req, res) => {
  const { code } = req.params;
  
  db.get(
    'SELECT worker_id, completed FROM workers WHERE survey_code = ?',
    [code],
    (err, row) => {
      if (err || !row) {
        return res.json({ valid: false });
      }
      res.json({ valid: true, completed: row.completed === 1 });
    }
  );
});

// Admin endpoint to get all responses
app.get('/api/admin/responses', (req, res) => {
  db.all(
    `SELECT r.*, w.survey_code 
     FROM responses r 
     JOIN workers w ON r.worker_id = w.worker_id 
     ORDER BY r.timestamp DESC`,
    (err, rows) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to fetch responses' });
      }
      res.json({ responses: rows });
    }
  );
});

// Admin endpoint to get worker statistics
app.get('/api/admin/stats', (req, res) => {
  db.all(
    `SELECT 
      w.worker_id,
      w.survey_code,
      w.completed,
      w.created_at,
      COUNT(r.id) as total_questions,
      SUM(CASE WHEN r.is_correct = 1 THEN 1 ELSE 0 END) as correct_answers,
      AVG(r.time_taken) as avg_time
    FROM workers w
    LEFT JOIN responses r ON w.worker_id = r.worker_id
    GROUP BY w.worker_id
    ORDER BY w.created_at DESC`,
    (err, rows) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to fetch stats' });
      }
      res.json({ stats: rows });
    }
  );
});

// Export data endpoint
app.get('/api/admin/export', (req, res) => {
  db.all('SELECT * FROM responses', (err, rows) => {
    if (err) {
      return res.status(500).json({ error: 'Failed to export data' });
    }
    
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=mmlu_responses.csv');
    
    const csv = convertToCSV(rows);
    res.send(csv);
  });
});

function convertToCSV(data) {
  if (data.length === 0) return '';
  
  const headers = Object.keys(data[0]).join(',');
  const rows = data.map(row => 
    Object.values(row).map(val => 
      typeof val === 'string' ? `"${val.replace(/"/g, '""')}"` : val
    ).join(',')
  );
  
  return [headers, ...rows].join('\n');
}

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  // Load questions on startup to verify they're available
  const initialLoad = loadMMLUData();
  if (initialLoad.length > 0) {
    console.log(`Questions available for API requests`);
  }
});