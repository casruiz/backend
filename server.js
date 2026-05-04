/**
 * GradeAI Backend — Node.js + Express + Puppeteer
 * 
 * Setup:
 *   npm install express cors puppeteer express-session
 *   node server.js
 * 
 * Endpoints:
 *   POST /api/login    — login + scrape Schoology grades
 *   POST /api/refresh  — re-scrape with cached session
 *   GET  /api/grades   — return cached grade data
 */

const express = require("express");
const cors = require("cors");
const session = require("express-session");
const puppeteer = require("puppeteer");

const app = express();
const PORT = 3001;

// ─── MIDDLEWARE ───────────────────────────────────────────────────────────────
app.use(cors({ origin: "http://localhost:5173", credentials: true }));
app.use(express.json());
app.use(session({
  secret: "gradeai-secret-key",
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 1000 * 60 * 60 * 24 } // 24h
}));

// ─── IN-MEMORY CACHE ──────────────────────────────────────────────────────────
// Stored per session — never written to disk
let browserInstance = null;

const getBrowser = async () => {
  if (!browserInstance || !browserInstance.isConnected()) {
    browserInstance = await puppeteer.launch({
      headless: "new",
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
    });
  }
  return browserInstance;
};

// ─── SCHOOLOGY SCRAPER ────────────────────────────────────────────────────────
async function loginAndScrape(username, password) {
  const browser = await getBrowser();
  const page = await browser.newPage();

  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36"
  );

  try {
    // ── 1. Login ──────────────────────────────────────────────────────────────
    console.log("Navigating to Schoology login...");
    await page.goto("https://app.schoology.com/login", { waitUntil: "networkidle2", timeout: 30000 });

    await page.waitForSelector("#edit-mail", { timeout: 10000 });
    await page.type("#edit-mail", username, { delay: 50 });
    await page.type("#edit-pass", password, { delay: 50 });
    await page.click("#edit-submit");

    await page.waitForNavigation({ waitUntil: "networkidle2", timeout: 20000 });

    // Check for login failure
    const loginError = await page.$(".messages.error");
    if (loginError) {
      const errText = await loginError.evaluate(el => el.textContent);
      throw new Error(`Login failed: ${errText.trim()}`);
    }

    console.log("Logged in successfully. Scraping grades...");

    // ── 2. Navigate to grades page ────────────────────────────────────────────
    await page.goto("https://app.schoology.com/grades", { waitUntil: "networkidle2", timeout: 30000 });

    // ── 3. Get student info ───────────────────────────────────────────────────
    const studentName = await page.$eval(
      ".profile-picture-name, .user-name, h1.profile-header-name",
      el => el.textContent.trim()
    ).catch(() => username);

    const schoolName = await page.$eval(
      ".school-name, .realm-title",
      el => el.textContent.trim()
    ).catch(() => "Your School");

    // ── 4. Scrape courses ─────────────────────────────────────────────────────
    const courseLinks = await page.$$eval(
      ".course-title a, .gradebook-course-title a, a[href*='/course/']",
      links => links.map(l => ({ name: l.textContent.trim(), href: l.href }))
    );

    const uniqueCourses = [];
    const seen = new Set();
    for (const c of courseLinks) {
      const match = c.href.match(/\/course\/(\d+)/);
      if (match && !seen.has(match[1])) {
        seen.add(match[1]);
        uniqueCourses.push({ ...c, id: match[1] });
      }
    }

    console.log(`Found ${uniqueCourses.length} courses`);

    const courses = [];
    for (const course of uniqueCourses.slice(0, 8)) { // cap at 8 courses
      try {
        const gradebookUrl = `https://app.schoology.com/course/${course.id}/student_grades`;
        await page.goto(gradebookUrl, { waitUntil: "networkidle2", timeout: 20000 });

        const courseData = await scrapeCourseGradebook(page, course);
        if (courseData) courses.push(courseData);
      } catch (err) {
        console.warn(`Failed to scrape course ${course.name}:`, err.message);
      }
    }

    await page.close();

    return {
      student: { name: studentName, school: schoolName, year: "" },
      courses,
      scrapedAt: new Date().toISOString()
    };

  } catch (err) {
    await page.close();
    throw err;
  }
}

async function scrapeCourseGradebook(page, courseInfo) {
  // Extract overall grade
  const overallGrade = await page.$eval(
    ".overall-grade .grade, .final-grade .grade, .rounded-grade",
    el => parseFloat(el.textContent.replace("%", "").trim())
  ).catch(() => null);

  if (overallGrade === null) return null;

  // Extract teacher info
  const teacher = await page.$eval(
    ".course-teacher a, .teacher-name",
    el => el.textContent.trim()
  ).catch(() => "");

  const period = await page.$eval(
    ".section-name, .course-section",
    el => {
      const match = el.textContent.match(/Period\s*(\d+)|P(\d+)/i);
      return match ? (match[1] || match[2]) : "";
    }
  ).catch(() => "");

  // Extract categories and assignments
  const categories = await page.$$eval(
    ".gradebook-category, .category-row",
    (catEls) => catEls.map(catEl => {
      const nameEl = catEl.querySelector(".title, .category-name");
      const weightEl = catEl.querySelector(".weight, .category-weight");

      const name = nameEl?.textContent.trim() || "Uncategorized";
      const weightText = weightEl?.textContent || "0";
      const weight = parseFloat(weightText.replace(/[^0-9.]/g, "")) / 100 || 0;

      const assignmentEls = catEl.querySelectorAll(".gradebook-row, .assignment-row");
      const assignments = Array.from(assignmentEls).map(aEl => {
        const aName = aEl.querySelector(".title a, .assignment-title")?.textContent.trim() || "";
        const gradeEl = aEl.querySelector(".grade-column .grade, .student-grade");
        const gradeText = gradeEl?.textContent.trim() || "";
        const parts = gradeText.split("/");
        const score = parseFloat(parts[0]) || 0;
        const max = parseFloat(parts[1]) || 100;
        const dateEl = aEl.querySelector(".due-date, .date");
        const date = dateEl?.textContent.trim() || "";
        const typeEl = aEl.querySelector(".assignment-type, .grading-category");
        const type = typeEl?.textContent.trim() || name;

        return { name: aName, score, max, date, type };
      }).filter(a => a.name);

      return { name, weight, assignments };
    })
  ).catch(() => []);

  // Build grade history from assignments sorted by date
  const allAssignments = categories.flatMap(c => c.assignments)
    .filter(a => a.date)
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  const gradeHistory = [];
  let runningTotal = 0;
  allAssignments.forEach((a, i) => {
    runningTotal = (runningTotal * i + (a.score / a.max * 100)) / (i + 1);
    gradeHistory.push({ date: a.date, grade: parseFloat(runningTotal.toFixed(1)) });
  });

  const letter = gradeToLetter(overallGrade);
  const name = courseInfo.name;

  return {
    id: courseInfo.id,
    name,
    teacher,
    period,
    grade: overallGrade,
    letter,
    isAP: /^AP\s/i.test(name),
    isHonors: /honors|hon\./i.test(name),
    categories,
    gradeHistory
  };
}

function gradeToLetter(g) {
  if (g >= 97) return "A+";
  if (g >= 93) return "A";
  if (g >= 90) return "A-";
  if (g >= 87) return "B+";
  if (g >= 83) return "B";
  if (g >= 80) return "B-";
  if (g >= 77) return "C+";
  if (g >= 73) return "C";
  if (g >= 70) return "C-";
  if (g >= 60) return "D";
  return "F";
}

// ─── ROUTES ───────────────────────────────────────────────────────────────────

/**
 * POST /api/login
 * Body: { username, password }
 * Returns full grade data JSON
 */
app.post("/api/login", async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required." });
  }

  try {
    console.log(`Login attempt for: ${username}`);
    const data = await loginAndScrape(username, password);

    // Cache in session
    req.session.gradeData = data;
    req.session.username = username;

    res.json({ success: true, data });
  } catch (err) {
    console.error("Login/scrape error:", err.message);
    res.status(401).json({ error: err.message || "Failed to login or scrape grades." });
  }
});

/**
 * POST /api/refresh
 * Re-scrapes using cached credentials (session must exist)
 */
app.post("/api/refresh", async (req, res) => {
  if (!req.session.username) {
    return res.status(401).json({ error: "No active session. Please login again." });
  }

  // Note: for a full implementation, you'd re-use stored cookies.
  // For simplicity here we return cached data and note it's stale.
  const cached = req.session.gradeData;
  if (!cached) {
    return res.status(404).json({ error: "No cached data. Please login again." });
  }

  res.json({
    success: true,
    data: cached,
    note: "Returned cached data. To force re-scrape, POST /api/login again."
  });
});

/**
 * GET /api/grades
 * Returns last cached grade data for the session
 */
app.get("/api/grades", (req, res) => {
  const cached = req.session.gradeData;
  if (!cached) {
    return res.status(404).json({ error: "No grade data cached. Please login first." });
  }
  res.json({ success: true, data: cached });
});

/**
 * GET /api/health
 */
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});

// ─── START ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════╗
║           GradeAI Backend                ║
║   Running on http://localhost:${PORT}       ║
╚══════════════════════════════════════════╝

Endpoints:
  POST /api/login    → scrape Schoology grades
  POST /api/refresh  → return cached grades
  GET  /api/grades   → fetch cached grades
  GET  /api/health   → health check
`);
});

process.on("SIGINT", async () => {
  if (browserInstance) await browserInstance.close();
  process.exit();
});
